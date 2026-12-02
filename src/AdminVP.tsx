import { useEffect, useMemo, useState } from 'react'
import { supabase } from './lib/supabase'

// Painel do admin do VP: parâmetros por empreendimento + tabela de comissão do corretor externo.
// As tabelas são trancadas pro front; tudo passa pela edge function vp-admin (só papel admin, com trilha).

type CampoNum = 'juro_interno_aa' | 'entrada_minima_pct' | 'bonus_excedente_pct' | 'gatilho_comissao_pct' | 'prazo_maximo'
type Cfg = Record<CampoNum, number> & {
  empreendimento: string
  vp_ativo: boolean
  atualizado_em: string | null
  atualizado_por: string | null
}
type Celula = { prazo_ate: number; desconto_pct: number; comissao_pct: number }
type Log = {
  alterado_em: string
  alterado_por: string
  alvo: string
  chave: string
  antes: Record<string, unknown> | null
  depois: Record<string, unknown> | null
}
type Dados = {
  config: Cfg[]
  comissao: Celula[]
  grade: { prazos: number[]; descontos: number[] }
  precos: Record<string, number>
  historico: Log[]
}
type Aviso = { t: 'ok' | 'erro'; s: string }

const CAMPOS: { k: CampoNum; nome: string; un: string; dica: string }[] = [
  { k: 'juro_interno_aa', nome: 'Juro interno', un: '% ao ano', dica: 'Taxa que traz as parcelas a valor presente. Quanto maior, menos vale uma parcela distante.' },
  { k: 'entrada_minima_pct', nome: 'Entrada de referência', un: '%', dica: 'Entrada usada no cálculo do piso e mínimo de entrada para o consultor ter bônus.' },
  { k: 'bonus_excedente_pct', nome: 'Bônus do consultor', un: '% do excedente', dica: 'Parte do que a venda passa do piso que vira bônus do consultor.' },
  { k: 'gatilho_comissao_pct', nome: 'Gatilho da comissão', un: '%', dica: 'Quanto do contrato o cliente precisa ter pago para liberar a comissão interna.' },
  { k: 'prazo_maximo', nome: 'Prazo máximo', un: 'parcelas', dica: 'Maior prazo aceito. Também entra no cálculo do piso.' },
]

const campo =
  'w-full bg-[#0b111b] border border-white/[0.08] rounded-lg px-2.5 py-1.5 text-white text-sm placeholder:text-gray-600 focus:border-[#fe5009] focus:outline-none transition-colors'
const lbl = 'block text-[11px] font-medium text-gray-400 mb-1'
const titulo = 'text-[11px] uppercase tracking-wider text-gray-500'

const txt = (n: number) => String(n).replace('.', ',')
const paraNum = (s: string) => {
  const t = String(s).trim().replace(',', '.')
  return t === '' ? NaN : Number(t)
}
const fmtData = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''
const mensagemDe = (e: unknown, padrao: string) => (e instanceof Error ? e.message : padrao)
const rotuloPrazo = (p: number) => (p === 0 ? 'À vista' : `Até ${p}x`)

function normalizarCfg(c: Cfg): Cfg {
  return {
    ...c,
    juro_interno_aa: Number(c.juro_interno_aa),
    entrada_minima_pct: Number(c.entrada_minima_pct),
    bonus_excedente_pct: Number(c.bonus_excedente_pct),
    gatilho_comissao_pct: Number(c.gatilho_comissao_pct),
    prazo_maximo: Number(c.prazo_maximo),
    vp_ativo: !!c.vp_ativo,
  }
}

async function chamar<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('vp-admin', { body })
  if (error) {
    let msg = error.message
    try {
      const ctx = (error as { context?: Response }).context
      if (ctx && typeof ctx.json === 'function') {
        const corpo = await ctx.json()
        msg = corpo?.mensagem || corpo?.erro || msg
      }
    } catch { /* mantém a mensagem padrão */ }
    throw new Error(msg)
  }
  if (data?.erro) throw new Error(data.mensagem || data.erro)
  return data as T
}

function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)} className="flex items-center gap-2 text-sm text-gray-300">
      <span className={`relative w-9 h-5 rounded-full shrink-0 transition-colors ${on ? 'bg-[#fe5009]' : 'bg-[#2a3342]'}`}>
        <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
      </span>
      {label}
    </button>
  )
}

