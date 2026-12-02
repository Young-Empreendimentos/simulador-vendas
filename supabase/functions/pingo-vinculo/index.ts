// Vínculo simulador de vendas ↔ Pingolead (CRM). Função NOVA, só pro modelo VP.
// Decisões da Elen (2026-12-02):
//  - achar o negócio que JÁ existe no Pingo por BUSCA (nome/telefone), o consultor escolhe;
//  - NÃO guardar CPF/RG/endereço/cônjuge no Pingo (continua só no contrato, como hoje);
//  - ao gerar o contrato, SÓ PREENCHER os campos da venda no negócio (não mexe na etapa);
//  - registrar o BÔNUS do corretor num campo do próprio negócio (crm_deals.bonus_corretor).
// Marcar "vendido" é do financeiro (trigger trg_crm_so_financeiro_vende) — aqui nunca muda status.
//
// O simulador usa login próprio (simulador_usuarios), que NÃO é usuário do CRM, então a escrita
// no crm_deals passa por aqui com service_role, validando o usuário do simulador pelo JWT.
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

// Forma de pagamento no padrão que o form do Pingo usa hoje (FORMAS_PAGAMENTO = ["à vista","financiado"]).
const formaPagamento = (avista: boolean) => (avista ? "à vista" : "financiado");

// deno-lint-ignore no-explicit-any
type Db = any;

// Valida o usuário do simulador pelo JWT (precisa estar ativo). Devolve uid de auth + e-mail.
async function validar(admin: Db, db: Db, req: Request): Promise<{ uid: string; email: string } | null> {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  const { data: u } = await admin.auth.getUser(jwt);
  const email = (u?.user?.email ?? "").toLowerCase();
  const uid = u?.user?.id ?? "";
  if (!email || !uid) return null;
  const { data: su } = await db.from("simulador_usuarios").select("ativo").eq("email", email).maybeSingle();
  if (!su || su.ativo === false) return null;
  return { uid, email };
}

