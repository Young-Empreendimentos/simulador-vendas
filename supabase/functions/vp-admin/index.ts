// Painel do admin do VP — lê e salva os parâmetros do Valor Presente (comercial_vp_config) e a tabela de
// comissão do corretor externo (comercial_comissao_corretor_vp). SÓ papel ADMIN (o juro interno é sensível).
// Toda alteração deixa trilha em comercial_vp_admin_log (quem, quando, antes → depois).
// As tabelas são trancadas pro front (RLS + grant só service_role); por isso tudo passa por aqui.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const j = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const CAMPOS_CFG = "empreendimento,juro_interno_aa,entrada_minima_pct,bonus_excedente_pct,gatilho_comissao_pct,prazo_maximo,vp_ativo,atualizado_em,atualizado_por";

// Limites de cada parâmetro (o banco também tem CHECK, mais largo — defesa em dobro).
const LIMITES: Record<string, { min: number; max: number; inteiro?: boolean; nome: string }> = {
  juro_interno_aa: { min: 0, max: 50, nome: "Juro interno" },
  entrada_minima_pct: { min: 0, max: 100, nome: "Entrada de referência" },
  bonus_excedente_pct: { min: 0, max: 100, nome: "Bônus do consultor" },
  gatilho_comissao_pct: { min: 0, max: 100, nome: "Gatilho da comissão" },
  prazo_maximo: { min: 1, max: 480, inteiro: true, nome: "Prazo máximo" },
};

// Grade FIXA da tabela de comissão nesta versão: linhas de prazo (0 = à vista) × colunas de desconto (%).
const GRADE_PRAZOS = [0, 12, 36, 60, 120, 180, 240];
const GRADE_DESCONTOS = [0, 5, 10, 15, 20, 25, 30, 35];
const COMISSAO_MAX = 30;

