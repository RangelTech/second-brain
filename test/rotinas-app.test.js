// Workflows no motor Claude (rotinas-app.js): cálculo do próximo horário, arquivo escrito pelo agente e execução.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const r = require('../rotinas-app')

test('próximo horário', () => {
  const de = new Date(2026, 11, 17, 10, 0) // quinta 10h
  assert.equal(r.proxima('0 8 * * *', de).getDate(), 18)
  assert.equal(r.proxima('0 11 * * *', de).getHours(), 11)
  assert.equal(r.proxima('0 9 * * 1-5', new Date(2026, 11, 18, 10, 0)).getDay(), 1) // sexta 10h -> segunda
  assert.equal(r.proxima('30 18 * * 1,3', de).getDay(), 1)
  assert.equal(r.proxima('every 30m', de).getTime() - de.getTime(), 30 * 60e3)
  assert.equal(r.proxima('once at 2026-12-17 09:00', de), null)
  assert.equal(r.proxima('once at 2026-12-20 09:00', de).getDate(), 20)
})

test('job escrito à mão pelo agente ganha id e próxima execução; roda quando vence e grava o resultado', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-'))
  fs.mkdirSync(path.join(home, 'cron'))
  fs.writeFileSync(path.join(home, 'cron', 'jobs.json'), JSON.stringify({ jobs: [{ name: 'frase', prompt: 'mande uma frase', schedule: 'every 1h' }] }))
  const pedidos = []
  const wf = r.criar({ app: null, home: () => home, executar: async ({ pedido }) => (pedidos.push(pedido), 'Bom dia!') })
  const l = await wf.listar()
  assert.equal(l.rotinas.length, 1)
  assert.ok(l.rotinas[0].id)
  assert.ok(l.rotinas[0].ativa)
  // vence agora
  const jobs = r.ler(home)
  jobs[0].next_run_at = new Date(Date.now() - 1000).toISOString()
  fs.writeFileSync(path.join(home, 'cron', 'jobs.json'), JSON.stringify({ jobs }))
  await wf.disparar(jobs[0].job_id)
  assert.deepEqual(pedidos, ['mande uma frase'])
  const depois = r.ler(home)[0]
  assert.equal(depois.last_status, 'ok')
  assert.ok(new Date(depois.next_run_at) > new Date())
  assert.match(wf.saida(depois.job_id).saida.texto, /## Response\n\nBom dia!/)
  await wf.acao(depois.job_id, 'pause')
  assert.equal((await wf.listar()).rotinas[0].ativa, false)
  await wf.acao(depois.job_id, 'remove')
  assert.equal((await wf.listar()).rotinas.length, 0)
})