const soDigitos = (s: unknown) => String(s ?? "").replace(/\D/g, "");

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return j({ erro: "METODO", mensagem: "Use POST." }, 405);

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE);
  const comercial = admin.schema("comercial");
  const crm = admin.schema("crm");

  const sess = await validar(admin, comercial, req);
  if (!sess) return j({ erro: "NAO_AUTENTICADO", mensagem: "Entre no simulador de novo." }, 401);

  let raw: Record<string, unknown> = {};
  try { raw = await req.json(); } catch { return j({ erro: "ENTRADA", mensagem: "JSON inválido." }, 400); }
  const acao = String(raw.acao ?? "");

  // ── buscar: acha negócios do Pingo por nome OU telefone, pro consultor escolher ──
  if (acao === "buscar") {
    const q = String(raw.q ?? "").trim();
    if (q.length < 2) return j({ ok: true, negocios: [] });

    const ids = new Set<string>();

    // por nome
    const { data: porNome } = await crm.from("crm_deals")
      .select("id").ilike("cliente_nome", `%${q}%`).limit(20);
    for (const d of porNome ?? []) ids.add(d.id);

    // por telefone (sufixo de 8 dígitos, igual ao resto do sistema)
    const dig = soDigitos(q);
    if (dig.length >= 4) {
      const suf = dig.length >= 8 ? dig.slice(-8) : dig;
      const { data: porTel } = await crm.from("crm_deal_phones")
        .select("deal_id").like("telefone_digitos", `%${suf}`).limit(40);
      for (const p of porTel ?? []) if (p.deal_id) ids.add(p.deal_id);
    }

    if (ids.size === 0) return j({ ok: true, negocios: [] });
    const lista = Array.from(ids).slice(0, 40);

    const { data: deals } = await crm.from("crm_deals")
      .select("id,cliente_nome,cliente_email,status,numero_lote,empreendimento_id,responsavel_id")
      .in("id", lista);

    // nomes de empreendimento e 1º telefone de cada negócio
    const empIds = Array.from(new Set((deals ?? []).map((d: Db) => d.empreendimento_id).filter(Boolean)));
    const empNome = new Map<string, string>();
    if (empIds.length) {
      const { data: emps } = await crm.from("crm_empreendimentos").select("id,nome").in("id", empIds);
      for (const e of emps ?? []) empNome.set(e.id, e.nome);
    }
    const telDe = new Map<string, string>();
    if (lista.length) {
      const { data: tels } = await crm.from("crm_deal_phones").select("deal_id,telefone").in("deal_id", lista);
      for (const t of tels ?? []) if (!telDe.has(t.deal_id)) telDe.set(t.deal_id, t.telefone);
    }

    const negocios = (deals ?? []).map((d: Db) => ({
      id: d.id,
      nome: d.cliente_nome,
      email: d.cliente_email,
      telefone: telDe.get(d.id) ?? null,
      empreendimento: d.empreendimento_id ? (empNome.get(d.empreendimento_id) ?? null) : null,
      status: d.status,
      numero_lote: d.numero_lote,
    })).sort((a: Db, b: Db) => String(a.nome).localeCompare(String(b.nome))).slice(0, 15);

    return j({ ok: true, negocios });
  }

  // ── preencher: grava os dados da venda no negócio escolhido (NÃO muda a etapa) ──
  if (acao === "preencher") {
    const dealId = String(raw.deal_id ?? "").trim();
    if (!dealId) return j({ erro: "PARAMETRO_FALTANDO", mensagem: "Escolha o negócio no Pingo." }, 400);

    const { data: deal, error: errDeal } = await crm.from("crm_deals")
      .select("id,cliente_nome,status").eq("id", dealId).maybeSingle();
    if (errDeal) return j({ erro: "BUSCA", mensagem: errDeal.message }, 502);
    if (!deal) return j({ erro: "NAO_ENCONTRADO", mensagem: "Negócio não encontrado no Pingo." }, 404);

    const num = (v: unknown) => {
      const n = parseFloat(String(v ?? "").replace(",", "."));
      return Number.isFinite(n) ? n : null;
    };

    const update: Record<string, unknown> = {};
    if (raw.numero_lote !== undefined && String(raw.numero_lote).trim() !== "") update.numero_lote = String(raw.numero_lote).trim();
    const preco = num(raw.preco_lote); if (preco !== null) update.preco_lote = preco;
    const entrada = num(raw.valor_entrada); if (entrada !== null) update.valor_entrada = entrada;
    const bonus = num(raw.bonus_corretor); if (bonus !== null) update.bonus_corretor = bonus;
    if (raw.link_contrato !== undefined && String(raw.link_contrato).trim() !== "") update.link_contrato = String(raw.link_contrato).trim();
    if (raw.avista !== undefined) update.forma_pagamento = formaPagamento(raw.avista === true || raw.avista === "true");

    // "Quem vendeu": na venda INTERNA, tenta casar o usuário do simulador com o consultor do Pingo.
    let responsavelVenda: string | null = null;
    if (raw.vendedor_interno === true || raw.vendedor_interno === "true") {
      const { data: cons } = await crm.from("crm_consultores")
        .select("id,nome").eq("user_id", sess.uid).eq("ativo", true).maybeSingle();
      if (cons) {
        update.responsavel_venda_user_id = cons.id;
        update.responsavel_venda_corretor_id = null;
        update.responsavel_venda_original = cons.nome;
        responsavelVenda = cons.nome;
      }
    }

    if (Object.keys(update).length === 0) return j({ erro: "SEM_DADOS", mensagem: "Nada para preencher." }, 400);

    const { error: errUp } = await crm.from("crm_deals").update(update).eq("id", dealId);
    if (errUp) return j({ erro: "SALVAR", mensagem: errUp.message }, 502);

    return j({
      ok: true,
      negocio: deal.cliente_nome,
      campos: Object.keys(update),
      responsavel_venda: responsavelVenda,
      responsavel_pendente: !responsavelVenda, // consultor ainda escolhe "quem vendeu" no Pingo
    });
  }

  return j({ erro: "ACAO", mensagem: "Ação desconhecida." }, 400);
});
