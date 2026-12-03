import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { supabase } from './lib/supabase'
import { useAuth } from './auth'
import Contrato from './Contrato'
import { EMPREENDIMENTOS } from './empreendimentos'

// Prazo máximo do VP: o front NÃO lê comercial_vp_config (é service_role). O motor valida de verdade;
// aqui é só o cap do campo de reforço.
const VP_PRAZO_MAX = 240

// Reforços por DATA: o financiamento começa HOJE; o "mês" do reforço é a diferença em meses entre a
// data informada e hoje. Datas ISO (yyyy-mm-dd). Lista editável (cada linha = uma data + valor).
type Reforco = { id: string; data: string; valor: number }

// pt-BR: aceita "5.000", "5000", "5.000,50"
const parseBRL = (s: string) => {
  const t = String(s).replace(/\./g, '').replace(',', '.').replace(/[^\d.]/g, '')
  const n = parseFloat(t)
  return Number.isFinite(n) ? n : 0
}
// ── datas ──
const isoParaBR = (iso: string) => {
  if (!iso) return ''
  const [y, m, d] = iso.split('-')
  return y && m && d ? `${d}/${m}/${y}` : iso
}
// nº de meses da data em relação a hoje (financiamento começa hoje)
function mesesDeHoje(iso: string): number {
  if (!iso) return 0
  const [y, m] = iso.split('-').map(Number)
  const hoje = new Date()
  return (y - hoje.getFullYear()) * 12 + (m - 1 - hoje.getMonth())
}
const isoDe = (base: Date) =>
  `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`
// soma meses SEM estourar o dia (31/jan + 1 mês = 28/fev)
function somaMeses(y: number, mIndex0: number, dia: number, n: number): Date {
  const alvo = new Date(y, mIndex0 + n, 1)
  const ultimoDia = new Date(alvo.getFullYear(), alvo.getMonth() + 1, 0).getDate()
  alvo.setDate(Math.min(dia, ultimoDia))
  return alvo
}
function addMesesISO(iso: string, n: number): string {
  if (!iso) return ''
  const [y, m, d] = iso.split('-').map(Number)
  return isoDe(somaMeses(y, m - 1, d, n))
}
function hojeMaisMesesISO(n: number): string {
  const d = new Date()
  return isoDe(somaMeses(d.getFullYear(), d.getMonth(), d.getDate(), n))
}
// Série recorrente a partir de inicioISO, a cada `freq` meses.
function serieDatas(inicioISO: string, freq: number, ateMes: number, maxQtd = 0): string[] {
  const out: string[] = []
  if (!inicioISO || freq <= 0) return out
  if (maxQtd <= 0 && ateMes < 1) return out
  for (let k = 0; k < 600; k++) {
    const iso = addMesesISO(inicioISO, k * freq)
    const m = mesesDeHoje(iso)
    if (maxQtd > 0) {
      if (m >= 1) out.push(iso)
      if (out.length >= maxQtd) break
    } else {
      if (m > ateMes) break
      if (m >= 1) out.push(iso)
    }
  }
  return out
}

type VP = {
  proposta: number; piso: number; avista: number; excedente: number
  score: number; nota: number; pode_fechar: boolean; falta_para_piso: number
}
type Registro = { itbi: number; itbi_percentual: number; cartorio: number; total: number }
type Resultado = {
  sucesso: true
  vp_ativo: boolean
  empreendimento: string
  num_lote: string
  preco_convencional: number
  preco_final: number
  total: number
  avista: boolean
  desconto: number
  entrada: number
  entrada_atinge_bonus: boolean
  entrada_minima_bonus: number
  desconto_maximo: number
  prazo_meses: number
  parcela_mensal: number
  parcela_lote: number
  total_reforcos: number
  reforcos: { mes: number; valor: number; data_str?: string }[]
  vp: VP
  bonus_consultor: number
  modo_corretor?: boolean
  comissao_corretor?: number
  comissao_pct?: number
  comissao_desconto_max?: number | null
  registro: Registro
  config: {
    juro_interno_aa: number; entrada_minima_pct: number; prazo_maximo: number
    bonus_excedente_pct: number; gatilho_comissao_pct: number
  }
}

const brl = (n: number) =>
  n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

// Resumo curto dos reforços pro card: "4 reforços anuais de R$ 1.000" (ou "… · R$ X no total" se valores diferentes).
function resumoReforcos(reforcos: { mes: number; valor: number; data_str?: string }[]): string {
  const n = reforcos.length
  if (!n) return ''
  const vals = reforcos.map((x) => Number(x.valor))
  const mesmoValor = vals.every((v) => Math.abs(v - vals[0]) < 0.005)
  const meses = reforcos.map((x) => x.mes).sort((a, b) => a - b)
  const gap = meses.length > 1 ? meses[1] - meses[0] : 0
  const uniforme = gap > 0 && meses.every((m, i) => i === 0 || m - meses[i - 1] === gap)
  const freqTxt = uniforme ? (gap === 12 ? ' anuais' : gap === 6 ? ' semestrais' : gap === 3 ? ' trimestrais' : gap === 1 ? ' mensais' : ` a cada ${gap} meses`) : ''
  const plural = n > 1 ? 'reforços' : 'reforço'
  return mesmoValor
    ? `${n} ${plural}${freqTxt} de ${brl(vals[0])}`
    : `${n} ${plural} · ${brl(vals.reduce((s, v) => s + v, 0))} no total`
}

