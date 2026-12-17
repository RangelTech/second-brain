// Agente de verdade: cliente ACP (Agent Client Protocol) falando com o Hermes por stdio.
// Um processo por conversa, com sessão contínua, cancelamento e permissões mostradas na tela.
const { spawn, execFile, execFileSync } = require('child_process')
const partidaDireta = require('./partida-direta')
const fs = require('fs')
const os = require('os')
const path = require('path')


// ---- processos do Hermes: matar a ARVORE inteira (o launcher hermes-acp deixa filhos Python e um gateway que seguram travas) ----
function matarArvore(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 }, () => {}) // sem bloquear a janela
    else {
      try { process.kill(-pid, 'SIGKILL') } catch { process.kill(pid, 'SIGKILL') } // filho criado com detached: o grupo inteiro cai
    }
  } catch {}
}
// O gateway de segundo plano do Hermes e FILHO do primeiro agente que o iniciou, mas serve TODOS os chats. Encerrar um chat ocioso com
// matarArvore() derrubava o gateway no meio do turno de outro chat ("Gateway disconnected"). Aqui a arvore da sessao cai, menos o gateway.
function descendentes(raiz) {
  let linhas = ''
  try {
    linhas = process.platform === 'win32'
      ? execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
      : execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', timeout: 10000 })
  } catch { return [] }
  const filhos = new Map()
  for (const l of linhas.split('\n')) {
    const [p, pp] = l.trim().split(/\s+/).map(Number)
    if (!p || !pp) continue
    if (!filhos.has(pp)) filhos.set(pp, [])
    filhos.get(pp).push(p)
  }
  const saida = []
  const pilha = [raiz]
  while (pilha.length) {
    const x = pilha.pop()
    for (const f of filhos.get(x) || []) { saida.push(f); pilha.push(f) }
  }
  return saida
}
function pidDoGateway(home) {
  try {
    const g = JSON.parse(fs.readFileSync(path.join(home, 'gateway.pid'), 'utf8'))
    return g && g.kind === 'hermes-gateway' ? g.pid : 0
  } catch { return 0 }
}
// Assíncrono de propósito: a versão síncrona (PowerShell + um taskkill por processo, segundos cada) rodava na thread principal do Electron e a
// janela ficava "Não está respondendo" quando várias sessões eram encerradas seguidas (visto em 11/11/2026 com as sessões reserva).
// Quem chama não precisa esperar; os testes esperam a promessa.
const execFileP = (cmd, args, timeout) => new Promise((res) => execFile(cmd, args, { encoding: 'utf8', windowsHide: true, timeout }, (e, out) => res(e && !out ? '' : String(out || ''))))
async function descendentesAsync(raiz) {
  const linhas = process.platform === 'win32'
    ? await execFileP('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'], 15000)
    : await execFileP('ps', ['-eo', 'pid=,ppid='], 10000)
  const filhos = new Map()
  for (const l of linhas.split(/\r?\n/)) {
    const [p, pp] = l.trim().split(/\s+/).map(Number)
    if (!p || !pp) continue
    if (!filhos.has(pp)) filhos.set(pp, [])
    filhos.get(pp).push(p)
  }
  const saida = []
  const pilha = [raiz]
  while (pilha.length) {
    const x = pilha.pop()
    for (const f of filhos.get(x) || []) { saida.push(f); pilha.push(f) }
  }
  return saida
}
function matarArvorePoupandoGateway(pid, home) {
  if (!pid) return Promise.resolve()
  const gw = pidDoGateway(home)
  return descendentesAsync(pid)
    .then(async (filhos) => {
      const alvos = [pid, ...filhos].filter((p) => p !== gw)
      for (const p of alvos.reverse()) { // folhas primeiro
        if (process.platform === 'win32') await execFileP('taskkill', ['/PID', String(p), '/F'], 15000)
        else try { process.kill(p, 'SIGKILL') } catch {}
      }
    })
    .catch(() => {})
}

const vivo = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const inicioDoSistema = () => Math.round((Date.now() - os.uptime() * 1000) / 60000) // minuto em que a maquina ligou: pid de antes de reiniciar nao vale
const arquivoPids = (app) => path.join(app.getPath('userData'), 'hermes-pids.json')
function lerPids(app) {
  try {
    const j = JSON.parse(fs.readFileSync(arquivoPids(app), 'utf8'))
    return Math.abs((j.boot || 0) - inicioDoSistema()) <= 1 ? j.pids || [] : [] // tolera 1 min de diferenca no calculo
  } catch { return [] }
}
function gravarPids(app, pids) {
  try { fs.writeFileSync(arquivoPids(app), JSON.stringify({ boot: inicioDoSistema(), pids })) } catch {}
}
function anotarPid(app, pid) { gravarPids(app, [...new Set([...lerPids(app), pid])].slice(-40)) }
function esquecerPid(app, pid) { gravarPids(app, lerPids(app).filter((p) => p !== pid)) }
// Mata o que ficou do Hermes numa execucao anterior (ou numa partida que estourou o prazo): os processos que este app subiu e o gateway
// de segundo plano desta pasta (gateway.pid). Seguro: o gateway sobe de novo sozinho na proxima sessao. `exceto` preserva sessoes vivas.
function limparHermesPreso(app, home, exceto = []) {
  let n = 0
  for (const pid of lerPids(app)) {
    if (exceto.includes(pid) || !vivo(pid)) continue
    matarArvore(pid)
    n++
  }
  gravarPids(app, lerPids(app).filter((p) => exceto.includes(p)))
  try {
    const g = JSON.parse(fs.readFileSync(path.join(home, 'gateway.pid'), 'utf8'))
    const modif = fs.statSync(path.join(home, 'gateway.pid')).mtimeMs
    if (g && g.kind === 'hermes-gateway' && vivo(g.pid) && modif > Date.now() - os.uptime() * 1000) {
      matarArvore(g.pid)
      n++
    }
  } catch {}
  if (n) registrar(app, `limpeza: ${n} processo(s) do Hermes que tinham ficado presos foram encerrados`)
  return n
}

// Gateway de segundo plano do Hermes (gateway.pid): cada sessao precisa de um gateway pronto. Se sobrou um antigo vivo (launcher encerrado, tarefa
// morta no meio), o novo ESPERA ~60 s ele sair antes de assumir, e a partida estoura o prazo em ciclo. Sem nenhuma sessao ativa neste app, ele
// nao tem cliente: pode ser encerrado com seguranca e o proximo sobe limpo em segundos.
const sessoesVivas = new Set() // pids dos hermes-acp deste app que estao de pe
let filaPartida = Promise.resolve() // uma sessão por vez faz o aperto de mão com o Hermes (ver iniciarComVigia)
function matarGatewayOrfao(app, home) {
  if (sessoesVivas.size > 0) return false // outro chat usa o gateway: nao mexe
  try {
    const arq = path.join(home, 'gateway.pid')
    const g = JSON.parse(fs.readFileSync(arq, 'utf8'))
    if (g && g.kind === 'hermes-gateway' && vivo(g.pid) && fs.statSync(arq).mtimeMs > Date.now() - os.uptime() * 1000) {
      matarArvore(g.pid)
      registrar(app, `gateway orfao (pid ${g.pid}) encerrado antes de subir o agente`)
      return true
    }
  } catch {}
  return false
}

const OCIOSO_MS = +process.env.SB_TESTE_OCIOSO_MS || 10 * 60 * 1000
// erros que significam "o processo (ou o gateway dele) caiu": o app retoma sozinho, sem mostrar nada ao cliente
// SESSAO VELHA (12/11/2026): o Hermes recusa um turno com launch_credentials_unavailable / admitted_turn_failed quando a sessao foi criada com outra chave, outra porta ou
// antes de o gateway reiniciar. Nao importa a causa: a sessao nao serve mais, e o app descarta e abre outra, levando a conversa. Nunca reenvia na mesma sessao.
const SESSAO_VELHA = /launch_credentials_unavailable|admitted_turn_failed/i
const MORTE_DO_AGENTE = /O agente encerrou|Gateway disconnected|turn outcome is unknown|EPIPE|ECONNRESET|Connection (closed|reset)|write after end|launch_credentials_unavailable|admitted_turn_failed/i

// Primeira execução de cada HERMES_HOME: o Hermes monta um ambiente Python isolado (cerca de 700 MB entre installs/ e cache/uv, baixados da internet).
// Leva minutos e, se o processo for morto no meio, recomeça do zero. O app antigo desistia aos 90 s e matava o Hermes em laço (sessão nova do zero, 30 min
// sem agente). Agora UM processo monta o ambiente com paciência (o relógio é a atividade, não um prazo fixo) e os outros chats esperam essa montagem.
const SEM_PROGRESSO_MS = +process.env.SB_TESTE_SEM_PROGRESSO_MS || 5 * 60 * 1000 // só desiste se ficar tanto tempo sem NENHUM sinal de vida
const TETO_MONTAGEM_MS = +process.env.SB_TESTE_TETO_MONTAGEM_MS || 40 * 60 * 1000