function CardConfig({ c, nPrecos, onSalvo }: { c: Cfg; nPrecos: number; onSalvo: (linha: Cfg) => void }) {
  const [v, setV] = useState<Record<CampoNum, string>>(
    () => Object.fromEntries(CAMPOS.map((f) => [f.k, txt(c[f.k])])) as Record<CampoNum, string>,
  )
  const [ativo, setAtivo] = useState(c.vp_ativo)
  const [salvando, setSalvando] = useState(false)
  const [msg, setMsg] = useState<Aviso | null>(null)
  const mudou = (k: CampoNum) => paraNum(v[k]) !== c[k]
  const dirty = ativo !== c.vp_ativo || CAMPOS.some((f) => mudou(f.k))

  async function salvar() {
    setSalvando(true)
    setMsg(null)
    try {
      const body: Record<string, unknown> = { acao: 'salvar_config', empreendimento: c.empreendimento, vp_ativo: ativo }
      for (const f of CAMPOS) body[f.k] = v[f.k]
      const r = await chamar<{ linha: Cfg; trilha_ok?: boolean }>(body)
      onSalvo(normalizarCfg(r.linha))
      setMsg({ t: 'ok', s: r.trilha_ok === false ? 'Salvo, mas o registro no histórico falhou.' : 'Salvo.' })
    } catch (e) {
      setMsg({ t: 'erro', s: mensagemDe(e, 'Falha ao salvar.') })
    } finally {
      setSalvando(false)
    }
  }

  return (
    <div className="bg-[#0f1520] border border-white/[0.08] rounded-2xl p-4 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-display text-white text-sm">{c.empreendimento}</h3>
        <span className={`shrink-0 text-[10px] uppercase tracking-wide border rounded px-1.5 py-0.5 ${nPrecos > 0 ? 'text-[#26e0a3] border-[#26e0a3]/40 bg-[#26e0a3]/10' : 'text-yellow-300 border-yellow-500/40 bg-yellow-500/10'}`}>
          {nPrecos > 0 ? `${nPrecos} ${nPrecos === 1 ? 'preço' : 'preços'}` : 'sem preços'}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3">
        {CAMPOS.map((f) => (
          <div key={f.k}>
            <label className={lbl} title={f.dica}>{f.nome} <span className="text-gray-600 font-normal">({f.un})</span></label>
            <input
              className={campo + (mudou(f.k) ? ' !border-[#fe5009]/70' : '')}
              inputMode="decimal"
              value={v[f.k]}
              onChange={(e) => setV((cur) => ({ ...cur, [f.k]: e.target.value }))}
              title={f.dica}
            />
          </div>
        ))}
        <div className="flex items-end pb-1.5">
          <Switch on={ativo} onChange={setAtivo} label="VP ligado" />
        </div>
      </div>

      {msg && <p className={`text-xs ${msg.t === 'ok' ? 'text-[#26e0a3]' : 'text-red-400'}`}>{msg.s}</p>}

      <div className="flex items-center justify-between gap-2 pt-1">
        <p className="text-[10px] text-gray-600 min-w-0 truncate">
          {c.atualizado_por ? `Alterado por ${c.atualizado_por} em ${fmtData(c.atualizado_em)}` : 'Valores iniciais'}
        </p>
        <button onClick={salvar} disabled={salvando || !dirty} className="shrink-0 bg-[#fe5009] hover:bg-orange-600 disabled:opacity-40 text-white text-sm font-medium px-4 py-1.5 rounded-lg transition">
          {salvando ? 'Salvando…' : dirty ? 'Salvar' : 'Salvo'}
        </button>
      </div>
    </div>
  )
}

