import { useMemo, useState } from 'react'
import { supabase } from './lib/supabase'

// Tela do consultor no modelo VP. Em produção (logado) chama o motor `simular-vp`.
// Em modo preview (?preview=vp) calcula ao vivo no navegador — MESMA conta do motor —
// só para visualizar a tela sem login. O preview NÃO substitui o motor.

type LoteDemo = { emp: string; lote: string; preco: number }
const LOTES_DEMO: LoteDemo[] = [
  { emp: 'Morada da Coxilha', lote: '241', preco: 68617.07 },
  { emp: 'Morada da Coxilha', lote: '263', preco: 67949.41 },
  { emp: 'Morada da Coxilha', lote: '239', preco: 67817.07 },
]
// Config inicial do VP (igual ao comercial_vp_config semeado).
const CFG = { juro_aa: 10, entrada_min_pct: 10, prazo_max: 240, bonus_pct: 5 }

const brl = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

function taxaMes(juroAA: number) { return juroAA > 0 ? Math.pow(1 + juroAA / 100, 1 / 12) - 1 : 0 }
function vpFluxo(entrada: number, parcela: number, n: number, i: number, reforcos: { mes: number; valor: number }[]) {
  let v = entrada
  for (let t = 1; t <= n; t++) v += parcela / Math.pow(1 + i, t)
  for (const r of reforcos) v += r.valor / Math.pow(1 + i, r.mes)
  return v
}
// Mesma conta do motor simular-vp (usada só no preview).
function calcLocal(preco: number, entrada: number, prazo: number, desconto: number, reforcoAnual: number) {
  const i = taxaMes(CFG.juro_aa)
  const precoLiq = Math.max(0, preco - desconto)
  const nr = Math.floor(prazo / 12)
  const reforcos = reforcoAnual > 0 ? Array.from({ length: nr }, (_, k) => ({ mes: 12 * (k + 1), valor: reforcoAnual })) : []
  const totalRef = reforcos.reduce((s, r) => s + r.valor, 0)
  const finLote = Math.max(0, precoLiq - entrada - totalRef)
  const parcelaLote = prazo > 0 ? finLote / prazo : 0
  const itbi = precoLiq * 0.02, cartorio = 2500, registro = itbi + cartorio
  const parcela = prazo > 0 ? (finLote + registro) / prazo : 0
  const vpProp = vpFluxo(entrada, parcelaLote, prazo, i, reforcos)
  const entPiso = Math.max(CFG.entrada_min_pct / 100 * preco, 500)
  const parcPiso = Math.max(0, preco - entPiso) / CFG.prazo_max
  const vpPiso = vpFluxo(entPiso, parcPiso, CFG.prazo_max, i, [])
  const vpAvista = preco
  const exc = vpProp - vpPiso
  const score = Math.max(0, Math.min(1, (vpProp - vpPiso) / ((vpAvista - vpPiso) || 1)))
  const gateOk = vpProp >= vpPiso - 0.5
  const bonus = gateOk ? Math.max(0, exc) * CFG.bonus_pct / 100 : 0
  return { preco, parcela, parcelaLote, registro, itbi, cartorio, vpProp, vpPiso, vpAvista, exc, score, nota: score * 10, gateOk, bonus }
}

type Res = ReturnType<typeof calcLocal>