// Número vindo do formulário: aceita 10, "10", "10,5". Inválido vira NaN (e a validação barra).
function num(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  const s = String(v ?? "").trim().replace(",", ".");
  if (s === "") return NaN;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

// deno-lint-ignore no-explicit-any
type Db = any;

async function registrar(db: Db, quem: string, alvo: string, chave: string, antes: unknown, depois: unknown): Promise<boolean> {
  const { error } = await db.from("comercial_vp_admin_log").insert({ alterado_por: quem, alvo, chave, antes, depois });
  return !error;
}
const celulaNum = (c: Db) => ({ prazo_ate: Number(c.prazo_ate), desconto_pct: Number(c.desconto_pct), comissao_pct: Number(c.comissao_pct) });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return j({ erro: "METODO", mensagem: "Use POST." }, 405);

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE);
  const db = admin.schema("comercial");

  // Só ADMIN ativo do simulador (coordenador e consultor não veem nem alteram).
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return j({ erro: "NAO_AUTENTICADO", mensagem: "Login obrigatório." }, 401);
  const { data: userData } = await admin.auth.getUser(jwt);
  const email = (userData?.user?.email ?? "").toLowerCase();
  if (!email) return j({ erro: "NAO_AUTENTICADO", mensagem: "Sessão inválida." }, 401);
  const { data: perfil } = await db.from("simulador_usuarios").select("ativo,papel").eq("email", email).maybeSingle();
  if (!perfil || !perfil.ativo || perfil.papel !== "admin") {
    return j({ erro: "SEM_PERMISSAO", mensagem: "Só administradores podem ver ou alterar a configuração do VP." }, 403);
  }

  let raw: Record<string, unknown> = {};
  try { raw = await req.json(); } catch { return j({ erro: "ENTRADA", mensagem: "JSON inválido." }, 400); }
  const acao = String(raw.acao ?? "carregar");

  // ── carregar: tudo que o painel mostra ──
  if (acao === "carregar") {
    const [cfg, com, log] = await Promise.all([
      db.from("comercial_vp_config").select(CAMPOS_CFG).order("empreendimento"),
      db.from("comercial_comissao_corretor_vp").select("prazo_ate,desconto_pct,comissao_pct"),
      db.from("comercial_vp_admin_log").select("alterado_em,alterado_por,alvo,chave,antes,depois")
        .order("alterado_em", { ascending: false }).limit(30),
    ]);
    if (cfg.error) return j({ erro: "BUSCA", mensagem: cfg.error.message }, 502);
    if (com.error) return j({ erro: "BUSCA", mensagem: com.error.message }, 502);

    // Quantos registros de preço cada empreendimento já tem (0 = ainda não dá pra simular no VP).
    const precos: Record<string, number> = {};
    await Promise.all((cfg.data ?? []).map(async (c: Db) => {
      const { count } = await db.from("comercial_precos_vp").select("id", { count: "exact", head: true }).eq("empreendimento", c.empreendimento);
      precos[c.empreendimento] = count ?? 0;
    }));

    return j({
      ok: true,
      config: cfg.data ?? [],
      comissao: (com.data ?? []).map(celulaNum),
      grade: { prazos: GRADE_PRAZOS, descontos: GRADE_DESCONTOS },
      precos,
      historico: log.error ? [] : (log.data ?? []),
    });
  }

  // ── salvar_config: parâmetros de UM empreendimento ──
  if (acao === "salvar_config") {
    const emp = String(raw.empreendimento ?? "").trim();
    if (!emp) return j({ erro: "PARAMETRO_FALTANDO", mensagem: "Informe o empreendimento." }, 400);
    const { data: atual, error: errAtual } = await db.from("comercial_vp_config").select(CAMPOS_CFG).eq("empreendimento", emp).maybeSingle();
    if (errAtual) return j({ erro: "BUSCA", mensagem: errAtual.message }, 502);
    if (!atual) return j({ erro: "NAO_ENCONTRADO", mensagem: `Não há configuração de VP para "${emp}".` }, 404);

    // Valida TUDO antes de gravar qualquer coisa.
    const novo: Record<string, number | boolean> = {};
    const erros: string[] = [];
    for (const [campo, lim] of Object.entries(LIMITES)) {
      const v = num(raw[campo]);
      if (Number.isNaN(v)) { erros.push(`${lim.nome}: informe um número.`); continue; }
      if (lim.inteiro && !Number.isInteger(v)) { erros.push(`${lim.nome}: precisa ser um número inteiro.`); continue; }
      if (v < lim.min || v > lim.max) { erros.push(`${lim.nome}: precisa ficar entre ${lim.min} e ${lim.max}.`); continue; }
      novo[campo] = v;
    }
    if (typeof raw.vp_ativo !== "boolean") erros.push("VP ligado: valor inválido.");
    else novo.vp_ativo = raw.vp_ativo;
    if (erros.length) return j({ erro: "VALIDACAO", mensagem: erros.join(" ") }, 400);

    // Só o que mudou vai pro update e pra trilha.
    const antes: Record<string, unknown> = {};
    const depois: Record<string, unknown> = {};
    for (const [campo, v] of Object.entries(novo)) {
      const velho = campo === "vp_ativo" ? !!atual[campo] : Number(atual[campo]);
      if (velho !== v) { antes[campo] = velho; depois[campo] = v; }
    }
    if (!Object.keys(depois).length) return j({ ok: true, sem_mudanca: true, linha: atual });

    const { data: linha, error: errUp } = await db.from("comercial_vp_config")
      .update({ ...depois, atualizado_em: new Date().toISOString(), atualizado_por: email })
      .eq("empreendimento", emp).select(CAMPOS_CFG).maybeSingle();
    if (errUp || !linha) return j({ erro: "SALVAR", mensagem: errUp?.message || "Não foi possível salvar." }, 502);
    const trilha_ok = await registrar(db, email, "config", emp, antes, depois);
    return j({ ok: true, linha, trilha_ok });
  }

  // ── salvar_comissao: células alteradas da tabela prazo × desconto (em branco = combinação não permitida) ──
  if (acao === "salvar_comissao") {
    const pedidas: Db[] = Array.isArray(raw.celulas) ? raw.celulas as Db[] : [];
    if (!pedidas.length || pedidas.length > 200) return j({ erro: "PARAMETRO_FALTANDO", mensagem: "Nenhuma célula para salvar." }, 400);
    const { data: tab, error: errTab } = await db.from("comercial_comissao_corretor_vp").select("prazo_ate,desconto_pct,comissao_pct");
    if (errTab) return j({ erro: "BUSCA", mensagem: errTab.message }, 502);
    const chave = (p: number, d: number) => `${p}|${d}`;
    const atual = new Map<string, number>();
    for (const c of tab ?? []) atual.set(chave(Number(c.prazo_ate), Number(c.desconto_pct)), Number(c.comissao_pct));
    const rotulo = (p: number, d: number) => `${p === 0 ? "à vista" : "até " + p + "x"} com ${d}% de desconto`;

    // Valida TUDO antes de gravar qualquer coisa.
    const mudancas: { p: number; d: number; v: number | null; velho: number | null }[] = [];
    const erros: string[] = [];
    for (const c of pedidas) {
      const p = num(c?.prazo_ate), d = num(c?.desconto_pct);
      if (!GRADE_PRAZOS.includes(p) || !GRADE_DESCONTOS.includes(d)) { erros.push("Célula fora da tabela."); continue; }
      const vazio = c?.comissao_pct === null || c?.comissao_pct === undefined || String(c.comissao_pct).trim() === "";
      const v = vazio ? null : num(c.comissao_pct);
      if (v !== null && (Number.isNaN(v) || v <= 0 || v > COMISSAO_MAX)) {
        erros.push(`Comissão inválida em ${rotulo(p, d)}: use um valor acima de 0 e até ${COMISSAO_MAX}, ou deixe em branco.`);
        continue;
      }
      const velho = atual.has(chave(p, d)) ? atual.get(chave(p, d))! : null;
      if (velho !== v) mudancas.push({ p, d, v, velho });
    }
    if (erros.length) return j({ erro: "VALIDACAO", mensagem: erros.join(" ") }, 400);
    if (!mudancas.length) return j({ ok: true, sem_mudanca: true });

    let trilha_ok = true;
    for (const m of mudancas) {
      const tabela = db.from("comercial_comissao_corretor_vp");
      const { error } = m.v === null
        ? await tabela.delete().eq("prazo_ate", m.p).eq("desconto_pct", m.d)
        : await tabela.upsert({ prazo_ate: m.p, desconto_pct: m.d, comissao_pct: m.v, criado_por: email }, { onConflict: "prazo_ate,desconto_pct" });
      if (error) return j({ erro: "SALVAR", mensagem: `Falhou em ${rotulo(m.p, m.d)}: ${error.message}` }, 502);
      const ok = await registrar(db, email, "comissao", chave(m.p, m.d), { comissao_pct: m.velho }, { comissao_pct: m.v });
      if (!ok) trilha_ok = false;
    }
    const { data: nova } = await db.from("comercial_comissao_corretor_vp").select("prazo_ate,desconto_pct,comissao_pct");
    return j({ ok: true, alteradas: mudancas.length, trilha_ok, comissao: (nova ?? []).map(celulaNum) });
  }

  return j({ erro: "ACAO", mensagem: "Ação desconhecida." }, 400);
});