function TabelaComissao({ celulas, grade, onSalvo }: { celulas: Celula[]; grade: Dados['grade']; onSalvo: (nova: Celula[]) => void }) {
  const k = (p: number, d: number) => `${p}|${d}`
  const base = useMemo(() => {
    const m: Record<string, number> = {}
    for (const c of celulas) m[k(c.prazo_ate, c.desconto_pct)] = c.comissao_pct
    return m
  }, [celulas])
  const [v, setV] = useState<Record<string, string>>(() => {
    const m: Record<string, string> = {}
    for (const c of celulas) m[k(c.prazo_ate, c.desconto_pct)] = txt(c.comissao_pct)
    return m
  })
  const [salvando, setSalvando] = useState(false)
  const [msg, setMsg] = useState<Aviso | null>(null)

  // Uma célula mudou se passou de vazia pra preenchida (ou o contrário), ou se o número é outro.
  const mudou = (chave: string) => {
    const atual = (v[chave] ?? '').trim()
    const antes = base[chave]
    if (atual === '') return antes !== undefined
    return antes === undefined || paraNum(atual) !== antes
  }
  const mudadas = grade.prazos.flatMap((p) => grade.descontos.filter((d) => mudou(k(p, d))).map((d) => ({ p, d })))

  async function salvar() {
    setSalvando(true)
    setMsg(null)
    try {
      const celulasBody = mudadas.map(({ p, d }) => {
        const s = (v[k(p, d)] ?? '').trim()
        return { prazo_ate: p, desconto_pct: d, comissao_pct: s === '' ? null : s }
      })
      const r = await chamar<{ comissao?: Celula[]; trilha_ok?: boolean }>({ acao: 'salvar_comissao', celulas: celulasBody })
      if (r.comissao) onSalvo(r.comissao)
      setMsg({ t: 'ok', s: r.trilha_ok === false ? 'Tabela salva, mas o registro no histórico falhou.' : 'Tabela salva.' })
    } catch (e) {
      setMsg({ t: 'erro', s: mensagemDe(e, 'Falha ao salvar a tabela.') })
    } finally {
      setSalvando(false)
    }
  }

  return (
    <div className="bg-[#0f1520] border border-white/[0.08] rounded-2xl p-4 space-y-3">
      <p className="text-xs text-gray-400">
        Comissão do corretor em <span className="text-gray-200">% do preço final do lote</span> (já com o desconto, sem ITBI). Célula
        <span className="text-gray-200"> em branco = combinação não permitida</span> — é o limite de desconto por prazo do corretor.
      </p>
      <div className="overflow-x-auto">
        <table className="text-sm border-separate border-spacing-1">
          <thead>
            <tr>
              <th className="text-left text-[10px] uppercase tracking-wide text-gray-500 font-medium pr-3 whitespace-nowrap">Prazo \ Desconto</th>
              {grade.descontos.map((d) => (
                <th key={d} className="text-[11px] text-gray-400 font-medium w-16">{txt(d)}%</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {grade.prazos.map((p) => (
              <tr key={p}>
                <td className="text-gray-200 pr-3 whitespace-nowrap">{rotuloPrazo(p)}</td>
                {grade.descontos.map((d) => {
                  const chave = k(p, d)
                  return (
                    <td key={d}>
                      <input
                        aria-label={`Comissão ${rotuloPrazo(p)} com ${d}% de desconto`}
                        className={`w-16 text-center bg-[#0b111b] border rounded-lg px-1.5 py-1.5 text-white text-sm placeholder:text-gray-700 focus:border-[#fe5009] focus:outline-none transition-colors ${mudou(chave) ? 'border-[#fe5009]/70' : 'border-white/[0.08]'}`}
                        inputMode="decimal"
                        placeholder="–"
                        value={v[chave] ?? ''}
                        onChange={(e) => setV((cur) => ({ ...cur, [chave]: e.target.value }))}
                      />
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {msg && <p className={`text-xs ${msg.t === 'ok' ? 'text-[#26e0a3]' : 'text-red-400'}`}>{msg.s}</p>}

      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] text-gray-500">
          {mudadas.length > 0 ? `${mudadas.length} ${mudadas.length === 1 ? 'célula alterada' : 'células alteradas'} (em laranja)` : 'Nenhuma alteração pendente.'}
        </p>
        <button onClick={salvar} disabled={salvando || mudadas.length === 0} className="shrink-0 bg-[#fe5009] hover:bg-orange-600 disabled:opacity-40 text-white text-sm font-medium px-4 py-1.5 rounded-lg transition">
          {salvando ? 'Salvando…' : 'Salvar tabela'}
        </button>
      </div>
    </div>
  )
}

const NOMES_CAMPO: Record<string, string> = {
  juro_interno_aa: 'juro interno',
  entrada_minima_pct: 'entrada de referência',
  bonus_excedente_pct: 'bônus',
  gatilho_comissao_pct: 'gatilho',
  prazo_maximo: 'prazo máximo',
  vp_ativo: 'VP ligado',
}
const mostra = (x: unknown) =>
  x === null || x === undefined ? 'não permitido' : typeof x === 'boolean' ? (x ? 'sim' : 'não') : String(x).replace('.', ',')

function descreve(l: Log): string {
  const a = l.antes ?? {}
  const d = l.depois ?? {}
  if (l.alvo === 'comissao') {
    const [p, desc] = l.chave.split('|')
    return `Comissão ${rotuloPrazo(Number(p)).toLowerCase()} com ${desc}% de desconto: ${mostra(a.comissao_pct)} → ${mostra(d.comissao_pct)}`
  }
  const partes = Object.keys(d).map((c) => `${NOMES_CAMPO[c] ?? c} ${mostra(a[c])} → ${mostra(d[c])}`)
  return `${l.chave}: ${partes.join('; ')}`
}

export default function AdminVP() {
  const [dados, setDados] = useState<Dados | null>(null)
  const [erro, setErro] = useState<string | null>(null)
  const [carregando, setCarregando] = useState(true)
  const [versao, setVersao] = useState(0) // muda a cada recarga → remonta os formulários com os valores do banco

  async function carregar() {
    setCarregando(true)
    try {
      const d = await chamar<Dados>({ acao: 'carregar' })
      setDados({ ...d, config: d.config.map(normalizarCfg) })
      setVersao((x) => x + 1)
      setErro(null)
    } catch (e) {
      setErro(mensagemDe(e, 'Falha ao carregar a configuração.'))
    } finally {
      setCarregando(false)
    }
  }
  // Depois de salvar: atualiza só o histórico, sem remontar o que está sendo editado.
  async function atualizarHistorico() {
    try {
      const d = await chamar<Dados>({ acao: 'carregar' })
      setDados((cur) => (cur ? { ...cur, historico: d.historico } : cur))
    } catch { /* o histórico é só informativo */ }
  }
  useEffect(() => { carregar() }, [])

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fe5009" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14" /><line x1="4" y1="10" x2="4" y2="3" /><line x1="12" y1="21" x2="12" y2="12" /><line x1="12" y1="8" x2="12" y2="3" /><line x1="20" y1="21" x2="20" y2="16" /><line x1="20" y1="12" x2="20" y2="3" /><line x1="1" y1="14" x2="7" y2="14" /><line x1="9" y1="8" x2="15" y2="8" /><line x1="17" y1="16" x2="23" y2="16" /></svg>
          <h1 className="font-display text-white text-lg">Configuração do VP</h1>
          <span className="text-[10px] uppercase tracking-wider text-gray-400 border border-white/[0.12] rounded px-1.5 py-0.5">só admin</span>
        </div>
        <button onClick={carregar} disabled={carregando} className="text-sm text-gray-400 hover:text-white disabled:opacity-50 transition-colors">
          {carregando ? 'Carregando…' : '↻ Recarregar'}
        </button>
      </div>

      {erro && <div className="text-sm text-red-400 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{erro}</div>}
      {carregando && !dados && <p className="text-gray-500 text-sm">Carregando…</p>}

      {dados && (
        <>
          <section className="space-y-3">
            <p className={titulo}>Parâmetros por empreendimento</p>
            <div className="bg-[#0b111b] border border-white/[0.07] rounded-xl px-3 py-2.5 text-xs text-gray-400 space-y-1">
              <p>As mudanças valem na <span className="text-gray-200">próxima simulação</span>. Juro interno, entrada de referência e prazo máximo mudam o <span className="text-gray-200">piso de todos os lotes</span> do empreendimento.</p>
              <p><span className="text-gray-200">VP ligado</span> hoje só faz as simulações do corretor externo entrarem no histórico; as telas do modelo atual não mudam.</p>
            </div>
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {dados.config.map((c) => (
                <CardConfig
                  key={`${c.empreendimento}#${versao}`}
                  c={c}
                  nPrecos={dados.precos[c.empreendimento] ?? 0}
                  onSalvo={(linha) => {
                    setDados((cur) => (cur ? { ...cur, config: cur.config.map((x) => (x.empreendimento === linha.empreendimento ? linha : x)) } : cur))
                    atualizarHistorico()
                  }}
                />
              ))}
            </div>
          </section>

          <section className="space-y-3">
            <p className={titulo}>Comissão do corretor externo (prazo × desconto)</p>
            <TabelaComissao
              key={`comissao#${versao}`}
              celulas={dados.comissao}
              grade={dados.grade}
              onSalvo={(nova) => {
                setDados((cur) => (cur ? { ...cur, comissao: nova } : cur))
                atualizarHistorico()
              }}
            />
          </section>

          <section className="space-y-3">
            <p className={titulo}>Últimas alterações</p>
            <div className="bg-[#0f1520] border border-white/[0.08] rounded-2xl p-4">
              {dados.historico.length === 0 ? (
                <p className="text-sm text-gray-500">Nenhuma alteração registrada ainda.</p>
              ) : (
                <ul className="space-y-2">
                  {dados.historico.map((l, i) => (
                    <li key={i} className="text-xs">
                      <p className="text-gray-200">{descreve(l)}</p>
                      <p className="text-gray-600">{l.alterado_por} · {fmtData(l.alterado_em)}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  )
}
