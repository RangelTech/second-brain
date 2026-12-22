// Motor do agente pelo harness do Claude Code (spec 110): escolha do modelo, ambiente do processo e dicionário de ferramentas.
const test = require('node:test')
const assert = require('node:assert/strict')
const m = require('../agente-claude')

test('escolhe o modelo pela regra: Qwen no dia a dia, Claude na expertise (spec 110 §9)', () => {
  // dia a dia: Qwen
  assert.equal(m.escolherModelo('que dia é hoje?', []), m.COMBO.mao)
  assert.equal(m.escolherModelo('crie um arquivo com a lista de compras', []), m.COMBO.mao)
  assert.equal(m.escolherModelo('organize minha pasta de downloads', []), m.COMBO.mao)
  assert.equal(m.escolherModelo('Converta o plano-loja.md em texto puro', []), m.COMBO.mao)
  // expertise: Sonnet
  assert.equal(m.escolherModelo('o site não está funcionando, investiga', []), m.COMBO.agente)
  assert.equal(m.escolherModelo('por quê o app não abre?', []), m.COMBO.agente)
  assert.equal(m.escolherModelo('escreva uma proposta comercial', []), m.COMBO.agente)
  assert.equal(m.escolherModelo('o que tem nessa foto?', [{ caminho: 'a.png' }]), m.COMBO.agente)
  // planejar e montar do zero: Opus
  assert.equal(m.escolherModelo('quero planejar o lançamento do produto', []), m.COMBO.forte)
  assert.equal(m.escolherModelo('x'.repeat(1600), []), m.COMBO.forte)
  assert.equal(m.escolherModelo('faça um plano de vendas e salve em plano.md', []), m.COMBO.forte)
  // "pode" depois de um pedido difícil segue no mesmo modelo; depois do Qwen segue no Qwen
  assert.equal(m.escolherModelo('pode fazer', [], m.COMBO.forte), m.COMBO.forte)
  assert.equal(m.escolherModelo('sim', [], m.COMBO.mao), m.COMBO.mao)
})

test('avalia se o Qwen resolveu (sobe ao Claude quando não)', () => {
  assert.equal(m.avaliarQwen({ texto: '', escritas: 0, falhas: 0, feitas: 0 }), 'vazio')
  assert.equal(m.avaliarQwen({ texto: 'Infelizmente não consigo acessar essa pasta.', escritas: 0, falhas: 1, feitas: 0 }), 'nao_conseguiu')
  assert.equal(m.avaliarQwen({ texto: 'Pronto! Criei o arquivo lista.txt.', escritas: 0, falhas: 0, feitas: 1 }), 'disse_que_fez')
  assert.equal(m.avaliarQwen({ texto: 'Pronto! Criei o arquivo lista.txt.', escritas: 1, falhas: 0, feitas: 2 }), null)
  assert.equal(m.avaliarQwen({ texto: 'Não mexi em nada, só li.', escritas: 0, falhas: 0, feitas: 1 }), null)
  assert.equal(m.avaliarQwen({ texto: 'Tentei de várias formas.', escritas: 0, falhas: 3, feitas: 1 }), 'falhas')
  assert.equal(m.avaliarQwen({ texto: 'A capital da França é Paris.', escritas: 0, falhas: 0, feitas: 0 }), null)
  assert.equal(m.avaliarQwen({ texto: 'Não consegui ler: o arquivo não existe nesta máquina.', escritas: 0, falhas: 1, feitas: 2 }), null)
})

test('ambiente do harness não herda CLAUDE*/ANTHROPIC* da máquina', () => {
  const origem = { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CONFIG_DIR: '/outro', ANTHROPIC_API_KEY: 'sk-de-outra-conta', ANTHROPIC_AUTH_TOKEN: 't' }
  const env = m.ambiente({ config: '/app/claude-home', base: 'http://127.0.0.1:1', chave: 'local', modelo: 'cp-agente', origem })
  assert.equal(env.PATH, '/bin')
  assert.equal(env.CLAUDE_CONFIG_DIR, '/app/claude-home')
  assert.equal(env.ANTHROPIC_API_KEY, 'local')
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1')
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ANTHROPIC_AUTH_TOKEN']) assert.equal(k in env, false, k)
  assert.equal(env.CLAUDE_CODE_ENABLE_TODO_TOOLS, '1')
  assert.equal(env.CLAUDE_CODE_ENABLE_TASKS, '0')
  if (process.platform === 'win32') assert.equal(env.CLAUDE_CODE_USE_POWERSHELL_TOOL, '1')
})