function paramsIniciais() {
  let p = new URLSearchParams(window.location.search)
  if (!p.get('empreendimento') && !p.get('lote')) {
    try {
      const salvo = sessionStorage.getItem('sim_prefill')
      if (salvo) { p = new URLSearchParams(salvo); sessionStorage.removeItem('sim_prefill') }
    } catch { /* sessionStorage indisponível */ }
  }
  const emp = p.get('empreendimento') ?? ''
  const empMatch = EMPREENDIMENTOS.find((e) => e.toLowerCase() === emp.toLowerCase())
  return { empreendimento: empMatch ?? '', lote: p.get('lote') ?? '' }
}

// Ícone de olho (abre/fecha os números internos do VP — proposta, piso, excedente).
function Olho({ aberto }: { aberto: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
      {!aberto && <line x1="3" y1="3" x2="21" y2="21" />}
    </svg>
  )
}

// Número que anima de 0 até o valor quando o card aparece.
function CountUp({ value, className }: { value: number; className?: string }) {
  const [v, setV] = useState(0)
  useEffect(() => {
    let raf = 0
    const dur = 900, t0 = performance.now()
    const step = (t: number) => {
      const p = Math.min(1, (t - t0) / dur)
      setV(value * (1 - Math.pow(1 - p, 3)))
      if (p < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [value])
  return <span className={className}>{brl(v)}</span>
}

// Dropdown próprio (tema navy), fecha ao clicar fora e navega com teclado.
type Opcao = { value: string; label: string }
function Dropdown({
  value, onChange, options, placeholder, className, ariaLabel,
}: {
  value: string
  onChange: (v: string) => void
  options: Opcao[]
  placeholder?: string
  className?: string
  ariaLabel?: string
}) {
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(-1)
  const ref = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const sel = options.find((o) => o.value === value)

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  useEffect(() => {
    if (open) setHi(Math.max(0, options.findIndex((o) => o.value === value)))
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const escolher = (i: number) => {
    const o = options[i]
    if (o) { onChange(o.value); setOpen(false) }
  }
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === 'Escape') { setOpen(false); return }
    if (!open && (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown')) {
      e.preventDefault(); setOpen(true); return
    }
    if (!open) return
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(options.length - 1, h + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(0, h - 1)) }
    else if (e.key === 'Enter') { e.preventDefault(); escolher(hi) }
  }

  return (
    <div ref={ref} className={`relative ${className ?? ''}`}>
      <button
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onKey}
        className="w-full flex items-center justify-between gap-2 bg-[#0b111b] border border-white/[0.08] rounded-lg px-2.5 py-1.5 text-sm text-left hover:border-white/20 focus:border-[#fe5009] focus:outline-none transition-colors"
      >
        <span className={`truncate ${sel ? 'text-white' : 'text-gray-500'}`}>{sel ? sel.label : (placeholder ?? 'Selecione…')}</span>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`}><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {open && (
        <div
          ref={listRef}
          role="listbox"
          className="absolute z-40 left-0 mt-1.5 w-full min-w-max max-h-64 overflow-auto rounded-xl border border-white/[0.1] bg-[#0f1520] shadow-2xl shadow-black/60 p-1 pop-in"
        >
          {options.map((o, i) => {
            const ativo = o.value === value
            return (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={ativo}
                onMouseEnter={() => setHi(i)}
                onClick={() => escolher(i)}
                className={`w-full text-left rounded-lg px-2.5 py-1.5 text-sm flex items-center justify-between gap-3 transition-colors ${
                  hi === i ? 'bg-white/[0.07]' : ''
                } ${ativo ? 'text-[#fe5009]' : 'text-gray-200'}`}
              >
                <span className="truncate">{o.label}</span>
                {ativo && (
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" className="shrink-0"><path d="m5 12 5 5L20 7" /></svg>
                )}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

// Card da simulação VP — termômetro, excedente, bônus.
function CardSimulacao({ r, onGerarContrato }: { r: Resultado; onGerarContrato: () => void }) {
  const [verReforcos, setVerReforcos] = useState(false)
  const [verVP, setVerVP] = useState(false)
  const [verTermo, setVerTermo] = useState(true)
  const [shown, setShown] = useState(false)
  useEffect(() => { const id = requestAnimationFrame(() => setShown(true)); return () => cancelAnimationFrame(id) }, [])
  const temReforcos = r.reforcos.length > 0
  const lbl = 'text-[10px] uppercase tracking-wider text-gray-500'
  const { vp } = r
  const modoCorretor = !!r.modo_corretor
  const cor = (!vp.pode_fechar || vp.score < 0.34) ? '#ff6158' : vp.score < 0.67 ? '#fe5009' : '#26e0a3'
  const qual = !vp.pode_fechar ? 'Bloqueada' : vp.score < 0.34 ? 'Fraca' : vp.score < 0.67 ? 'Média' : 'Forte'
  const resumoRef = resumoReforcos(r.reforcos)
  return (
    <div className={`bg-[#0f1520] border border-white/[0.08] rounded-2xl p-5 space-y-4 transition-all duration-500 ${shown ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-3'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-display text-white text-base">{r.empreendimento} · Lote {r.num_lote}</h2>
        {r.desconto > 0 && (
          <span className="text-[10px] uppercase tracking-wide text-[#004ebf] border border-[#004ebf]/40 rounded px-1.5 py-0.5">Desconto {brl(r.desconto)}</span>
        )}
        {/* Olhinho discreto: só o consultor sabe que abre os números internos — o cliente não desconfia. */}
        <button
          type="button"
          onClick={() => setVerVP((v) => !v)}
          aria-label="Detalhes"
          title="Detalhes"
          className="ml-auto text-gray-700 hover:text-gray-400 transition-colors"
        >
          <Olho aberto={verVP} />
        </button>
      </div>

      {/* Valor negociado = tudo que o cliente paga (lote negociado + ITBI + cartório). O registro entra incluso, financiado na parcela. */}
      <div className="px-4 py-3 rounded-xl bg-[#131b28]">
        <div className="flex items-center justify-between">
          <div>
            <p className={lbl}>Valor negociado</p>
            <span className="block mt-0.5 font-display text-2xl tracking-tight text-white tabular-nums">{brl(r.total)}</span>
          </div>
          {r.desconto > 0 && (
            <div className="text-right text-[11px] text-gray-500 leading-tight">
              <p>Tabela <span className="line-through">{brl(r.preco_convencional)}</span></p>
              <p className="text-[#26e0a3]">− {brl(r.desconto)} de desconto</p>
            </div>
          )}
        </div>
        <div className="mt-2 pt-2 border-t border-white/[0.06] text-[11px] text-gray-500">
          Lote {brl(r.preco_final)} + ITBI {brl(r.registro.itbi)} + cartório {brl(r.registro.cartorio)} · registro financiado na parcela
        </div>
      </div>

      {/* Termômetro — aberto por padrão; o consultor pode ocultar (olhinho) pra mostrar a tela pro cliente */}
      <div>
        <div className="flex items-end justify-between mb-2 min-h-[14px]">
          {verTermo && (
            <div className="font-display text-4xl leading-none tracking-tight tabular-nums" style={{ color: cor }}>
              {vp.nota.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
              <span className="text-sm text-gray-500 ml-1">/10</span>
            </div>
          )}
          <div className="flex items-center gap-2 ml-auto">
            {verTermo && <span className="text-xs uppercase tracking-wider font-medium" style={{ color: cor }}>{qual}</span>}
            <button type="button" onClick={() => setVerTermo((v) => !v)} aria-label="Avaliação" title="Avaliação" className="text-gray-700 hover:text-gray-400 transition-colors"><Olho aberto={verTermo} /></button>
          </div>
        </div>
        {verTermo && (
          <>
            <div className="relative h-3 rounded-full" style={{ background: 'linear-gradient(90deg,#ff6158,#e8a33a 48%,#26e0a3)' }}>
              <div className="absolute -top-1 w-1 h-5 rounded bg-white transition-all duration-500" style={{ left: `${(vp.score * 100).toFixed(1)}%`, transform: 'translateX(-50%)', boxShadow: '0 0 0 2px #0f1520' }} />
            </div>
            <div className="flex justify-between mt-1.5 text-[10px] text-gray-500"><span>Mínimo</span><span>Preço cheio</span></div>
            <div className="mt-3 flex items-center justify-between bg-[#131b28] rounded-xl px-3 py-2.5">
              <p className={lbl}>{modoCorretor ? 'Comissão do corretor' : 'Bônus do consultor'}</p>
              <div className="text-right">
                <CountUp value={modoCorretor ? (r.comissao_corretor ?? 0) : r.bonus_consultor} className="block font-display text-xl tracking-tight text-[#26e0a3]" />
                {modoCorretor
                  ? (r.comissao_pct ?? 0) > 0 && <p className="text-[10px] text-gray-500">{Number(r.comissao_pct).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}% da tabela do corretor</p>
                  : vp.pode_fechar && !r.entrada_atinge_bonus && <p className="text-[10px] text-[#e8a33a]">abaixo de 10% → sem bônus</p>}
              </div>
            </div>
          </>
        )}
      </div>

      {/* Parcela + entrada/reforços — o que o cliente paga. Sempre visível. */}
      <div className="grid grid-cols-2 gap-2.5">
        <div className="bg-[#131b28] rounded-xl p-3">
          <p className={lbl}>Parcela do cliente</p>
          <CountUp value={r.parcela_mensal} className="block mt-1 font-display text-2xl tracking-tight text-[#fe5009]" />
          <p className="text-[10px] text-gray-500 mt-0.5">em {r.prazo_meses}x · lote + registro</p>
        </div>
        <div className="bg-[#131b28] rounded-xl p-3">
          <p className={lbl}>Entrada + reforços</p>
          <CountUp value={r.entrada} className="block mt-1 font-display text-2xl tracking-tight text-white" />
          <p className="text-[10px] text-gray-500 mt-0.5">de entrada{resumoRef ? ` · ${resumoRef}` : ' · sem reforços'}</p>
        </div>
      </div>

      {/* Números internos do VP (proposta, piso, excedente) — só aparecem quando o consultor toca no olhinho do topo. */}
      {verVP && (
        <div className="grid grid-cols-3 gap-2.5 text-center">
          <div className="bg-[#131b28] rounded-xl p-3"><p className={lbl}>Proposta</p><span className="block mt-1 text-sm font-semibold text-gray-100 tabular-nums">{brl(vp.proposta)}</span></div>
          <div className="bg-[#131b28] rounded-xl p-3"><p className={lbl}>Piso</p><span className="block mt-1 text-sm font-semibold text-gray-100 tabular-nums">{brl(vp.piso)}</span></div>
          <div className="bg-[#131b28] rounded-xl p-3"><p className={lbl}>Excedente</p><span className="block mt-1 text-sm font-semibold text-gray-100 tabular-nums">{brl(vp.excedente)}</span></div>
        </div>
      )}

      {temReforcos && (
        <div className="bg-[#131b28] rounded-xl">
          <button onClick={() => setVerReforcos((v) => !v)} aria-expanded={verReforcos} className="w-full flex items-center justify-between p-3 text-left">
            <span className={lbl}>Reforços</span>
            <span className="text-gray-100 flex items-center gap-1.5 text-sm">
              {r.reforcos.length}× · {brl(r.total_reforcos)}
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`text-gray-500 transition-transform ${verReforcos ? 'rotate-180' : ''}`}><path d="m6 9 6 6 6-6" /></svg>
            </span>
          </button>
          <div className={`overflow-hidden transition-all duration-300 ${verReforcos ? 'max-h-60' : 'max-h-0'}`}>
            <ul className="grid grid-cols-2 gap-x-4 gap-y-0.5 text-[11px] px-3 pb-3 max-h-44 overflow-y-auto">
              {r.reforcos.map((x, i) => (
                <li key={i} className="flex items-center justify-between gap-2 tabular-nums whitespace-nowrap">
                  <span className="text-gray-500">{x.data_str || `Mês ${x.mes}`}</span>
                  <span className="text-gray-300">{brl(Number(x.valor))}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <div className="border-t border-white/[0.08] pt-3 space-y-2">
        <div className="flex items-center justify-end gap-3">
          {!vp.pode_fechar && <span className="text-[11px] text-red-400 mr-auto">A condição não fecha — ajuste para gerar o contrato.</span>}
          <button
            onClick={onGerarContrato}
            disabled={!vp.pode_fechar}
            title={vp.pode_fechar ? '' : 'Simulação não fecha — ajuste as condições'}
            className={`text-sm font-medium whitespace-nowrap transition-colors ${vp.pode_fechar ? 'text-[#fe5009] hover:text-orange-400' : 'text-gray-600 cursor-not-allowed'}`}
          >Gerar contrato →</button>
        </div>
        <p className="text-[10px] text-gray-600">{modoCorretor ? 'Comissão' : 'Bônus'} e valores são calculados só sobre o lote; ITBI e cartório ficam fora. Simulação sem valor contratual.</p>
      </div>
    </div>
  )
}

export default function SimuladorVP() {
  const { perfil } = useAuth()
  const inicial = useMemo(paramsIniciais, [])

  const [empreendimento, setEmpreendimento] = useState(inicial.empreendimento)
  const [numLote, setNumLote] = useState(inicial.lote)
  const [tipoVenda, setTipoVenda] = useState<'aprazo' | 'avista'>('aprazo')
  const [entrada, setEntrada] = useState('')
  const [prazo, setPrazo] = useState('')
  const [desconto, setDesconto] = useState('')
  const [reforcos, setReforcos] = useState<Reforco[]>([])
  const [reforcosManual, setReforcosManual] = useState(false)
  const [gValor, setGValor] = useState('')
  const [gFreq, setGFreq] = useState('12')
  const [gFreqN, setGFreqN] = useState('')
  const [gData, setGData] = useState('')
  const [gModo, setGModo] = useState<'fim' | 'qtd'>('fim')
  const [gQtd, setGQtd] = useState('')
  const [reforcosAberto, setReforcosAberto] = useState(false)
  const [carregando, setCarregando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const [resultados, setResultados] = useState<Resultado[]>([])
  const [contratoSim, setContratoSim] = useState<Resultado | null>(null)
  const [maxDescPct, setMaxDescPct] = useState<number | null>(null)
  const [provandoDesc, setProvandoDesc] = useState(false)
  // Modo CORRETOR EXTERNO: consultor simula/gera p/ corretor. Sem bônus; comissão pela tabela; desconto travado pela tabela.
  const [modoCorretor, setModoCorretor] = useState(false)

  // Empreendimentos liberados pro usuário (vazio no perfil = todos).
  const empPermitidos = useMemo(() => {
    const p = perfil?.empreendimentos ?? []
    return p.length ? EMPREENDIMENTOS.filter((e) => p.includes(e)) : EMPREENDIMENTOS
  }, [perfil])
  const empUnico = empPermitidos.length === 1 ? empPermitidos[0] : null
  useEffect(() => {
    if (empUnico && empreendimento !== empUnico) setEmpreendimento(empUnico)
  }, [empUnico]) // eslint-disable-line react-hooks/exhaustive-deps

  // Reforços: a lista editável é a fonte única (resumo + payload). Teto = VP_PRAZO_MAX (até 6 meses após o fim).
  const prazoN = Number(prazo) || 0
  const LIMITE = VP_PRAZO_MAX
  const teto = prazoN ? Math.min(prazoN + 6, LIMITE) : LIMITE
  const fimContrato = Math.min(prazoN, teto)
  const gFreqMeses = gFreq === 'custom' ? (Number(gFreqN) || 0) : Number(gFreq)
  const listaReforcos = useMemo(() => {
    const mapa = new Map<number, { mes: number; valor: number; data_str: string }>()
    for (const x of reforcos) {
      const mes = mesesDeHoje(x.data)
      if (!x.data || !(x.valor > 0) || mes < 1 || mes > teto) continue
      const prev = mapa.get(mes)
      mapa.set(mes, { mes, valor: (prev?.valor || 0) + x.valor, data_str: prev?.data_str || isoParaBR(x.data) })
    }
    return [...mapa.values()].sort((a, b) => a.mes - b.mes)
  }, [reforcos, teto])
  const qtd = listaReforcos.length
  const totalReforcos = listaReforcos.reduce((s, x) => s + x.valor, 0)
  const excluidas = reforcos.filter((x) => !!x.data && !(mesesDeHoje(x.data) >= 1 && mesesDeHoje(x.data) <= teto && x.valor > 0)).length

  // Auto-geração: enquanto não editar à mão, a lista segue o gerador + prazo.
  useEffect(() => {
    if (reforcosManual) return
    const valor = parseBRL(gValor)
    const nQtd = gModo === 'qtd' ? (Number(gQtd) || 0) : 0
    const ok = valor > 0 && gFreqMeses > 0 && (gModo === 'qtd' ? nQtd > 0 : fimContrato >= 1)
    if (!ok) { setReforcos([]); return }
    const inicio = gData || hojeMaisMesesISO(gFreqMeses)
    const itens = serieDatas(inicio, gFreqMeses, fimContrato, nQtd).map((data, i) => ({ id: `auto-${i}`, data, valor }))
    setReforcos(itens)
  }, [gValor, gFreqMeses, gData, fimContrato, reforcosManual, gModo, gQtd])

  // Degraus de desconto liberados pelo PISO: prova o motor (desconto 0) e lê o desconto máximo
  // que ainda fecha, convertido em %. Reativo ao prazo/entrada/reforços — não oferece desconto inviável.
  useEffect(() => {
    if (tipoVenda !== 'aprazo') { setMaxDescPct(null); return }
    const ent = Number(entrada) || 0
    const pr = Number(prazo) || 0
    if (!empreendimento || !numLote.trim() || ent < 500 || pr < 1) { setMaxDescPct(null); return }
    let cancel = false
    setProvandoDesc(true)
    const timer = setTimeout(async () => {
      try {
        const { data, error } = await supabase.functions.invoke('simular-vp', {
          body: { empreendimento, num_lote: numLote.trim(), entrada: ent, prazo_meses: pr, desconto_pct: 0, reforcos: listaReforcos.map(({ mes, valor }) => ({ mes, valor })), ...(modoCorretor ? { corretor: true } : {}) },
        })
        if (cancel) return
        if (error || data?.erro || !(Number(data?.preco_convencional) > 0)) { setMaxDescPct(null); return }
        // Corretor: o teto do desconto é a TABELA (comissao_desconto_max). Consultor: é o piso do VP.
        const pct = modoCorretor
          ? Number(data.comissao_desconto_max)
          : (Number(data.desconto_maximo) / Number(data.preco_convencional)) * 100
        setMaxDescPct(Number.isFinite(pct) ? Math.max(0, pct) : 0)
      } catch { if (!cancel) setMaxDescPct(null) } finally { if (!cancel) setProvandoDesc(false) }
    }, 450)
    return () => { cancel = true; clearTimeout(timer) }
  }, [empreendimento, numLote, entrada, prazo, listaReforcos, tipoVenda, modoCorretor])

  // Desconto é MANUAL (%). Passou do máximo (piso do VP, ou a tabela no modo corretor)? Avisa e não deixa simular.
  const descInvalido = maxDescPct != null && !provandoDesc && (Number(desconto) || 0) > maxDescPct + 0.05

  function editReforco(id: string, patch: Partial<Reforco>) {
    setReforcosManual(true)
    setReforcos((rs) => rs.map((x) => (x.id === id ? { ...x, ...patch } : x)))
  }
  function addReforco() {
    setReforcosManual(true)
    const ultima = reforcos.length ? reforcos[reforcos.length - 1].data : ''
    const prox = ultima ? addMesesISO(ultima, gFreqMeses > 0 ? gFreqMeses : 1) : (gData || hojeMaisMesesISO(1))
    setReforcos((rs) => [...rs, { id: crypto.randomUUID(), data: prox, valor: parseBRL(gValor) || 0 }])
  }
  function delReforco(id: string) {
    setReforcosManual(true)
    setReforcos((rs) => rs.filter((x) => x.id !== id))
  }
  function regerar() { setReforcosManual(false) }

  async function simular() {
    setErro(null)
    if (!empreendimento) return setErro('Selecione o empreendimento.')
    if (!numLote.trim()) return setErro('Informe o número do lote.')
    if (tipoVenda === 'avista') return // à vista não chama o motor na v1
    if ((Number(entrada) || 0) < 500) return setErro('Entrada mínima é R$ 500,00.')
    if (descInvalido) return setErro('Esse desconto não fecha a negociação — reduza o percentual.')

    const body: Record<string, unknown> = {
      empreendimento,
      num_lote: numLote.trim(),
      entrada: Number(entrada) || 0,
      prazo_meses: Number(prazo) || 0,
      desconto_pct: Number(desconto) || 0,
      reforcos: listaReforcos.map(({ mes, valor }) => ({ mes, valor })),
      ...(modoCorretor ? { corretor: true } : {}),
    }

    setCarregando(true)
    try {
      const { data, error } = await supabase.functions.invoke('simular-vp', { body })
      if (error) {
        let msg = error.message
        try {
          const ctx = (error as { context?: Response }).context
          if (ctx && typeof ctx.json === 'function') {
            const corpo = await ctx.json()
            msg = corpo?.mensagem || corpo?.erro || msg
          }
        } catch { /* mantém msg padrão */ }
        setErro(msg)
        return
      }
      if (data?.erro) { setErro(data.mensagem || data.erro); return }
      setResultados((prev) => [data as Resultado, ...prev])
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'Falha ao simular.')
    } finally {
      setCarregando(false)
    }
  }

  const campo =
    'w-full bg-[#0b111b] border border-white/[0.08] rounded-lg px-2.5 py-1.5 text-white text-sm placeholder:text-gray-600 focus:border-[#fe5009] focus:outline-none transition-colors'
  const label = 'block text-[11px] font-medium text-gray-400 mb-1'

  return (
    <>
      <div className="max-w-6xl mx-auto lg:grid lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)] lg:gap-4 lg:items-start space-y-4 lg:space-y-0">

        {/* ================= COLUNA ESQUERDA — formulário ================= */}
        <div className="space-y-3 lg:sticky lg:top-4 lg:self-start">
          <div className="bg-[#0f1520] border border-white/[0.08] rounded-2xl p-4 space-y-3 shadow-xl shadow-black/20">
            <div className="flex items-center gap-2 pb-0.5">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fe5009" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="4" y="2" width="16" height="20" rx="2" /><line x1="8" y1="7" x2="16" y2="7" /><line x1="8" y1="11" x2="16" y2="11" /><line x1="8" y1="15" x2="13" y2="15" /></svg>
              <h2 className="font-display text-white text-sm">Nova simulação</h2>
              <span className="text-[9px] uppercase tracking-wider text-[#fe5009] border border-[#fe5009]/50 rounded px-1.5 py-0.5">VP</span>
            </div>

            {/* Tipo de venda */}
            <div className="flex gap-1 bg-[#0b111b] border border-white/[0.07] rounded-lg p-0.5">
              <button type="button" onClick={() => setTipoVenda('aprazo')} className={`flex-1 text-xs px-2 py-2 rounded-md transition-colors ${tipoVenda === 'aprazo' ? 'bg-[#fe5009] text-white' : 'text-gray-400 hover:text-white'}`}>À prazo</button>
              <button type="button" onClick={() => setTipoVenda('avista')} className={`flex-1 text-xs px-2 py-2 rounded-md transition-colors ${tipoVenda === 'avista' ? 'bg-[#fe5009] text-white' : 'text-gray-400 hover:text-white'}`}>À vista</button>
            </div>

            {/* Para quem é a venda — consultor (com bônus) ou corretor externo (comissão da tabela, sem bônus) */}
            <div className="flex gap-1 bg-[#0b111b] border border-white/[0.07] rounded-lg p-0.5">
              <button type="button" onClick={() => setModoCorretor(false)} className={`flex-1 text-xs px-2 py-2 rounded-md transition-colors ${!modoCorretor ? 'bg-[#004ebf] text-white' : 'text-gray-400 hover:text-white'}`}>Venda do consultor</button>
              <button type="button" onClick={() => setModoCorretor(true)} className={`flex-1 text-xs px-2 py-2 rounded-md transition-colors ${modoCorretor ? 'bg-[#004ebf] text-white' : 'text-gray-400 hover:text-white'}`}>Corretor externo</button>
            </div>
            {modoCorretor && (
              <p className="text-[10px] text-gray-500 -mt-1.5 px-0.5">Sem bônus — comissão pela tabela do corretor (quanto menor o prazo e o desconto, maior a comissão).</p>
            )}

            {/* Campos principais */}
            <div>
              <label className={label}>Empreendimento</label>
              {empUnico ? (
                <div className="w-full flex items-center gap-2 bg-[#0b111b] border border-white/[0.08] rounded-lg px-2.5 py-1.5 text-sm text-white">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#fe5009" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" /><circle cx="12" cy="10" r="3" /></svg>
                  {empUnico}
                </div>
              ) : (
                <Dropdown
                  ariaLabel="Empreendimento"
                  value={empreendimento}
                  onChange={setEmpreendimento}
                  placeholder="Selecione…"
                  options={empPermitidos.map((e) => ({ value: e, label: e }))}
                />
              )}
            </div>
            {tipoVenda === 'aprazo' ? (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={label}>Lote</label>
                    <input className={campo} value={numLote} onChange={(e) => setNumLote(e.target.value)} placeholder="nº" />
                  </div>
                  <div>
                    <label className={label}>Prazo</label>
                    <input className={campo} type="number" value={prazo} onChange={(e) => setPrazo(e.target.value)} placeholder="parcelas" />
                  </div>
                </div>
                <div>
                  <label className={label}>Entrada Young <span className="text-gray-600 font-normal">(empresa)</span></label>
                  <input className={campo} type="number" min={500} value={entrada} onChange={(e) => setEntrada(e.target.value)} placeholder="R$ (mín. 500)" />
                  <p className="text-[10px] text-gray-600 mt-1">{modoCorretor ? 'Mín. R$ 500.' : 'Mín. R$ 500. Abaixo de 10% do preço fecha, mas não gera bônus.'}</p>
                </div>
              </>
            ) : (
              <div>
                <label className={label}>Lote</label>
                <input className={campo} value={numLote} onChange={(e) => setNumLote(e.target.value)} placeholder="nº" />
                <p className="text-[11px] text-gray-500 mt-1">Pagamento único — sem entrada, parcelas ou reforços.</p>
              </div>
            )}

            {/* Condições — desconto (autonomia do VP) */}
            {tipoVenda === 'aprazo' && (
              <>
                <div className="flex items-center gap-2 pt-1">
                  <span className="h-px flex-1 bg-white/[0.08]" />
                  <span className="text-[10px] uppercase tracking-wider text-gray-500">Condições</span>
                  <span className="h-px flex-1 bg-white/[0.08]" />
                </div>
                <div>
                  <label className={label}>Desconto no preço <span className="text-gray-600 font-normal">(%)</span></label>
                  <input
                    className={`${campo} ${descInvalido ? '!border-red-500/70 focus:!border-red-500' : ''}`}
                    type="number"
                    min={0}
                    value={desconto}
                    onChange={(e) => setDesconto(e.target.value)}
                    placeholder="0%"
                  />
                  <p className={`text-[10px] mt-1 ${descInvalido ? 'text-red-400' : 'text-gray-600'}`}>
                    {maxDescPct == null
                      ? 'Defina entrada e prazo para validar o desconto.'
                      : provandoDesc
                        ? 'Conferindo o desconto possível…'
                        : descInvalido
                          ? (modoCorretor
                              ? `A tabela do corretor não permite esse desconto — máximo ${maxDescPct.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%.`
                              : `Esse desconto não fecha essa negociação — máximo ${maxDescPct.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%.`)
                          : maxDescPct < 0.5
                            ? (modoCorretor ? 'Sem desconto permitido nessa condição pela tabela do corretor.' : 'Sem margem de desconto nessa condição.')
                            : (modoCorretor
                                ? `O corretor pode descontar até ${maxDescPct.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}% nessa condição.`
                                : `Dá pra descontar até ${maxDescPct.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}% nessa condição.`)}
                  </p>
                </div>
              </>
            )}

            {/* Reforços (só à prazo) */}
            {tipoVenda === 'aprazo' && (
            <div className="bg-[#0b111b] border border-white/[0.07] rounded-xl">
              <button type="button" onClick={() => setReforcosAberto((v) => !v)} aria-expanded={reforcosAberto} className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left">
                <span className="text-sm text-gray-200">Reforços</span>
                <span className="flex items-center gap-1.5 text-xs">
                  {qtd > 0 ? <span className="text-[#fe5009]">{qtd} · {brl(totalReforcos)}</span> : <span className="text-gray-600">opcional</span>}
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={`text-gray-500 transition-transform ${reforcosAberto ? 'rotate-180' : ''}`}><path d="m6 9 6 6 6-6" /></svg>
                </span>
              </button>
              {reforcosAberto && (
                <div className="px-3 pb-3 pt-3 border-t border-white/[0.06] space-y-3">
                  {prazoN < 1 ? (
                    <p className="text-xs text-gray-500">Defina o <span className="text-gray-300">prazo</span> para gerar os reforços.</p>
                  ) : (
                    <>
                      <div className="grid grid-cols-2 gap-2.5">
                        <div>
                          <label className={label}>Valor de cada</label>
                          <input className={campo} type="text" inputMode="numeric" value={gValor} onChange={(e) => setGValor(e.target.value)} placeholder="ex: 5.000" />
                        </div>
                        <div>
                          <label className={label}>Frequência</label>
                          <Dropdown
                            ariaLabel="Frequência dos reforços"
                            value={gFreq}
                            onChange={setGFreq}
                            options={[
                              { value: '12', label: 'Anual' },
                              { value: '6', label: 'Semestral' },
                              { value: '3', label: 'Trimestral' },
                              { value: '1', label: 'Mensal' },
                              { value: 'custom', label: 'A cada N meses…' },
                            ]}
                          />
                        </div>
                      </div>
                      {gFreq === 'custom' && (
                        <div>
                          <label className={label}>A cada quantos meses</label>
                          <input className={campo} type="number" value={gFreqN} onChange={(e) => setGFreqN(e.target.value)} placeholder="ex: 4" />
                        </div>
                      )}
                      <div>
                        <label className={label}>Gerar</label>
                        <div className="flex gap-1 bg-[#0b111b] border border-white/[0.07] rounded-lg p-0.5">
                          <button type="button" onClick={() => setGModo('fim')} className={`flex-1 text-xs px-2 py-1.5 rounded-md transition-colors ${gModo === 'fim' ? 'bg-[#fe5009] text-white' : 'text-gray-400 hover:text-white'}`}>Até o fim do contrato</button>
                          <button type="button" onClick={() => setGModo('qtd')} className={`flex-1 text-xs px-2 py-1.5 rounded-md transition-colors ${gModo === 'qtd' ? 'bg-[#fe5009] text-white' : 'text-gray-400 hover:text-white'}`}>Quantidade</button>
                        </div>
                      </div>
                      {gModo === 'qtd' && (
                        <div>
                          <label className={label}>Quantos reforços</label>
                          <input className={campo} type="number" min="1" value={gQtd} onChange={(e) => setGQtd(e.target.value)} placeholder="ex: 5" />
                        </div>
                      )}
                      <div>
                        <label className={label}>1ª data <span className="text-gray-600">(opcional)</span></label>
                        <input className={campo} type="date" value={gData} onChange={(e) => setGData(e.target.value)} />
                      </div>
                      {reforcosManual && parseBRL(gValor) > 0 && gFreqMeses > 0 && (
                        <button type="button" onClick={regerar} className="text-xs text-gray-400 hover:text-[#fe5009] underline underline-offset-2 whitespace-nowrap" title="Descarta as edições e regenera a série pelo gerador acima">↺ Regerar</button>
                      )}

                      <p className="text-[11px] text-gray-600">
                        {gModo === 'qtd' ? (
                          <>Gera <span className="text-gray-400">{Number(gQtd) || 0} reforço(s)</span> a partir da 1ª data, na frequência escolhida. Edite as datas e os valores como quiser — cada um pode ir até 6 meses depois do fim (mês {teto}).</>
                        ) : (
                          <>Preenchido automaticamente até a <span className="text-gray-400">última parcela (mês {prazoN})</span>. Edite as datas e os valores como quiser — dá pra marcar até 6 meses depois do fim (mês {teto}).</>
                        )}
                      </p>

                      {reforcos.length > 0 ? (
                        <div className="rounded-lg border border-[#262626] overflow-hidden">
                          <div className="grid grid-cols-[1fr_1fr_auto] gap-px bg-[#262626] text-[10px] text-gray-500 uppercase tracking-wide">
                            <span className="bg-[#0d0d0d] px-2.5 py-1.5">Data</span>
                            <span className="bg-[#0d0d0d] px-2.5 py-1.5">Valor</span>
                            <span className="bg-[#0d0d0d] px-2 py-1.5 w-8" />
                          </div>
                          <div className="divide-y divide-[#1f1f1f] max-h-[22rem] overflow-y-auto">
                            {reforcos.map((x) => {
                              const m = mesesDeHoje(x.data)
                              const dataFora = !!x.data && (m < 1 || m > teto)
                              const valorFalta = !!x.data && !(x.valor > 0)
                              return (
                                <div key={x.id} className="grid grid-cols-[1fr_1fr_auto] items-center gap-1.5 px-1.5 py-1.5">
                                  <input className={campo + ' px-2' + (dataFora ? ' border-red-500/60' : '')} type="date" value={x.data} onChange={(e) => editReforco(x.id, { data: e.target.value })} title={dataFora ? `Fora do intervalo permitido (mês 1 a ${teto}).` : ''} />
                                  <input className={campo + ' px-2' + (valorFalta ? ' border-red-500/60' : '')} type="number" value={x.valor || ''} onChange={(e) => editReforco(x.id, { valor: Number(e.target.value) || 0 })} placeholder="R$" title={valorFalta ? 'Informe um valor para este reforço entrar no cálculo.' : ''} />
                                  <button type="button" aria-label="Remover reforço" onClick={() => delReforco(x.id)} className="text-gray-600 hover:text-red-400 w-8">✕</button>
                                </div>
                              )
                            })}
                          </div>
                          <div className="px-3 py-2 bg-[#0d0d0d] border-t border-[#262626] space-y-1">
                            <div className="flex items-center justify-between">
                              <button type="button" onClick={addReforco} className="text-xs text-[#fe5009] hover:text-orange-400 font-medium">+ adicionar reforço</button>
                              <span className="text-xs text-gray-400">{qtd} {qtd === 1 ? 'reforço' : 'reforços'} · {brl(totalReforcos)}</span>
                            </div>
                            {excluidas > 0 && (
                              <p className="text-[11px] text-yellow-500/80">{excluidas} {excluidas === 1 ? 'linha não entra' : 'linhas não entram'} no cálculo (data fora do prazo ou valor vazio).</p>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center gap-3">
                          <p className="text-xs text-gray-600">Informe o valor, a frequência{gModo === 'qtd' ? ' e a quantidade' : ''} acima para gerar os reforços.</p>
                          <button type="button" onClick={addReforco} className="text-xs text-[#fe5009] hover:text-orange-400 font-medium whitespace-nowrap">+ manual</button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
            )}

            {/* Simular */}
            <button
              onClick={() => simular()}
              disabled={carregando || tipoVenda === 'avista' || descInvalido}
              className="btn-shine w-full inline-flex items-center justify-center gap-2 bg-gradient-to-b from-[#ff6a25] to-[#fe5009] hover:from-[#ff7a3a] hover:to-[#ff5a15] text-white font-semibold px-6 py-2.5 rounded-xl shadow-lg shadow-[#fe5009]/25 hover:shadow-[#fe5009]/40 hover:-translate-y-0.5 active:translate-y-0 active:scale-[0.98] disabled:opacity-60 disabled:translate-y-0 disabled:cursor-not-allowed transition-all duration-200"
            >
              {carregando ? (
                <>
                  <svg className="animate-spin-slow" width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.35" strokeWidth="3" />
                    <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                  </svg>
                  Simulando…
                </>
              ) : (
                <>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2 3 14h7l-1 8 10-12h-7z" /></svg>
                  Simular
                </>
              )}
            </button>
          </div>

          {erro && (
            <div className="pop-in text-sm text-red-400 bg-red-500/10 border border-red-500/30 rounded-xl px-3 py-2">{erro}</div>
          )}
        </div>

        {/* ================= COLUNA DIREITA — proposta ================= */}
        <div className="space-y-4">
          {tipoVenda === 'avista' ? (
            <div className="pop-in bg-[#0f1520] border border-[#26e0a3]/30 rounded-2xl p-6 space-y-2">
              <p className="font-display text-white text-base">À vista</p>
              <p className="text-sm text-gray-300">Pagamento integral — o VP é o preço cheio (melhor caso). O cálculo completo do à vista no VP entra em breve.</p>
            </div>
          ) : resultados.length === 0 ? (
            <div className="pop-in bg-[#0f1520] border border-dashed border-white/[0.12] rounded-2xl p-8 text-center text-gray-500 text-sm min-h-[10rem] flex items-center justify-center">
              <span>Preencha os dados e clique em <span className="text-gray-300 mx-1">Simular</span> para ver a proposta.</span>
            </div>
          ) : (
            <div className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(300px,1fr))] items-start">
              {resultados.map((r, i) => (
                <CardSimulacao key={resultados.length - i} r={r} onGerarContrato={() => setContratoSim(r)} />
              ))}
            </div>
          )}
        </div>
      </div>

      {contratoSim && (
        <Contrato
          sim={{
            empreendimento: contratoSim.empreendimento,
            num_lote: contratoSim.num_lote,
            avista: contratoSim.avista,
            bonus: contratoSim.modo_corretor ? 0 : contratoSim.bonus_consultor,
            comissao: contratoSim.modo_corretor ? (contratoSim.comissao_corretor ?? 0) : 0,
            resumo: {
              valor_lote_av: contratoSim.preco_final,   // valor NEGOCIADO (preço − desconto), não o de tabela
              entrada: contratoSim.entrada,
              parcela_mensal: contratoSim.parcela_mensal,
              prazo_meses: contratoSim.prazo_meses,
              itbi: contratoSim.registro.itbi,
              cartorio: contratoSim.registro.cartorio,
              total_parcelas: Math.round((contratoSim.preco_final - contratoSim.entrada - contratoSim.total_reforcos + contratoSim.registro.total) * 100) / 100,
              total_pago: contratoSim.total,
            },
            reforcos: contratoSim.reforcos.map((x) => ({ mes: x.mes, valor: String(x.valor), data_str: x.data_str ?? '' })),
          }}
          onClose={() => setContratoSim(null)}
        />
      )}
    </>
  )
}
