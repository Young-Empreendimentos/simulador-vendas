import { useState, useEffect } from 'react'
import { supabase } from './lib/supabase'

// Tipo mínimo da simulação escolhida
export type SimParaContrato = {
  empreendimento: string
  num_lote: string
  avista?: boolean
  bonus?: number   // bônus da comissão, herdado da simulação (não se digita de novo no contrato)
  comissao?: number // comissão TOTAL do corretor (5% + bônus), herdada da simulação — usada no modo comissão parcelada
  resumo: {
    valor_lote_av: number
    entrada: number
    parcela_mensal: number
    prazo_meses: number
    itbi: number
    cartorio: number
    total_parcelas: number
    total_pago?: number       // vem da simulação (backend) — evita recalcular no front
    ultima_parcela?: number   // idem; calculada igual ao gerar-contrato
  }
  reforcos: { mes: number; valor: string; data_str: string }[]
}

const brl = (n: number) => (Number(n) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const brDate = (iso: string) => {
  if (!iso) return ''
  const [a, m, d] = iso.split('-')
  return a && m && d ? `${d}/${m}/${a}` : iso
}
// Data do banco (YYYY-MM-DD, ou timestamp) → DD/MM/AAAA (pra autopreencher da reserva).
const isoParaBR = (v?: string | null) => {
  if (!v) return ''
  const [a, m, d] = String(v).slice(0, 10).split('-')
  return a && m && d ? `${d}/${m}/${a}` : ''
}
const hojeISO = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const isoDe = (b: Date) => `${b.getFullYear()}-${String(b.getMonth() + 1).padStart(2, '0')}-${String(b.getDate()).padStart(2, '0')}`
const hojeMaisDiasISO = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return isoDe(d) }
const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
// soma n meses a uma data ISO, com clamp pro fim do mês (ex.: 31/jan + 1 = 28/fev).
const addMesesISO = (iso: string, n: number): string => {
  if (!iso) return ''
  const [y, m, d] = iso.split('-').map(Number)
  const alvo = new Date(y, m - 1 + n, 1)
  const ultimo = new Date(alvo.getFullYear(), alvo.getMonth() + 1, 0).getDate()
  alvo.setDate(Math.min(d, ultimo))
  return isoDe(alvo)
}
// 1º vencimento (à prazo): o DIA escolhido, no MÊS SEGUINTE à entrada, com clamp p/ o fim do mês (regra do bot).
function vencimentoISO(entradaISO: string, dia: number): string {
  if (!entradaISO || !(dia >= 1 && dia <= 31)) return ''
  const [y, m] = entradaISO.split('-').map(Number)
  const alvo = new Date(y, m, 1) // m (1-12) usado como índice 0-based => mês seguinte
  const ultimoDia = new Date(alvo.getFullYear(), alvo.getMonth() + 1, 0).getDate()
  alvo.setDate(Math.min(dia, ultimoDia))
  return isoDe(alvo)
}

// Qualificação campo a campo (como o bot pedia); o texto do contrato é montado a partir daqui.
// Cônjuge do comprador casado — qualificado no contrato (anuente) e, se marcado, também assina.
// Os modelos da Young trazem: nome, CPF, RG e endereço do cônjuge (nacionalidade/profissão opcionais).
type Conjuge = {
  nome: string; nacionalidade: string; profissao: string; cpf: string;
  docTipo: string; docNumero: string; docOrgao: string; docExpedicao: string;
  mesmoEndereco: boolean; endereco: string; bairro: string; cidade: string; uf: string; cep: string;
}
const conjugeVazio = (): Conjuge => ({
  nome: '', nacionalidade: '', profissao: '', cpf: '',
  docTipo: 'RG', docNumero: '', docOrgao: '', docExpedicao: '',
  mesmoEndereco: true, endereco: '', bairro: '', cidade: '', uf: '', cep: '',
})
type Pessoa = {
  nome: string; nacionalidade: string; nascimento: string; estadoCivil: string; uniaoEstavel: boolean;
  profissao: string; cpf: string;
  docTipo: string; docNumero: string; docOrgao: string; docExpedicao: string;
  email: string; telefone: string;
  endereco: string; bairro: string; cidade: string; uf: string; cep: string;
  // Casamento (só quando estadoCivil = casado): data do casamento + cônjuge.
  dataCasamento: string; conjugeAssina: boolean; conjuge: Conjuge;
}
const pessoaVazia = (): Pessoa => ({
  nome: '', nacionalidade: '', nascimento: '', estadoCivil: 'solteiro(a)', uniaoEstavel: false,
  profissao: '', cpf: '', docTipo: 'RG', docNumero: '', docOrgao: '', docExpedicao: '',
  email: '', telefone: '', endereco: '', bairro: '', cidade: '', uf: '', cep: '',
  dataCasamento: '', conjugeAssina: false, conjuge: conjugeVazio(),
})
const ehCasado = (ec: string) => semAcento(ec).startsWith('casado')
const ESTADOS_CIVIS = [
  'solteiro(a)',
  'casado(a) em regime de comunhão parcial de bens',
  'casado(a) em regime de comunhão universal de bens',
  'casado(a) em regime de separação total de bens',
  'casado(a) em regime de participação final nos aquestos',
  'divorciado(a)',
  'viúvo(a)',
]

// Mapeia o estado civil do Sienge (SOLTEIRO/CASADO/...) + regime para a opção do contrato.
// Retorna '' quando não reconhece (mantém o que já está). Para CASADO sem regime informado,
// assume comunhão parcial (padrão legal quando não há pacto) — o corretor deve CONFERIR.
const semAcento = (s: string) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim()
function mapEstadoCivil(civil: string, regime: string): string {
  const c = semAcento(civil)
  if (c.startsWith('solteiro')) return 'solteiro(a)'
  if (c.startsWith('divorciado')) return 'divorciado(a)'
  if (c.startsWith('viuvo')) return 'viúvo(a)'
  if (c.startsWith('casado') || c.startsWith('uniao')) {
    const r = semAcento(regime)
    if (r.includes('universal')) return 'casado(a) em regime de comunhão universal de bens'
    if (r.includes('separac')) return 'casado(a) em regime de separação total de bens'
    if (r.includes('aquesto') || r.includes('participac')) return 'casado(a) em regime de participação final nos aquestos'
    return 'casado(a) em regime de comunhão parcial de bens'
  }
  return ''
}

// ── Autopreenchimento a partir da reserva (sistema de Reservas) ──
// A reserva traz a qualificação do cliente (e do 2º titular). Vira pré-preenchimento do
// comprador — o corretor confere e completa o que a reserva não tem (bairro/UF/CEP).
const rs = (r: Record<string, unknown>, k: string) => String(r[k] ?? '').trim()
function reservaParaPessoa(r: Record<string, unknown>): Partial<Pessoa> {
  const ec = mapEstadoCivil(rs(r, 'estado_civil'), rs(r, 'regime_bens'))
  const patch: Partial<Pessoa> = {
    nome: rs(r, 'nome'), cpf: rs(r, 'cpf'), nacionalidade: rs(r, 'nacionalidade'),
    nascimento: isoParaBR(rs(r, 'data_nascimento')), profissao: rs(r, 'profissao'),
    email: rs(r, 'email'), telefone: rs(r, 'telefone'),
    endereco: rs(r, 'endereco'), cidade: rs(r, 'cidade'),
  }
  if (ec) patch.estadoCivil = ec
  if (rs(r, 'data_casamento')) patch.dataCasamento = isoParaBR(rs(r, 'data_casamento'))
  if (rs(r, 'rg_cnh')) { patch.docTipo = 'RG'; patch.docNumero = rs(r, 'rg_cnh') }
  if (rs(r, 'orgao_expedidor')) patch.docOrgao = rs(r, 'orgao_expedidor')
  if (rs(r, 'data_expedicao')) patch.docExpedicao = isoParaBR(rs(r, 'data_expedicao'))
  return patch
}
function reservaSecundarioParaPessoa(r: Record<string, unknown>): Partial<Pessoa> {
  const patch: Partial<Pessoa> = {
    nome: rs(r, 'nome_secundario'), cpf: rs(r, 'cpf_secundario'),
    nacionalidade: rs(r, 'nacionalidade_secundario'), profissao: rs(r, 'profissao_secundario'),
    nascimento: isoParaBR(rs(r, 'data_nascimento_secundario')),
    endereco: rs(r, 'endereco_secundario'), email: rs(r, 'email_secundario'), telefone: rs(r, 'telefone_secundario'),
  }
  if (rs(r, 'rg_cnh_secundario')) { patch.docTipo = 'RG'; patch.docNumero = rs(r, 'rg_cnh_secundario') }
  if (rs(r, 'orgao_expedidor_secundario')) patch.docOrgao = rs(r, 'orgao_expedidor_secundario')
  if (rs(r, 'data_expedicao_secundario')) patch.docExpedicao = isoParaBR(rs(r, 'data_expedicao_secundario'))
  return patch
}

