// Workflows no motor Claude (spec 110): o próprio app agenda e roda, sem o gateway do Hermes.
// Mesmo formato de arquivo do cron do Hermes (<home>/cron/jobs.json + <home>/cron/output/<id>/<data>.md): a tela de Workflows,
// o aviso de "rodou" e a leitura do último resultado continuam iguais. O agente cria e edita um workflow escrevendo no jobs.json
// (o dicionário de ferramentas ensina o formato); o app relê o arquivo a cada conferência.
// Roda enquanto o app está aberto (na bandeja também). Com o computador desligado, o horário perdido roda uma vez ao abrir.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { agendamento, lista, ultimaSaida } = require('./rotinas')

const pastaCron = (home) => path.join(home, 'cron')
const arqJobs = (home) => path.join(pastaCron(home), 'jobs.json')

function ler(home) {
  try {
    const j = JSON.parse(fs.readFileSync(arqJobs(home), 'utf8'))
    return Array.isArray(j) ? j : Array.isArray(j?.jobs) ? j.jobs : []
  } catch {
    return []
  }
}
function gravar(home, jobs) {
  fs.mkdirSync(pastaCron(home), { recursive: true })
  const tmp = arqJobs(home) + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify({ jobs }, null, 2))
  fs.renameSync(tmp, arqJobs(home))
}

// próxima execução depois de `de` (Date). Entende o que a tela gera: "every 30m|2h|1d", "M H * * *|1-5|1,3,5", "once at AAAA-MM-DD HH:MM".
function proxima(sched, de = new Date()) {
  const s = String(sched || '').trim()
  let m = /^every (\d+)([mhd])$/.exec(s)
  if (m) return new Date(de.getTime() + +m[1] * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2]])
  m = /^once (?:at|in) (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(s)
  if (m) {
    const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])
    return d > de ? d : null
  }
  m = /^(\d{1,2}) (\d{1,2}) \* \* (\S+)$/.exec(s)
  if (m) {
    const dias = m[3] === '*' ? [0, 1, 2, 3, 4, 5, 6] : m[3].split(',').flatMap((p) => {
      const r = /^(\d)-(\d)$/.exec(p)
      return r ? Array.from({ length: +r[2] - +r[1] + 1 }, (_, i) => (+r[1] + i) % 7) : [+p % 7]
    })
    for (let i = 0; i <= 7; i++) {
      const d = new Date(de.getFullYear(), de.getMonth(), de.getDate() + i, +m[2], +m[1])
      if (d > de && dias.includes(d.getDay())) return d
    }
  }
  return null
}

// completa o que o agente (ou a tela) escreveu: id, estado e próxima execução
function normalizar(jobs, agora = new Date()) {
  let mudou = false
  for (const j of jobs) {
    if (!j.job_id) { j.job_id = j.id || crypto.randomBytes(6).toString('hex'); mudou = true }
    if (!j.name) { j.name = j.job_id; mudou = true }
    if (j.enabled === undefined) { j.enabled = true; mudou = true }
    if (!j.state) { j.state = 'scheduled'; mudou = true }
    if (j.prompt && !j.prompt_preview) { j.prompt_preview = String(j.prompt).slice(0, 200); mudou = true }
    if (!j.next_run_at && j.state === 'scheduled') {
      const p = proxima(j.schedule, agora)
      j.next_run_at = p ? p.toISOString() : null
      if (!p) j.state = 'completed'
      mudou = true
    }
  }
  return mudou
}

// Primeira abertura no motor Claude: traz os workflows que a pessoa tinha no cron do Hermes (sem eles a 0.7 "perdia" tudo) e
// deixa o jobs.json existindo (vazio), para o agente ler direto em vez de sair procurando pelo disco.
function preparar(home, homeHermes) {
  if (fs.existsSync(arqJobs(home))) return 0
  let antigos = []
  try {
    if (homeHermes) {
      const j = JSON.parse(fs.readFileSync(path.join(homeHermes, 'cron', 'jobs.json'), 'utf8'))
      antigos = (Array.isArray(j) ? j : j.jobs || []).filter((x) => x && (x.prompt || x.prompt_preview) && x.schedule)
    }
  } catch {}
  const jobs = antigos.map((x) => ({
    job_id: x.job_id || x.id,
    name: x.name,
    prompt: x.prompt || x.prompt_preview,
    schedule: typeof x.schedule === 'string' ? x.schedule : x.schedule_display || x.schedule?.expr || '',
    enabled: x.enabled !== false,
    state: x.state === 'paused' ? 'paused' : x.state === 'completed' ? 'completed' : 'scheduled',
  })).filter((x) => x.schedule)
  normalizar(jobs)
  gravar(home, jobs)
  return jobs.length
}