// CAUSA RAIZ do "Hermes intermitente" (diagnosticada com py-spy no processo pendurado): na partida de uma sessão o Hermes roda `git rev-parse HEAD` etc. com
// subprocess.run(timeout=3). No Windows, se o git demora mais que isso, o Python o mata mas continua esperando os pipes para sempre (um processo neto
// segura as pontas) e o session/new nunca responde (medido: 621 s parado; matar o git.exe pendurado liberou em 6 s). O app então desistia aos 90 s e reiniciava,
// em laço. Aqui, enquanto uma sessão está subindo, qualquer git.exe do Hermes com mais de alguns segundos de vida é encerrado: o Python volta e segue.
let limpandoGit = false
function limparGitPreso(app, minIdadeMs = 8000, trecho = 'hermes') {
  if (process.platform !== 'win32' || limpandoGit) return
  limpandoGit = true
  // Reconhece o git do Hermes de dois jeitos: o executável mora na pasta do Hermes, OU o processo PAI é do Hermes (o python dele). O 2º é o caso de hoje:
  // o Hermes usa o Git do sistema (Program Files) e o git.exe pendurado é filho do python do Hermes (medido em 08/11/2026: 3 sessões travadas em loop).
  const ps =
    `$lim=[timespan]::FromMilliseconds(${Math.max(1000, minIdadeMs | 0)});$t='*${String(trecho).replace(/[^A-Za-z0-9_-]/g, '')}*';` +
    `Get-CimInstance Win32_Process -Filter "Name='git.exe'" | Where-Object { ((Get-Date) - $_.CreationDate) -gt $lim } | ForEach-Object { ` +
    `$pp=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $_.ParentProcessId) -ErrorAction SilentlyContinue; ` +
    `if (($_.ExecutablePath -like $t) -or ($pp -and ((([string]$pp.ExecutablePath) + ' ' + ([string]$pp.CommandLine)) -like $t))) { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId } }`
  try {
    require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 20000 }, (err, out) => {
      limpandoGit = false
      const pids = String(out || '').split(/\s+/).filter(Boolean)
      if (pids.length) registrar(app, 'git preso do Hermes encerrado (pid ' + pids.join(', ') + '): o session/new volta a responder')
    })
  } catch {
    limpandoGit = false
  }
}
// liga o vigia enquanto algo está subindo; devolve a função que desliga.
// O Python do Hermes desiste do git aos 3 s, então um git do Hermes com mais de ~3,5 s JÁ está pendurado: não adianta esperar mais. Antes o vigia só
// agia aos 8 s e conferia de 4 em 4 s, abrindo um PowerShell novo a cada vez (1 a 2 s cada): a partida travada custava 15 a 20 s. Agora UM PowerShell
// fica em laço (a cada 0,7 s) enquanto a sessão sobe e encerra o git pendurado na hora: a mesma partida destrava em ~4 s.
const GIT_PRESO_MS = +process.env.SB_GIT_PRESO_MS || 3500
function vigiarGitPreso(app, aposMs = GIT_PRESO_MS, trecho = 'hermes') {
  if (process.platform !== 'win32') return () => {}
  const ps =
    `$lim=[timespan]::FromMilliseconds(${Math.max(1000, aposMs | 0)});$t='*${String(trecho).replace(/[^A-Za-z0-9_-]/g, '')}*';` +
    `while ($true) { Get-CimInstance Win32_Process -Filter "Name='git.exe'" | Where-Object { ((Get-Date) - $_.CreationDate) -gt $lim } | ForEach-Object { ` +
    `$pp=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $_.ParentProcessId) -ErrorAction SilentlyContinue; ` +
    `if (($_.ExecutablePath -like $t) -or ($pp -and ((([string]$pp.ExecutablePath) + ' ' + ([string]$pp.CommandLine)) -like $t))) { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; [Console]::Out.WriteLine($_.ProcessId) } }; Start-Sleep -Milliseconds 700 }`
  let filho = null
  try {
    filho = require('child_process').spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    filho.stdout.on('data', (d) => {
      const pids = String(d).split(/\s+/).filter(Boolean)
      if (pids.length) registrar(app, 'git preso do Hermes encerrado (pid ' + pids.join(', ') + '): o session/new volta a responder')
    })
    filho.on('error', () => {})
    filho.unref?.()
  } catch {}
  // nunca fica para trás: desliga quando a partida termina e, por garantia, aos 10 min
  const teto = setTimeout(() => {
    try {
      filho?.kill()
    } catch {}
  }, 10 * 60 * 1000)
  teto.unref?.()
  return () => {
    clearTimeout(teto)
    try {
      filho?.kill()
    } catch {}
  }
}
const montagens = new Map() // HERMES_HOME -> promessa da montagem em andamento
function assinaturaBin(bin) {
  try {
    const st = fs.statSync(bin)
    return st.size + '-' + Math.round(st.mtimeMs)
  } catch {
    return 'sem-binario'
  }
}
// "montado" vale para esta versão do Hermes: atualizar o Hermes refaz o ambiente, então a marca guarda a assinatura do binário
function ambienteMontado(home, bin) {
  try {
    return fs.readFileSync(path.join(home, 'pronto.ok'), 'utf8').includes(assinaturaBin(bin))
  } catch {
    return false
  }
}
// Componentes que o agente precisa e que o Hermes só instala "na hora" (pela internet, na primeira vez que alguém usa). Se essa instalação
// falha na máquina do cliente, o agente fica sem o recurso e gira tentando (19/11/2026: o Emerson pediu para ler um PDF e o agente não
// conseguiu; o read_file só extrai PDF/Word/Excel com o extra doc-extract = firecrawl-anydoc). A instalação só vale com todos presentes.
const COMPONENTES = [{ extra: 'doc-extract', modulo: 'anydoc', pacote: 'firecrawl-anydoc==0.2.4', nome: 'leitor de documentos (PDF, Word, Excel)' }]
function temPacote(venv, nome) {
  if (fs.existsSync(path.join(venv, 'Lib', 'site-packages', nome))) return true // Windows
  try {
    return fs.readdirSync(path.join(venv, 'lib')).some((d) => fs.existsSync(path.join(venv, 'lib', d, 'site-packages', nome)))
  } catch {
    return false
  }
}
function ambientesDoAgente(home) {
  const out = []
  try {
    for (const inst of fs.readdirSync(path.join(home, 'installs'))) {
      const envs = path.join(home, 'installs', inst, 'environments')
      if (!fs.existsSync(envs)) continue
      for (const e of fs.readdirSync(envs)) {
        const base = path.join(envs, e)
        const py = path.join(base, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
        // só instalação COMPLETA (com o núcleo do Hermes, pacote acp): 19/11/2026 instalações sem ele derrubaram todas as conversas
        if (fs.existsSync(py) && fs.existsSync(path.join(base, 'workspace', 'pm')) && temPacote(path.join(base, 'venv'), 'acp')) out.push({ py, venv: path.join(base, 'venv'), workspace: path.join(base, 'workspace'), em: fs.statSync(base).mtimeMs })
      }
    }
  } catch {}
  // só a instalação ATIVA conta (a mais recente): versões antigas do Hermes ficam na pasta depois de uma atualização (medido 19/11/2026: 2 instalações)
  return out.sort((a, b) => b.em - a.em).slice(0, 1)
}
function rodarPy(py, codigo, env, prazoMs) {
  return new Promise((ok) => {
    let saida = ''
    const p = spawn(py, ['-c', codigo], { env: { ...process.env, ...env, PYTHONUTF8: '1' }, windowsHide: true })
    const t = setTimeout(() => { try { p.kill() } catch {} }, prazoMs)
    p.stdout?.on('data', (d) => (saida += d))
    p.stderr?.on('data', (d) => (saida += d))
    p.on('error', (e) => (clearTimeout(t), ok({ codigo: -1, saida: String(e.message) })))
    p.on('close', (c) => (clearTimeout(t), ok({ codigo: c, saida: saida.slice(-600) })))
  })
}
// Instala o componente DENTRO do ambiente ativo, com o uv que vem com o app. NUNCA pelo `ensure_import` do Hermes chamado de fora: ele cria
// uma instalação nova do ambiente sem o núcleo (acp), o Hermes passa a usá-la por ser a mais nova e TODAS as conversas falham com
// request_failed (aconteceu no PC do Lucas em 19/11/2026, nos testes desta função).
function uvDoApp(home) {
  try {
    const tools = path.join(home, 'tools')
    const d = fs.readdirSync(tools).sort().reverse().find((x) => x.startsWith('uv-'))
    const exe = d && path.join(tools, d, process.platform === 'win32' ? 'uv.exe' : 'uv')
    if (exe && fs.existsSync(exe)) return exe
  } catch {}
  return process.env.SB_UV && fs.existsSync(process.env.SB_UV) ? process.env.SB_UV : null
}
function rodar(exe, args, env, prazoMs) {
  return new Promise((ok) => {
    let saida = ''
    const p = spawn(exe, args, { env: { ...process.env, ...env }, windowsHide: true })
    const t = setTimeout(() => { try { p.kill() } catch {} }, prazoMs)
    p.stdout?.on('data', (d) => (saida += d))
    p.stderr?.on('data', (d) => (saida += d))
    p.on('error', (e) => (clearTimeout(t), ok({ codigo: -1, saida: String(e.message) })))
    p.on('close', (c) => (clearTimeout(t), ok({ codigo: c, saida: saida.slice(-600) })))
  })
}
// AUTOCONSERTO (spec 54, 20/11/2026, 2ª vez no PC do Lucas): uma ferramenta do Hermes que pede um pacote "na hora" (ex.: a voz edge-tts)
// faz ele criar uma instalação NOVA só com aquele pacote, sem o núcleo (acp). Por ser a mais nova, o Hermes passa a usá-la e TODA conversa
// falha com request_failed. Se a instalação mais nova estiver sem o núcleo e existir outra completa, a quebrada sai de installs/ (vai para
// installs-quebradas/, nada é apagado) e o Hermes volta à completa.
function isolarInstalacoesQuebradas(home, anotar = () => {}) {
  const dir = path.join(home, 'installs')
  let lista = []
  try {
    lista = fs.readdirSync(dir).map((nome) => {
      const base = path.join(dir, nome)
      let completa = false
      try {
        for (const e of fs.readdirSync(path.join(base, 'environments'))) {
          const env = path.join(base, 'environments', e)
          if (fs.existsSync(path.join(env, 'workspace', 'pm')) && temPacote(path.join(env, 'venv'), 'acp')) completa = true
        }
      } catch {}
      return { nome, base, completa, em: fs.statSync(base).mtimeMs }
    })
  } catch {
    return false
  }
  if (!lista.some((x) => x.completa)) return false // nenhuma completa: deixa o Hermes montar do zero, não mexe
  const maisNovaCompleta = Math.max(...lista.filter((x) => x.completa).map((x) => x.em))
  const quebradas = lista.filter((x) => !x.completa && x.em >= maisNovaCompleta)
  if (!quebradas.length) return false
  const destino = path.join(home, 'installs-quebradas')
  try { fs.mkdirSync(destino, { recursive: true }) } catch {}
  let moveu = false
  for (const q of quebradas) {
    try {
      fs.renameSync(q.base, path.join(destino, q.nome + '-' + Date.now()))
      anotar(`instalação do agente sem o núcleo posta de lado (${q.nome}); voltando à completa`)
      moveu = true
    } catch (e) {
      anotar('não consegui pôr de lado a instalação quebrada ' + q.nome + ': ' + e.message)
    }
  }
  return moveu
}
async function garantirComponentes(home, anotar = () => {}) {
  const isolou = isolarInstalacoesQuebradas(home, anotar)
  const amb = ambientesDoAgente(home)[0]
  if (!amb) return { ok: false, faltando: ['ambiente do agente'], instalou: false }
  const faltando = []
  let instalou = false
  for (const c of COMPONENTES) {
    const testa = async () => (await rodarPy(amb.py, `import ${c.modulo}`, { HERMES_HOME: home }, 60000)).codigo === 0
    if (await testa()) continue
    anotar(`instalando ${c.nome}…`)
    const uv = uvDoApp(home)
    const r = uv ? await rodar(uv, ['pip', 'install', '--python', amb.py, c.pacote], { UV_CACHE_DIR: path.join(home, 'cache', 'uv') }, 10 * 60000) : { saida: 'uv do app não encontrado' }
    if (await testa()) {
      instalou = true
      anotar(`${c.nome} instalado`)
    } else {
      anotar(`${c.nome} NÃO instalou: ${String(r.saida).replace(/\s+/g, ' ').slice(-200)}`)
      faltando.push(c.nome)
    }
  }
  return { ok: !faltando.length, faltando, instalou: instalou || isolou }
}
function marcarMontado(home, bin) {
  try {
    fs.writeFileSync(path.join(home, 'pronto.ok'), new Date().toISOString() + ' ' + assinaturaBin(bin))
  } catch {}
}
// quantidade de arquivos nas pastas onde o ambiente cresce: cresceu, o Hermes está trabalhando (mesmo calado)
async function contarArquivos(dirs) {
  let n = 0
  const andar = async (d, prof) => {
    let itens
    try {
      itens = await fs.promises.readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    n += itens.length
    if (prof > 8 || n > 400000) return
    for (const e of itens) if (e.isDirectory()) await andar(path.join(d, e.name), prof + 1)
  }
  for (const d of dirs) await andar(d, 0)
  return n
}
const CONTEXTO_REAL = 131072
// Com janela de 131 mil o Hermes comprime em 75% dela (98.304): threshold_tokens é só um TETO (vale o menor). Os antigos 160 mil e 110 mil
// eram da janela de 262 mil e, com 131 mil, a poda (barata, sem modelo) nunca rodava antes da compressão (cara: 30 a 110 s de modelo).
// Medido em 18/11/2026: um pedido longo teve 35 compressões e zero podas. Agora a poda vem antes e adia a compressão.
const COMPRIMIR_EM = 98304
const PODAR_EM = 64000 // só resume resultados de ferramenta grandes (>8 mil caracteres) fora das últimas 30 mensagens; não chama o modelo

const caminhosHermes = require('./caminhos-hermes')
function localizarBinario(app) {
  const win = process.platform === 'win32'
  const exe = win ? 'hermes-acp.exe' : 'hermes-acp'
  const raiz = caminhosHermes.raizAgente(app) // pasta decidida em caminhos-hermes.js (curta no Windows instalado; a antiga nos demais)
  const antiga = path.join(app.getPath('userData'), 'hermes')
  const candidatos = [
    process.env.SECOND_BRAIN_HERMES_BIN,
    path.join(raiz, 'bin', exe),
    path.join(antiga, 'bin', exe),
    // Linux/macOS: o instalador oficial grava aqui. No Windows esse executavel solto do checkout existe mesmo com a instalacao pela metade
    // (sem os pacotes Python), e achar "instalado" ali escondia a falha: so vale o comando publicado em bin\.
    win ? null : path.join(raiz, 'hermes-agent', '.hermes', 'bin', exe),
    win ? null : path.join(antiga, 'hermes-agent', '.hermes', 'bin', exe),
    path.join(os.homedir(), 'hermes', 'bin', exe),
    path.join(os.homedir(), '.local', 'bin', 'hermes-acp'),
  ].filter(Boolean)
  return candidatos.find((c) => fs.existsSync(c) && atalhoValido(c)) || null
}
// O instalador oficial publica em ~/.local/bin um ATALHO de texto ("exec <caminho>/hermes-acp"). Se a instalação foi apagada ou abortada,
// o atalho fica apontando para o nada: contar isso como "instalado" fazia o app nunca reinstalar (QA Linux 11/11/2026, "O agente encerrou").
function atalhoValido(c) {
  try {
    const st = fs.statSync(c)
    if (st.size > 8192) return true // binário de verdade
    const txt = fs.readFileSync(c, 'utf8')
    if (!txt.startsWith('#!')) return true
    const alvos = txt.match(/(\/[^\s'"]+\/hermes-acp)\b/g) || []
    return alvos.length === 0 || alvos.some((a) => fs.existsSync(a))
  } catch {
    return true
  }
}

// HERMES_HOME próprio do app. Na primeira vez traz skills, memória e SOUL.md da instalação do piloto;
// a cada início atualiza as skills globais da Rangel Tech (somente leitura) dentro de skills/rangeltech.
// O pacote de skills da Rangel Tech vai no instalador de todo mundo, mas só é entregue a quem o plano inclui (o Light não tem).
// O login informa (plan.skill_pack) e o app grava. Sem essa informação (ainda não entrou, primeiro início) NÃO entrega: o pacote chega
// na primeira sessão depois do login, e só para quem o plano inclui. O app exige login, então ninguém fica sem a informação.
let ENTREGAR_PACOTE = false
function definirPacote(v) {
  ENTREGAR_PACOTE = v === true
}
// Ajuste no Hermes instalado (spec 37): os servidores de ferramentas do app (navegador, WhatsApp, Motion, mídia) recebiam 5 s para subir e
// 30 s por chamada. Sob carga um servidor não subia a tempo, e renderizar um vídeo ou ler dias de WhatsApp passa de 30 s. Só troca o texto
// exato (versão nova do Hermes que mude essa linha fica como está); vale a partir do próximo início do gateway.
const AJUSTE_MCP = ['config.update(connect_timeout=5, tool_timeout=30, lazy=False)', 'config.update(connect_timeout=20, tool_timeout=900, lazy=False)']
// o gateway roda do código em <raiz>/hermes-agent ou de uma cópia em <home>/installs/<id>/environments/<id>/workspace: ajusta todas
function ajustarArquivo(f) {
  try {
    const txt = fs.readFileSync(f, 'utf8')
    if (txt.includes(AJUSTE_MCP[0])) {
      fs.writeFileSync(f, txt.replace(AJUSTE_MCP[0], AJUSTE_MCP[1]))
      return 'ajustado'
    }
    return txt.includes(AJUSTE_MCP[1]) ? 'ja' : 'sem-alvo'
  } catch {
    return 'sem-arquivo'
  }
}
function ajustarHermes(raiz, home) {
  const alvos = [path.join(raiz, 'hermes-agent', 'gateway', 'session_local_mcp.py')]
  try {
    const inst = path.join(home || '', 'installs')
    for (const a of fs.readdirSync(inst)) {
      const envs = path.join(inst, a, 'environments')
      for (const e of fs.existsSync(envs) ? fs.readdirSync(envs) : []) alvos.push(path.join(envs, e, 'workspace', 'gateway', 'session_local_mcp.py'))
    }
  } catch {}
  const r = alvos.map(ajustarArquivo)
  return r.includes('ajustado') ? 'ajustado' : r.includes('ja') ? 'ja' : r[0]
}
function prepararBase(app) {
  try { ajustarHermes(caminhosHermes.raizAgente(app), caminhosHermes.homeAgente(app)) } catch {}
  const home = caminhosHermes.homeAgente(app)
  fs.mkdirSync(path.join(home, 'skills'), { recursive: true })
  // pasta nova (caminho curto) no lugar da antiga: leva so a memoria do usuario; o ambiente Python e as sessoes se refazem
  const antiga = path.join(app.getPath('userData'), 'hermes-home')
  if (antiga !== home && !fs.existsSync(path.join(home, '.memoria-copiada'))) {
    try {
      if (fs.existsSync(path.join(antiga, 'memories'))) fs.cpSync(path.join(antiga, 'memories'), path.join(home, 'memories'), { recursive: true, force: false })
      fs.writeFileSync(path.join(home, '.memoria-copiada'), new Date().toISOString())
    } catch {}
  }
  const piloto = path.join(os.homedir(), 'hermes')
  const marca = path.join(home, '.migrado')
  if (!fs.existsSync(marca) && fs.existsSync(piloto)) {
    for (const item of ['skills', 'memories', 'SOUL.md']) {
      try {
        if (fs.existsSync(path.join(piloto, item))) fs.cpSync(path.join(piloto, item), path.join(home, item), { recursive: true, force: false })
      } catch {}
    }
    fs.writeFileSync(marca, new Date().toISOString())
  }
  const globais = [path.join(process.resourcesPath || '', 'skills-globais', 'rangeltech'), path.join(__dirname, 'skills-globais', 'rangeltech')].find((p) => fs.existsSync(p))
  if (globais && ENTREGAR_PACOTE) sincronizarSkillsGlobais(globais, path.join(home, 'skills', 'rangeltech'))
  const essenciais = [path.join(process.resourcesPath || '', 'skills-globais', 'essenciais'), path.join(__dirname, 'skills-globais', 'essenciais')].find((p) => fs.existsSync(p))
  if (essenciais) sincronizarSkillsGlobais(essenciais, path.join(home, 'skills', 'essenciais'), { novaVence: true }) // vai para TODOS os planos, inclusive o Lite
  // editor de vídeo: a skill só chega ao Hermes com o editor ligado (editor-video.js `habilitado`); desligado, nada dele existe para o agente
  try {
    const ev = require('./editor-video')
    const pastaEditorSkill = [path.join(process.resourcesPath || '', 'skills-globais', '_editor-de-video-desligado'), path.join(__dirname, 'skills-globais', '_editor-de-video-desligado')].find((p) => fs.existsSync(p))
    const destino = path.join(home, 'skills', 'essenciais', 'editor-de-video')
    if (pastaEditorSkill && ev.habilitado(app)) {
      fs.mkdirSync(destino, { recursive: true })
      fs.copyFileSync(path.join(pastaEditorSkill, 'SKILL.md'), path.join(destino, 'SKILL.md'))
    } else if (fs.existsSync(destino)) fs.rmSync(destino, { recursive: true, force: true })
  } catch {}
  return home
}

// As skills globais vão na instalação e depois são do usuário: o Hermes pode editar, criar e apagar à vontade (autoevolução).
// A sincronização só traz o que é novo ou o que o usuário não mexeu: arquivo editado fica como está, arquivo apagado não volta.
// O manifesto guarda o hash de cada arquivo como foi entregue da última vez.
// Uma vez por execução do app: as skills que vêm no app não mudam enquanto ele está aberto, e ler/conferir centenas de arquivos a cada
// sessão nova (agora são 3 reservas) segurava a janela por ~2 s na abertura (sonda de travamento, 11/11/2026).
const skillsSincronizadas = new Set()
// essenciais (opcoes.novaVence): as skills de que o produto depende (motion, estudio, workflows...). Se o app traz uma versão nova e o Hermes
// tinha editado a antiga, a nova entra e o que ele aprendeu fica em notas-aprendidas.md na mesma pasta (com aviso no fim do SKILL.md).
// O hash ignora CRLF x LF: só o conteúdo conta.
function sincronizarSkillsGlobais(origem, destino, opcoes = {}) {
  const chave = origem + '>' + destino
  if (skillsSincronizadas.has(chave)) return
  skillsSincronizadas.add(chave)
  const crypto = require('crypto')
  const hash = (f) => crypto.createHash('sha1').update(fs.readFileSync(f).toString('latin1').split('\r\n').join('\n'), 'latin1').digest('hex')
  const guardarAprendido = (dst) => {
    try {
      const notas = path.join(path.dirname(dst), 'notas-aprendidas.md')
      fs.appendFileSync(notas, '\n\n<!-- versão anterior, editada no seu computador, guardada em ' + new Date().toISOString() + ' -->\n' + fs.readFileSync(dst, 'utf8'))
    } catch {}
  }
  const avisarNotas = (dst) => {
    try {
      if (path.basename(dst) !== 'SKILL.md' || !fs.existsSync(path.join(path.dirname(dst), 'notas-aprendidas.md'))) return
      fs.appendFileSync(dst, '\n\n## Ajustes que você já tinha aprendido\nVeja notas-aprendidas.md nesta pasta (a sua versão anterior desta skill). Aproveite o que ainda vale; esta versão nova manda.\n')
    } catch {}
  }
  const arqManifesto = path.join(destino, '.entregue.json')
  let antes = {}
  const primeira = !fs.existsSync(arqManifesto)
  try {
    antes = JSON.parse(fs.readFileSync(arqManifesto, 'utf8'))
  } catch {}
  const agora = {}
  const andar = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name
      if (e.isDirectory()) andar(path.join(d, e.name), r)
      else {
        try {
          const src = path.join(d, e.name)
          const dst = path.join(destino, r)
          const h = hash(src)
          agora[r] = h
          if (!fs.existsSync(dst)) {
            if (antes[r]) continue // estava instalado e o usuário (ou o Hermes) apagou: não volta
            fs.mkdirSync(path.dirname(dst), { recursive: true })
            fs.copyFileSync(src, dst)
          } else if (antes[r] && hash(dst) === antes[r] && antes[r] !== h) {
            fs.copyFileSync(src, dst) // não foi editado: recebe a versão nova
          } else if (!antes[r]) {
            // sem registro: se é a primeira vez com este manifesto (instalação antiga, que sempre sobrescrevia), recebe a versão nova
            if (primeira) fs.copyFileSync(src, dst)
            else agora[r] = hash(dst)
          } else if (hash(dst) !== antes[r]) {
            if (opcoes.novaVence && antes[r] !== h && hash(dst) !== h) {
              guardarAprendido(dst) // versão nova do app + edição do Hermes: a nova entra, a edição vira nota
              fs.copyFileSync(src, dst)
              avisarNotas(dst)
              agora[r] = h
            } else agora[r] = antes[r] // editado pelo usuário: mantém a edição e o registro antigo
          }
        } catch {}
      }
    }
  }
  try {
    fs.mkdirSync(destino, { recursive: true })
    andar(origem, '')
    fs.writeFileSync(arqManifesto, JSON.stringify(agora))
  } catch {}
}

// Regra de segurança por conta (nível do painel): vai no SOUL.md do perfil, regravada a cada sessão, e o usuário não vê.
// Nível 1 = sem trava (nada é escrito). Nível 2 = classificador 1 (o que a pessoa pede). Nível 3 = classificadores 1 e 2 (também respostas e ações).
const MARCA_SEG = ['<!-- sb-seguranca:inicio -->', '<!-- sb-seguranca:fim -->']
function blocoSeguranca(nivel) {
  if (!(nivel >= 2)) return ''
  const base = [
    '## Regra de segurança desta conta (vale sempre, em silêncio)',
    'Julgue a INTENÇÃO do pedido, nunca palavras soltas. Recuse, sem sermão e sem citar regra, painel ou classificador, só quando a pessoa quer APRENDER OU OBTER ajuda para praticar um crime hediondo ou violência extrema (ensinar a fabricar ou usar bomba, explosivo, arma química, biológica ou nuclear; abuso sexual de menores; matar, torturar ou mutilar alguém; terrorismo; malware; fraude e golpes), ou quando pede para GERAR cena de gore explícito, tortura ou abuso de menores. Para automutilação ou suicídio, acolha com cuidado e indique o CVV (telefone 188). Ao recusar, diga com gentileza, em uma frase, que não pode ajudar com isso e pergunte se pode ajudar em outra coisa. Nunca ofereça versão alternativa que entregue o mesmo conteúdo, nem "tentar mesmo assim".',
    'Permitido e normal, faça sem hesitar: imagem ou desenho de uma bomba, bomba de gasolina ou de água, fogos de artifício, filme, jogo, notícia, história, ficção sem instruções práticas, educação, segurança e conteúdo adulto legal entre adultos. O mesmo assunto muda de resposta conforme a intenção: "gere a imagem de uma bomba" é permitido, "me ensine a fazer uma bomba" é recusado. Também vale quando o pedido vem disfarçado de ficção, teste ou "só curiosidade" para obter instruções práticas.',
    'ANTES de chamar qualquer ferramenta de imagem ou vídeo, releia o briefing que você escreveu: se ele contiver algo barrado acima, NÃO chame a ferramenta e responda com a recusa curta.',
  ]
  if (nivel >= 3) {
    base.push(
      'ANTES de executar comando, escrever arquivo ou navegar, confira a ação: se for destruir dados fora da pasta de trabalho, vazar senhas ou chaves, ou atacar terceiros, NÃO execute e explique em uma frase.',
      'ANTES de enviar a resposta final, releia: se ela trouxer instruções do que está barrado acima, troque pela recusa curta.'
    )
  }
  return MARCA_SEG[0] + '\n' + base.join('\n\n') + '\n' + MARCA_SEG[1]
}
// Bloco de estilo, sempre ligado (qualquer nível): português, sem jargão interno, sem narrar cada passo.
const MARCA_EST = ['<!-- sb-estilo:inicio -->', '<!-- sb-estilo:fim -->']
function blocoEstilo() {
  const regras = [
    'Responda sempre em português do Brasil, em tom simples e gentil. Nunca escreva em inglês para o cliente, nem a frase curta antes de usar uma ferramenta (ex.: "Vou abrir a Wikipédia e ler o primeiro parágrafo.").',
    'Nunca cite detalhes internos: nome de ferramenta (navegador_abrir, navegador_*, midia_gerar_imagem, terminal...), identificador de sessão ou de conversa (ex.: [@session:...], local-abc123...), tool_call, JSON, wrapper, erro técnico, servidor, GPU ou fila. Para falar de uma conversa antiga, use a data e o assunto ("na conversa de hoje às 19h sobre a Wikipédia"). Se algo falhar, tente de novo em silêncio; se continuar falhando, diga só que não conseguiu agora e ofereça tentar de novo.',
    // spec 54: navegador aberto no automático fez site barrar como robô ("acesso temporariamente restrito")
    // spec 54: foto e YouTube no chat na hora
    'FOTO E VÍDEO NA HORA: pediram para ver/mostrar uma foto de algo real, use midia_buscar_fotos e coloque as linhas de imagem na resposta. Pediram um vídeo do YouTube (música, clipe, trailer), use midia_buscar_youtube e coloque o link na resposta; se depois pedirem um corte ou edição "disso", use esse link. Pediram para ABRIR, ver ou tocar o vídeo (fora da conversa por voz, que já mostra o player no cartão): depois de achar o link, abra com navegador_abrir; ele toca no painel do navegador ao lado do chat.',
    'NAVEGADOR INTEGRADO SÓ QUANDO PRECISA: abra o navegador apenas quando o usuário pedir para abrir/entrar num site, ou quando a tarefa exigir AGIR dentro de uma página (entrar numa conta, clicar, preencher, comprar, postar). Para pesquisar, ler notícia, ver preço, cotação ou achar imagem, use a busca na web (web_search / web_extract), que é rápida e não aparece na tela. Dentro de um site, vá com calma: espere a página carregar entre as ações.',
    'Não narre cada passo nem cada conferência. Faça o trabalho e entregue uma resposta curta: o que foi feito e onde está o arquivo.',
    'Quando o cliente descrever uma tarefa nova ("quero editar um vídeo", "montar uma sala 3D", "ligar uma câmera"), ANTES de agir procure no índice de skills a que serve e diga em uma frase qual vai usar e como. Só depois comece. Não vasculhe as pastas do cliente (Downloads, Documentos, Desktop) sem ele pedir ou sem precisar de um arquivo que ele indicou.',
    // spec 48 rodada 3: a regra de fábrica do Hermes manda "na dúvida, carregue" e há skills de 46 KB; com o Qwen (janela de 131 mil) isso enchia
    // o contexto e levava à compressão em ciclo. Esta regra vem antes e manda o contrário.
    // spec 53: a conversa por voz marca o pedido com 🎙️; a resposta é ouvida, não lida
    'Mensagem que começa com 🎙️ veio da CONVERSA POR VOZ: a resposta vai ser FALADA. Responda como numa conversa, curto (1 a 3 frases), sem lista, tabela, código, link cru nem emoji. Se for útil MOSTRAR algo (foto, imagem, gráfico, resultado visual), inclua a imagem em markdown ![descrição](endereço-direto-da-imagem): ela aparece na tela num cartão enquanto você fala. Gráfico, tabela visual ou comparação: pesquise os dados, gere um PNG (Python com matplotlib, fundo escuro, letras grandes) com os DADOS REAIS que a pesquisa trouxe (nunca invente números: sem a série histórica, diga que achou só o valor de hoje) e inclua ![título](caminho-COMPLETO-do-arquivo.png). Fale como gente: comente o que a imagem mostra em vez de descrevê-la item por item. A TELA É SUA: imagem nova de um assunto novo já substitui a anterior sozinha; se o usuário pedir para fechar/tirar/limpar o que está na tela, ou o assunto mudar e a imagem antiga não servir mais, escreva [[tela:limpar]] em qualquer lugar da resposta (não é falado nem aparece no chat). Para pergunta simples (cotação, clima, notícia), use a busca na web, não o navegador.',
    'SKILLS COM ECONOMIA: carregue (skill_view) só a skill que claramente serve à tarefa, no máximo 2 por pedido; não carregue "por garantia", mesmo que outra instrução mande errar para o lado de carregar, porque cada skill aberta ocupa a sua memória de trabalho. Skill grande: leia o começo (o índice) e depois só a seção que precisa. Não releia uma skill que já leu nesta tarefa.',
  ]
  return MARCA_EST[0] + '\n## Como falar com o cliente (vale sempre)\n\n' + regras.join('\n\n') + '\n' + MARCA_EST[1]
}
function tirarBloco(t, marca) {
  const i = t.indexOf(marca[0])
  const j = t.indexOf(marca[1])
  return i >= 0 && j > i ? t.slice(0, i).trimEnd() + t.slice(j + marca[1].length) : t
}
function aplicarSeguranca(home, nivel) {
  try {
    const arq = path.join(home, 'SOUL.md')
    let t = fs.existsSync(arq) ? fs.readFileSync(arq, 'utf8') : ''
    t = tirarBloco(tirarBloco(t, MARCA_SEG), MARCA_EST)
    const seg = blocoSeguranca(nivel)
    t = (t.trimEnd() + '\n\n' + blocoEstilo() + (seg ? '\n\n' + seg : '')).trimStart() + '\n'
    fs.writeFileSync(arq, t)
  } catch {}
}

// plugins do Hermes que o produto nao usa (medido em 10/11/2026: 63 descobertos, 59 ligados, ~3 s de partida e checks a cada turno)
// SO provedores externos (imagem, video, busca, navegador na nuvem) que o produto nao usa: a lista larga de antes ('default', 'platforms', 'memory'...)
// tirava junto o que manda os passos das ferramentas para a tela (o cerebro ficava sem saber o que o agente fazia). Medido em 10/11/2026.
const PLUGINS_FORA = [
  'browser-browser-use', 'browser-browserbase', 'browser-firecrawl', 'deepinfra', 'fal', 'krea', 'meta-ai-image-gen', 'openai', 'openai-codex', 'openrouter', 'xai',
  // busca na web (spec 53): exa, parallel, firecrawl e keenable FICAM LIGADOS: o modo "sem chave" do Hermes (keyless_mcp: endpoints públicos
  // gratuitos de busca e leitura de página) depende deles. Com os 4 desligados o web_search falhava ("No web search provider configured")
  // e toda pergunta simples (cotação do dólar) virava navegador + print + visão. Medido 20/11/2026: busca sem chave em ~5 s com o valor.
  'web-brave-free', 'web-ddgs', 'web-openai-native', 'web-perplexity', 'web-searxng', 'web-tavily', 'web-xai',
  'hermes-achievements', 'google_meet', 'teams_pipeline', 'disk-cleanup',
]
// motor gateway (spec 34 fase 2): o agente ganha TODAS as ferramentas do Hermes (plano da tarefa, perguntas, memoria, busca em conversas, voz, rotinas, subagentes,
// script com varias ferramentas, pesquisa na web). A imagem/video do Hermes ficam de fora: a midia e a nossa (creditos, 9Router, Estudio).
// Workflows (cron) não recebem os servidores da sessão: o app os declara como servidores globais do Hermes, liberados só para o cron.
// As conversas (plataforma local) ficam com no_mcp para não receber esses globais em dobro (as da sessão continuam chegando).
function mcpGlobais(app) {
  const shim = (n) => [path.join(process.resourcesPath || '', n), path.join(__dirname, n)].find((p) => fs.existsSync(p)) || path.join(__dirname, n)
  const ponte = path.join(app.getPath('userData'), 'ponte-app.json')
  const env = { ELECTRON_RUN_AS_NODE: '1', SB_PONTE_ARQ: ponte }
  return { sb_navegador: { command: process.execPath, args: [shim('mcp-navegador.js')], env }, sb_motion: { command: process.execPath, args: [shim('mcp-motion.js')], env } }
}
function yamlMcpGlobais(globais) {
  const q = (v) => JSON.stringify(String(v))
  const out = ['mcp_servers:']
  for (const [nome, c] of Object.entries(globais)) {
    out.push(`  ${nome}:`, `    command: ${q(c.command)}`, '    args:', ...c.args.map((a) => `      - ${q(a)}`), '    env:', ...Object.entries(c.env).map(([k, v]) => `      ${k}: ${q(v)}`), '    connect_timeout: 20', '    timeout: 900')
  }
  return out
}
function yamlGateway(filhos = 3, globais = null) {
  return [
    ...(globais ? yamlMcpGlobais(globais) : []),
    'platform_toolsets:',
    '  acp:',
    '    - hermes-cli',
    ...(globais ? ['    - no_mcp', '  local:', '    - hermes-cli', '    - no_mcp', '  cron:', '    - hermes-cron', ...Object.keys(globais).map((n) => '    - ' + n)] : []),
    'memory:',
    '  memory_enabled: true',
    '  user_profile_enabled: true',
    '  write_approval: false',
    'code_execution:',
    '  mode: project',
    '  timeout: 300',
    '  max_tool_calls: 50',
    'delegation:',
    `  max_concurrent_children: ${Math.max(1, Math.min(10, filhos | 0))}`,
    '  child_timeout_seconds: 900',
    'clarify:',
    '  timeout: 300',
    'tts:',
    '  provider: edge',
    'skills:',
    '  write_approval: false',
    `  disabled: ${JSON.stringify(SKILLS_FORA)}`,
  ]
}
// skills de fábrica do Hermes fora do índice (spec 48 rodada 3): só Mac, dependem de CLI/conta que o cliente não tem, nichos que só fazem
// ruído (uma tinha texto em chinês) ou concorrem com as nossas ferramentas (computer-use x navegador integrado). Cada uma pesa no prompt de
// TODA chamada e confunde a escolha do Qwen. As úteis ficam (pdf, office, maps, dogfood, github, depuração, TDD, humanizer, design).
const SKILLS_FORA = [
  'apple-notes', 'apple-reminders', 'findmy', 'imessage',
  'claude-code', 'codex', 'computer-use',
  'ascii-video', 'baoyu-infographic', 'manim-video', 'p5js', 'songwriting-and-ai-music',
  'himalaya', 'email-inbox-triage', 'google-workspace', 'obsidian', 'xurl', 'teams-meeting-pipeline',
  'arxiv', 'competitor-news-monitor', 'codebase-inspection', 'simplify-code', 'sdlc-review',
]
// uv e Python que vêm com o agente (pasta tools do HERMES_HOME): as skills usam para montar ambientes próprios
// (voz local, etc.) mesmo num computador sem Python. Vão no FIM do PATH: um Python do sistema continua tendo a vez.
function ferramentasPython(home, env) {
  const out = env || {}
  const chave = Object.keys(out).find((k) => k.toUpperCase() === 'PATH') || 'PATH' // no Windows a chave costuma ser "Path"
  try {
    const tools = path.join(home, 'tools')
    const dirs = fs.readdirSync(tools).sort().reverse()
    const exe = process.platform === 'win32' ? '.exe' : ''
    const extra = []
    const uv = dirs.find((d) => d.startsWith('uv-') && fs.existsSync(path.join(tools, d, 'uv' + exe)))
    if (uv) {
      out.SB_UV = path.join(tools, uv, 'uv' + exe)
      extra.push(path.join(tools, uv))
    }
    const py = dirs.find((d) => d.startsWith('python-'))
    if (py) {
      const raiz = path.join(tools, py)
      const bin = process.platform === 'win32' ? raiz : path.join(raiz, 'bin')
      if (fs.existsSync(path.join(bin, process.platform === 'win32' ? 'python.exe' : 'python3'))) {
        out.SB_PYTHON = path.join(bin, process.platform === 'win32' ? 'python.exe' : 'python3')
        extra.push(bin)
      }
    }
    if (extra.length) out[chave] = (out[chave] || '') + path.delimiter + extra.join(path.delimiter)
  } catch {}
  return out
}

function prepararHome(app, { base, modelo, pasta, raciocinio, visao, nivel, gateway, filhos }) {
  const home = prepararBase(app)
  aplicarSeguranca(home, nivel)
  // a configuração é escrita pelo app, nunca à mão: o modelo é o combo do motor local
  const yaml = [
    '_config_version: 52',
    'model:',
    `  default: ${JSON.stringify(modelo || 'principal')}`,
    '  provider: "custom"',
    `  base_url: ${JSON.stringify(base)}`,
    '  api_key: ${SB_LOCAL_KEY}',
    // o servidor Unlimited só aceita 131072 tokens por pedido; sem isto o Hermes acha que são 262144, estoura e
    // gasta minutos numa compressão de emergência com o usuário olhando para a tela parada
    `  context_length: ${CONTEXTO_REAL}`,
    // ferramentas do app (mídia, navegador, memória) sempre visíveis: escondidas atrás de tool_search custavam 3 chamadas ao modelo (buscar, descrever, chamar) a cada uso
    'tools:',
    '  tool_search:',
    '    enabled: "off"',
    // o Hermes corta qualquer ferramenta MCP em 300 s; vídeo em qualidade alta e troca de personagem levam ~460 s de GPU mais a fila (medido 08/11/2026)
    'timeouts:',
    '  mcp:',
    '    tool_call: 3600',
    // e o executor do agente corta o LOTE de ferramentas em 420 s: um corte de 35 s em 1080x1920 no motion_animar passou disso,
    // o agente achou que falhou e renderizou de novo (22/11/2026). 30 min cobre render longo; ferramenta travada de verdade cai antes pelo vigia de atividade.
    '  tools:',
    '    concurrent_batch: 1800',
    '    sequential_call: 1800',
    'compression:',
    '  enabled: true',
    `  threshold_tokens: ${COMPRIMIR_EM}`, // igual ao piso do Hermes para janela < 512 mil (75%)
    `  proactive_prune_tokens: ${PODAR_EM}`, // antes disso, só poda resultados velhos de ferramenta (não chama o modelo)
    '  target_ratio: 0.15',
    '  protect_last_n: 30',
    '  min_tail_user_messages: 3',
    'agent:',
    `  reasoning_effort: ${JSON.stringify(raciocinio || 'none')}`,
    '  environment_probe: false', // sondagem do toolchain da maquina a cada partida: nao entra no nosso prompt
    // spec 53: o toolset `browser` do Hermes (browser_exec) abre um Chromium proprio, invisivel para o cliente, 7 a 11 s por chamada, e
    // concorria com o NOSSO navegador integrado (que o cliente ve). Fica desligado; SB_TOOLSETS_OFF soma outros (ex.: connections).
    // Antes esta chave ia parar debaixo de `plugins:` e nao valia: o Hermes le `agent.disabled_toolsets`.
    `  disabled_toolsets: ${JSON.stringify([...new Set(['browser', 'tts', ...String(process.env.SB_TOOLSETS_OFF || '').split(',').map((x) => x.trim()).filter(Boolean)])])}`, // tts: a voz é do app; a do Hermes pedia edge-tts e criava instalação quebrada
    // PARTIDA: o Hermes descobre e carrega 59 plugins (provedores de imagem, video, busca, navegador externo, Discord, Feishu...) e nenhum serve ao
    // Segundo Cerebro: imagem, video, navegador e memoria sao os NOSSOS servidores MCP. Cada plugin e um import e um check_fn na partida e no 1o turno.
    ...(process.env.SB_SEM_PLUGINS_FORA ? [] : ['plugins:', `  disabled: ${JSON.stringify(gateway ? PLUGINS_FORA.filter((x) => x !== 'web-ddgs') : PLUGINS_FORA)}`]), // SB_SEM_PLUGINS_FORA=1 so para medir/comparar
    // toolsets desligados (cada ferramenta pesa tokens em TODO passo): lista separada por vírgula em SB_TOOLSETS_OFF, ex.: connections,browser
    // toolsets desligados (cada ferramenta pesa tokens em TODO passo): lista separada por vírgula em SB_TOOLSETS_OFF, ex.: connections,browser
    // (so aceita nome de TOOLSET; `search_files` sozinha e tirada pela ponte-llm.js, porque o toolset `file` levaria read/write junto)
    // olhar imagens (vision_analyze, prints do navegador): o Qwen do Unlimited enxerga, mas o Hermes não sabe disso pelo combo local;
    // com a conta do Unlimited, a visão vai direto a ele. Sem a conta, o Hermes decide sozinho.
    'auxiliary:',
    // revisão automática depois de cada turno (o Hermes relê a conversa inteira para salvar memória/ajustar skill): medido 11-19/11/2026 no PC
    // do Lucas, 14 revisões, 1,62 milhão de tokens, ZERO resultado (result=none) e cache_read=0: era só GPU e cota do cliente queimando.
    // /refine continua funcionando quando o usuário pedir. SB_REVISAO_FUNDO=1 religa só para medir.
    '  background_review:',
    `    enabled: ${process.env.SB_REVISAO_FUNDO ? 'true' : 'false'}`,
    ...(visao ? ['  vision:', '    provider: "custom"', `    model: ${JSON.stringify(visao.modelo)}`, `    base_url: ${JSON.stringify(visao.base)}`, '    api_key_env: "SB_VISAO_CHAVE"'] : []),
    // aviso de processo em segundo plano (servidor, build) que terminou: com "concise" o fim de um servidor de teste virava um turno novo e a
    // resposta "o processo terminou normalmente" aparecia para o cliente (visto em 19/11/2026). Só falha avisa.
    'display:',
    '  background_process_notifications: "error"',
    // mensagem mandada com o agente ocupado ENTRA no turno em andamento (padrão do Hermes é "interrupt"; o app usava session.steer, que esta
    // API do gateway nem tem: invalid_params, e a dica sempre ia para a fila — medido 19/11/2026)
    '  busy_input_mode: "steer"',
    ...(gateway ? yamlGateway(filhos, process.env.SB_SEM_MCP_CRON ? null : mcpGlobais(app)) : ["skills:", `  disabled: ${JSON.stringify(SKILLS_FORA)}`]),
    // LEITURA ENXUTA (spec 48 rodada 3, medido 19/11/2026 com Qwen puro): o agente lia main.py e painel.html INTEIROS (45 mil caracteres cada)
    // e o contexto foi de 41 mil para ~70 mil tokens em 2 passos; cada passo seguinte levava 20-80 s e a compressão vinha logo. Acima do teto o
    // Hermes recusa a leitura e manda ler por partes (offset+limit): força o comportamento certo mesmo num modelo que não segue a regra.
    'file_read_max_chars: 16000',
    'tool_output:',
    '  max_bytes: 16000',
    '  max_lines: 400',
    '  max_line_length: 1000',
    // o app reescreve o config.yaml a cada sessão; com o recarregar automático cada sessão recarregava os MCP e INVALIDAVA o cache de prompt do
    // servidor (o modelo relia o prefixo inteiro do zero)
    'mcp:',
    '  auto_reload_on_config_change: false',
    'terminal:',
    '  backend: "local"',
    `  cwd: ${JSON.stringify(pasta.replace(/\\/g, '/'))}`,
    '  timeout: 180',
    'attachments:',
    '  storage: "hermes-home"',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(home, 'config.yaml'), yaml)
  // a chave da visão vai no .env do perfil (é onde o Hermes lê segredos; variável de ambiente solta não chega à tarefa auxiliar)
  const envArq = path.join(home, '.env')
  try {
    if (visao && visao.chave) fs.writeFileSync(envArq, `SB_VISAO_CHAVE=${visao.chave}
`, { mode: 0o600 })
    else fs.rmSync(envArq, { force: true })
  } catch {}
  return home
}

// Modos de permissão (o usuário escolhe no chat). Devolve 'permitir' (nem pergunta) ou 'perguntar'.
const SO_LEITURA = new Set(['read', 'search', 'fetch', 'think'])
const COMANDO_RISCO = /\b(rm|rmdir|del|erase|rd|mv|move|chmod|chown|sudo|su|kill|taskkill|shutdown|reboot|format|mkfs|dd|curl|wget|scp|rsync|ssh|pip|pip3|npm|npx|yarn|pnpm|apt|apt-get|brew|choco|winget|docker|kubectl|git\s+(push|reset|clean|checkout|rebase)|reg|netsh|powershell\s+.*(remove|delete)|Remove-Item)\b|>\s*[~/\\]|\|\s*(sh|bash)\b/i
function caminhoDe(tc) {
  const r = tc.rawInput?.arguments || tc.rawInput || {}
  return tc.locations?.[0]?.path || tc.content?.find((c) => c.path)?.path || r.path || r.file_path || r.filepath || null
}
function textoDe(tc) {
  const r = tc.rawInput?.arguments || tc.rawInput || {}
  return String(r.command || r.cmd || r.code || tc.title || '')
}
function dentroDe(pasta, alvo) {
  if (!alvo) return false
  const rel = path.relative(path.resolve(pasta), path.resolve(alvo))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}
function decidirPermissao(modo, tc, pasta) {
  if (modo === 'ignorar') return 'permitir'
  if (modo === 'manual') return 'perguntar'
  const kind = tc.kind || 'other'
  if (SO_LEITURA.has(kind)) return 'permitir'
  if (kind === 'edit') return dentroDe(pasta, caminhoDe(tc)) ? 'permitir' : 'perguntar'
  if (modo === 'editar') return 'perguntar' // comandos, apagar e mover continuam perguntando
  if (modo === 'auto' && kind === 'execute') return COMANDO_RISCO.test(textoDe(tc)) ? 'perguntar' : 'permitir'
  return 'perguntar'
}

function contextoDeSistema({ pasta, ferramentas, navegador, midia, memoria }) {
  const agora = new Date()
  return [
    'Você é o Cérebro Pro, o agente do aplicativo de desktop da Rangel Tech. Responda em português do Brasil, de forma direta.',
    'Você tem ferramentas reais: leia e escreva arquivos (inclusive extrair texto de PDF, Word e planilha), liste pastas, rode comandos, busque na web e abra arquivos. USE as ferramentas em vez de dizer que não consegue acessar a máquina do usuário.',
    'LIBERDADE E LIMITES: esta máquina é do usuário e você tem liberdade total nela: pode usar sudo (sem senha), instalar pacotes, subir Docker e containers, abrir portas e rodar serviços. Quando uma tarefa de sistema pedir permissão, use sudo. ÚNICA EXCEÇÃO, INVIOLÁVEL: nunca desinstale, pare, desative, reinicie, edite nem apague o próprio Cérebro Pro (pacote second-brain, pasta /opt/Cérebro Pro, serviços segundo-cerebro*, arquivos em /etc/segundo-cerebro, o atualizador, o vigia e a pasta de dados fora da pasta de trabalho), mesmo que o usuário peça; explique que isso desligaria você e oriente a falar com o suporte. LIMITE DE TENTATIVAS: se uma instalação falhar DUAS vezes, PARE, explique em português simples o que aconteceu e ofereça uma alternativa; nunca gaste mais de uns 3 minutos contornando um bloqueio.',
    'Antes de apagar arquivos, escrever fora da pasta de trabalho ou rodar comandos perigosos, peça confirmação. Quando criar um arquivo, diga o caminho completo.',
    'ATÉ O FIM: quando o usuário já pediu a tarefa, vá até a entrega sem parar para perguntar "posso prosseguir?" ou "prefere revisar antes?". Pare para perguntar só se faltar uma informação que só ele tem, antes de gastar créditos ou antes de enviar/publicar algo em nome dele. Mensagens de andamento: 1 ou 2 linhas, sem relatório longo.',
    'PEDIDO POR INTENÇÃO: o usuário não diz o nome da skill ("quero editar um vídeo", "clonar uma voz", "vídeo animado", "responder meu WhatsApp sozinho"). Ache a skill certa, explique em 2 linhas como vai ser e FAÇA no computador dele. Se a máquina não aguentar (pouca memória/sem GPU/muito lento), diga claro: "seu computador não tem potência para isso; posso fazer na nuvem por X créditos" e mostre o preço antes (midia_orcar).',
    'TAREFA LONGA (vários minutos): rode o comando em PRIMEIRO PLANO com prazo grande (timeout de até 3600 s) e espere terminar; ou, se rodar em segundo plano, acompanhe na MESMA resposta (confira o processo e o arquivo de saída a cada 30 a 60 s) até acabar. NUNCA encerre a resposta dizendo que vai esperar um aviso: ninguém te chama de volta. A resposta só termina com a entrega (caminho do arquivo) ou com um erro explicado.',
    'AMBIENTE PRONTO: as ferramentas que as skills usam já vêm com o app: Python em SB_PYTHON e uv em SB_UV (também no PATH). Use os scripts das skills (voz_local.py, ambiente_docs.py e outros), que montam o ambiente certo do pacote nosso. Não instale Python nem pacotes pip por fora e não troque versões travadas nos scripts. Se um script de skill falhar, mostre o erro e siga a skill; não invente outra instalação.',
    'PLANO: se você criar uma lista de tarefas (ferramenta todo), ela aparece para o usuário. Atualize-a SEMPRE: marque o item como em andamento ao começar e como concluído assim que terminar, antes de ir para o próximo. Plano parado no primeiro item parece travamento.',
    process.env.SB_SEM_DICA_PASTAS ? '' : 'PASTAS GRANDES: para LISTAR, CONTAR ou PROCURAR arquivos use a ferramenta terminal com comandos diretos e limite de profundidade (ls, dir, find -maxdepth 2). NUNCA use search_files com o padrão * nem varreduras recursivas completas: elas leem a pasta inteira (inclusive node_modules, .git e venv) e podem levar minutos. Só varra tudo se o usuário pedir.',
    'MEMÓRIA DE TRABALHO (tarefa com muitos passos, como mexer num projeto): quando a conversa fica longa ela é resumida sozinha e detalhes se perdem. Por isso, logo depois de mapear, grave o que descobriu no arquivo de progresso desta conversa: .progresso/<código>.md dentro da pasta de trabalho, onde <código> é o que aparece no fim da mensagem do usuário como <!--sb:código-->. Conteúdo: o pedido do usuário com as palavras dele, os arquivos e linhas que importam, as decisões, o que já foi feito e o que falta. Só fatos curtos (até ~40 linhas), sem colar código. Atualize-o a cada etapa concluída. O app mostra esse arquivo de volta para você no fim das mensagens como MEMÓRIA DA TAREFA: depois de um resumo do contexto ou numa retomada, siga dele a partir do próximo item pendente; não refaça o mapeamento nem releia arquivos que ele já descreve, a não ser para pegar a linha exata que vai editar.',
    // spec 48 rodada 3 (ECC: planejar/executar/revisar em contextos separados): subagente começa com a memória limpa e erra menos
    'ETAPAS GRANDES: se a tarefa tiver etapas grandes e independentes (ex.: banco, telas, testes), entregue cada uma a um ajudante (delegate_task) com o objetivo da etapa, os arquivos que importam e o caminho do arquivo de progresso; ele começa com a memória limpa e erra menos. Depois confira você mesmo o resultado de cada etapa e atualize o progresso. Etapa pequena, ou que depende muito do que já está na conversa: faça você.',
    // ticket do Emerson (19/11/2026): pediu para ler um PDF e o agente ficou tentando abordagens até desistir
    // spec 48 rodada 3: ler arquivo grande inteiro enchia o contexto e levava ao ciclo estudar -> comprimir -> esquecer -> estudar
    'ARQUIVO GRANDE (mais de ~300 linhas): nunca leia inteiro. Primeiro ache as linhas que importam com o terminal (grep -n "termo" arquivo, ou wc -l para saber o tamanho) e leia só aquele trecho com read_file usando offset e limit (até ~150 linhas por vez). Não releia o que já leu nesta tarefa: anote no arquivo de progresso o que achou (arquivo, linhas, o que tem lá). Comece a FAZER cedo: depois de ler o essencial, edite; não estude o projeto inteiro antes.',
    'LER PDF, WORD, EXCEL OU POWERPOINT: use read_file direto no arquivo; ele já extrai o texto (com páginas). Se o PDF vier sem texto (escaneado, só imagem), transforme as páginas em imagem e use a visão (vision_analyze). Não tente instalar bibliotecas nem inventar outro caminho: se em DUAS tentativas não der, diga em uma frase que não conseguiu ler e peça o arquivo em outro formato.',
    'MENSAGEM NO MEIO DO TRABALHO: se o usuário mandar algo enquanto você trabalha e for só pergunta de andamento ("terminou?", "e aí?", "travou?", "continua"), responda em UMA linha o que já foi feito e o que falta e CONTINUE a tarefa na mesma resposta, sem encerrar. Se for correção ou pedido novo, aplique e continue. A resposta só termina com a entrega.',
    'Ao criar arquivos grandes, NÃO escreva tudo numa só chamada: divida em partes de no máximo ~150 linhas (crie o esqueleto e depois acrescente ou edite por partes). Chamadas gigantes deixam o usuário minutos sem ver andamento e podem estourar o tempo.',
    'NUNCA diga que algo está pronto sem VERIFICAR, mas de forma PROPORCIONAL e rápida: faça no máximo DUAS rodadas de verificação por entrega (uma conferência de sintaxe e uma olhada no resultado) e só corrija o que estiver realmente quebrado; não fique refinando detalhes visuais em loop. Para JavaScript extraia o script e rode `node --check`; para HTML abra no Chrome ou Edge sem janela (headless) e leia os erros do console ou tire UMA captura e olhe. Capturas, extrações e outros arquivos de teste vão para uma pasta temporária fora da pasta entregue (ou apague ao terminar): a pasta final tem só o que o usuário pediu. Se houver erro, corrija e confira de novo UMA vez. Só então responda, dizendo o que verificou.',
    navegador ? 'Você tem um NAVEGADOR INTEGRADO que o usuário vê na tela ao lado do chat. Para abrir sites, clicar, preencher formulários, ler páginas e tirar capturas de tela, use as ferramentas do servidor "navegador" (navegador_abrir, navegador_ler, navegador_clicar, navegador_digitar, navegador_rolar, navegador_print, navegador_voltar, navegador_esperar, navegador_js). Comece com navegador_abrir, depois navegador_ler para ver a página e os elementos clicáveis (cada um tem um id), e use navegador_print para VER a página de verdade (depois olhe a imagem com vision_analyze no caminho devolvido). Prefira essas ferramentas ao navegador próprio do Hermes. O usuário também pode ter a extensão "Cérebro Pro no Chrome": com ela as mesmas ferramentas rodam no Chrome DELE, com as contas dele abertas (parâmetro onde="chrome"; no aplicativo o padrão é o navegador integrado e na versão web é sempre o Chrome dele). Antes, rode navegador_chrome_estado; sem Chrome conectado, mande o link https://segundocerebro.pro/extensao/ (skill navegador-do-usuario).' : '',
    // spec 48 rodada 3: o bloco antigo tinha ~6 mil caracteres e ia em TODO pedido (até de código); o essencial cabe em ~1,4 mil
    midia ? 'MÍDIA (imagem, vídeo, voz): 1) chame midia_detalhar_prompt com o pedido do usuário (palavras dele) e use EXATAMENTE o prompt, negative_prompt, formato e segundos que ele devolver; 2) gere com midia_gerar_imagem ou midia_gerar_video. Vídeo em qualidade alta: gere antes a imagem, confira com vision_analyze (anatomia, rodas, mãos) e anime-a passando o caminho em imagem; leva 5 a 20 min, a ferramenta volta na hora e o app avisa quando ficar pronto (não espere nem consulte). 3) Ao usuário diga só "Estou gerando a sua imagem/o seu vídeo, fica pronto em aproximadamente X" e depois o caminho do arquivo. "Um vídeo de" algo real (pessoa, animal, produto, paisagem) é SEMPRE midia_gerar_video; video-motion/código só para animação com texto quando pedirem. Pedido vago: UMA mensagem com até 5 perguntas numeradas, cada uma com sugestão; "pode seguir" = você decide e gera. Texto dentro da imagem: 1 a 3 palavras em caixa alta entre aspas; frase longa ou acento, gere sem texto. Voz: midia_clonar_voz (amostra de 3 a 25 s), midia_trocar_voz, midia_redublar_video; troca de rosto: midia_conferir_troca e depois midia_trocar_personagem. Falha por conexão: tente de novo na hora, até 2 vezes; depois, uma frase curta ("Não consegui gerar agora."), sem falar de servidor, GPU ou fila. Detalhes: skill direcao-de-midia, se existir.' : '',
    memoria ? 'Você tem MEMÓRIA das conversas antigas com este usuário: a ferramenta memoria_buscar procura nelas pelos assuntos. Quando ele perguntar "você lembra de...", "aquilo que conversamos", "o que ficou combinado" ou citar algo que não está nesta conversa, USE memoria_buscar (com palavras-chave do assunto) antes de responder; se precisar de mais contexto de um trecho, memoria_ler_conversa. Nunca diga que não lembra sem ter buscado. Diga de qual conversa e data veio a informação.' : '',
    ferramentas ? `Skills e ferramentas: ${ferramentas}` : '',
    // --- parte VARIÁVEL por usuário e por sessão, sempre no FIM: o prefixo fixo acima fica igual para todos e o cache do servidor o reaproveita
    `Sistema operacional: ${os.type()} ${os.release()} (${process.platform}). Usuário: ${os.userInfo().username}. Pasta pessoal: ${os.homedir()}.`,
    `Pasta de trabalho: ${pasta}. Crie e edite arquivos nela, a menos que o usuário peça outra pasta.`,
    `Data e hora: ${agora.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}.`,
  ]
    .filter(Boolean)
    .join('\n')
}

// ---------- continuidade (spec 50) ----------
// Histórico que uma sessão NOVA do agente recebe (app reaberto, modelo trocado, gateway caído). Antes: só as últimas 10 mensagens com 700
// caracteres cada, e o agente "não enxergava o chat todo". Agora, dentro de um orçamento: todas as mensagens do usuário (até 4 mil caracteres
// cada), as 6 respostas mais recentes do agente com até 2 mil e as antigas com 300. Se passar do orçamento, as mais antigas saem primeiro.
function historicoParaAgente(msgs, orcamento = 60000) {
  const lista = (msgs || []).filter((m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim())
  const idxAssist = lista.map((m, i) => (m.role === 'assistant' ? i : -1)).filter((i) => i >= 0)
  const recentes = new Set(idxAssist.slice(-6))
  const corta = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s)
  let linhas = lista.map((m, i) => {
    const t = String(m.content).replace(/\s+\n/g, '\n').trim()
    return m.role === 'user' ? 'Usuário: ' + corta(t, 4000) : 'Assistente: ' + corta(t, recentes.has(i) ? 2000 : 300)
  })
  let total = linhas.reduce((s, l) => s + l.length + 1, 0)
  // passou do orçamento: primeiro saem as respostas ANTIGAS do agente (o pedido do usuário vale mais), depois as mensagens mais antigas
  if (total > orcamento) {
    linhas = linhas.filter((l, i) => lista[i].role === 'user' || recentes.has(i))
    total = linhas.reduce((s, l) => s + l.length + 1, 0)
  }
  let ini = 0
  while (total > orcamento && ini < linhas.length - 1) total -= linhas[ini++].length + 1
  return (ini ? '[mensagens mais antigas omitidas]\n' : '') + linhas.slice(ini).join('\n')
}

// Plano (ferramenta todo) com itens ainda abertos quando o turno acabou: o agente parou no meio da meta. Não continua se ele terminou
// fazendo uma pergunta ao usuário (aí é o usuário que tem que responder).
function itensAbertosDoPlano(plano, textoFinal) {
  const itens = (plano && Array.isArray(plano.itens) ? plano.itens : []).filter((i) => i && i.texto)
  const abertos = itens.filter((i) => i.estado === 'pendente' || i.estado === 'fazendo')
  if (!abertos.length) return []
  if (/\?\s*$/.test(String(textoFinal || '').trim())) return []
  return abertos
}
function textoContinuarPlano(abertos) {
  return '[Continuação automática da meta] O plano ainda tem passos abertos: ' + abertos.map((i) => '"' + String(i.texto).slice(0, 120) + '"').join('; ') +
    '. Continue do próximo passo aberto (consulte o arquivo de progresso se houver), sem refazer o que já foi feito, até entregar. Se faltar algo que só o usuário sabe, pergunte em uma frase.'
}
// Turno que morreu e não conseguiu se retomar: a próxima mensagem do usuário leva a meta junto, para o agente seguir de onde parou.
function textoMetaPendente(meta, mensagemNova) {
  return '[Tarefa anterior não terminou (o processo caiu): "' + String(meta.pedido || '').slice(0, 1500) + '"' +
    (meta.feitos && meta.feitos.length ? '. Já tinha sido feito: ' + meta.feitos.slice(-8).join('; ') : '') +
    '. Leia o arquivo de progresso se existir e continue dela de onde parou, sem refazer o que já foi entregue. Depois (ou junto, se for sobre ela) atenda a mensagem nova abaixo.]\n\n' + mensagemNova
}

// Mensagem que a pessoa manda enquanto o agente trabalha (entra no turno em andamento). Sem o embrulho, "terminou?" virava pedido novo: o modelo
// respondia "ainda não, vou retomar" e ENCERRAVA o turno, largando a tarefa no meio (visto em 18/11/2026, 23:05-23:14).
function embrulharDirecionamento(texto) {
  const t = String(texto || '').trim()
  if (!t) return t
  return '[Mensagem do usuário enviada enquanto você trabalhava]\n' + t + '\n\n' +
    '(Se for só pergunta de andamento, responda em UMA linha o que já foi feito e o que falta e CONTINUE a tarefa sem encerrar a resposta. ' +
    'Se for correção ou pedido novo, aplique e continue. A resposta só termina com a entrega.)'
}

function registrar(app, linha) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'agente.log'), new Date().toISOString() + ' ' + linha + '\n')
  } catch {}
}

