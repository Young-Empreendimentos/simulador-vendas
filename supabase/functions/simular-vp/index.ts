// Motor de VP (Valor Presente) — NOVO, separado do simular-financiamento (que segue no ar, intocado).
// Serve o simulador interno e, via x-internal-call, o externo (que recebe só o subconjunto seguro).
// Lê: comercial_precos_vp (preço convencional), comercial_vp_config (config do VP por empreendimento,
//     inclusive o prazo_maximo próprio do VP). Tudo por service_role.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-internal-call",
};
const j = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
function norm(s: unknown): string {
  return String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

type Reforco = { mes: number; valor: number };
// VP de um fluxo: entrada hoje (t=0) + n parcelas mensais iguais + reforços, descontados à taxa i ao mês.
function vpFluxo(entrada: number, parcela: number, n: number, i: number, reforcos: Reforco[]): number {
  let vp = entrada;
  for (let t = 1; t <= n; t++) vp += parcela / Math.pow(1 + i, t);
  for (const r of reforcos) vp += r.valor / Math.pow(1 + i, r.mes);
  return vp;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return j({ erro: "METODO", mensagem: "Use POST." }, 405);

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE);
  const db = admin.schema("comercial");

  // Auth: chamada confiável servidor→servidor (externo) OU login @young (interno).
  const INTERNAL_SECRET = Deno.env.get("INTERNAL_CALL_SECRET") || "";
  const trustedInternal = !!INTERNAL_SECRET && (req.headers.get("x-internal-call") || "") === INTERNAL_SECRET;
  let papel = "interno";
  if (trustedInternal) {
    papel = "externo";
  } else {
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!jwt) return j({ erro: "NAO_AUTENTICADO", mensagem: "Login obrigatório." }, 401);
    const { data: userData } = await admin.auth.getUser(jwt);
    const user = userData?.user;
    if (!user?.email) return j({ erro: "NAO_AUTENTICADO", mensagem: "Sessão inválida." }, 401);
    const { data: p } = await db.from("simulador_usuarios").select("ativo").eq("email", user.email.toLowerCase()).maybeSingle();
    if (!p || !p.ativo) return j({ erro: "SEM_PERMISSAO", mensagem: "Acesso não liberado." }, 403);
    // No VP, todo consultor interno ativo tem autonomia — o piso de VP é a trava.
  }

  let raw: Record<string, unknown> = {};
  try { raw = await req.json(); } catch { return j({ erro: "ENTRADA", mensagem: "JSON inválido." }, 400); }

  const empreendimento_input = String(raw.empreendimento ?? "");
  const num_lote = raw.num_lote != null ? String(raw.num_lote) : "";
  if (!empreendimento_input || !num_lote) return j({ erro: "PARAMETRO_FALTANDO", mensagem: "empreendimento e num_lote são obrigatórios." }, 400);
  const alvo = norm(empreendimento_input);

  // 1) Config do VP do empreendimento.
  const { data: cfgs, error: errCfg } = await db.from("comercial_vp_config")
    .select("empreendimento,juro_interno_aa,entrada_minima_pct,bonus_excedente_pct,gatilho_comissao_pct,vp_ativo,prazo_maximo");
  if (errCfg) return j({ erro: "BUSCA_CONFIG", mensagem: errCfg.message }, 502);
  const cfg = (cfgs ?? []).find((c) => norm(c.empreendimento) === alvo);
  if (!cfg) return j({ erro: "SEM_CONFIG_VP", mensagem: `Sem configuração de VP para "${empreendimento_input}".` }, 409);

  const juroAA = Number(cfg.juro_interno_aa) || 0;
  const entMinPct = Number(cfg.entrada_minima_pct) || 0;
  const bonusPct = Number(cfg.bonus_excedente_pct) || 0;

  // Prazo máximo PRÓPRIO do VP (comercial_vp_config), independente do limite_parcelas do simulador atual.
  let prazoMax = Number(cfg.prazo_maximo) || 0;
  if (!(prazoMax > 0)) {
    const { data: emps } = await db.from("comercial_empreendimentos").select("nome,limite_parcelas");
    const empRow = (emps ?? []).find((e) => norm(e.nome) === alvo);
    prazoMax = empRow?.limite_parcelas && Number(empRow.limite_parcelas) > 0 ? Number(empRow.limite_parcelas) : 240;
  }

  // 2) Preço convencional atual do lote = linha mais recente da tabela append-only.
  const { data: precos, error: errPreco } = await db.from("comercial_precos_vp")
    .select("empreendimento,num_lote,preco_convencional,vigente_desde,id")
    .eq("num_lote", num_lote)
    .order("vigente_desde", { ascending: false })
    .order("id", { ascending: false });
  if (errPreco) return j({ erro: "BUSCA_PRECO", mensagem: errPreco.message }, 502);
  const precoRow = (precos ?? []).find((p) => norm(p.empreendimento) === alvo);
  if (!precoRow) return j({ erro: "LOTE_SEM_PRECO", mensagem: `Lote ${num_lote} de ${empreendimento_input} não tem preço convencional cadastrado.` }, 404);
  const preco = parseFloat(String(precoRow.preco_convencional));
  if (!(preco > 0)) return j({ erro: "PRECO_INVALIDO", mensagem: "Preço do lote inválido (<= 0)." }, 409);

  // 3) Parâmetros da proposta.
  const entrada = Math.max(0, parseFloat(String(raw.entrada || 0)));
  const prazo = Math.max(0, Math.round(parseFloat(String(raw.prazo_meses || raw.prazo || 0))));
  const desconto = Math.max(0, parseFloat(String(raw.desconto || 0)));
  const reforcos: Reforco[] = (Array.isArray(raw.reforcos) ? raw.reforcos as Array<Record<string, unknown>> : [])
    .map((r) => ({ mes: Math.round(parseFloat(String(r.mes || 0))), valor: Math.max(0, parseFloat(String(r.valor || 0))) }))
    .filter((r) => r.mes >= 1 && r.mes <= prazoMax && r.valor > 0);

  if (!(prazo >= 1)) return j({ erro: "PRAZO", mensagem: "Informe o prazo (nº de parcelas)." }, 400);
  if (prazo > prazoMax) return j({ erro: "PRAZO_MAXIMO", mensagem: `Prazo máximo é ${prazoMax}x.` }, 409);

  // Entrada mínima: padrão = entrada mínima % (nunca menos que R$ 500). Modo opcional "entrada reduzida"
  // (R$ 500 para a Young + comissão do corretor parcelada) libera a entrada até R$ 500.
  const ABS_MIN = 500;
  const entradaMinPadrao = Math.max((entMinPct / 100) * preco, ABS_MIN);
  const entradaReduzida = raw.permite_entrada_baixa === true || raw.permite_entrada_baixa === "true";
  const minEntrada = entradaReduzida ? ABS_MIN : entradaMinPadrao;
  if (entrada < minEntrada) {
    return j({ erro: "ENTRADA_MINIMA", mensagem: entradaReduzida
      ? "Entrada mínima é R$ 500."
      : `Entrada mínima é ${entMinPct}% (R$ ${entradaMinPadrao.toFixed(2)}). Ative o modo entrada reduzida para aceitar R$ 500.` }, 409);
  }

  const precoLiq = Math.max(0, preco - desconto);
  const totalReforcos = reforcos.reduce((s, r) => s + r.valor, 0);
  if (entrada + totalReforcos > precoLiq) return j({ erro: "ENTRADA_ALTA", mensagem: "Entrada + reforços não podem passar do preço." }, 409);

  // Registro (ITBI + cartório): À PARTE do VP (não é receita da Young), mas FINANCIADO junto — entra na parcela do cliente.
  const itbiPct = alvo === "montecarlo" ? 0.03 : 0.02;
  const itbi = precoLiq * itbiPct;
  const cartorio = 2500;
  const registro = itbi + cartorio;

  // Financiado só do LOTE (base do VP = receita da Young) e financiado TOTAL (lote + registro = o que o cliente paga).
  const financiadoLote = Math.max(0, precoLiq - entrada - totalReforcos);
  const parcelaLote = prazo > 0 ? financiadoLote / prazo : 0;                 // só o lote → VP
  const parcela = prazo > 0 ? (financiadoLote + registro) / prazo : 0;        // lote + registro → o cliente paga isto

  // 4) Taxa VP mensal, a partir do juro interno ao ANO.
  const i = juroAA > 0 ? Math.pow(1 + juroAA / 100, 1 / 12) - 1 : 0;

  // VP da proposta: SÓ sobre o lote (ITBI/cartório ficam de fora do VP). Convencional sem juros ao cliente; desconto reduz o preço.
  const vpProposta = vpFluxo(entrada, parcelaLote, prazo, i, reforcos);

  // VP da condição máxima (PISO): preço CHEIO do lote, entrada mínima (%), prazo máximo do VP, sem reforço.
  const entPiso = Math.max((entMinPct / 100) * preco, ABS_MIN);
  const parcPiso = Math.max(0, preco - entPiso) / prazoMax;
  const vpPiso = vpFluxo(entPiso, parcPiso, prazoMax, i, []);

  const vpAvista = preco; // tudo hoje, preço cheio do lote = topo do termômetro (verde)
  const excedente = vpProposta - vpPiso;
  const faixa = (vpAvista - vpPiso) || 1;
  const score = Math.max(0, Math.min(1, (vpProposta - vpPiso) / faixa));
  const gateOk = vpProposta >= vpPiso - 0.5;
  const bonus = gateOk ? Math.max(0, excedente) * (bonusPct / 100) : 0;

  const r2 = (x: number) => Number(x.toFixed(2));

  // Externo (corretor): só o subconjunto SEGURO — sem juro interno, piso, excedente, bônus ou custo.
  if (papel === "externo") {
    return j({
      sucesso: true,
      empreendimento: precoRow.empreendimento,
      num_lote,
      preco_convencional: r2(preco),
      desconto: r2(desconto),
      entrada: r2(entrada),
      entrada_reduzida: entradaReduzida,
      prazo_meses: prazo,
      parcela_mensal: r2(parcela),
      reforcos,
      registro: { itbi: r2(itbi), itbi_percentual: itbiPct * 100, cartorio, total: r2(registro) },
      // A comissão do corretor (tabela prazo × desconto) é calculada no módulo do corretor (etapa própria).
    });
  }

  // Interno (consultor): resposta completa, com VP, termômetro, excedente e bônus.
  return j({
    sucesso: true,
    vp_ativo: !!cfg.vp_ativo,
    empreendimento: precoRow.empreendimento,
    num_lote,
    papel,
    preco_convencional: r2(preco),
    desconto: r2(desconto),
    entrada: r2(entrada),
    entrada_reduzida: entradaReduzida,
    prazo_meses: prazo,
    parcela_mensal: r2(parcela),       // o que o cliente paga: lote + ITBI + cartório
    parcela_lote: r2(parcelaLote),     // só o lote (base do VP), para referência interna
    total_reforcos: r2(totalReforcos),
    reforcos,
    vp: {
      proposta: r2(vpProposta),
      piso: r2(vpPiso),
      avista: r2(vpAvista),
      excedente: r2(excedente),
      score: Number(score.toFixed(4)),
      nota: Number((score * 10).toFixed(1)),
      pode_fechar: gateOk,
      falta_para_piso: gateOk ? 0 : r2(vpPiso - vpProposta),
    },
    bonus_consultor: r2(bonus),
    registro: { itbi: r2(itbi), itbi_percentual: itbiPct * 100, cartorio, total: r2(registro) },
    config: {
      juro_interno_aa: juroAA,
      entrada_minima_pct: entMinPct,
      prazo_maximo: prazoMax,
      bonus_excedente_pct: bonusPct,
      gatilho_comissao_pct: Number(cfg.gatilho_comissao_pct) || 0,
    },
  });
});
