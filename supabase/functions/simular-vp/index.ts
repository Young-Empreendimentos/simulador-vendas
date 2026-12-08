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

type Reforco = { mes: number; valor: number; data_str?: string };
// VP de um fluxo: entrada hoje (t=0) + n parcelas mensais iguais + reforços, descontados à taxa i ao mês.
function vpFluxo(entrada: number, parcela: number, n: number, i: number, reforcos: Reforco[]): number {
  let vp = entrada;
  for (let t = 1; t <= n; t++) vp += parcela / Math.pow(1 + i, t);
  for (const r of reforcos) vp += r.valor / Math.pow(1 + i, r.mes);
  return vp;
}

// Tabela de comissão do corretor externo (prazo × desconto). MESMA lógica da simular-vp-externo.
type Celula = { prazo_ate: number; desconto_pct: number; comissao_pct: number };
// Linha da tabela para o prazo: à vista = 0; senão o primeiro teto >= prazo ("Até 12x", "Até 36x"...).
function linhaDoPrazo(tabela: Celula[], avista: boolean, prazo: number): number | null {
  if (avista) return tabela.some((c) => c.prazo_ate === 0) ? 0 : null;
  const tetos = [...new Set(tabela.map((c) => c.prazo_ate).filter((p) => p > 0))].sort((a, b) => a - b);
  for (const t of tetos) if (prazo <= t) return t;
  return null;
}
// Célula do desconto: o primeiro degrau >= desconto pedido (3% cai na coluna "5%").
// Sem célula = combinação prazo + desconto NÃO permitida (o "–" da tabela).
function celulaDoDesconto(tabela: Celula[], prazoAte: number, descPct: number): Celula | null {
  const linha = tabela.filter((c) => c.prazo_ate === prazoAte).sort((a, b) => a.desconto_pct - b.desconto_pct);
  for (const c of linha) if (descPct <= c.desconto_pct + 1e-9) return c;
  return null;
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

  // 3) Parâmetros da proposta. À VISTA = o cliente paga o preço final inteiro hoje (sem prazo, parcelas ou reforços).
  const avista = raw.avista === true || raw.avista === "true";
  const entradaInformada = Math.max(0, parseFloat(String(raw.entrada || 0)) || 0);
  const prazo = avista ? 0 : Math.max(0, Math.round(parseFloat(String(raw.prazo_meses || raw.prazo || 0)) || 0));
  // Desconto em R$ (interno) OU em % do preço (externo: degraus da tabela de comissão do corretor).
  const descontoPct = Math.max(0, parseFloat(String(raw.desconto_pct || 0)) || 0);
  const descontoRS = Math.max(0, parseFloat(String(raw.desconto || 0)) || 0);
  const desconto = descontoRS > 0 ? descontoRS : (preco * descontoPct) / 100;
  const reforcos: Reforco[] = avista ? [] : (Array.isArray(raw.reforcos) ? raw.reforcos as Array<Record<string, unknown>> : [])
    .map((r) => {
      const o: Reforco = { mes: Math.round(parseFloat(String(r.mes || 0)) || 0), valor: Math.max(0, parseFloat(String(r.valor || 0)) || 0) };
      const ds = typeof r.data_str === "string" ? r.data_str.slice(0, 10) : "";
      if (ds) o.data_str = ds;
      return o;
    })
    .filter((r) => r.mes >= 1 && r.mes <= prazoMax && r.valor > 0);

  if (!avista) {
    if (!(prazo >= 1)) return j({ erro: "PRAZO", mensagem: "Informe o prazo (nº de parcelas)." }, 400);
    if (prazo > prazoMax) return j({ erro: "PRAZO_MAXIMO", mensagem: `Prazo máximo é ${prazoMax}x.` }, 409);
  }

  // Entrada: o PISO do VP é a ÚNICA trava de "pode fechar". A entrada só tem um piso absoluto
  // do Young (R$ 500). Entrada ABAIXO de entrada_minima_pct (10%) é AUTORIZADA (a venda fecha),
  // mas NÃO gera bônus pro consultor interno (ver temBonus adiante). Decisão Elen 2026-12-01.
  const ABS_MIN = 500;
  const precoLiq = Math.max(0, preco - desconto);          // preço da condição final (lote já com o desconto)
  const entrada = avista ? precoLiq : entradaInformada;    // à vista: paga o preço final inteiro hoje
  if (!avista && entrada < ABS_MIN) {
    return j({ erro: "ENTRADA_MINIMA", mensagem: `Entrada mínima é R$ ${ABS_MIN}.` }, 409);
  }
  const entradaMinBonus = (entMinPct / 100) * precoLiq;   // 10% do VALOR NEGOCIADO (preço − desconto) = limiar pro bônus (Elen 2026-12-02)
  const entradaAtingeBonus = entrada >= entradaMinBonus - 0.5;

  const totalReforcos = reforcos.reduce((s, r) => s + r.valor, 0);
  if (entrada + totalReforcos > precoLiq + 0.005) return j({ erro: "ENTRADA_ALTA", mensagem: "Entrada + reforços não podem passar do preço." }, 409);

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

  // VP da condição máxima (PISO): preço CHEIO do lote, entrada MÍNIMA ABSOLUTA (R$ 500 = ABS_MIN), prazo máximo do VP, sem reforço.
  // A entrada deixa de ser trava do "pode fechar": qualquer entrada >= ABS_MIN fecha em qualquer prazo (inclusive 240x), no preço cheio.
  // Continuam travando o prazo máximo e o desconto; os entMinPct (10%) valem só pro bônus. (Elen 2026-12-08)
  const entPiso = ABS_MIN;
  const parcPiso = Math.max(0, preco - entPiso) / prazoMax;
  const vpPiso = vpFluxo(entPiso, parcPiso, prazoMax, i, []);

  const vpAvista = preco; // tudo hoje, preço cheio do lote = topo do termômetro (verde)
  const excedente = vpProposta - vpPiso;
  const faixa = (vpAvista - vpPiso) || 1;
  const score = Math.max(0, Math.min(1, (vpProposta - vpPiso) / faixa));
  const gateOk = vpProposta >= vpPiso - 0.5;                       // PISO é a única trava de pode_fechar
  const temBonus = gateOk && entradaAtingeBonus;                   // bônus só com piso ok E entrada >= 10% (Elen 2026-12-01)
  const bonus = temBonus ? Math.max(0, excedente) * (bonusPct / 100) : 0;
  // Desconto máximo que mantém o VP >= piso (pra tela limitar o campo de desconto; só desconta enquanto fecha).
  let descontoMax = 0;
  if (avista) {
    descontoMax = Math.max(0, preco - vpPiso);                       // à vista: VP = preço − desconto
  } else {
    let fatorPV = 0; for (let t = 1; t <= prazo; t++) fatorPV += 1 / Math.pow(1 + i, t);
    const vpPropSemDesc = vpProposta + (desconto * fatorPV) / prazo; // VP se o desconto fosse 0
    descontoMax = fatorPV > 0 ? ((vpPropSemDesc - vpPiso) * prazo) / fatorPV : 0;
    descontoMax = Math.max(0, Math.min(descontoMax, Math.max(0, preco - entrada - totalReforcos)));
  }
  const totalCliente = precoLiq + registro;                          // sem juros: tudo que o cliente paga (lote + registro)

  const r2 = (x: number) => Number(x.toFixed(2));

  // Modo CORRETOR EXTERNO dentro do simulador interno (consultor gerando p/ corretor): SEM bônus,
  // comissão pela TABELA (comercial_comissao_corretor_vp) e o DESCONTO é travado pela própria tabela
  // (célula "–" = combinação não permitida). O piso do VP continua valendo como gate de pode_fechar.
  const corretorModo = (raw.corretor === true || raw.corretor === "true") && papel === "interno";
  let comissaoCorretor = 0, comissaoPct = 0;
  let comissaoDescMax: number | null = null;
  if (corretorModo) {
    const { data: tabRaw, error: errTab } = await db.from("comercial_comissao_corretor_vp").select("prazo_ate,desconto_pct,comissao_pct");
    if (errTab || !tabRaw || !tabRaw.length) return j({ erro: "COMISSAO_INDISPONIVEL", mensagem: "Tabela de comissão do corretor indisponível." }, 503);
    const tabela: Celula[] = (tabRaw as Array<Record<string, unknown>>).map((c) => ({ prazo_ate: Number(c.prazo_ate), desconto_pct: Number(c.desconto_pct), comissao_pct: Number(c.comissao_pct) }));
    const prazoAte = linhaDoPrazo(tabela, avista, prazo);
    if (prazoAte == null) {
      const maxPrazo = Math.max(...tabela.map((c) => c.prazo_ate));
      return j({ erro: "PRAZO_NAO_PERMITIDO", mensagem: `Para corretor, o prazo máximo é ${maxPrazo}x.` }, 409);
    }
    comissaoDescMax = Math.max(...tabela.filter((c) => c.prazo_ate === prazoAte).map((c) => c.desconto_pct));
    const descPctEfetivo = preco > 0 ? (desconto / preco) * 100 : 0;
    const cel = celulaDoDesconto(tabela, prazoAte, descPctEfetivo);
    if (!cel) {
      const rotulo = avista ? "à vista" : `até ${prazoAte}x`;
      return j({ erro: "COMBINACAO_NAO_PERMITIDA", mensagem: `Para corretor ${rotulo}, o desconto máximo é ${comissaoDescMax}%.` }, 409);
    }
    comissaoPct = cel.comissao_pct;
    comissaoCorretor = r2(precoLiq * comissaoPct / 100);  // sobre o preço final (lote com desconto), sem ITBI/cartório
  }

  // Externo (corretor): só o subconjunto SEGURO — sem juro interno, piso, excedente, bônus, custo ou desconto máximo.
  // "pode_fechar" vai só como sim/não (nenhum número do VP sai daqui).
  if (papel === "externo") {
    return j({
      sucesso: true,
      vp_ativo: !!cfg.vp_ativo,
      avista,
      empreendimento: precoRow.empreendimento,
      num_lote,
      preco_convencional: r2(preco),
      desconto: r2(desconto),
      preco_final: r2(precoLiq),
      entrada: r2(entrada),
      prazo_meses: prazo,
      parcela_mensal: r2(parcela),
      total_reforcos: r2(totalReforcos),
      reforcos,
      registro: { itbi: r2(itbi), itbi_percentual: itbiPct * 100, cartorio, total: r2(registro) },
      total: r2(totalCliente),
      pode_fechar: gateOk,
      // A comissão do corretor (tabela prazo × desconto) é calculada na simular-vp-externo, sobre preco_final.
    });
  }

  // Interno (consultor): resposta completa, com VP, termômetro, excedente e bônus.
  return j({
    sucesso: true,
    vp_ativo: !!cfg.vp_ativo,
    empreendimento: precoRow.empreendimento,
    num_lote,
    papel,
    avista,
    preco_convencional: r2(preco),
    desconto: r2(desconto),
    preco_final: r2(precoLiq),
    total: r2(totalCliente),
    entrada: r2(entrada),
    entrada_atinge_bonus: entradaAtingeBonus,   // entrada >= 10%? (abaixo disso fecha, mas sem bônus)
    entrada_minima_bonus: r2(entradaMinBonus),  // valor dos 10% (limiar do bônus)
    desconto_maximo: r2(descontoMax),           // teto do desconto que ainda mantém VP >= piso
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
    bonus_consultor: corretorModo ? 0 : r2(bonus),
    modo_corretor: corretorModo,
    comissao_corretor: comissaoCorretor,          // comissão do corretor (R$) = % da tabela sobre o preço final
    comissao_pct: comissaoPct,                    // % da célula prazo × desconto
    comissao_desconto_max: comissaoDescMax,       // teto do desconto (%) permitido pela tabela nessa linha de prazo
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