// ── Validação dos dados que entram no contrato ──
const soNum = (s: string) => (s || '').replace(/\D/g, '')
function cpfValido(s: string): boolean {
  const c = soNum(s)
  if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false
  const dig = (base: string, pesoIni: number) => {
    let soma = 0
    for (let i = 0; i < base.length; i++) soma += Number(base[i]) * (pesoIni - i)
    const r = (soma * 10) % 11
    return r === 10 ? 0 : r
  }
  return dig(c.slice(0, 9), 10) === Number(c[9]) && dig(c.slice(0, 10), 11) === Number(c[10])
}
const emailValido = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((s || '').trim())
function dataBRValida(s: string): boolean {
  const m = (s || '').trim().match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (!m) return false
  const d = Number(m[1]), mo = Number(m[2]), y = Number(m[3])
  const dt = new Date(y, mo - 1, d)
  return y >= 1900 && dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d
}
const cepValido = (s: string) => soNum(s).length === 8
// Documento: valida a quantidade de dígitos conforme o tipo escolhido.
function docProblema(tipo: string, num: string): string | null {
  if (!num.trim()) return null
  const d = soNum(num), t = (tipo || '').toUpperCase()
  if (t === 'CNH') return d.length === 11 ? null : 'a CNH deve ter 11 dígitos'
  if (t === 'RG') return (d.length >= 5 && d.length <= 12) ? null : 'o RG deve ter entre 5 e 12 dígitos'
  return num.trim().replace(/[^A-Za-z0-9]/g, '').length >= 5 ? null : 'número de documento muito curto'
}
// Busca cidade/UF/bairro pelo CEP (ViaCEP — API pública, sem credencial).
async function buscarCep(cep: string): Promise<{ cidade: string; uf: string; bairro: string } | null> {
  const c = soNum(cep)
  if (c.length !== 8) return null
  try {
    const r = await fetch(`https://viacep.com.br/ws/${c}/json/`)
    if (!r.ok) return null
    const j = await r.json()
    if (j.erro) return null
    return { cidade: j.localidade || '', uf: j.uf || '', bairro: j.bairro || '' }
  } catch { return null }
}
// Todos os campos da qualificação são OBRIGATÓRIOS (como a ETAPA 3 do bot) + validação de formato.
function problemasPessoa(p: Pessoa, rot: string): string[] {
  const e: string[] = []
  const obrig: [string, string][] = [
    [p.nome, 'o nome completo'], [p.nacionalidade, 'a nacionalidade'], [p.nascimento, 'a data de nascimento'],
    [p.profissao, 'a profissão'], [p.cpf, 'o CPF'], [p.docNumero, 'o número do documento'],
    [p.docOrgao, 'o órgão expedidor (ex: SSP/RS)'], [p.docExpedicao, 'a data de expedição do documento'],
    [p.email, 'o e-mail'], [p.telefone, 'o telefone'], [p.endereco, 'o endereço'],
    [p.bairro, 'o bairro'], [p.cidade, 'a cidade'], [p.uf, 'a UF'], [p.cep, 'o CEP'],
  ]
  for (const [v, nome] of obrig) if (!v.trim()) e.push(`${rot}: informe ${nome}.`)
  if (p.cpf.trim() && !cpfValido(p.cpf)) e.push(`${rot}: CPF inválido (confira os dígitos).`)
  const dp = docProblema(p.docTipo, p.docNumero)
  if (dp) e.push(`${rot}: ${dp}.`)
  if (p.email.trim() && !emailValido(p.email)) e.push(`${rot}: e-mail com formato inválido.`)
  if (p.nascimento.trim() && !dataBRValida(p.nascimento)) e.push(`${rot}: nascimento deve ser DD/MM/AAAA.`)
  if (p.docExpedicao.trim() && !dataBRValida(p.docExpedicao)) e.push(`${rot}: data de expedição deve ser DD/MM/AAAA.`)
  if (p.cep.trim() && !cepValido(p.cep)) e.push(`${rot}: CEP deve ter 8 dígitos.`)
  // Casado → data do casamento + qualificação do cônjuge (nome, CPF, RG e endereço), como nos modelos.
  if (ehCasado(p.estadoCivil)) {
    const cj = p.conjuge
    if (!p.dataCasamento.trim()) e.push(`${rot}: informe a data do casamento.`)
    else if (!dataBRValida(p.dataCasamento)) e.push(`${rot}: data do casamento deve ser DD/MM/AAAA.`)
    if (!cj.nome.trim()) e.push(`${rot} (cônjuge): informe o nome.`)
    if (!cj.cpf.trim()) e.push(`${rot} (cônjuge): informe o CPF.`)
    else if (!cpfValido(cj.cpf)) e.push(`${rot} (cônjuge): CPF inválido (confira os dígitos).`)
    if (!cj.docNumero.trim()) e.push(`${rot} (cônjuge): informe o número do documento (RG).`)
    else { const dpc = docProblema(cj.docTipo, cj.docNumero); if (dpc) e.push(`${rot} (cônjuge): ${dpc}.`) }
    if (cj.docExpedicao.trim() && !dataBRValida(cj.docExpedicao)) e.push(`${rot} (cônjuge): data de expedição deve ser DD/MM/AAAA.`)
    if (!cj.mesmoEndereco) {
      if (!cj.endereco.trim()) e.push(`${rot} (cônjuge): informe o endereço.`)
      if (!cj.cidade.trim()) e.push(`${rot} (cônjuge): informe a cidade.`)
      if (!cj.uf.trim()) e.push(`${rot} (cônjuge): informe a UF.`)
      if (cj.cep.trim() && !cepValido(cj.cep)) e.push(`${rot} (cônjuge): CEP deve ter 8 dígitos.`)
    }
  }
  return e
}

// Qualificação do cônjuge (bloco que vai depois de "...casado(a) ... com ").
// Formato dos modelos da Young: nome, [nacionalidade], [profissão], CPF, RG e endereço.
// Endereço: usa o do próprio comprador quando "mesmoEndereco" (o casal mora junto).
function qualificarConjuge(cj: Conjuge, dono: Pessoa): string {
  const partes: string[] = []
  if (cj.nome.trim()) partes.push(cj.nome.trim())
  if (cj.nacionalidade.trim()) partes.push(cj.nacionalidade.trim())
  if (cj.profissao.trim()) partes.push(cj.profissao.trim())
  if (cj.cpf.trim()) partes.push(`inscrito(a) no CPF sob nº ${cj.cpf.trim()}`)
  if (cj.docNumero.trim()) {
    let doc = `${cj.docTipo || 'RG'} nº ${cj.docNumero.trim()}`
    if (cj.docOrgao.trim()) doc += `, expedido(a) pelo(a) ${cj.docOrgao.trim()}${cj.docExpedicao.trim() ? ` em ${cj.docExpedicao.trim()}` : ''}`
    partes.push(doc)
  }
  const fonte = cj.mesmoEndereco ? dono : cj
  const local = [fonte.endereco, fonte.bairro, fonte.cidade && fonte.uf ? `${fonte.cidade}/${fonte.uf}` : fonte.cidade].filter(Boolean).join(', ')
  if (local) partes.push(`residente e domiciliado(a) na ${local}`)
  return partes.join(', ')
}

// Monta a qualificação na ordem/formato usado pela Young.
function qualificar(p: Pessoa, temParceiro: boolean): string {
  const casado = ehCasado(p.estadoCivil)
  const ec = p.estadoCivil === 'solteiro(a)' && p.uniaoEstavel ? 'solteiro(a), convivente em união estável' : p.estadoCivil
  const partes: string[] = []
  if (p.nome.trim()) partes.push(p.nome.trim())
  if (p.nacionalidade) partes.push(p.nacionalidade)
  if (p.nascimento) partes.push(`nascido(a) em ${p.nascimento}`)
  // Estado civil no meio só para NÃO casados; casado vai no fim, junto com o cônjuge (como nos modelos).
  if (!casado && ec) partes.push(ec)
  // solteiro(a) sem união estável e sem 2º comprador → declaração (logo após o estado civil)
  if (p.estadoCivil === 'solteiro(a)' && !p.uniaoEstavel && !temParceiro) {
    partes.push('declara para os devidos fins de direito que não convive em união estável com nenhuma pessoa')
  }
  if (p.profissao) partes.push(p.profissao)
  if (p.cpf) partes.push(`inscrito(a) no CPF sob nº ${p.cpf}`)
  if (p.docNumero) {
    let doc = `${p.docTipo || 'RG'} nº ${p.docNumero}`
    if (p.docOrgao) doc += `, expedido(a) pelo(a) ${p.docOrgao}${p.docExpedicao ? ` em ${p.docExpedicao}` : ''}`
    partes.push(doc)
  }
  if (p.email) partes.push(`e-mail ${p.email}`)
  if (p.telefone) partes.push(`telefone ${p.telefone}`)
  const local = [p.endereco, p.bairro, p.cidade && p.uf ? `${p.cidade}/${p.uf}` : p.cidade].filter(Boolean).join(', ')
  if (local) partes.push(`residente e domiciliado(a) na ${local}`)
  if (p.cep) partes.push(`CEP ${p.cep}`)
  // Casado: regime + data do casamento + qualificação do cônjuge, no FIM (como nos modelos da Young).
  if (casado) {
    let clausula = ec
    if (p.dataCasamento.trim()) clausula += ` no dia ${p.dataCasamento.trim()}`
    const q = qualificarConjuge(p.conjuge, p)
    if (q) clausula += ` com ${q}`
    partes.push(clausula)
  }
  return partes.join(', ')
}