function Termometro({ score, nota, gateOk }: { score: number; nota: number; gateOk: boolean }) {
  const cor = !gateOk ? '#ff6158' : score < 0.34 ? '#ff6158' : score < 0.67 ? '#fe5009' : '#26e0a3'
  const qual = !gateOk ? 'Bloqueada' : score < 0.34 ? 'Fraca' : score < 0.67 ? 'Média' : 'Forte'
  return (
    <div>
      <div className="flex items-end justify-between mb-2">
        <div className="font-display text-4xl leading-none tracking-tight tabular-nums" style={{ color: cor }}>
          {nota.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
          <span className="text-sm text-gray-500 ml-1">/10</span>
        </div>
        <span className="text-xs uppercase tracking-wider font-medium" style={{ color: cor }}>{qual}</span>
      </div>
      <div className="relative h-3 rounded-full" style={{ background: 'linear-gradient(90deg,#ff6158,#e8a33a 48%,#26e0a3)' }}>
        <div className="absolute -top-1 w-1 h-5 rounded bg-white shadow transition-all duration-500" style={{ left: `${(score * 100).toFixed(1)}%`, transform: 'translateX(-50%)' }} />
      </div>
      <div className="flex justify-between mt-1.5 text-[10px] text-gray-500">
        <span>Piso (mín. aceitável)</span><span>À vista cheio</span>
      </div>
    </div>
  )
}

export default function SimuladorVP({ preview = false }: { preview?: boolean }) {
  const [idx, setIdx] = useState(0)
  const [entrada, setEntrada] = useState('10000')
  const [prazo, setPrazo] = useState('120')
  const [desconto, setDesconto] = useState('0')
  const [reforco, setReforco] = useState('0')
  const [resApi, setResApi] = useState<Res | null>(null)
  const [carregando, setCarregando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)

  const loteSel = LOTES_DEMO[idx]
  const n = (s: string) => { const v = parseFloat(s); return isNaN(v) ? 0 : v }

  const resPreview = useMemo(
    () => calcLocal(loteSel.preco, n(entrada), Math.round(n(prazo)), n(desconto), n(reforco)),
    [loteSel, entrada, prazo, desconto, reforco],
  )
  const r: Res | null = preview ? resPreview : resApi

  async function simular() {
    setErro(null); setCarregando(true)
    try {
      const { data, error } = await supabase.functions.invoke('simular-vp', {
        body: { empreendimento: loteSel.emp, num_lote: loteSel.lote, entrada: n(entrada), prazo_meses: Math.round(n(prazo)), desconto: n(desconto), reforcos: n(reforco) > 0 ? Array.from({ length: Math.floor(Math.round(n(prazo)) / 12) }, (_, k) => ({ mes: 12 * (k + 1), valor: n(reforco) })) : [] },
      })
      if (error) { setErro(error.message); return }
      if (data?.erro) { setErro(data.mensagem || data.erro); return }
      const v = data.vp
      setResApi({ preco: data.preco_convencional, parcela: data.parcela_mensal, parcelaLote: data.parcela_lote, registro: data.registro.total, itbi: data.registro.itbi, cartorio: data.registro.cartorio, vpProp: v.proposta, vpPiso: v.piso, vpAvista: v.avista, exc: v.excedente, score: v.score, nota: v.nota, gateOk: v.pode_fechar, bonus: data.bonus_consultor })
    } catch (e) { setErro(e instanceof Error ? e.message : 'Falha ao simular.') } finally { setCarregando(false) }
  }

  const campo = 'w-full bg-[#0b111b] border border-white/[0.08] rounded-lg px-2.5 py-1.5 text-white text-sm focus:border-[#fe5009] focus:outline-none transition-colors'
  const label = 'block text-[11px] font-medium text-gray-400 mb-1'

  return (
    <div className="max-w-6xl mx-auto lg:grid lg:grid-cols-[minmax(0,340px)_minmax(0,1fr)] lg:gap-4 lg:items-start space-y-4 lg:space-y-0">
      {/* Formulário */}
      <div className="space-y-3 lg:sticky lg:top-4">
        <div className="bg-[#0f1520] border border-white/[0.08] rounded-2xl p-4 space-y-3 shadow-xl shadow-black/20">
          <div className="flex items-center gap-2 pb-0.5">
            <span className="font-display text-white text-sm">Nova simulação</span>
            <span className="text-[9px] uppercase tracking-wider text-[#fe5009] border border-[#fe5009]/50 rounded px-1.5 py-0.5">VP</span>
            {preview && <span className="text-[9px] uppercase tracking-wider text-gray-400 border border-white/20 rounded px-1.5 py-0.5">preview</span>}
          </div>
          <div>
            <label className={label}>Lote (Morada)</label>
            <select className={campo} value={idx} onChange={(e) => setIdx(Number(e.target.value))}>
              {LOTES_DEMO.map((l, i) => <option key={l.lote} value={i}>Lote {l.lote} · {brl(l.preco)}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div><label className={label}>Entrada</label><input className={campo} type="number" value={entrada} onChange={(e) => setEntrada(e.target.value)} /></div>
            <div><label className={label}>Prazo (x)</label><input className={campo} type="number" value={prazo} onChange={(e) => setPrazo(e.target.value)} /></div>
            <div><label className={label}>Desconto no preço</label><input className={campo} type="number" value={desconto} onChange={(e) => setDesconto(e.target.value)} /></div>
            <div><label className={label}>Reforço anual</label><input className={campo} type="number" value={reforco} onChange={(e) => setReforco(e.target.value)} /></div>
          </div>
          {!preview && (
            <button onClick={simular} disabled={carregando} className="w-full bg-gradient-to-b from-[#ff6a25] to-[#fe5009] hover:from-[#ff7a3a] text-white font-semibold px-6 py-2.5 rounded-xl shadow-lg shadow-[#fe5009]/25 disabled:opacity-60 transition">
              {carregando ? 'Simulando…' : 'Simular'}
            </button>
          )}
          {erro && <p className="text-sm text-red-400 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{erro}</p>}
        </div>
      </div>

      {/* Resultado */}
      <div>
        {r ? (
          <div className="bg-[#0f1520] border border-white/[0.08] rounded-2xl p-5 space-y-4">
            <div className={`flex items-center gap-2.5 px-4 py-3 rounded-xl text-sm font-medium ${r.gateOk ? 'bg-[#26e0a3]/10 text-[#26e0a3]' : 'bg-red-500/10 text-red-400'}`}>
              <span className={`w-2.5 h-2.5 rounded-full ${r.gateOk ? 'bg-[#26e0a3]' : 'bg-red-400'}`} />
              {r.gateOk ? 'Pode fechar — VP acima do piso' : `Abaixo do piso — faltam ${brl(r.vpPiso - r.vpProp)} de VP`}
            </div>

            <Termometro score={r.score} nota={r.nota} gateOk={r.gateOk} />

            <div className="grid grid-cols-2 gap-2.5">
              <div className="bg-[#131b28] rounded-xl p-3"><p className="text-[10px] uppercase tracking-wider text-gray-500">Parcela do cliente</p><p className="font-display text-2xl text-[#fe5009] tabular-nums mt-1">{brl(r.parcela)}</p><p className="text-[10px] text-gray-500 mt-0.5">lote + ITBI + registro</p></div>
              <div className="bg-[#131b28] rounded-xl p-3"><p className="text-[10px] uppercase tracking-wider text-gray-500">Bônus do consultor</p><p className="font-display text-2xl text-[#26e0a3] tabular-nums mt-1">{brl(r.bonus)}</p><p className="text-[10px] text-gray-500 mt-0.5">{CFG.bonus_pct}% do excedente</p></div>
            </div>

            <div className="grid grid-cols-3 gap-2.5 text-center">
              <div className="bg-[#131b28] rounded-xl p-3"><p className="text-[10px] uppercase tracking-wider text-gray-500">VP proposta</p><p className="text-base font-semibold text-gray-100 tabular-nums mt-1">{brl(r.vpProp)}</p></div>
              <div className="bg-[#131b28] rounded-xl p-3"><p className="text-[10px] uppercase tracking-wider text-gray-500">Piso</p><p className="text-base font-semibold text-gray-100 tabular-nums mt-1">{brl(r.vpPiso)}</p></div>
              <div className="bg-[#131b28] rounded-xl p-3"><p className="text-[10px] uppercase tracking-wider text-gray-500">Excedente</p><p className="text-base font-semibold text-gray-100 tabular-nums mt-1">{brl(r.exc)}</p></div>
            </div>

            <div className="flex items-center justify-between text-xs text-gray-400 border-t border-white/[0.08] pt-3">
              <span>Registro (ITBI {brl(r.itbi)} + cartório {brl(r.cartorio)})</span>
              <span className="tabular-nums">{brl(r.registro)}</span>
            </div>
            <p className="text-[10px] text-gray-600">O VP, o piso e o bônus são só sobre o lote. ITBI e cartório são financiados na parcela do cliente, mas ficam fora do VP.</p>
          </div>
        ) : (
          <div className="bg-[#0f1520] border border-dashed border-white/[0.12] rounded-2xl p-8 text-center text-gray-500 text-sm min-h-[10rem] flex items-center justify-center">
            Preencha e clique em <span className="text-gray-300 mx-1">Simular</span>.
          </div>
        )}
      </div>
    </div>
  )
}