test('dicionário só cita ferramentas nativas que o harness recebe', () => {
  const lista = new Set(m.ferramentas())
  const texto = m.dicionario({ navegador: true, midia: true, memoria: true })
  const nativas = ['Task', 'TodoWrite', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Skill', 'PowerShell', 'Bash']
  for (const n of nativas) if (new RegExp('\\b' + n + '\\b').test(texto)) assert.ok(lista.has(n) || (n === 'Bash' && process.platform === 'win32'), n + ' citada e fora da lista')
  // nomes antigos das skills aparecem traduzidos
  for (const antigo of ['terminal', 'vision_analyze', 'todo', 'clarify', 'web_search', 'skill_view', 'delegate_task']) assert.match(texto, new RegExp('"' + antigo + '"'))
})

test('sistema leva o dicionário', () => {
  const s = m.sistema({ pasta: '/tmp/x', nivel: 1, navegador: true, midia: true, memoria: true })
  assert.match(s, /FERRAMENTAS \(use exatamente estes nomes\)/)
  assert.match(s, /mcp__navegador__navegador_abrir/)
})

test('skills da pessoa (pasta minhas) chegam ao harness e seguem a versão da tela', () => {
  const fs = require('fs')
  const os = require('os')
  const path = require('path')
  const orig = fs.mkdtempSync(path.join(os.tmpdir(), 'minhas-'))
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-'))
  fs.mkdirSync(path.join(orig, 'minha-receita'))
  fs.writeFileSync(path.join(orig, 'minha-receita', 'SKILL.md'), '---\nname: minha-receita\n---\nv1')
  m.espelharMinhas(orig, dest)
  assert.match(fs.readFileSync(path.join(dest, 'minha-receita', 'SKILL.md'), 'utf8'), /v1/)
  fs.writeFileSync(path.join(orig, 'minha-receita', 'SKILL.md'), '---\nname: minha-receita\n---\nv2')
  m.espelharMinhas(orig, dest)
  assert.match(fs.readFileSync(path.join(dest, 'minha-receita', 'SKILL.md'), 'utf8'), /v2/)
})

test('modelo escolhido no seletor fica fixo; combo e Unlimited seguem automáticos (spec 110 §9.2)', () => {
  // automático: a regra escolhe
  assert.equal(m.modeloFixo('principal'), null)
  assert.equal(m.modeloFixo('unl/qwen-abliterated'), null)
  assert.equal(m.modeloFixo('una/unlimited'), null)
  assert.equal(m.modeloFixo(''), null)
  assert.equal(m.modeloFixo(undefined), null)
  // Qwen escolhido: começa e termina no Qwen (cp-mao, sem raciocínio a cada passo)
  assert.equal(m.modeloFixo('una/qwen-abliterated'), m.COMBO.mao)
  assert.equal(m.modeloFixo('una/mao-de-obra'), m.COMBO.mao)
  assert.equal(m.modeloFixo('unl/qwen-abliterated(none)'), m.COMBO.mao)
  // combos do agente e outros modelos: ficam como escolhidos
  assert.equal(m.modeloFixo('cp-forte'), m.COMBO.forte)
  assert.equal(m.modeloFixo('cp-mao'), m.COMBO.mao)
  assert.equal(m.modeloFixo('una/planejamento-medio'), m.COMBO.agente)
  assert.equal(m.modeloFixo('una/planejamento-forte'), m.COMBO.forte)
  assert.equal(m.modeloFixo('una/livre'), m.COMBO.mao)
  assert.equal(m.modeloFixo('una/imagem'), null) // não é modelo de conversa: automático
  assert.equal(m.modeloFixo('cc/claude-sonnet-5-5'), 'cc/claude-sonnet-5-5')
})

test('com modelo fixo o pedido não passa pela regra nem sobe para o Claude', async () => {
  const s = Object.create(m.SessaoClaude.prototype)
  const usados = []
  s.modelo = 'una/qwen-abliterated'
  s.emitir = () => {}
  s.perguntarCom = async (texto, anexos, modelo) => { usados.push(modelo); s.turno = { texto: 'Não consigo fazer isso.', escritas: 0, falhas: 0, feitas: 0 }; return { segundos: 3 } }
  await s.perguntar('o site não está funcionando, investiga e planeje a arquitetura', [])
  assert.deepEqual(usados, [m.COMBO.mao]) // expertise/planejar e "não consigo" não mudam o modelo
  s.perguntarCom = async () => { throw new Error('caiu') }
  await assert.rejects(s.perguntar('oi', []), /caiu/) // erro aparece, não refaz em outro modelo
})