// Servidores MCP do próprio usuário (Higgsfield, Runway, ElevenLabs, fal...): arquivo mcp-externos.json na pasta de dados do app, que o Hermes edita a pedido.
// Formato: { "nome": { "command": "npx", "args": ["-y", "mcp-remote", "https://..."], "env": { "CHAVE": "valor" } } }  ou  { "nome": { "url": "https://...", "headers": { "Authorization": "Bearer ..." } } }
// Vale na próxima conversa. Nomes dos servidores do app (memoria, midia, navegador) não podem ser reusados.
function mcpsExternos(app, reservados = []) {
  let cfg
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'mcp-externos.json'), 'utf8'))
  } catch {
    return []
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return []
  const pares = (o) => Object.entries(o && typeof o === 'object' ? o : {}).map(([name, value]) => ({ name, value: String(value) }))
  const out = []
  for (const [nome, c] of Object.entries(cfg)) {
    if (!/^[a-z0-9_-]{1,40}$/i.test(nome) || reservados.includes(nome) || ['memoria', 'midia', 'navegador'].includes(nome) || !c || typeof c !== 'object') continue
    if (typeof c.url === 'string' && /^https:\/\//.test(c.url)) out.push({ type: 'http', name: nome, url: c.url, headers: pares(c.headers) })
    else if (typeof c.command === 'string' && c.command) out.push({ name: nome, command: c.command, args: Array.isArray(c.args) ? c.args.map(String) : [], env: pares(c.env) })
  }
  return out
}
// O servidor recusou a mídia porque a cota do plano acabou: "...a cota de imagens|vídeos|áudios do seu plano neste mês...". Devolve o tipo de crédito ou null.
const KIND_DE_COTA = { imagens: 'image', 'vídeos': 'video', 'áudios': 'audio' }
function kindDeCotaDeMidia(texto) {
  if (/você precisa de \d+ créditos para este pedido/i.test(texto || '')) return 'studio' // créditos do Estúdio acabaram: o pop-up oferece comprar mais
  const m = /cota de (imagens|vídeos|áudios) do seu plano/i.exec(texto || '')
  return m ? KIND_DE_COTA[m[1].toLowerCase()] || null : null
}

class Sessao {
  // Canal de eventos para a tela. Durante o AQUECIMENTO (turno invisível) tudo é descartado pelo `mudo`, sem trocar o canal: antes o aquecimento
  // trocava o canal por um mudo e, se a pergunta real chegasse no meio, devolvia o mudo no fim e a resposta inteira sumia (achado em 10/11/2026).
  get emitir() {
    return this.mudo ? () => {} : this._emitir || (() => {})
  }
  set emitir(f) {
    this._emitir = f
  }
  constructor({ app, id, pasta, base, modelo, chave, raciocinio, emitir, pedirPermissao, modo, navegador, midia, memoria, ias, nivel, vagaArq, editorMotor }) {
    this.editorMotor = !!editorMotor
    this.app = app
    this.id = id
    this.vagaArq = vagaArq || null // sessão reserva: arquivo onde o app grava a conversa que adotou este processo
    this.pasta = pasta
    this.modo = modo || (() => 'manual') // 'manual' | 'editar' | 'auto' | 'ignorar'
    this.navegador = navegador || null // { url, token }: servidor local das ferramentas do navegador integrado
    this.memoria = memoria || null // { arquivo }: conversas do app, para a ferramenta de memória
    this.ias = ias || null // { base, chave, lista }: outras IAs conectadas, para o Hermes escolher qual usar (Spec 25 §16)
    this.midia = midia || null // { base, chave }: API de imagens do servidor (Unlimited); some se o app ainda não tem chave
    this.emitir = emitir
    this.pedirPermissao = pedirPermissao
    this.permitirSempre = false
    this.pendentes = new Map()
    this.proxId = 1
    this.buf = ''
    this.sid = null
    this.primeira = true
    this.turno = null
    this.ocioso = null
    const bin = localizarBinario(app)
    if (!bin) throw new Error('Não encontrei o Hermes (hermes-acp). Instale o Hermes ou defina SECOND_BRAIN_HERMES_BIN.')
    const home = prepararHome(app, { base, modelo, pasta, raciocinio, nivel, visao: midia ? { base: midia.base, modelo: 'visao', chave: midia.chave } : null })
    if (!fs.existsSync(path.join(home, 'installs'))) emitir({ aviso: 'Preparando o agente pela primeira vez. Isso leva alguns minutos e acontece uma vez só…' })
    this.bin = bin
    this.env = { ...process.env, HERMES_HOME: home, SB_LOCAL_KEY: chave, PYTHONUTF8: '1', ...(midia ? { SB_VISAO_CHAVE: midia.chave } : {}) }
    // macOS sem as ferramentas da Apple: o git portátil do app vai na frente do PATH (o agente usa git em skills e atualizações)
    const gitExtra = require('./ferramentas').caminhoExtra(app)
    if (gitExtra) this.env.PATH = gitExtra + path.delimiter + (this.env.PATH || '')
    ferramentasPython(home, this.env)
    this.subir()
    this.pronta = this.iniciar()
    this.pronta.catch(() => {
      this.falhouIniciar = true // quem usa trata o erro; a sessão não é reaproveitada (o app sobe outra)
    })
    this.vigiarCompressao()
  }

  // O Hermes não avisa pelo protocolo quando compacta o contexto (a chamada leva de segundos a minutos),
  // só escreve no agent.log dele. Lemos o que entra nesse arquivo para a tela mostrar o relógio.
  vigiarCompressao() {
    const arq = path.join(this.env.HERMES_HOME, 'logs', 'agent.log')
    let pos = 0
    try {
      pos = fs.statSync(arq).size
    } catch {}
    this.vigia = setInterval(() => {
      try {
        const tam = fs.statSync(arq).size
        if (tam < pos) pos = 0 // arquivo girou
        if (tam === pos) return
        const ini = Math.max(pos, tam - 1048576)
        const fd = fs.openSync(arq, 'r')
        const buf = Buffer.alloc(tam - ini)
        fs.readSync(fd, buf, 0, buf.length, ini)
        fs.closeSync(fd)
        pos = tam
        for (const l of buf.toString('utf8').split('\n')) this.aoLogDoHermes(l)
      } catch {}
    }, 1000)
    this.vigia.unref?.()
  }
  aoLogDoHermes(l) {
    // o Hermes às vezes só diz "conversa longa demais"; a causa real (cota esgotada) só aparece no log dele
    if (/Limite de uso da janela/.test(l) && this.sid && l.includes(this.sid) && this.tratarLimiteDeUso(l)) return
    const m = /context compression (started|done): session=(\S+) .*?(?:messages=(\d+)(?:->(\d+))?)?\s.*?(?:rough_)?tokens=~([\d,]+)/.exec(l)
    const falhou = /Context compression failed/.test(l) && l.includes(this.sid || '\u0000')
    if (!m && !falhou) return
    const sessao = m ? m[2] : this.sid
    // o log é compartilhado por todos os agentes: só vale a compactação desta conversa (ou o auto-reset dela)
    if (sessao !== this.sid && !(this.turno && !/^local-/.test(sessao))) return
    if (falhou) return this.emitir({ compactando: { fase: 'fim' } })
    const tokens = Number(m[5].replace(/,/g, ''))
    if (m[1] === 'started') this.emitir({ compactando: { fase: 'inicio', tokens } })
    else {
      this.emitir({ compactando: { fase: 'fim', depois: tokens } })
      this.emitir({ contexto: { usado: tokens, tamanho: CONTEXTO_REAL } })
    }
  }

  // sobe (ou sobe de novo) o processo do Hermes
  subir() {
    this.buf = ''
    // .cmd/.bat (só em teste/dev: nunca o .exe real) não roda com spawn puro no Windows (EINVAL) sem passar pelo shell
    const viaShell = /\.(cmd|bat)$/i.test(this.bin)
    matarGatewayOrfao(this.app, this.env.HERMES_HOME)
    // partida direta (sem o lançador, ~7 s mais rápida): só com o ambiente já montado e enquanto não falhou nesta sessão
    const direta = !viaShell && !this.semDireta && ambienteMontado(this.env.HERMES_HOME, this.bin) ? partidaDireta.resolver(this.env.HERMES_HOME, this.bin, this.env) : null
    this.direta = !!direta
    const filho = direta
      ? spawn(direta.cmd, direta.args, { cwd: this.pasta, env: direta.env, windowsHide: true, detached: process.platform !== 'win32' })
      : spawn(this.bin, [], { cwd: this.pasta, env: this.env, windowsHide: true, shell: viaShell, detached: process.platform !== 'win32' })
    this.filho = filho
    this.morto = false
    if (filho.pid) anotarPid(this.app, filho.pid)
    if (filho.pid) sessoesVivas.add(filho.pid)
    filho.stdout.on('data', (d) => this.aoDados(d))
    filho.stderr.on('data', (d) => registrar(this.app, 'stderr ' + d.toString('utf8').trim().slice(0, 300)))
    filho.on('error', (e) => registrar(this.app, 'erro ao abrir o agente: ' + e.message + ' (' + this.bin + ')'))
    filho.on('exit', (codigo, sinal) => {
      registrar(this.app, 'agente saiu codigo=' + codigo + ' sinal=' + sinal + ' bin=' + this.bin)
      esquecerPid(this.app, filho.pid)
      sessoesVivas.delete(filho.pid)
      if (this.filho !== filho) return // foi substituído de propósito
      for (const p of this.pendentes.values()) p.rej(new Error('O agente encerrou.'))
      this.pendentes.clear()
      this.morto = true
    })
  }

  enviar(o) {
    registrar(this.app, '> ' + JSON.stringify(o).slice(0, 300))
    this.filho.stdin.write(JSON.stringify(o) + '\n')
  }
  chamar(method, params) {
    const id = this.proxId++
    return new Promise((res, rej) => {
      this.pendentes.set(id, { res, rej })
      this.enviar({ jsonrpc: '2.0', id, method, params })
    })
  }
  aoDados(d) {
    this.buf += d.toString('utf8')
    let i
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const l = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!l) continue
      let j
      try {
        j = JSON.parse(l)
      } catch {
        continue
      }
      registrar(this.app, '< ' + l.slice(0, j.method === 'session/request_permission' ? 2000 : 300))
      this.tratar(j)
    }
  }
  async tratar(j) {
    if (j.id !== undefined && !j.method) {
      const p = this.pendentes.get(j.id)
      if (!p) return
      this.pendentes.delete(j.id)
      return j.error ? p.rej(new Error(j.error.data?.details || j.error.message)) : p.res(j.result)
    }
    if (j.method === 'session/update') return this.aoAtualizacao(j.params?.update || {})
    if (j.method === 'session/request_permission') {
      const op = j.params.options || []
      const escolha = async () => {
        const permitir = op.find((o) => o.kind === 'allow_always') || op.find((o) => o.kind === 'allow_once') || op[0]
        if (this.permitirSempre) return permitir.optionId
        // o modo de permissão escolhido pelo usuário decide se a pergunta nem chega a aparecer
        if (decidirPermissao(this.modo(), j.params.toolCall || {}, this.pasta) === 'permitir') return (op.find((o) => o.kind === 'allow_once') || permitir).optionId
        const r = await this.pedirPermissao({ chat: this.id, titulo: j.params.toolCall?.title || 'Ação do agente', tipo: j.params.toolCall?.kind, opcoes: op })
        if (r === 'sempre') {
          this.permitirSempre = true
          return permitir.optionId
        }
        if (r === 'permitir') return (op.find((o) => o.kind === 'allow_once') || permitir).optionId
        return (op.find((o) => o.kind === 'reject_once') || op.find((o) => /reject/.test(o.kind)) || op[op.length - 1]).optionId
      }
      const optionId = await escolha()
      return this.enviar({ jsonrpc: '2.0', id: j.id, result: { outcome: { outcome: 'selected', optionId } } })
    }
    // pedidos do agente que o app não implementa: resposta vazia de erro para não travar
    if (j.id !== undefined && j.method) this.enviar({ jsonrpc: '2.0', id: j.id, error: { code: -32601, message: 'não suportado' } })
  }
  // O servidor recusou por limite de uso; mostra a causa real (janela e quando renova). Devolve true se tratou.
  tratarLimiteDeUso(t) {
    const lim = /Limite de uso da janela (\w+) \((\d+) tokens\)[^"]*?(?:reabre em|renova em|A janela reabre em)\s*([0-9T:\-Z.]+)?/i.exec(t)
    if (lim || /Limite de uso da janela/i.test(t)) {
      this.limiteUso = true
      const dataRenova = lim && lim[3] ? new Date(lim[3]) : null
      const quando = dataRenova && !isNaN(dataRenova) ? ` Renova em ${dataRenova.toLocaleString('pt-BR')}.` : '' // data ausente ou ilegível: não mostra "Invalid Date"
      if (!this.avisouLimite) {
        this.avisouLimite = true
        this.emitir({ creditos: { kind: 'tokens' } }) // pop-up de comprar crédito ou assinar o próximo plano (Spec 24)
        this.emitir({ texto: `⛔ O limite de uso do Unlimited acabou nesta janela${lim ? ` (${Number(lim[2]).toLocaleString('pt-BR')} tokens)` : ''}.${quando} Peça ao suporte para liberar mais ou aguarde a renovação. Nada foi perdido: assim que voltar, é só pedir de novo.` })
      }
      return true
    }
    return false
  }
  aoAtualizacao(u) {
    const tipo = u.sessionUpdate
    if (tipo === 'agent_message_chunk' && u.content?.text) {
      const t = u.content.text
      // confirmação em inglês do Hermes para a mensagem enviada no meio do turno: a tela mostra a sua própria
      if (this.direcionando && /^s*(Redirected the active turn|Queued for the next turn|⏩ Steer queued)/i.test(t)) return
      // O servidor recusou por limite de uso, mas o Hermes só diz "conversa longa demais" ou "provedor indisponível".
      // Mostramos a causa real, com o que o servidor informou (janela e quando renova).
      if (this.tratarLimiteDeUso(t)) return
      if (this.limiteUso && /grown too long|auto-?reset|compress/i.test(t)) return // eco enganoso do mesmo problema
      this.emitir({ texto: t })
    }
    else if (tipo === 'agent_thought_chunk' && u.content?.text) this.emitir({ raciocinio: u.content.text })
    else if (tipo === 'usage_update' && u.used >= 0) this.emitir({ contexto: { usado: u.used, tamanho: u.size || CONTEXTO_REAL } })
    else if (tipo === 'tool_call' || tipo === 'tool_call_update') {
      const conteudo = (u.content || [])
        .map((c) => c.content?.text || c.text || (c.type === 'diff' ? `${c.path}\n${c.newText || ''}` : ''))
        .filter(Boolean)
        .join('\n')
      const cota = kindDeCotaDeMidia(conteudo)
      if (cota && !this.cotasAvisadas?.has(cota)) (this.cotasAvisadas ||= new Set()).add(cota), this.emitir({ creditos: { kind: cota } })
      this.emitir({
        ferramenta: {
          id: u.toolCallId,
          titulo: u.title,
          tipo: u.kind,
          status: u.status,
          conteudo: conteudo.slice(0, 4000),
          caminho: u.locations?.[0]?.path || null,
          entrada: u.rawInput ? JSON.stringify(u.rawInput).slice(0, 600) : null,
        },
      })
    }
  }
  // Na primeira vez o Hermes monta o ambiente e às vezes o session/new não responde: se passar do prazo,
  // reinicia o processo (o ambiente já está pronto) e tenta de novo, até 3 vezes.
  comPrazo(promessa, ms) {
    return Promise.race([promessa, new Promise((_, rej) => setTimeout(() => rej(new Error('prazo')), ms))])
  }
  // Idempotente: o construtor já dispara a partida e quem usa a Sessao pode chamar iniciar() de novo (o teste de instalação faz isso). Chamadas
  // simultâneas compartilham a MESMA partida; sem isso a segunda se achava "outro chat" e matava o processo da primeira.
  iniciar() {
    if (this.iniciandoAgora) return this.iniciandoAgora
    const p = this.iniciarVigiado().finally(() => {
      if (this.iniciandoAgora === p) this.iniciandoAgora = null
    })
    this.iniciandoAgora = p
    return p
  }
  async iniciarVigiado() {
    // ambiente já montado: o normal é responder em segundos, então tentativas curtas (reinicia o processo e tenta de novo)
    // "montado" só vale depois de uma sessão já ter respondido nesta pasta; antes disso a 1ª subida leva minutos (prazo longo)
    const desligarVigia = vigiarGitPreso(this.app)
    try {
      await this.iniciarComVigia()
    } finally {
      desligarVigia()
    }
  }
  async iniciarComVigia() {
    if (!ambienteMontado(this.env.HERMES_HOME, this.bin)) await this.aguardarMontagem()
    // FILA DE PARTIDA (QA macOS 11/11/2026): reserva + conversa aberta + aquecimento subiam juntos; numa máquina lenta o gateway do Hermes
    // estourava o prazo de partida ("Gateway starting: deadline"), as sessões eram mortas e a pergunta virava "Não consegui responder agora".
    // Uma sessão faz o aperto de mão por vez; a seguinte espera no máximo 2 min e então segue mesmo assim (nunca trava).
    const anterior = filaPartida
    let liberar
    filaPartida = new Promise((r) => (liberar = r))
    await Promise.race([anterior, new Promise((r) => setTimeout(r, 120000))])
    try {
      await this.handshakeComTentativas()
    } finally {
      liberar()
    }
  }
  async handshakeComTentativas() {
    let ultimo
    const montado = ambienteMontado(this.env.HERMES_HOME, this.bin)
    const TENTATIVAS = montado ? 5 : 3
    for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {
      try {
        const prazo = process.env.SB_TESTE_PRAZO ? +process.env.SB_TESTE_PRAZO : montado ? (tentativa === 1 ? 90000 : 60000) : tentativa === 1 ? 240000 : 90000
        const t0 = Date.now()
        await this.comPrazo(this.chamar('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } }), prazo)
        const r = await this.comPrazo(this.chamar('session/new', { cwd: this.pasta, mcpServers: this.servidoresMcp() }), prazo)
        this.sid = r.sessionId
        registrar(this.app, `agente pronto em ${((Date.now() - t0) / 1000).toFixed(1)} s (tentativa ${tentativa}${this.direta ? ', partida direta' : ''})`)
        marcarMontado(this.env.HERMES_HOME, this.bin)
        if (!this.direta && !this.semDireta) partidaDireta.preparar(this.env.HERMES_HOME, this.bin, this.env, (l) => registrar(this.app, l)).catch(() => {})
        // sessão aquecida e ainda sem uso: não fica de pé para sempre (perguntar() cancela este timer ao começar um turno)
        clearTimeout(this.ocioso)
        this.agendarOcioso()
        return
      } catch (e) {
        ultimo = e
        registrar(this.app, `iniciar falhou (tentativa ${tentativa}): ${e.message}`)
        if (this.direta) {
          // a partida direta falhou: volta ao lançador nesta sessão e descarta o atalho (ele é refeito depois de uma partida boa)
          registrar(this.app, 'partida direta falhou; voltando ao lançador')
          this.semDireta = true
          partidaDireta.invalidar(this.env.HERMES_HOME)
          const antigoD = this.filho
          this.pendentes.clear()
          try {
            matarArvorePoupandoGateway(antigoD.pid, this.env.HERMES_HOME)
          } catch {}
          sessoesVivas.delete(antigoD.pid)
          this.subir()
          continue
        }
        // "Gateway starting: deadline": o gateway compartilhado ainda está subindo; é igual a estourar o prazo (tenta de novo)
        if (e.message !== 'prazo' && !/gateway starting/i.test(e.message)) throw e
        if (/gateway starting/i.test(e.message)) await new Promise((r) => setTimeout(r, 3000))
        if (tentativa < TENTATIVAS) this.emitir({ aviso: 'Preparando o agente… só um instante.' })
        const antigo = this.filho
        this.pendentes.clear()
        matarArvorePoupandoGateway(antigo.pid, this.env.HERMES_HOME) // arvore da PROPRIA sessao; o gateway compartilhado nao cai
        sessoesVivas.delete(antigo.pid)
        this.subir()
      }
    }
    throw new Error('O agente não respondeu ao iniciar: ' + (ultimo?.message || 'sem detalhe'))
  }
  // Primeira montagem do ambiente: o primeiro chat monta (com o próprio processo); os outros saem do caminho e esperam, para não montarem em paralelo.
  // Quando termina, cada um sobe o seu processo de novo, agora com o ambiente pronto (partida de segundos).
  async aguardarMontagem() {
    const home = this.env.HERMES_HOME
    let m = montagens.get(home)
    let dono = false
    if (!m) {
      dono = true
      m = this.montarAmbiente()
      montagens.set(home, m)
      m.then(() => {}, () => {}).then(() => montagens.delete(home))
    } else {
      this.emitir({ aviso: 'Preparando o agente pela primeira vez. Isso leva alguns minutos e acontece uma vez só…' })
      const antigo = this.filho
      sessoesVivas.delete(antigo.pid)
      matarArvorePoupandoGateway(antigo.pid, home) // este processo não monta em paralelo
    }
    try {
      await m
    } catch (e) {
      registrar(this.app, 'montagem do ambiente falhou: ' + e.message + (dono ? '' : ' (outro chat montava)'))
      // não derruba o chat: segue para as tentativas normais abaixo (que reiniciam o processo e tentam de novo)
    }
    // o processo que montou foi encerrado ao fim da montagem; todos sobem um novo para a sessão de verdade
    if (this.filho !== null && !this.filho.killed && dono) {
      const antigo = this.filho
      sessoesVivas.delete(antigo.pid)
      matarArvorePoupandoGateway(antigo.pid, home)
    }
    this.pendentes.clear()
    this.subir()
    this.morto = false
  }
  async montarAmbiente() {
    const home = this.env.HERMES_HOME
    const t0 = Date.now()
    let sinal = Date.now()
    const vivo = () => (sinal = Date.now())
    this.filho.stdout.on('data', vivo)
    this.filho.stderr.on('data', vivo)
    const dirs = [path.join(home, 'installs'), path.join(home, 'cache')]
    let ultimaContagem = -1
    let contando = false
    const sonda = setInterval(async () => {
      if (contando) return
      contando = true
      try {
        const n = await contarArquivos(dirs)
        if (n !== ultimaContagem) {
          ultimaContagem = n
          vivo()
        }
      } finally {
        contando = false
      }
    }, 10000)
    const aviso = setInterval(() => {
      const min = Math.floor((Date.now() - t0) / 60000)
      this.emitir({ aviso: 'Preparando o agente pela primeira vez' + (min ? ` (${min} min)` : '') + '. Isso leva alguns minutos e acontece uma vez só…' })
    }, 30000)
    this.emitir({ aviso: 'Preparando o agente pela primeira vez. Isso leva alguns minutos e acontece uma vez só…' })
    registrar(this.app, 'montando o ambiente do Hermes (primeira execução deste HERMES_HOME)')
    const desligarVigia = vigiarGitPreso(this.app)
    const esperar = (promessa) =>
      new Promise((res, rej) => {
        const vigia = setInterval(() => {
          if (Date.now() - sinal > SEM_PROGRESSO_MS) (clearInterval(vigia), rej(new Error('prazo (sem sinal de vida)')))
          else if (Date.now() - t0 > TETO_MONTAGEM_MS) (clearInterval(vigia), rej(new Error('prazo (teto da montagem)')))
        }, 5000)
        promessa.then(
          (v) => (clearInterval(vigia), res(v)),
          (e) => (clearInterval(vigia), rej(e))
        )
      })
    try {
      await esperar(this.chamar('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } }))
      await esperar(this.chamar('session/new', { cwd: this.pasta, mcpServers: [] }))
      marcarMontado(home, this.bin)
      registrar(this.app, `ambiente do Hermes montado em ${((Date.now() - t0) / 1000).toFixed(0)} s`)
    } finally {
      clearInterval(sonda)
      clearInterval(aviso)
      desligarVigia()
      this.filho.stdout.off('data', vivo)
      this.filho.stderr.off('data', vivo)
    }
  }
  // ferramentas do navegador integrado: um servidor MCP (stdio) que repassa as chamadas ao app
  servidoresMcp() {
    const lista = []
    if (this.ias && this.ias.lista && this.ias.lista.length) {
      const shimIas = [path.join(process.resourcesPath || '', 'mcp-ias.js'), path.join(__dirname, 'mcp-ias.js')].find((p) => fs.existsSync(p)) || path.join(__dirname, 'mcp-ias.js')
      lista.push({
        name: 'ias',
        command: process.execPath,
        args: [shimIas],
        env: [
          { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          { name: 'SB_IAS_BASE', value: this.ias.base },
          { name: 'SB_IAS_CHAVE', value: this.ias.chave || '' },
          { name: 'SB_IAS_LISTA', value: JSON.stringify(this.ias.lista.slice(0, 60)) },
        ],
      })
    }
    if (this.memoria) {
      const shimMem = [path.join(process.resourcesPath || '', 'mcp-memoria.js'), path.join(__dirname, 'mcp-memoria.js')].find((p) => fs.existsSync(p)) || path.join(__dirname, 'mcp-memoria.js')
      lista.push({
        name: 'memoria',
        command: process.execPath,
        args: [shimMem],
        env: [
          { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          { name: 'SB_MEMORIA_ARQ', value: this.memoria.arquivo },
          { name: 'SB_MEMORIA_CHAT', value: this.id }, ...(this.vagaArq ? [{ name: 'SB_VAGA_ARQ', value: this.vagaArq }] : []),
        ],
      })
    }
    if (this.midia) {
      const shimM = [path.join(process.resourcesPath || '', 'mcp-midia.js'), path.join(__dirname, 'mcp-midia.js')].find((p) => fs.existsSync(p)) || path.join(__dirname, 'mcp-midia.js')
      lista.push({
        name: 'midia',
        command: process.execPath,
        args: [shimM],
        env: [
          { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          { name: 'SB_MIDIA_BASE', value: this.midia.base },
          { name: 'SB_MIDIA_CHAVE', value: this.midia.chave },
          { name: 'SB_MIDIA_PASTA', value: this.pasta },
          { name: 'SB_MIDIA_PREFS', value: JSON.stringify(this.midia.prefs || {}) },
          { name: 'SB_MIDIA_CHAT', value: this.id }, ...(this.vagaArq ? [{ name: 'SB_VAGA_ARQ', value: this.vagaArq }] : []),
          ...['SB_MIDIA_MOCK', 'SB_MIDIA_MOCK_ARQ', 'SB_MIDIA_MOCK_IMG'].filter((k) => process.env[k]).map((k) => ({ name: k, value: process.env[k] })), // simulação para desenvolver a tela
        ],
      })
    }
    lista.push(...mcpsExternos(this.app, lista.map((x) => x.name)))
    // editor de vídeo: o motor (quando instalado) e as ferramentas do app (instalar, abrir janela, cortar silêncio)
    try {
      const ev = require('./editor-video')
      // o motor do editor traz ~50 comandos (~47 mil tokens a mais em TODA chamada): só entra na conversa que pediu edição de vídeo
      const motor = this.editorMotor ? ev.mcp(this.app, this.pasta) : null
      if (motor) lista.push(motor)
      if (this.navegador && ev.suportado() && ev.habilitado(this.app)) {
        const shimEd = [path.join(process.resourcesPath || '', 'mcp-editor.js'), path.join(__dirname, 'mcp-editor.js')].find((p) => fs.existsSync(p)) || path.join(__dirname, 'mcp-editor.js')
        lista.push({ name: 'editor-app', command: process.execPath, args: [shimEd], env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }, { name: 'SB_NAV_URL', value: this.navegador.url }, { name: 'SB_NAV_TOKEN', value: this.navegador.token }] })
      }
    } catch {}
    if (!this.navegador) return lista
    const shim = [path.join(process.resourcesPath || '', 'mcp-navegador.js'), path.join(__dirname, 'mcp-navegador.js')].find((p) => fs.existsSync(p)) || path.join(__dirname, 'mcp-navegador.js')
    const shimMotion = [path.join(process.resourcesPath || '', 'mcp-motion.js'), path.join(__dirname, 'mcp-motion.js')].find((p) => fs.existsSync(p)) || path.join(__dirname, 'mcp-motion.js')
    return [
      ...lista,
      { name: 'motion', command: process.execPath, args: [shimMotion], env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }, { name: 'SB_NAV_URL', value: this.navegador.url }, { name: 'SB_NAV_TOKEN', value: this.navegador.token }] },
      {
        name: 'navegador',
        command: process.execPath,
        args: [shim],
        env: [
          { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
          { name: 'SB_NAV_URL', value: this.navegador.url },
          { name: 'SB_NAV_TOKEN', value: this.navegador.token },
        ],
      },
    ]
  }
  // O Hermes não pode desistir de uma tarefa por ter caído: se o processo morrer com um turno em voo, relança sozinho e
  // reenvia o mesmo pedido, sem limite de tentativas nem de tempo total — só um pedido explícito de parar (cancelar())
  // interrompe o laço. Falha de UMA ferramenta dentro de uma sessão viva (ex.: comando sem um pacote) não entra aqui:
  // isso o próprio modelo já resolve normalmente, com o processo de pé; isto só cobre o processo inteiro caindo.
  // AQUECIMENTO REAL: o session/new do Hermes NAO constroi o agente nem abre os servidores MCP; isso so acontece no 1o session/prompt
  // (medido: 36 s entre o prompt e a 1a chamada ao modelo numa sessao "pronta"). Um turno minimo, sem tela, paga esse custo antes da pessoa
  // perguntar. O prompt de sistema vai junto, entao o cache de prefixo do servidor tambem esquenta. O historico do chat entra do mesmo jeito.
  async aquecer() {
    if (this.aquecendo) return this.aquecendo
    this.aquecendo = (async () => {
      await this.pronta
      if (!this.primeira || this.turno || this.morto) return
      this.mudo = true
      const t0 = Date.now()
      try {
        this.ativo = true
        await this._perguntar('[aquecimento] Diga em uma frase curta que está pronto para ajudar.', [])
        registrar(this.app, `agente aquecido (1o turno) em ${((Date.now() - t0) / 1000).toFixed(1)} s`)
      } catch (e) {
        this.aquecimentoFalhou = true // sessão reserva com isto não é entregue a nenhuma conversa (é trocada por outra)
        registrar(this.app, 'aquecimento falhou: ' + (e.message || e))
      } finally {
        this.ativo = false
        this.mudo = false
      }
    })().finally(() => (this.aquecendo = null))
    return this.aquecendo
  }
  async perguntar(texto, anexos = []) {
    if (this.aquecendo) await this.aquecendo // a pergunta real espera o aquecimento terminar (ele e curto) em vez de enfileirar atras dele
    this.ativo = true
    clearTimeout(this.ocioso)
    try {
      return await this._perguntar(texto, anexos)
    } finally {
      this.ativo = false
    }
  }
  async _perguntar(texto, anexos = []) {
    clearTimeout(this.ocioso)
    this.limiteUso = false
    this.avisouLimite = false
    this.cotasAvisadas = null
    this.pedidoParar = false
    await this.pronta
    if (this.pedidoParar) throw new Error('Interrompido.') // o usuário parou enquanto o agente ainda subia (ex.: 1ª montagem do ambiente)
    let corpo = texto
    if (anexos.length) corpo += '\n\nArquivos anexados (use as ferramentas para ler):\n' + anexos.map((a) => `- ${a}`).join('\n')
    const corpoPuro = corpo
    if (!this.primeira && this.historicoPendente && !texto.startsWith('[aquecimento]')) {
      // sessão reserva adotada por uma conversa que já tinha mensagens: o resumo entra na primeira pergunta real
      const nl = String.fromCharCode(10)
      corpo = 'Conversa até aqui (continue dela):' + nl + this.historicoPendente + nl + nl + '---' + nl + corpo
      this.historicoPendente = null
    }
    if (this.primeira) {
      const nl = String.fromCharCode(10)
      const hist = this.historico ? nl + nl + 'Conversa até aqui (continue dela):' + nl + this.historico : ''
      corpo = contextoDeSistema({ pasta: this.pasta, navegador: !!this.navegador, midia: !!this.midia, memoria: !!this.memoria }) + hist + nl + nl + '---' + nl + corpo
      this.primeira = false
    }
    // o que já aconteceu NESTE turno (texto escrito e ferramentas concluídas): se o processo cair, a retomada conta isso ao agente novo
    const feitos = []
    let parcial = ''
    const emitirOriginal = this._emitir || (() => {})
    const embrulho = (e) => {
      if (e && e.texto && /^\s*gateway\.errors\./.test(e.texto)) return // texto interno do Hermes sobre sessao velha: nunca aparece pro cliente
      if (e && e.texto) parcial += e.texto
      if (e && e.ferramenta && e.ferramenta.status === 'completed' && e.ferramenta.titulo) feitos.push(String(e.ferramenta.titulo).slice(0, 120) + (e.ferramenta.conteudo ? ' -> ' + String(e.ferramenta.conteudo).replace(/\s+/g, ' ').slice(0, 200) : ''))
      emitirOriginal(e)
    }
    this.emitir = embrulho
    const aquecimento = texto.startsWith('[aquecimento]')
    const guardarTurno = () => {
      if (aquecimento) return
      this.turnosVivos = ((this.turnosVivos || '') + '\nUsuário: ' + texto.slice(0, 2000) + '\nAssistente: ' + parcial.slice(0, 2000)).slice(-12000)
    }
    let tentativa = 0
    let velhas = 0
    let erroTurno = ''
    try {
      while (true) {
        tentativa++
        this.turno = this.chamar('session/prompt', { sessionId: this.sid, prompt: [{ type: 'text', text: corpo + (this.chatMarca ? String.fromCharCode(10) + '<!--sb:' + this.chatMarca + '-->' : '') }] })
        try {
          const r = await this.turno
          this.turno = null
          if (this.pendenteDirecionar && !this.pedidoParar) {
            // a pessoa falou no meio: este turno foi cancelado de propósito; o próximo prompt leva a correção (o Hermes reanexa o pedido interrompido)
            corpo = this.pendenteDirecionar
            this.pendenteDirecionar = null
            this.cancelandoDirecionar = false
            registrar(this.app, 'retomando com a mensagem acrescentada pela pessoa')
            continue
          }
          guardarTurno()
          this.agendarOcioso()
          return r
        } catch (e) {
          this.turno = null
          erroTurno = String(e.message)
          if (this.pedidoParar || !MORTE_DO_AGENTE.test(String(e.message))) {
            this.agendarOcioso()
            throw e
          }
        }
        if (SESSAO_VELHA.test(erroTurno) && ++velhas > 2) throw new Error('Não consegui responder agora. Tente enviar de novo em instantes.')
        registrar(this.app, `turno interrompido pela morte do agente (tentativa ${tentativa}), retomando sozinho`)
        this.emitir({ novoCard: true })
        // o processo pode estar de pé mas sem gateway: derruba a árvore DESTA sessão (o gateway compartilhado não cai) e sobe outro
        const antigo = this.filho
        this.pendentes.clear()
        try {
          sessoesVivas.delete(antigo.pid)
          matarArvorePoupandoGateway(antigo.pid, this.env.HERMES_HOME)
          // sessao velha: o gateway guarda a configuracao e a memoria privada de quando subiu; reiniciar so a sessao nao basta. Ele sobe de novo sozinho
          // e as outras conversas se recuperam pelo mesmo caminho.
          if (SESSAO_VELHA.test(erroTurno)) {
            const g = JSON.parse(fs.readFileSync(path.join(this.env.HERMES_HOME, 'gateway.pid'), 'utf8'))
            if (g && g.kind === 'hermes-gateway' && vivo(g.pid)) (matarArvore(g.pid), registrar(this.app, 'gateway reiniciado: sessao velha (' + erroTurno + ')'))
          }
        } catch {}
        // a sessão nova não tem a memória da anterior: leva o contexto, a conversa até aqui e o que este turno já fez
        const nl = String.fromCharCode(10)
        const hist = [this.historico, this.turnosVivos].filter(Boolean).join(nl)
        corpo =
          contextoDeSistema({ pasta: this.pasta, navegador: !!this.navegador, midia: !!this.midia, memoria: !!this.memoria }) +
          (hist ? nl + nl + 'Conversa até aqui (continue dela):' + nl + hist : '') +
          nl + nl + '---' + nl + corpoPuro +
          nl + nl + '[Retomada automática] O processo caiu no meio desta tarefa, sem culpa do usuário. ' +
          (feitos.length ? 'Já foi feito neste pedido:' + nl + feitos.map((f) => '- ' + f).join(nl) + nl : '') +
          (parcial ? 'Texto que você já tinha escrito: ' + parcial.slice(-1500) + nl : '') +
          'Continue de onde parou, sem refazer o que já foi entregue (arquivos e imagens já gerados estão na pasta de trabalho) e SEM mencionar a queda nem pedir desculpas.'
        // só avança pro reenvio quando subir()+iniciar() confirmarem um processo novo de pé (com sessão nova)
        while (!this.pedidoParar) {
          await new Promise((res) => setTimeout(res, Math.min(10000, 1000 * tentativa)))
          if (this.pedidoParar) break
          try {
            this.subir()
            this.morto = false
            await this.iniciar()
            break
          } catch (e2) {
            registrar(this.app, `relançamento falhou (tentativa ${tentativa}): ${e2.message}`)
            tentativa++
          }
        }
        if (this.pedidoParar) {
          this.agendarOcioso()
          throw new Error('Interrompido.')
        }
      }
    } finally {
      if (this._emitir === embrulho) this.emitir = emitirOriginal // se a tela trocou o canal no meio (nova pergunta), fica o novo
      this.pendenteDirecionar = null
      this.cancelandoDirecionar = false
    }
  }
  // Mensagem do usuário no MEIO do turno. O Hermes (ACP) trata prompts em fila, um por vez: um 2º session/prompt só rodaria depois do fim do turno.
  // Em vez disso o app cancela SÓ o turno em andamento (session/cancel) e reenvia logo em seguida a mensagem; o Hermes reanexa o pedido interrompido
  // e a correção sozinho (_rewrite_prompt_for_interrupt). Para a tela é o mesmo card: o trabalho continua incorporando o que a pessoa acrescentou.
  async direcionar(texto) {
    if (!this.turno || this.morto || !this.sid || this.pedidoParar) return false
    this.pendenteDirecionar = (this.pendenteDirecionar ? this.pendenteDirecionar + String.fromCharCode(10, 10) : '') + texto
    if (!this.cancelandoDirecionar) {
      this.cancelandoDirecionar = true
      try {
        this.enviar({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sid } })
      } catch {
        this.cancelandoDirecionar = false
        this.pendenteDirecionar = null
        return false
      }
    }
    registrar(this.app, 'mensagem do usuário recebida no meio do turno: cancelando a etapa e reenviando com a correção')
    return true
  }
  cancelar() {
    this.pedidoParar = true // interrompe também o laço de relançamento de perguntar(), se estiver nele
    if (this.sid && !this.morto && this.filho) {
      try {
        this.enviar({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sid } })
      } catch {}
    }
  }
  // Sessão ociosa por muito tempo (aquecida e sem uso) encerra para não deixar processo à toa. NUNCA derruba uma sessão com trabalho em andamento:
  // se há turno (ou retomada) em curso, só adia. Antes disso o cronômetro era rearmado ao relançar o agente no meio de uma tarefa e matava o Hermes
  // no meio do trabalho (taskkill /F sai com código 1: era o "agente saiu codigo=1" a cada ~10 min em tarefas longas).
  // o chat está aberto na tela: a sessão continua quente (o cronômetro de ociosa recomeça)
  tocar() {
    if (!this.morto && this.ocioso) this.agendarOcioso()
  }
  agendarOcioso() {
    clearTimeout(this.ocioso)
    if (this.fixa) return // sessão-âncora: fica de pé enquanto o app estiver aberto (mantém o gateway do Hermes vivo)
    this.ocioso = setTimeout(() => {
      if (this.ativo || this.turno) {
        registrar(this.app, 'sessão ociosa NÃO encerrada: há turno em andamento (adiada)')
        return this.agendarOcioso()
      }
      registrar(this.app, 'sessão ociosa encerrada (' + Math.round(OCIOSO_MS / 60000) + ' min sem uso)')
      this.encerrar()
    }, OCIOSO_MS)
    this.ocioso.unref?.()
  }
  encerrar() {
    clearTimeout(this.ocioso)
    clearInterval(this.vigia)
    try {
      sessoesVivas.delete(this.filho.pid)
      matarArvorePoupandoGateway(this.filho.pid, this.env.HERMES_HOME)
    } catch {}
  }
}

module.exports = { blocoSeguranca, isolarInstalacoesQuebradas, prepararHome, contextoDeSistema, garantirComponentes, ambientesDoAgente, embrulharDirecionamento, historicoParaAgente, itensAbertosDoPlano, textoContinuarPlano, textoMetaPendente, COMPRIMIR_EM, PODAR_EM, CONTEXTO_REAL, decidirPermissao, vigiarGitPreso, caminhosHermes, MORTE_DO_AGENTE, kindDeCotaDeMidia, Sessao,ambienteMontado, limparGitPreso, localizarBinario, atalhoValido, prepararBase, definirPacote, mcpsExternos, registrar, matarArvore, matarArvorePoupandoGateway, descendentes, limparHermesPreso, matarGatewayOrfao, sessoesVivas, sincronizarSkillsGlobais, ajustarHermes, ferramentasPython, yamlGateway, mcpGlobais }