function PessoaCampos({ p, on, tentou }: { p: Pessoa; on: (patch: Partial<Pessoa>) => void; tentou: boolean }) {
  const campo = 'w-full bg-[#0d0d0d] border border-[#333] rounded-lg px-3 py-1.5 text-white text-sm placeholder:text-gray-600 focus:border-[#fe5009] focus:outline-none'
  const label = 'block text-[11px] font-medium text-gray-400 mb-1'
  const mark = (bad: boolean) => campo + (bad ? ' border-red-500/60' : '')
  const req = (v: string) => tentou && !v.trim() // obrigatório em branco, após tentar gerar
  const [cepMsg, setCepMsg] = useState<'' | 'buscando' | 'erro'>('')
  // Ao completar 8 dígitos, busca cidade/UF/bairro no ViaCEP e preenche.
  const onCep = async (v: string) => {
    on({ cep: v })
    if (soNum(v).length !== 8) { setCepMsg(''); return }
    setCepMsg('buscando')
    const r = await buscarCep(v)
    if (r) { on({ cidade: r.cidade, uf: r.uf, ...(r.bairro ? { bairro: r.bairro } : {}) }); setCepMsg('') }
    else setCepMsg('erro')
  }

  // Autopreenche a qualificação do comprador a partir do cadastro do Sienge (por CPF).
  // É só pré-preenchimento: preenche o que existe no cadastro e deixa o resto pro corretor;
  // a validação obrigatória do contrato continua valendo (o corretor confere tudo).
  const [cpfMsg, setCpfMsg] = useState<string>('')
  const [buscandoCpf, setBuscandoCpf] = useState(false)
  const buscarCliente = async () => {
    if (!cpfValido(p.cpf)) { setCpfMsg('CPF inválido — confira os dígitos.'); return }
    setBuscandoCpf(true); setCpfMsg('buscando no cadastro…')
    try {
      const { data, error } = await supabase.functions.invoke('cliente-por-cpf', { body: { cpf: soNum(p.cpf) } })
      if (error) {
        let m = 'Falha na busca.'
        try { const b = await error.context.json(); m = b.mensagem || b.erro || m } catch { /* */ }
        setCpfMsg(m); return
      }
      if (!data?.encontrado) { setCpfMsg('Não encontrado no cadastro — preencha manualmente.'); return }
      const patch: Partial<Pessoa> = {
        cpf: data.cpf || p.cpf,
        nome: data.nome || p.nome,
        nacionalidade: data.nacionalidade || p.nacionalidade,
        nascimento: data.nascimento || p.nascimento,
        profissao: data.profissao || p.profissao,
        email: data.email || p.email,
        telefone: data.telefone || p.telefone,
        endereco: data.endereco || p.endereco,
        bairro: data.bairro || p.bairro,
        cidade: data.cidade || p.cidade,
        uf: data.uf || p.uf,
        cep: data.cep || p.cep,
      }
      if (data.rg) { patch.docTipo = 'RG'; patch.docNumero = data.rg }
      if (data.rg_orgao) patch.docOrgao = data.rg_orgao
      if (data.rg_expedicao) patch.docExpedicao = data.rg_expedicao
      const ec = mapEstadoCivil(data.civil_status, data.matrimonial_regime)
      if (ec) patch.estadoCivil = ec
      on(patch)
      // Mensagem: avisa o que ainda falta completar e pontos de conferência.
      const falta: string[] = []
      if (!data.nascimento) falta.push('nascimento')
      if (!ec) falta.push('estado civil')
      if (!data.profissao) falta.push('profissão')
      if (!data.rg) falta.push('documento (RG)')
      if (!data.rg_orgao) falta.push('órgão')
      if (!data.rg_expedicao) falta.push('expedição')
      let msg = '✓ Preenchido do cadastro.'
      if (data.pj) msg += ' ⚠️ CNPJ/pessoa jurídica.'
      if (ec.startsWith('casado') && !data.matrimonial_regime) msg += ' Confira o regime de bens.'
      if (falta.length) msg += ' Falta completar: ' + falta.join(', ') + '.'
      setCpfMsg(msg)
    } catch (e) {
      setCpfMsg('Erro: ' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBuscandoCpf(false)
    }
  }

  // ── Cônjuge (comprador casado) ──
  const onCj = (patch: Partial<Conjuge>) => on({ conjuge: { ...p.conjuge, ...patch } })
  const [cjMsg, setCjMsg] = useState<string>('')
  const [buscandoCj, setBuscandoCj] = useState(false)
  // Busca o cônjuge no cadastro (mesma edge do comprador). Se achar endereço, usa o do cônjuge.
  const buscarConjuge = async () => {
    if (!cpfValido(p.conjuge.cpf)) { setCjMsg('CPF inválido — confira os dígitos.'); return }
    setBuscandoCj(true); setCjMsg('buscando no cadastro…')
    try {
      const { data, error } = await supabase.functions.invoke('cliente-por-cpf', { body: { cpf: soNum(p.conjuge.cpf) } })
      if (error) {
        let m = 'Falha na busca.'
        try { const b = await error.context.json(); m = b.mensagem || b.erro || m } catch { /* */ }
        setCjMsg(m); return
      }
      if (!data?.encontrado) { setCjMsg('Não encontrado no cadastro — preencha manualmente.'); return }
      const patch: Partial<Conjuge> = {
        cpf: data.cpf || p.conjuge.cpf,
        nome: data.nome || p.conjuge.nome,
        nacionalidade: data.nacionalidade || p.conjuge.nacionalidade,
        profissao: data.profissao || p.conjuge.profissao,
      }
      if (data.rg) { patch.docTipo = 'RG'; patch.docNumero = data.rg }
      if (data.rg_orgao) patch.docOrgao = data.rg_orgao
      if (data.rg_expedicao) patch.docExpedicao = data.rg_expedicao
      // Se o cadastro tem endereço do cônjuge, usa o dele (desmarca "mesmo endereço").
      if (data.endereco) {
        patch.mesmoEndereco = false
        patch.endereco = data.endereco
        patch.bairro = data.bairro || p.conjuge.bairro
        patch.cidade = data.cidade || p.conjuge.cidade
        patch.uf = data.uf || p.conjuge.uf
        patch.cep = data.cep || p.conjuge.cep
      }
      onCj(patch)
      const falta: string[] = []
      if (!data.rg) falta.push('documento (RG)')
      let msg = '✓ Cônjuge preenchido do cadastro.'
      if (data.pj) msg += ' ⚠️ CNPJ/pessoa jurídica.'
      if (falta.length) msg += ' Falta completar: ' + falta.join(', ') + '.'
      setCjMsg(msg)
    } catch (e) {
      setCjMsg('Erro: ' + (e instanceof Error ? e.message : String(e)))
    } finally {
      setBuscandoCj(false)
    }
  }

  return (
    <div className="space-y-3">
      <div><label className={label}>Nome completo</label><input className={mark(req(p.nome))} value={p.nome} onChange={(e) => on({ nome: e.target.value })} /></div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div><label className={label}>Nacionalidade</label><input className={mark(req(p.nacionalidade))} value={p.nacionalidade} onChange={(e) => on({ nacionalidade: e.target.value })} placeholder="brasileira" /></div>
        <div><label className={label}>Nascimento</label><input className={mark(req(p.nascimento) || (!!p.nascimento.trim() && !dataBRValida(p.nascimento)))} value={p.nascimento} onChange={(e) => on({ nascimento: e.target.value })} placeholder="07/11/1999" /></div>
        <div>
          <label className={label}>Estado civil</label>
          <select className={campo} value={p.estadoCivil} onChange={(e) => on({ estadoCivil: e.target.value })}>
            {ESTADOS_CIVIS.map((ec) => <option key={ec} value={ec}>{ec}</option>)}
          </select>
        </div>
        <div><label className={label}>Profissão</label><input className={mark(req(p.profissao))} value={p.profissao} onChange={(e) => on({ profissao: e.target.value })} /></div>
      </div>
      {p.estadoCivil === 'solteiro(a)' && (
        <label className="flex items-center gap-2 text-xs text-gray-400">
          <input type="checkbox" checked={p.uniaoEstavel} onChange={(e) => on({ uniaoEstavel: e.target.checked })} />
          Convive em união estável
        </label>
      )}
      {ehCasado(p.estadoCivil) && (
        <div className="rounded-lg border border-[#004ebf]/30 bg-[#004ebf]/5 p-3 space-y-3">
          <p className="text-[11px] font-medium text-[#8ab4ff]">Cônjuge — obrigatório no contrato (regime: {p.estadoCivil.replace('casado(a) em regime de ', '')})</p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <div><label className={label}>Data do casamento</label><input className={mark(req(p.dataCasamento) || (!!p.dataCasamento.trim() && !dataBRValida(p.dataCasamento)))} value={p.dataCasamento} onChange={(e) => on({ dataCasamento: e.target.value })} placeholder="10/04/2026" /></div>
            <div className="col-span-2 flex items-end">
              <label className="flex items-center gap-2 text-xs text-gray-300">
                <input type="checkbox" checked={p.conjugeAssina} onChange={(e) => on({ conjugeAssina: e.target.checked })} />
                Cônjuge também assina como comprador(a)
              </label>
            </div>
          </div>
          <div>
            <label className={label}>CPF do cônjuge</label>
            <div className="flex gap-2">
              <input className={mark(req(p.conjuge.cpf) || (!!p.conjuge.cpf.trim() && !cpfValido(p.conjuge.cpf)))} value={p.conjuge.cpf} onChange={(e) => onCj({ cpf: e.target.value })} placeholder="000.000.000-00" />
              <button type="button" onClick={buscarConjuge} disabled={buscandoCj} className="shrink-0 bg-[#0f1520] border border-[#333] text-gray-200 px-3 rounded-lg text-xs font-medium hover:border-[#fe5009] disabled:opacity-50 whitespace-nowrap">
                {buscandoCj ? '…' : '🔍 buscar cadastro'}
              </button>
            </div>
            {cjMsg && <p className="text-[11px] text-gray-400 mt-1">{cjMsg}</p>}
          </div>
          <div><label className={label}>Nome do cônjuge</label><input className={mark(req(p.conjuge.nome))} value={p.conjuge.nome} onChange={(e) => onCj({ nome: e.target.value })} /></div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div><label className={label}>Nacionalidade</label><input className={campo} value={p.conjuge.nacionalidade} onChange={(e) => onCj({ nacionalidade: e.target.value })} placeholder="brasileira" /></div>
            <div><label className={label}>Profissão</label><input className={campo} value={p.conjuge.profissao} onChange={(e) => onCj({ profissao: e.target.value })} /></div>
            <div>
              <label className={label}>Documento</label>
              <select className={campo} value={p.conjuge.docTipo} onChange={(e) => onCj({ docTipo: e.target.value })}>
                {['RG', 'CNH', 'CTPS', 'Passaporte'].map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            <div><label className={label}>Nº do documento</label><input className={mark(req(p.conjuge.docNumero) || (!!p.conjuge.docNumero.trim() && !!docProblema(p.conjuge.docTipo, p.conjuge.docNumero)))} value={p.conjuge.docNumero} onChange={(e) => onCj({ docNumero: e.target.value })} /></div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div><label className={label}>Órgão expedidor <span className="text-gray-600">(opcional)</span></label><input className={campo} value={p.conjuge.docOrgao} onChange={(e) => onCj({ docOrgao: e.target.value })} placeholder="SSP/RS" /></div>
            <div><label className={label}>Data de expedição <span className="text-gray-600">(opcional)</span></label><input className={mark(!!p.conjuge.docExpedicao.trim() && !dataBRValida(p.conjuge.docExpedicao))} value={p.conjuge.docExpedicao} onChange={(e) => onCj({ docExpedicao: e.target.value })} placeholder="07/11/2022" /></div>
          </div>
          <label className="flex items-center gap-2 text-xs text-gray-300">
            <input type="checkbox" checked={p.conjuge.mesmoEndereco} onChange={(e) => onCj({ mesmoEndereco: e.target.checked })} />
            Mora no mesmo endereço do comprador
          </label>
          {!p.conjuge.mesmoEndereco && (
            <>
              <div className="grid grid-cols-[150px_1fr_70px] gap-3">
                <div><label className={label}>CEP</label><input className={mark(!!p.conjuge.cep.trim() && !cepValido(p.conjuge.cep))} value={p.conjuge.cep} onChange={(e) => onCj({ cep: e.target.value })} inputMode="numeric" placeholder="00000-000" /></div>
                <div><label className={label}>Cidade</label><input className={mark(req(p.conjuge.cidade))} value={p.conjuge.cidade} onChange={(e) => onCj({ cidade: e.target.value })} /></div>
                <div><label className={label}>UF</label><input className={mark(req(p.conjuge.uf))} value={p.conjuge.uf} onChange={(e) => onCj({ uf: e.target.value })} maxLength={2} placeholder="RS" /></div>
              </div>
              <div className="grid grid-cols-[1fr_150px] gap-3">
                <div><label className={label}>Endereço (rua, nº, compl.)</label><input className={mark(req(p.conjuge.endereco))} value={p.conjuge.endereco} onChange={(e) => onCj({ endereco: e.target.value })} /></div>
                <div><label className={label}>Bairro</label><input className={campo} value={p.conjuge.bairro} onChange={(e) => onCj({ bairro: e.target.value })} /></div>
              </div>
            </>
          )}
        </div>
      )}
      <div>
        <label className={label}>CPF</label>
        <div className="flex gap-2">
          <input className={mark(req(p.cpf) || (!!p.cpf.trim() && !cpfValido(p.cpf)))} value={p.cpf} onChange={(e) => on({ cpf: e.target.value })} placeholder="000.000.000-00" />
          <button type="button" onClick={buscarCliente} disabled={buscandoCpf} className="shrink-0 bg-[#0f1520] border border-[#333] text-gray-200 px-3 rounded-lg text-xs font-medium hover:border-[#fe5009] disabled:opacity-50 whitespace-nowrap">
            {buscandoCpf ? '…' : '🔍 buscar cadastro'}
          </button>
        </div>
        {cpfMsg && <p className="text-[11px] text-gray-400 mt-1">{cpfMsg}</p>}
        {!cpfMsg && <p className="text-[10px] text-gray-600 mt-1">Já é cliente? Busca o cadastro pelo CPF e preenche o que houver.</p>}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div>
          <label className={label}>Documento</label>
          <select className={campo} value={p.docTipo} onChange={(e) => on({ docTipo: e.target.value })}>
            {['RG', 'CNH', 'CTPS', 'Passaporte'].map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        <div><label className={label}>Número</label><input className={mark(req(p.docNumero) || (!!p.docNumero.trim() && !!docProblema(p.docTipo, p.docNumero)))} value={p.docNumero} onChange={(e) => on({ docNumero: e.target.value })} placeholder={p.docTipo === 'CNH' ? '11 dígitos' : ''} /></div>
        <div><label className={label}>Órgão expedidor</label><input className={mark(req(p.docOrgao))} value={p.docOrgao} onChange={(e) => on({ docOrgao: e.target.value })} placeholder="DETRAN/RS" /></div>
        <div><label className={label}>Data de expedição</label><input className={mark(req(p.docExpedicao) || (!!p.docExpedicao.trim() && !dataBRValida(p.docExpedicao)))} value={p.docExpedicao} onChange={(e) => on({ docExpedicao: e.target.value })} placeholder="07/11/2022" /></div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div><label className={label}>E-mail</label><input className={mark(req(p.email) || (!!p.email.trim() && !emailValido(p.email)))} value={p.email} onChange={(e) => on({ email: e.target.value })} /></div>
        <div><label className={label}>Telefone</label><input className={mark(req(p.telefone))} value={p.telefone} onChange={(e) => on({ telefone: e.target.value })} placeholder="55 99165-2957" /></div>
      </div>
      <div className="grid grid-cols-[150px_1fr_70px] gap-3">
        <div>
          <label className={label}>CEP{cepMsg === 'buscando' && <span className="text-gray-500"> · buscando…</span>}{cepMsg === 'erro' && <span className="text-yellow-500"> · não encontrado</span>}</label>
          <input className={mark(req(p.cep) || (!!p.cep.trim() && !cepValido(p.cep)))} value={p.cep} onChange={(e) => onCep(e.target.value)} inputMode="numeric" placeholder="00000-000" />
        </div>
        <div><label className={label}>Cidade</label><input className={mark(req(p.cidade))} value={p.cidade} onChange={(e) => on({ cidade: e.target.value })} placeholder="preenche pelo CEP" /></div>
        <div><label className={label}>UF</label><input className={mark(req(p.uf))} value={p.uf} onChange={(e) => on({ uf: e.target.value })} maxLength={2} placeholder="RS" /></div>
      </div>
      <div className="grid grid-cols-[1fr_150px] gap-3">
        <div><label className={label}>Endereço (rua, nº, compl.)</label><input className={mark(req(p.endereco))} value={p.endereco} onChange={(e) => on({ endereco: e.target.value })} /></div>
        <div><label className={label}>Bairro</label><input className={mark(req(p.bairro))} value={p.bairro} onChange={(e) => on({ bairro: e.target.value })} /></div>
      </div>
    </div>
  )
}

type Campos = Record<string, string>
type Resposta = {
  campos: Campos
  dados_lote?: { matricula: string; area: string; onus: string }
  dados_banco_empresa?: string
  corretor_nome?: string | null
  dados_banco_corretor?: string
  corretor_faltando?: string[]   // campos do corretor que faltam no cadastro (pedir pra preencher)
  proprietario?: string
  tem_corretor?: boolean
  _calc?: Record<string, string>
}

// Rótulos dos campos do corretor que podem faltar (pra pedir na hora do contrato).
const LABEL_CORRETOR: Record<string, string> = {
  nome: 'Nome', cpf: 'CPF / CNPJ', creci: 'CRECI',
  endereco: 'Endereço', bairro: 'Bairro', cidade: 'Cidade', uf: 'UF', cep: 'CEP',
  telefone: 'Telefone', email: 'E-mail', dados_bancarios: 'PIX / dados bancários',
}

// ── Rascunho: NUNCA perder o que foi digitado se a pessoa fechar/sair da página ──
// Persistido em localStorage POR LOTE (sobrevive a fechar o modal, recarregar a página
// e sair do navegador pra buscar informação). Limpo só quando o contrato é gerado.
type Rascunho = {
  c1: Pessoa; temC2: boolean; c2: Pessoa
  dataEntrada: string; dataPrimParcela: string; parcelaManual: boolean
  temCorretor: boolean; corretorBusca: string
  corretorOverride?: Record<string, string>
}
const rascunhoKey = (emp: string, lote: string) => `contrato_rascunho_${emp}__${lote}`
function lerRascunho(key: string): Partial<Rascunho> | null {
  try { const s = localStorage.getItem(key); return s ? (JSON.parse(s) as Partial<Rascunho>) : null } catch { return null }
}
function salvarRascunho(key: string, r: Rascunho) {
  try { localStorage.setItem(key, JSON.stringify(r)) } catch { /* localStorage indisponível/cheio */ }
}
function limparRascunho(key: string) {
  try { localStorage.removeItem(key) } catch { /* */ }
}

export default function Contrato({ sim, onClose }: { sim: SimParaContrato; onClose: () => void }) {
  // O tipo é definido na SIMULAÇÃO (à vista sai da simulação à vista). Aqui é só reflexo.
  const tipo: 'aprazo' | 'avista' = sim.avista ? 'avista' : 'aprazo'

  // Rascunho salvo deste lote — carregado UMA vez ao abrir (não perde o que foi digitado).
  const draftKey = rascunhoKey(sim.empreendimento, sim.num_lote)
  const [rasc] = useState<Partial<Rascunho> | null>(() => lerRascunho(draftKey))

  const [c1, setC1] = useState<Pessoa>(() => ({ ...pessoaVazia(), ...(rasc?.c1 ?? {}) }))
  const [temC2, setTemC2] = useState(() => rasc?.temC2 ?? false)
  const [c2, setC2] = useState<Pessoa>(() => ({ ...pessoaVazia(), ...(rasc?.c2 ?? {}) }))
  const [dataEntrada, setDataEntrada] = useState(() => rasc?.dataEntrada ?? hojeISO())
  const [dataPrimParcela, setDataPrimParcela] = useState(() => rasc?.dataPrimParcela ?? vencimentoISO(hojeISO(), 10)) // data da 1ª parcela (à prazo) — editável
  const [parcelaManual, setParcelaManual] = useState(() => rasc?.parcelaManual ?? false) // usuário editou a data da 1ª parcela?
  const [temCorretor, setTemCorretor] = useState(() => rasc?.temCorretor ?? false)
  const [corretorBusca, setCorretorBusca] = useState(() => rasc?.corretorBusca ?? '')
  // Campos do corretor preenchidos na hora quando faltam no cadastro (usado só neste contrato).
  const [corretorOverride, setCorretorOverride] = useState<Record<string, string>>(() => rasc?.corretorOverride ?? {})
  // ── Comissão parcelada (opção nova) ── Entrada do corretor na assinatura + resto parcelado/numa data.
  // A "Entrada Young" (empresa) é a entrada da simulação (sim.resumo.entrada); a comissão é à PARTE.
  const [comissaoParc, setComissaoParc] = useState(false)
  const [entradaCorretor, setEntradaCorretor] = useState('')          // parte da comissão na assinatura
  const [comFormaResto, setComFormaResto] = useState<'parcelado' | 'data'>('parcelado')
  const [comParcelas, setComParcelas] = useState('')                  // nº de parcelas do resto
  const [comPrimVenc, setComPrimVenc] = useState('')                  // 1ª parcela do resto (ISO)
  const [comDataUnica, setComDataUnica] = useState('')                // data única do resto (ISO)
  const [fluxoEmpresa, setFluxoEmpresa] = useState<'paralelo' | 'depois'>('paralelo')

  const [carregando, setCarregando] = useState(false)
  const [gerando, setGerando] = useState(false)
  const [erro, setErro] = useState<string | null>(null)
  const [res, setRes] = useState<Resposta | null>(null)
  const [linkDoc, setLinkDoc] = useState<string | null>(null)
  const [tentou, setTentou] = useState(false) // já tentou pré-visualizar/gerar? (marca obrigatórios vazios)
  // Reserva do lote (sistema de Reservas): aviso de quem reservou + autopreenchimento.
  const [reservaInfo, setReservaInfo] = useState<{ reservado: boolean; reserva: Record<string, unknown> | null; foi_voce?: boolean } | null>(null)
  const [avisoReserva, setAvisoReserva] = useState<string | null>(null) // bloqueio ao gerar (pede confirmação)
  const [reservaPreenchida, setReservaPreenchida] = useState(false)

  // ── Vínculo com o Pingolead (CRM) ── acha o negócio que já existe lá, puxa os dados do cliente,
  // e ao gerar o contrato devolve os dados da venda (lote, preço, entrada, link, bônus) pro negócio.
  type NegocioPingo = { id: string; nome: string; email: string | null; telefone: string | null; empreendimento: string | null; status: string; numero_lote: string | null }
  const [vincBusca, setVincBusca] = useState('')
  const [vincResultados, setVincResultados] = useState<NegocioPingo[]>([])
  const [vincSel, setVincSel] = useState<{ id: string; nome: string } | null>(null)
  const [vincBuscando, setVincBuscando] = useState(false)
  const [vincMsg, setVincMsg] = useState<string>('')

  // Enquanto o vendedor não mexer na data da 1ª parcela, ela acompanha a entrada
  // (dia 10 do mês seguinte). Se ele escolher outra data, respeita a escolha.
  useEffect(() => {
    if (!parcelaManual && dataEntrada) setDataPrimParcela(vencimentoISO(dataEntrada, 10))
  }, [dataEntrada, parcelaManual])

  // Salva o rascunho a cada mudança — pra NUNCA perder o que já foi escrito se a pessoa
  // fechar o modal, recarregar ou sair da página pra buscar alguma informação.
  useEffect(() => {
    salvarRascunho(draftKey, { c1, temC2, c2, dataEntrada, dataPrimParcela, parcelaManual, temCorretor, corretorBusca, corretorOverride })
  }, [draftKey, c1, temC2, c2, dataEntrada, dataPrimParcela, parcelaManual, temCorretor, corretorBusca, corretorOverride])

  // Ao abrir, consulta se o lote tem reserva (só responde p/ empreendimentos que usam Reservas).
  // Serve pro aviso de quem reservou e pro botão de autopreencher — não bloqueia nada aqui.
  useEffect(() => {
    let cancel = false
    ;(async () => {
      try {
        const { data, error } = await supabase.functions.invoke('gerar-contrato', {
          body: { empreendimento: sim.empreendimento, num_lote: sim.num_lote, so_reserva: true },
        })
        if (!cancel && !error && data && (data.reservado || data.reserva)) {
          setReservaInfo({ reservado: !!data.reservado, reserva: data.reserva ?? null, foi_voce: !!data.foi_voce })
        }
      } catch { /* sem reserva/indisponível — segue normal */ }
    })()
    return () => { cancel = true }
  }, [sim.empreendimento, sim.num_lote])

  // Joga os dados da reserva no comprador 1 (e no 2, se a reserva tiver 2º titular).
  function preencherDaReserva() {
    const r = reservaInfo?.reserva
    if (!r) return
    setC1((v) => ({ ...v, ...reservaParaPessoa(r) }))
    if (String(r.nome_secundario ?? '').trim()) {
      setTemC2(true)
      setC2((v) => ({ ...v, ...reservaSecundarioParaPessoa(r) }))
    }
    setReservaPreenchida(true)
  }

  // Comissão total (herdada da simulação) + cronograma do parcelamento (modo comissão parcelada).
  const comissaoTotal = round2(sim.comissao ?? 0)
  const cronComissao = (() => {
    if (!(temCorretor && comissaoParc && comissaoTotal > 0)) return null
    const ent = Math.min(round2(parseFloat(entradaCorretor.replace(',', '.')) || 0), comissaoTotal)
    const saldo = round2(comissaoTotal - ent)
    const itens: { iso: string; data_str: string; valor: number }[] = []
    if (saldo > 0.004) {
      if (comFormaResto === 'data') {
        if (comDataUnica) itens.push({ iso: comDataUnica, data_str: brDate(comDataUnica), valor: saldo })
      } else {
        const n = Math.min(Math.max(0, Math.floor(Number(comParcelas) || 0)), 10) // teto 10x (comissão nunca em 30x)
        if (n > 0 && comPrimVenc) {
          const parc = round2(saldo / n)
          for (let i = 0; i < n; i++) {
            const iso = addMesesISO(comPrimVenc, i)
            itens.push({ iso, data_str: brDate(iso), valor: i === n - 1 ? round2(saldo - parc * (n - 1)) : parc })
          }
        }
      }
    }
    const somado = round2(ent + itens.reduce((s, x) => s + x.valor, 0))
    const fecha = Math.abs(somado - comissaoTotal) < 0.02 && (saldo <= 0.004 || itens.length > 0)
    const ultimaData = itens.length ? itens[itens.length - 1].iso : (ent > 0 ? dataEntrada : '')
    return { total: comissaoTotal, entrada: ent, saldo, itens, somado, fecha, ultimaData }
  })()

  // Fluxo "depois": a 1ª parcela do LOTE começa só após a última da comissão (ajusta só a DATA — não mexe no cálculo).
  useEffect(() => {
    if (!comissaoParc) return
    if (fluxoEmpresa === 'depois' && cronComissao?.ultimaData) {
      const prox = addMesesISO(cronComissao.ultimaData, 1)
      if (prox) { setParcelaManual(true); setDataPrimParcela(prox) }
    } else if (fluxoEmpresa === 'paralelo') {
      setParcelaManual(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [comissaoParc, fluxoEmpresa, cronComissao?.ultimaData])

  function montarBody(gerar: boolean, confirmarReserva = false): Record<string, unknown> {
    const body: Record<string, unknown> = {
      tipo_contrato: tipo,
      empreendimento: sim.empreendimento,
      num_lote: sim.num_lote,
      reserva_confirmada: confirmarReserva, // libera gerar mesmo com lote reservado (após o aviso)
      valor_lote_av: sim.resumo.valor_lote_av,
      entrada_bruta: tipo === 'avista' ? sim.resumo.valor_lote_av : sim.resumo.entrada,
      parcela_mensal: sim.resumo.parcela_mensal,
      prazo_meses: sim.resumo.prazo_meses,
      itbi: sim.resumo.itbi,
      cartorio: sim.resumo.cartorio,
      total_parcelas: sim.resumo.total_parcelas,
      reforcos: sim.reforcos.map((r) => ({ valor: Number(r.valor), data_str: r.data_str })),
      data_entrada: brDate(dataEntrada),
      data_primeiro_vencimento: tipo === 'aprazo' ? brDate(dataPrimParcela) : '',
      Qualificacao_Clientes: temC2 ? `${qualificar(c1, true)}\n${qualificar(c2, true)}` : qualificar(c1, false),
      ...(() => {
        // Partes que assinam: comprador(es) + cônjuge que também assina (anuente não entra aqui).
        const partes: string[] = [c1.nome.trim()]
        if (ehCasado(c1.estadoCivil) && c1.conjugeAssina && c1.conjuge.nome.trim()) partes.push(c1.conjuge.nome.trim())
        if (temC2) {
          partes.push(c2.nome.trim())
          if (ehCasado(c2.estadoCivil) && c2.conjugeAssina && c2.conjuge.nome.trim()) partes.push(c2.conjuge.nome.trim())
        }
        const f = partes.filter(Boolean)
        return { Comprador1: f[0] || '', Comprador2: f.slice(1).join(' e ') }
      })(),
      tem_corretor: temCorretor,
      gerar,
    }
    if (temCorretor) body.corretor_busca = corretorBusca.trim()
    // Campos do corretor preenchidos na hora (quando faltavam no cadastro) — só os não-vazios.
    if (temCorretor) {
      const ov = Object.fromEntries(Object.entries(corretorOverride).filter(([, v]) => (v ?? '').trim()))
      if (Object.keys(ov).length) body.corretor_override = ov
    }
    // Bônus herdado da simulação (não é redigitado aqui). Só entra no contrato com corretor.
    if (temCorretor) body.bonus_comissao = Number(sim.bonus) || 0
    // Modo comissão parcelada: entrada do corretor na assinatura + cronograma do resto (datas/valores).
    if (temCorretor && comissaoParc && cronComissao) {
      body.comissao_corretor_parcelada = true
      body.entrada_corretor = cronComissao.entrada
      body.comissao_itens = cronComissao.itens.map((x) => ({ valor: x.valor, data_str: x.data_str }))
      body.fluxo_empresa = fluxoEmpresa
    }
    return body
  }

  async function chamar(gerar: boolean, confirmarReserva = false) {
    // VP: com corretor → gerar-contrato-corretor-vp (comissão pela tabela, à parte);
    // sem corretor → gerar-contrato-vp (lê o preço de VP, sem comissão). As de produção ficam intocadas.
    const fn = temCorretor ? 'gerar-contrato-corretor-vp' : 'gerar-contrato-vp'
    const { data, error } = await supabase.functions.invoke(fn, { body: montarBody(gerar, confirmarReserva) })
    if (error) {
      let msg = error.message
      try {
        const ctx = (error as { context?: Response }).context
        if (ctx && typeof ctx.json === 'function') { const c = await ctx.json(); msg = c?.mensagem || c?.erro || msg }
      } catch { /* mantém msg */ }
      throw new Error(msg)
    }
    if (data?.erro) throw new Error((data.mensagem || data.erro) + (data.detalhe ? ' — ' + data.detalhe : ''))
    return data
  }

  // Junta os problemas dos compradores (+ corretor) antes de tocar no contrato.
  function validar(): string | null {
    const probs = [
      ...problemasPessoa(c1, 'Comprador 1'),
      ...(temC2 ? problemasPessoa(c2, 'Comprador 2') : []),
    ]
    if (temCorretor && !corretorBusca.trim()) probs.push('Informe o CPF/CNPJ ou nome do corretor.')
    if (!dataEntrada) probs.push('Informe a data da entrada.')
    else if (dataEntrada < hojeISO() || dataEntrada > hojeMaisDiasISO(7)) probs.push('Data da entrada deve ser entre hoje e 7 dias (regra da Young).')
    if (tipo === 'aprazo') {
      if (!dataPrimParcela) probs.push('Informe a data da 1ª parcela.')
      else if (dataPrimParcela <= dataEntrada) probs.push('A data da 1ª parcela deve ser depois da entrada.')
    }
    return probs.length ? probs.join('\n') : null
  }

  async function preVisualizar() {
    setErro(null); setRes(null); setLinkDoc(null); setTentou(true)
    const v = validar()
    if (v) return setErro(v)
    setCarregando(true)
    try {
      setRes(await chamar(false) as Resposta)
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'Falha ao montar o contrato.')
    } finally {
      setCarregando(false)
    }
  }

  // Busca negócios no Pingo por nome/telefone (edge pingo-vinculo).
  async function buscarNegociosPingo() {
    const q = vincBusca.trim()
    if (q.length < 2) { setVincMsg('Digite ao menos 2 letras ou alguns dígitos do telefone.'); return }
    setVincBuscando(true); setVincMsg(''); setVincResultados([])
    try {
      const { data, error } = await supabase.functions.invoke('pingo-vinculo', { body: { acao: 'buscar', q } })
      if (error) throw new Error(error.message)
      const negs = (data?.negocios ?? []) as NegocioPingo[]
      setVincResultados(negs)
      if (!negs.length) setVincMsg('Nenhum negócio encontrado no Pingo com esse nome/telefone.')
    } catch (e) {
      setVincMsg(e instanceof Error ? e.message : 'Falha ao buscar no Pingo.')
    } finally {
      setVincBuscando(false)
    }
  }

  // Liga o contrato ao negócio escolhido e puxa o que o Pingo já tem (sem sobrescrever o que já foi digitado).
  function escolherNegocioPingo(n: NegocioPingo) {
    setVincSel({ id: n.id, nome: n.nome })
    setVincResultados([]); setVincBusca(''); setVincMsg('')
    setC1((p) => ({
      ...p,
      nome: p.nome.trim() ? p.nome : (n.nome ?? ''),
      email: p.email.trim() ? p.email : (n.email ?? ''),
      telefone: p.telefone.trim() ? p.telefone : (n.telefone ?? ''),
    }))
  }

  async function gerarDocumento(confirmarReserva = false) {
    setErro(null); setLinkDoc(null); setTentou(true); setAvisoReserva(null)
    const v = validar()
    if (v) return setErro(v)
    // Não gera se faltar algum dado do corretor que o cadastro não tem e não foi preenchido.
    const faltam = (res?.corretor_faltando ?? []).filter((k) => !(corretorOverride[k] ?? '').trim())
    if (faltam.length) return setErro('Preencha os dados do corretor que faltam: ' + faltam.map((k) => LABEL_CORRETOR[k] ?? k).join(', ') + '.')
    setGerando(true)
    try {
      const data = await chamar(true, confirmarReserva)
      // Lote reservado e ainda não confirmado: o servidor recusa e pede confirmação (só aviso).
      if (data?.requer_confirmacao) {
        setReservaInfo({ reservado: true, reserva: (data.reserva ?? null) as Record<string, unknown> | null, foi_voce: !!data.foi_voce })
        setAvisoReserva(String(data.mensagem || 'Este lote está reservado.'))
        return
      }
      if (data?.link) {
        setLinkDoc(data.link as string); limparRascunho(draftKey)
        // Devolve os dados da venda pro negócio do Pingo (se o consultor vinculou um). Não bloqueia:
        // o contrato já foi gerado; se o Pingo falhar, só avisa.
        if (vincSel) {
          try {
            const { data: vr, error: ve } = await supabase.functions.invoke('pingo-vinculo', {
              body: {
                acao: 'preencher',
                deal_id: vincSel.id,
                numero_lote: sim.num_lote,
                preco_lote: sim.resumo.valor_lote_av,
                valor_entrada: sim.resumo.entrada,
                avista: !!sim.avista,
                link_contrato: data.link,
                bonus_corretor: sim.bonus ?? null,
                vendedor_interno: !temCorretor,
              },
            })
            if (ve) setVincMsg('Contrato gerado, mas não consegui atualizar o Pingo: ' + ve.message)
            else if (vr?.ok) setVincMsg('✓ Dados da venda enviados pro Pingo' + (vr.responsavel_pendente ? ' — falta só escolher "quem vendeu" lá.' : '.'))
          } catch (e) {
            setVincMsg('Contrato gerado, mas não consegui atualizar o Pingo: ' + (e instanceof Error ? e.message : ''))
          }
        }
      }
      else setErro('Documento gerado, mas sem link de retorno.')
    } catch (e) {
      setErro(e instanceof Error ? e.message : 'Falha ao gerar o documento.')
    } finally {
      setGerando(false)
    }
  }

  const campo = 'w-full bg-[#0d0d0d] border border-[#333] rounded-lg px-3 py-1.5 text-white text-sm placeholder:text-gray-600 focus:border-[#fe5009] focus:outline-none'
  const label = 'block text-[11px] font-medium text-gray-400 mb-1'
  const secao = 'font-display text-white text-xs uppercase tracking-wide text-gray-400'
  const req = <span className="text-[#fe5009]">*</span>
  const r = sim.resumo
  // Valores herdados da simulação (backend) — com fallback defensivo p/ simulações antigas.
  // A última parcela usa a MESMA fórmula do gerar-contrato, então prévia e contrato batem.
  const ultimaParcela = r.ultima_parcela ?? (r.prazo_meses > 1 ? Math.round((r.total_parcelas - r.parcela_mensal * (r.prazo_meses - 1)) * 100) / 100 : r.parcela_mensal)
  const totalAvista = r.total_pago ?? (r.valor_lote_av + r.itbi + r.cartorio)

  return (
    <div className="fixed inset-0 z-50 bg-black/70 overflow-y-auto p-4 sm:p-8">
      <div className="mx-auto max-w-2xl bg-[#141414] border border-[#262626] rounded-2xl p-6 space-y-5">
        {/* Cabeçalho */}
        <div className="flex items-start justify-between">
          <div>
            <h2 className="font-display text-white text-lg">Gerar contrato</h2>
            <p className="text-sm text-gray-400">{sim.empreendimento} · Lote {sim.num_lote}</p>
            <p className="text-[11px] text-[#26e0a3] mt-1">✓ Rascunho salvo automaticamente — pode sair e voltar sem perder o que digitou.</p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-white text-xl leading-none">✕</button>
        </div>

        {/* Aviso de reserva — lote já reservado no sistema de Reservas (ex: Fase 2) */}
        {reservaInfo?.reservado && reservaInfo.reserva && (
          <div className="rounded-lg border border-yellow-500/50 bg-yellow-500/10 p-3 space-y-2">
            <p className="text-sm text-yellow-200">
              ⚠️ <span className="font-semibold">Lote reservado</span>{reservaInfo.foi_voce ? ' por você' : ''} no sistema de reservas.
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[12px]">
              <div><p className="text-yellow-200/60">Cliente</p><p className="text-yellow-100">{String(reservaInfo.reserva.nome ?? '—')}</p></div>
              <div><p className="text-yellow-200/60">CPF</p><p className="text-yellow-100">{String(reservaInfo.reserva.cpf ?? '—')}</p></div>
              <div><p className="text-yellow-200/60">Tipo</p><p className="text-yellow-100">{String(reservaInfo.reserva.tipo ?? 'Reserva')}</p></div>
              <div><p className="text-yellow-200/60">Reservado por</p><p className="text-yellow-100">{String(reservaInfo.reserva.responsavel_reserva ?? reservaInfo.reserva.criado_por_email ?? '—')}</p></div>
            </div>
            {!reservaPreenchida ? (
              <button type="button" onClick={preencherDaReserva} className="text-xs font-medium bg-yellow-500/20 hover:bg-yellow-500/30 border border-yellow-500/50 text-yellow-100 px-3 py-1.5 rounded-lg">
                Preencher dados do comprador com a reserva
              </button>
            ) : (
              <p className="text-[11px] text-yellow-200/80">✓ Dados preenchidos da reserva — confira e complete bairro/UF/CEP{String(reservaInfo.reserva.nome_secundario ?? '').trim() ? '. A reserva tem um 2º titular: confira se é comprador ou cônjuge.' : '.'}</p>
            )}
          </div>
        )}

        {/* Vínculo com o Pingolead — acha o negócio que já existe e devolve a venda pra lá ao gerar */}
        <div className="rounded-lg border border-[#262626] bg-[#0f1520] p-3 space-y-2">
          <p className="text-[11px] uppercase tracking-wide text-gray-400">Negócio no Pingolead</p>
          {vincSel ? (
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm text-gray-200">✓ Vinculado: <span className="text-white font-medium">{vincSel.nome}</span></p>
              <button type="button" onClick={() => { setVincSel(null); setVincMsg('') }} className="text-[11px] text-gray-400 hover:text-white underline">trocar</button>
            </div>
          ) : (
            <>
              <div className="flex gap-2">
                <input
                  className={campo}
                  value={vincBusca}
                  onChange={(e) => setVincBusca(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); buscarNegociosPingo() } }}
                  placeholder="Buscar por nome ou telefone do cliente"
                />
                <button type="button" onClick={buscarNegociosPingo} disabled={vincBuscando} className="shrink-0 bg-[#1a1a1a] border border-[#333] text-gray-200 px-3 rounded-lg text-xs font-medium hover:border-[#fe5009] disabled:opacity-50">
                  {vincBuscando ? '...' : 'Buscar'}
                </button>
              </div>
              {vincResultados.length > 0 && (
                <div className="max-h-48 overflow-y-auto divide-y divide-[#222] rounded-lg border border-[#222]">
                  {vincResultados.map((n) => (
                    <button type="button" key={n.id} onClick={() => escolherNegocioPingo(n)} className="w-full text-left px-3 py-2 hover:bg-[#1a1a1a]">
                      <p className="text-sm text-gray-100">{n.nome}</p>
                      <p className="text-[11px] text-gray-500">{[n.telefone, n.empreendimento, n.numero_lote ? 'Lote ' + n.numero_lote : null].filter(Boolean).join(' · ') || '—'}</p>
                    </button>
                  ))}
                </div>
              )}
              <p className="text-[10px] text-gray-600">Liga este contrato ao negócio que já existe no Pingo: puxa os dados do cliente e, ao gerar, devolve a venda (lote, preço, entrada, link e bônus) pra lá.</p>
            </>
          )}
          {vincMsg && <p className="text-[11px] text-gray-400">{vincMsg}</p>}
        </div>

        {/* Resumo da simulação (o que está sendo contratado) */}
        <div className="rounded-lg bg-[#0d0d0d] border border-[#262626] p-3">
          <p className={label + ' mb-2'}>Resumo da simulação</p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
            <div><p className="text-gray-500 text-[11px]">Valor à vista</p><p className="text-white">{brl(r.valor_lote_av)}</p></div>
            {tipo === 'avista' ? (
              <>
                <div><p className="text-gray-500 text-[11px]">ITBI + Cartório</p><p className="text-white">{brl(r.itbi + r.cartorio)}</p></div>
                <div className="sm:col-span-2"><p className="text-gray-500 text-[11px]">Total à vista</p><p className="text-white">{brl(totalAvista)}</p></div>
              </>
            ) : (
              <>
                <div><p className="text-gray-500 text-[11px]">Entrada</p><p className="text-white">{brl(r.entrada)}</p></div>
                <div><p className="text-gray-500 text-[11px]">Parcelas</p><p className="text-white">{r.prazo_meses}x {brl(r.parcela_mensal)}{r.prazo_meses > 1 && Math.abs(ultimaParcela - r.parcela_mensal) >= 0.005 ? <span className="text-gray-500 text-[11px]"> · última {brl(ultimaParcela)}</span> : null}</p></div>
                <div><p className="text-gray-500 text-[11px]">ITBI + Cartório</p><p className="text-white">{brl(r.itbi + r.cartorio)}</p></div>
              </>
            )}
          </div>
        </div>

        <p className="text-xs text-gray-500">
          Matrícula, área, ônus, vendedora, dados bancários e corretor são buscados automaticamente no sistema. Preencha só o que segue:
        </p>

        {/* Tipo (definido na simulação) */}
        <div>
          <p className={label}>Tipo de contrato</p>
          <span className={`inline-block text-sm px-3 py-1.5 rounded-lg border ${tipo === 'avista' ? 'border-[#26e0a3]/40 text-[#26e0a3] bg-[#26e0a3]/10' : 'border-[#fe5009]/40 text-[#fe5009] bg-[#fe5009]/10'}`}>
            {tipo === 'avista' ? 'À vista (pagamento único)' : 'À prazo (financiamento)'}
          </span>
        </div>

        {/* Compradores — campo a campo (a qualificação é montada automaticamente) */}
        <div className="space-y-3">
          <h3 className={secao}>Comprador 1 {req}</h3>
          <PessoaCampos p={c1} on={(patch) => setC1((v) => ({ ...v, ...patch }))} tentou={tentou} />

          <label className="flex items-center gap-2 text-sm text-gray-300 pt-1">
            <input type="checkbox" checked={temC2} onChange={(e) => setTemC2(e.target.checked)} />
            Adicionar comprador 2
          </label>
          {temC2 && (
            <div className="space-y-3 pt-1">
              <h3 className={secao}>Comprador 2</h3>
              <PessoaCampos p={c2} on={(patch) => setC2((v) => ({ ...v, ...patch }))} tentou={tentou} />
            </div>
          )}
        </div>

        {/* Pagamento */}
        <div className="space-y-3">
          <h3 className={secao}>Datas de pagamento</h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={label}>Data da entrada <span className="text-gray-600">(hoje até +7 dias)</span></label>
              <input type="date" min={hojeISO()} max={hojeMaisDiasISO(7)} className={campo + (dataEntrada && (dataEntrada < hojeISO() || dataEntrada > hojeMaisDiasISO(7)) ? ' border-red-500/60' : '')} value={dataEntrada} onChange={(e) => setDataEntrada(e.target.value)} />
            </div>
            {tipo === 'aprazo' && (
              <div>
                <label className={label}>Data da 1ª parcela</label>
                <input type="date" min={dataEntrada || hojeISO()} className={campo + (dataPrimParcela && dataPrimParcela <= dataEntrada ? ' border-red-500/60' : '')} value={dataPrimParcela} onChange={(e) => { setParcelaManual(true); setDataPrimParcela(e.target.value) }} />
                <p className="text-[11px] text-gray-500 mt-1">Pode ficar depois dos reforços (ex: entrada em reforços até dez., 1ª parcela em jan.).</p>
              </div>
            )}
          </div>
          {sim.reforcos.length > 0 && (
            <p className="text-xs text-gray-500">Reforços (da simulação): {sim.reforcos.map((x) => `${x.data_str || 'mês ' + x.mes} (${brl(Number(x.valor))})`).join(', ')}</p>
          )}
        </div>

        {/* Intermediação */}
        <div className="space-y-3">
          <h3 className={secao}>Intermediação</h3>
          <label className="flex items-center gap-2 text-sm text-gray-300">
            <input type="checkbox" checked={temCorretor} onChange={(e) => setTemCorretor(e.target.checked)} />
            Tem corretor / imobiliária externa
          </label>
          {temCorretor && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-end gap-3">
                <div className="flex-1 min-w-[220px]">
                  <label className={label}>Corretor — CPF/CNPJ ou nome {req}</label>
                  <input className={campo} value={corretorBusca} onChange={(e) => setCorretorBusca(e.target.value)} placeholder="ex: 026.996.530-04 ou João da Silva" />
                </div>
                {(sim.bonus ?? 0) > 0 && (
                  <div className="w-full text-[11px] text-gray-400">Bônus da simulação: <span className="text-gray-200">{brl(sim.bonus ?? 0)}</span> — aplicado nos honorários do corretor.</div>
                )}
              </div>

              {/* ── Comissão parcelada (opção nova, isolada) ── */}
              {tipo === 'aprazo' && (
                <label className="flex items-center gap-2 text-sm text-gray-200">
                  <input type="checkbox" checked={comissaoParc} onChange={(e) => setComissaoParc(e.target.checked)} />
                  Parcelar a comissão do corretor <span className="text-[11px] text-gray-500">(entrada do corretor na assinatura + o resto parcelado)</span>
                </label>
              )}

              {comissaoParc && tipo === 'aprazo' && (
                <div className="rounded-xl border border-[#fe5009]/30 bg-[#fe5009]/5 p-4 space-y-4">
                  <div className="grid grid-cols-2 gap-3">
                    <div className="rounded-lg bg-[#0d0d0d] border border-[#262626] p-3">
                      <p className="text-[11px] text-gray-500">Entrada Young (empresa)</p>
                      <p className="text-white text-base font-medium">{brl(sim.resumo.entrada)}</p>
                      <p className="text-[10px] text-gray-600 mt-0.5">Desconta do lote — vem da simulação (mín. R$ 500)</p>
                    </div>
                    <div className="rounded-lg bg-[#0d0d0d] border border-[#fe5009]/30 p-3">
                      <p className="text-[11px] text-gray-500">Comissão total (corretor)</p>
                      <p className="text-[#fe5009] text-base font-medium">{brl(comissaoTotal)}</p>
                      <p className="text-[10px] text-gray-600 mt-0.5">À parte — não sai do lote</p>
                    </div>
                  </div>

                  <div>
                    <label className={label}>Entrada do corretor na assinatura</label>
                    <input className={campo} type="number" step="0.01" min="0" value={entradaCorretor} onChange={(e) => setEntradaCorretor(e.target.value)} placeholder="0,00" />
                    <p className="text-[11px] text-gray-500 mt-1">Quanto da comissão o corretor recebe junto com a entrada. Pode ser 0.</p>
                  </div>

                  {cronComissao && cronComissao.saldo > 0.004 && (
                    <div className="space-y-3">
                      <div>
                        <p className={label}>Resto da comissão ({brl(cronComissao.saldo)})</p>
                        <div className="inline-flex rounded-lg border border-[#333] overflow-hidden">
                          {(['parcelado', 'data'] as const).map((f) => (
                            <button key={f} type="button" onClick={() => setComFormaResto(f)}
                              className={`text-xs px-3 py-1.5 transition-colors ${comFormaResto === f ? 'bg-[#fe5009] text-white' : 'text-gray-400 hover:text-white'}`}>
                              {f === 'parcelado' ? 'Parcelar' : 'Numa data'}
                            </button>
                          ))}
                        </div>
                      </div>
                      {comFormaResto === 'parcelado' ? (
                        <div className="grid grid-cols-2 gap-3">
                          <div><label className={label}>Nº de parcelas <span className="text-gray-500 font-normal">(máx. 10x)</span></label><input className={campo} type="number" min="1" max="10" value={comParcelas} onChange={(e) => setComParcelas((parseInt(e.target.value) || 0) > 10 ? '10' : e.target.value)} placeholder="ex: 3" /></div>
                          <div><label className={label}>1ª parcela</label><input className={campo} type="date" min={hojeISO()} value={comPrimVenc} onChange={(e) => setComPrimVenc(e.target.value)} /></div>
                        </div>
                      ) : (
                        <div><label className={label}>Data do pagamento</label><input className={campo} type="date" min={hojeISO()} value={comDataUnica} onChange={(e) => setComDataUnica(e.target.value)} /></div>
                      )}
                    </div>
                  )}

                  {cronComissao && (
                    <div className="rounded-lg bg-[#0d0d0d] border border-[#262626] p-3 space-y-1.5">
                      <p className={label + ' mb-1'}>Cronograma da comissão</p>
                      {cronComissao.entrada > 0 && (
                        <div className="flex justify-between text-sm"><span className="text-gray-400">Na assinatura ({dataEntrada ? brDate(dataEntrada) : '—'})</span><span className="text-white">{brl(cronComissao.entrada)}</span></div>
                      )}
                      {cronComissao.itens.map((x, i) => (
                        <div key={i} className="flex justify-between text-sm"><span className="text-gray-400">Parcela {i + 1} — {x.data_str}</span><span className="text-white">{brl(x.valor)}</span></div>
                      ))}
                      <div className="flex justify-between text-sm border-t border-[#262626] pt-1.5 mt-1">
                        <span className="text-gray-400">Total lançado / comissão</span>
                        <span className={cronComissao.fecha ? 'text-[#26e0a3]' : 'text-yellow-400'}>{brl(cronComissao.somado)} / {brl(cronComissao.total)}</span>
                      </div>
                      {!cronComissao.fecha && (
                        <p className="text-[11px] text-yellow-400">⚠️ Falta fechar o parcelamento com a comissão total (preencha o nº de parcelas + a 1ª data, ou a data única).</p>
                      )}
                    </div>
                  )}

                  <div>
                    <p className={label}>Parcelas do lote (empresa) começam</p>
                    <div className="inline-flex rounded-lg border border-[#333] overflow-hidden">
                      {([['paralelo', 'Em paralelo'], ['depois', 'Depois da comissão']] as const).map(([v, t]) => (
                        <button key={v} type="button" onClick={() => setFluxoEmpresa(v)}
                          className={`text-xs px-3 py-1.5 transition-colors ${fluxoEmpresa === v ? 'bg-[#fe5009] text-white' : 'text-gray-400 hover:text-white'}`}>{t}</button>
                      ))}
                    </div>
                    <p className="text-[11px] text-gray-500 mt-1">
                      {fluxoEmpresa === 'depois'
                        ? `1ª parcela do lote ajustada pra ${dataPrimParcela ? brDate(dataPrimParcela) : '—'} (após a comissão). Não muda juros nem valor.`
                        : 'A 1ª parcela do lote segue a data normal, em paralelo à comissão.'}
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <button onClick={preVisualizar} disabled={carregando} className="w-full bg-[#fe5009] hover:bg-orange-600 disabled:opacity-50 transition text-white font-medium py-2.5 rounded-lg">
          {carregando ? 'Montando…' : 'Pré-visualizar contrato'}
        </button>
        {erro && <p className="text-sm text-red-400 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2 whitespace-pre-wrap">{erro}</p>}

        {/* Conferência + prévia */}
        {res && (
          <div className="space-y-4 border-t border-[#262626] pt-4">
            {/* Dados buscados no sistema — para conferência */}
            <div className="rounded-lg border border-[#004ebf]/30 bg-[#004ebf]/5 p-3">
              <p className={label + ' mb-2'}>Dados buscados no sistema — confira</p>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
                <div><p className="text-gray-500 text-[11px]">Matrícula</p><p className="text-white">{res.dados_lote?.matricula || '—'}</p></div>
                <div><p className="text-gray-500 text-[11px]">Área</p><p className="text-white">{res.dados_lote?.area || '—'}</p></div>
                <div><p className="text-gray-500 text-[11px]">Ônus</p><p className="text-white">{res.dados_lote?.onus || '—'}</p></div>
                <div><p className="text-gray-500 text-[11px]">Vendedora</p><p className="text-white capitalize">{res.proprietario || '—'} <span className="text-gray-600 text-[11px]">(do template)</span></p></div>
                {res.tem_corretor && <div><p className="text-gray-500 text-[11px]">Corretor</p><p className="text-white">{res.corretor_nome || '—'}</p></div>}
              </div>
              {res.dados_banco_empresa && (
                <p className="text-[11px] text-gray-500 mt-2">Dados bancários: <span className="text-gray-300">{res.dados_banco_empresa}</span></p>
              )}
              {res.tem_corretor && (res.corretor_faltando?.length ?? 0) > 0 && (
                <div className="mt-3 rounded-lg border border-yellow-500/50 bg-yellow-500/10 p-3 space-y-2">
                  <p className="text-[11px] text-yellow-300">⚠️ Faltam dados do corretor no cadastro. Preencha para gerar <span className="text-yellow-200/70">(usado só neste contrato)</span>:</p>
                  <div className="grid grid-cols-2 gap-2">
                    {res.corretor_faltando!.map((k) => (
                      <div key={k}>
                        <label className={label}>{LABEL_CORRETOR[k] ?? k}</label>
                        <input className={campo} value={corretorOverride[k] ?? ''} onChange={(e) => setCorretorOverride((o) => ({ ...o, [k]: e.target.value }))} placeholder={k === 'dados_bancarios' ? 'PIX: 000.000.000-00' : ''} />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Cláusulas montadas */}
            <h3 className={secao}>Prévia das cláusulas</h3>
            {([
              ['Qualificação dos clientes (montada)', res.campos.Qualificacao_Clientes],
              ['3. Valor do Imóvel', res.campos.Valor_Imovel],
              ['4. Forma de Pagamento', res.campos.Forma_de_Pagamento],
              ['11. Honorários', res.campos.Honorarios],
            ] as [string, string][]).map(([k, v]) => (
              <div key={k}>
                <p className="text-xs text-gray-400 mb-1">{k}</p>
                <pre className="whitespace-pre-wrap text-sm text-gray-200 bg-[#0d0d0d] border border-[#262626] rounded-lg p-3 font-sans">{v}</pre>
              </div>
            ))}

            {linkDoc ? (
              <a href={linkDoc} target="_blank" rel="noopener noreferrer" className="block w-full text-center bg-[#00bcbc] hover:brightness-110 transition text-white font-medium py-2.5 rounded-lg">
                ✓ Contrato gerado — abrir no Google Docs
              </a>
            ) : avisoReserva ? (
              <div className="rounded-lg border border-yellow-500/60 bg-yellow-500/10 p-3 space-y-2">
                <p className="text-sm text-yellow-100 whitespace-pre-wrap">⚠️ {avisoReserva}</p>
                <div className="flex gap-2">
                  <button onClick={() => gerarDocumento(true)} disabled={gerando} className="flex-1 bg-[#fe5009] hover:bg-orange-600 disabled:opacity-50 transition text-white font-medium py-2.5 rounded-lg">
                    {gerando ? 'Gerando…' : 'Confirmo, gerar assim mesmo'}
                  </button>
                  <button onClick={() => setAvisoReserva(null)} disabled={gerando} className="px-4 bg-[#1a1a1a] border border-[#333] text-gray-300 rounded-lg text-sm hover:text-white">Cancelar</button>
                </div>
              </div>
            ) : (
              <button onClick={() => gerarDocumento()} disabled={gerando} className="w-full bg-[#fe5009] hover:bg-orange-600 disabled:opacity-50 transition text-white font-medium py-2.5 rounded-lg">
                {gerando ? 'Gerando documento…' : 'Gerar documento no Google Docs'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