function criar({ app, home, executar, registrar = () => {} }) {
  const rodando = new Set()
  const h = () => home()

  async function disparar(id) {
    if (rodando.has(id)) return
    const jobs = ler(h())
    const j = jobs.find((x) => x.job_id === id)
    if (!j) throw new Error('Workflow não encontrado.')
    rodando.add(id)
    const inicio = new Date()
    let texto = ''
    let erro = null
    try {
      texto = await executar({ id: 'workflow-' + id + '-' + inicio.getTime(), pedido: j.prompt || '', nome: j.name })
    } catch (e) {
      erro = String(e.message || e).slice(0, 300)
    } finally {
      rodando.delete(id)
    }
    const dir = path.join(pastaCron(h()), 'output', String(id).replace(/[^A-Za-z0-9_-]/g, ''))
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, inicio.toISOString().replace(/[:.]/g, '-') + '.md'), `# ${j.name}\n\n## Prompt\n\n${j.prompt || ''}\n\n## Response\n\n${erro ? 'Não deu certo: ' + erro : texto}\n`)
    } catch {}
    // relê: a pessoa pode ter mudado o arquivo enquanto rodava
    const atual = ler(h())
    const k = atual.find((x) => x.job_id === id)
    if (k) {
      k.last_run_at = inicio.toISOString()
      k.last_status = erro ? 'error' : 'ok'
      k.last_error = erro
      const p = /^once /.test(String(k.schedule)) ? null : proxima(k.schedule, new Date())
      k.next_run_at = p ? p.toISOString() : null
      if (!p) k.state = 'completed'
      gravar(h(), atual)
    }
    registrar(`workflow ${id} ${erro ? 'falhou: ' + erro : 'rodou'} em ${Math.round((Date.now() - inicio) / 1000)} s`)
  }

  function conferir() {
    const jobs = ler(h())
    if (normalizar(jobs)) gravar(h(), jobs)
    const agora = Date.now()
    for (const j of jobs) {
      if (j.enabled === false || j.state !== 'scheduled' || !j.next_run_at) continue
      if (new Date(j.next_run_at).getTime() <= agora) disparar(j.job_id).catch(() => {})
    }
  }
  let timer = null
  const api = {
    iniciar() {
      if (timer) return
      setTimeout(conferir, 20000).unref?.()
      timer = setInterval(conferir, 30000)
      timer.unref?.()
    },
    async listar() {
      const jobs = ler(h())
      if (normalizar(jobs)) gravar(h(), jobs)
      return { ok: true, rotinas: lista(jobs), gateway: true }
    },
    async criar({ nome, pedido, frequencia, horario, dias, expressao }) {
      const n = String(nome || '').trim()
      const p = String(pedido || '').trim()
      if (!n || !p) throw new Error('Dê um nome e diga o que o agente deve fazer.')
      const jobs = ler(h())
      const job = { job_id: crypto.randomBytes(6).toString('hex'), name: n.slice(0, 80), prompt: p.slice(0, 4000), schedule: agendamento({ frequencia, horario, dias, expressao }) }
      jobs.push(job)
      normalizar(jobs)
      gravar(h(), jobs)
      return { ok: true, id: job.job_id }
    },
    saida: (id) => ({ ok: true, saida: ultimaSaida(h(), id) }),
    async editar(id, { nome, pedido, frequencia, horario, dias, expressao } = {}) {
      const jobs = ler(h())
      const j = jobs.find((x) => x.job_id === String(id))
      if (!j) throw new Error('Workflow não encontrado.')
      if (nome && String(nome).trim()) j.name = String(nome).trim().slice(0, 80)
      if (pedido && String(pedido).trim()) { j.prompt = String(pedido).trim().slice(0, 4000); j.prompt_preview = j.prompt.slice(0, 200) }
      if (frequencia || expressao) {
        j.schedule = agendamento({ frequencia, horario, dias, expressao })
        j.next_run_at = null
        if (j.state === 'completed') j.state = 'scheduled'
      }
      normalizar(jobs)
      gravar(h(), jobs)
      return { ok: true }
    },
    async rodar(id) {
      disparar(String(id)).catch(() => {})
      return { ok: true }
    },
    async acao(id, acao) {
      const jobs = ler(h())
      const i = jobs.findIndex((x) => x.job_id === String(id))
      if (i < 0) throw new Error('Workflow não encontrado.')
      if (acao === 'remove') jobs.splice(i, 1)
      else if (acao === 'pause') jobs[i].state = 'paused'
      else if (acao === 'resume') { jobs[i].state = 'scheduled'; jobs[i].next_run_at = null }
      else throw new Error('Ação desconhecida.')
      normalizar(jobs)
      gravar(h(), jobs)
      return { ok: true }
    },
    conferir,
    disparar,
  }
  return api
}

module.exports = { criar, proxima, normalizar, ler, preparar }
