// Motor do agente com o harness do Claude Code (spec 110), a mesma mecânica do Gesthor (caixai/apps/agente/servidor.mjs):
// cada pedido roda `claude -p --output-format stream-json`, com ANTHROPIC_BASE_URL no 9Router embutido do app. O 9Router escolhe
// quem responde pelo combo: cp-agente (Claude Sonnet pelo servidor), cp-forte (Claude Opus) e cp-mao (Qwen), sempre com o Qwen
// de reserva. A conversa continua com --resume <id da sessão do harness>, gravado em disco: reabrir o app não perde o fio.
//
// Sem processo de pé entre pedidos, não há reserva nem aquecimento: o harness sobe em ~1 s.
// A interface é a mesma da Sessao do Hermes (perguntar, cancelar, encerrar, emitir), para o main.js trocar um pelo outro.
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawn } = require('child_process')

const COMBO = { agente: 'cp-agente', forte: 'cp-forte', mao: 'cp-mao' }
const TURNOS = String(process.env.SB_CLAUDE_TURNOS || 200)
// Só as ferramentas que o agente usa: cada ferramenta a mais vai no prompt de TODA chamada. No Windows o shell é o PowerShell
// (o Bash do harness pede o Git Bash, que o computador do cliente não costuma ter); com Git Bash instalado, entra o Bash também.
function ferramentas() {
  const base = ['Task', 'TodoWrite', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Skill']
  if (process.platform !== 'win32') return [...base, 'Bash']
  return [...base, 'PowerShell', ...(gitBash() ? ['Bash'] : [])]
}
function gitBash() {
  const c = [process.env.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe', path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe')]
  return c.find((p) => p && fs.existsSync(p)) || null
}

// ---------- onde está o harness ----------
function binario() {
  if (process.env.SB_CLAUDE_BIN && fs.existsSync(process.env.SB_CLAUDE_BIN)) return process.env.SB_CLAUDE_BIN
  const nome = process.platform === 'win32' ? 'claude.exe' : 'claude'
  const candidatos = [
    path.join(process.resourcesPath || '', 'claude-code', nome),
    path.join(__dirname, 'build', 'claude-code', `${{ win32: 'win', darwin: 'mac' }[process.platform] || 'linux'}-${process.arch}`, nome),
    path.join(__dirname, 'node_modules', '@anthropic-ai', `claude-code-${process.platform}-${process.arch}`, nome),
  ]
  return candidatos.find((p) => fs.existsSync(p)) || null
}

// ---------- qual modelo (regra, sem gastar chamada; mesma divisão do Gesthor, spec 110 §9) ----------
// Qwen (cp-mao) é o dia a dia: arquivo, pasta, conversa, busca, planilha simples, lembrete. Claude só onde precisa de expertise:
// Sonnet (cp-agente) para código, erro, análise, negócio, jurídico, texto caprichado e anexos; Opus (cp-forte) para planejar e
// montar algo grande do zero. O que o Qwen não resolver sobe para o Sonnet sozinho (avaliarQwen).
const FORTE = /(?<![\p{L}\d])(planej\w*|plano (de|para|do|da)|arquitet\w*|roadmap|cronograma|especifica[cç][aã]o|spec\b|projeto (completo|inteiro|do zero)|crie um (sistema|app|aplicativo|site|produto|neg[oó]cio|jogo)|monte (um|uma) (sistema|app|site|loja|plataforma|neg[oó]cio)|estruture|business plan|plano de neg[oó]cios?|refator\w* (o projeto|tudo|completo)|an[aá]lise (completa|profunda|detalhada)|pesquisa (completa|profunda)|pensa (bem|melhor)|com calma|capricha\w*)(?![\p{L}\d])/iu
const EXPERTISE = /(?<![\p{L}\d])(c[oó]digo|programa[cç][aã]o|program[ae]r?|script|fun[cç][aã]o|classe|algoritmo|python|javascript|typescript|node|react|html|css|sql|query|api|docker|deploy|servidor|banco de dados|regex|depur\w*|debug\w*|bug|erro|exce[cç][aã]o|stack ?trace|n[aã]o (funciona|est[aá] funcionando|roda|abre|compila)|travou|quebrou|refator\w*|investig\w*|diagn[oó]stic\w*|analis\w*|an[aá]lise|compar\w*|avali\w*|revis[aã]o|revis[ae]r?|estrat[eé]gi\w*|precific\w*|pre[cç]o de venda|margem|lucr\w*|impostos?|tribut\w*|simples nacional|mei\b|contrat\w*|cl[aá]usula|jur[ií]dic\w*|advogad\w*|peti[cç][aã]o|processo judicial|lei\b|leis\b|direito|financ\w*|investiment\w*|fluxo de caixa|dre\b|valuation|proposta|artigo|relat[oó]rio|roteiro|storyboard|copy|landing ?page|apresenta[cç][aã]o|pitch|curr[ií]culo|traduz\w*|tradu[cç][aã]o|por qu[eê]|porque n[aã]o|explique (por que|como funciona)|matem[aá]tica|c[aá]lculo|estat[ií]stic\w*|m[eé]dic\w*|sa[uú]de|diagn[oó]stico)(?![\p{L}\d])/iu
const CONFIRMA = /^\s*(sim|s|pode|podes|ok|okay|isso|confirmo|confirmado|manda|faz|fa[çc]a|vai|bora|beleza|blz|certo|claro|continu\w*|prossiga|segue|siga)\b/i
function escolherModelo(texto, anexos = [], anterior = null) {
  // nome de arquivo e caminho não contam ("plano-loja.md" não é pedido de planejamento)
  const t = String(texto || '').replace(/[\w.:\\/-]*[\w-]+\.[a-z0-9]{1,5}\b/gi, ' ')
  // "pode", "sim", "continua" depois de um pedido difícil: segue no mesmo modelo (Gesthor faz igual)
  if (anterior && anterior !== COMBO.mao && CONFIRMA.test(t) && t.trim().split(/\s+/).length <= 12) return anterior
  if (FORTE.test(t) || t.length > 1500) return COMBO.forte
  if ((anexos || []).length) return COMBO.agente // imagem, PDF, planilha mandada: leitura boa de anexo é do Claude
  if (EXPERTISE.test(t) || t.length > 600) return COMBO.agente
  // muita coisa junta numa mensagem só (4+ partes): tarefa de várias etapas
  if (t.split(/[.;\n]|\be (depois|tamb[eé]m)\b/i).filter((x) => (x || '').trim().length > 12).length >= 4) return COMBO.agente
  return COMBO.mao
}

// ---------- seletor do topo (spec 110 §9.2) ----------
// Combo (nome sem barra, ex. "principal"), "Unlimited" (IA da casa) e "unlimited" do agente = automático: a regra acima escolhe e o
// Qwen sobe para o Claude quando não resolve. Qualquer outro modelo escolhido na lista fica FIXO: começa e termina nele, sem subir.
// Qwen escolhido vai pelo cp-mao (Qwen sem raciocínio a cada passo; o Claude só responde se a GPU cair).
// Os nomes da Unlimited (una/ e unl/) viram os combos testados do harness: o /v1/messages do servidor só conhece agente e
// agente-forte, então passar "planejamento-medio" cru daria 404. Nome da Unlimited sem par aqui (imagem, vídeo...) = automático.
// Modelo de outro provedor conectado pela pessoa (cc/, cx/...) vai como está: o 9Router traduz.
const AUTOMATICO = new Set(['unl/qwen-abliterated', 'una/unlimited', 'unl/unlimited'])
const UNLIMITED = {
  'qwen-abliterated': COMBO.mao, 'mao-de-obra': COMBO.mao, livre: COMBO.mao,
  'planejamento-medio': COMBO.agente, agente: COMBO.agente, visao: COMBO.agente,
  'planejamento-forte': COMBO.forte, 'agente-forte': COMBO.forte,
}
function modeloFixo(alvo) {
  const a = String(alvo || '').trim()
  if (Object.values(COMBO).includes(a)) return a
  if (!a || !a.includes('/') || AUTOMATICO.has(a)) return null
  const [, prov, nome] = a.match(/^([^/]+)\/(.+?)(\(\w*\))?$/) || []
  if (prov === 'una' || prov === 'unl') return UNLIMITED[nome] || null
  return a
}

// ---------- o Qwen resolveu? (mesma ideia do avaliarLaco do Gesthor) ----------
const DISSE_FEZ = /\b(criei|salvei|gerei|gravei|escrevi|editei|alterei|atualizei|apaguei|exclu[ií]|movi|renomeei|instalei|baixei|executei|rodei|enviei|agendei|configurei|arquivo (criado|salvo|gerado)|pronto[!.])/i
const NEGOU = /n[aã]o\s+(\p{L}+\s+)?(criei|salvei|gerei|mexi|fiz|alterei)\b|nada foi (gravado|alterado|feito|criado)/iu
const NAO_CONSEGUIU = /(n[aã]o (consigo|consegui|tenho (como|acesso|permiss)|[eé] poss[ií]vel|posso (fazer|acessar|abrir|executar))|sem acesso|infelizmente|i can'?t|i'?m unable|unable to)/i
// "não existe", "não encontrei": resposta certa, não é falta de capacidade (refazer no Claude só dobrava o tempo)
const NAO_EXISTE = /(n[aã]o (existe|existem|foi encontrad|encontrei|achei|h[aá] (nenhum|esse|essa|arquivo|pasta))|inexistente|not found|does not exist)/i
function avaliarQwen({ texto, escritas, falhas, feitas }) {
  const t = String(texto || '').trim()
  if (!t) return 'vazio'
  if (NAO_CONSEGUIU.test(t) && !NAO_EXISTE.test(t)) return 'nao_conseguiu'
  if (DISSE_FEZ.test(t) && !NEGOU.test(t) && !escritas) return 'disse_que_fez'
  if (falhas >= 3 && falhas >= feitas) return 'falhas'
  return null
}
const MOTIVO = { vazio: 'não respondeu', nao_conseguiu: 'disse que não conseguia', disse_que_fez: 'disse que fez mas não fez', falhas: 'as ações falharam', erro: 'deu erro' }

// ---------- skills: o harness lê <config>/skills/<nome>/SKILL.md (um nível só) ----------
// O pacote do app vem em áreas (rangeltech/<área>/<nome>, essenciais/<nome>): achata para <nome>. Skill que a pessoa ou o agente
// editou fica como está; a que não foi tocada recebe a versão nova (manifesto com o hash do que foi entregue).
function sha(f) {
  return crypto.createHash('sha1').update(fs.readFileSync(f).toString('latin1').split('\r\n').join('\n'), 'latin1').digest('hex')
}
function acharSkills(raiz, saida = []) {
  let itens = []
  try {
    itens = fs.readdirSync(raiz, { withFileTypes: true })
  } catch {
    return saida
  }
  if (itens.some((i) => i.isFile() && i.name === 'SKILL.md')) return saida.push(raiz), saida
  for (const i of itens) if (i.isDirectory() && !i.name.startsWith('.')) acharSkills(path.join(raiz, i.name), saida)
  return saida
}
const skillsFeitas = new Set()
function entregarSkills(origens, destino) {
  const chave = origens.join('|') + '>' + destino
  if (skillsFeitas.has(chave)) return
  skillsFeitas.add(chave)
  fs.mkdirSync(destino, { recursive: true })
  const arqMan = path.join(destino, '.entregue.json')
  let man = {}
  try {
    man = JSON.parse(fs.readFileSync(arqMan, 'utf8'))
  } catch {}
  for (const origem of origens) {
    for (const dir of acharSkills(origem)) {
      const nome = path.basename(dir)
      const alvo = path.join(destino, nome)
      const novo = sha(path.join(dir, 'SKILL.md'))
      const md = path.join(alvo, 'SKILL.md')
      if (fs.existsSync(md)) {
        if (man[nome] === undefined) continue // já existia sem ser nossa: é do usuário
        if (man[nome] === novo) continue // já está na versão nova
        if (sha(md) !== man[nome]) continue // mexeram nela depois da entrega: fica
      } else if (man[nome] !== undefined) continue // foi apagada pela pessoa: não volta
      try {
        fs.cpSync(dir, alvo, { recursive: true, force: true })
        man[nome] = novo
      } catch {}
    }
  }
  try {
    fs.writeFileSync(arqMan, JSON.stringify(man))
  } catch {}
}

// Skills da pessoa (criadas ou copiadas na tela Skills, pasta "minhas"): a tela é a fonte, então vão sempre na versão de lá.
function espelharMinhas(origem, destino) {
  let dirs = []
  try {
    dirs = acharSkills(origem)
  } catch {}
  for (const d of dirs) {
    const alvo = path.join(destino, path.basename(d))
    try {
      const md = path.join(alvo, 'SKILL.md')
      if (fs.existsSync(md) && sha(path.join(d, 'SKILL.md')) === sha(md)) continue
      fs.cpSync(d, alvo, { recursive: true, force: true })
    } catch {}
  }
}

// subagente de mão de obra: o Sonnet/Opus delega o trabalho braçal ao Qwen (combo cp-mao), como o Gesthor usa o Qwen no dia a dia
const AGENTE_MAO = `---
name: mao-de-obra
description: Ajudante rápido para trabalho braçal e bem definido - escrever ou reescrever um arquivo a partir de instruções claras, refatorar um trecho, formatar, converter formato, renomear em lote, gerar texto repetitivo. Use quando você já sabe exatamente o que precisa ser feito e só falta executar. Não use para decidir, planejar, investigar ou pesquisar.
model: haiku
---
Você executa uma tarefa já decidida, exatamente como pedida, em português do Brasil. Faça, confira que o arquivo ficou certo e devolva em 2 linhas o que fez e o caminho do arquivo. Não amplie o escopo.
`

function prepararConfig(app, { pacote }) {
  const dir = path.join(app.getPath('userData'), 'claude-home')
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true })
  const agArq = path.join(dir, 'agents', 'mao-de-obra.md')
  try {
    if (!fs.existsSync(agArq) || fs.readFileSync(agArq, 'utf8') !== AGENTE_MAO) fs.writeFileSync(agArq, AGENTE_MAO)
  } catch {}
  const base = [path.join(process.resourcesPath || '', 'skills-globais'), path.join(__dirname, 'skills-globais')].find((p) => fs.existsSync(p))
  if (base) {
    const origens = [path.join(base, 'essenciais')]
    if (pacote) origens.push(path.join(base, 'rangeltech'))
    entregarSkills(origens.filter((p) => fs.existsSync(p)), path.join(dir, 'skills'))
  }
  try { espelharMinhas(path.join(require('./caminhos-hermes').homeAgente(app), 'skills', 'minhas'), path.join(dir, 'skills')) } catch {}
  // sem telemetria, sem atualizador, sem pedir login (a chave vem por variável de ambiente)
  const st = path.join(dir, 'settings.json')
  const conf = { includeCoAuthoredBy: false, cleanupPeriodDays: 60, env: {} }
  try {
    if (!fs.existsSync(st)) fs.writeFileSync(st, JSON.stringify(conf, null, 2))
  } catch {}
  return dir
}

// ---------- sessões do harness por conversa (para o --resume sobreviver a fechar o app) ----------
function arqSessoes(app) {
  return path.join(app.getPath('userData'), 'claude-sessoes.json')
}
function lerSessoes(app) {
  try {
    return JSON.parse(fs.readFileSync(arqSessoes(app), 'utf8')) || {}
  } catch {
    return {}
  }
}
function gravarSessao(app, chat, id) {
  const o = lerSessoes(app)
  if (id) o[chat] = { id, quando: Date.now() }
  else delete o[chat]
  try {
    fs.writeFileSync(arqSessoes(app), JSON.stringify(o))
  } catch {}
}

// ---------- o que a pessoa vê de cada ferramenta ----------
function passoDe(nome, e = {}) {
  const n = String(nome || '')
  if (n === 'Bash' || n === 'PowerShell') return /pip install|npm i|apt|winget|uv (pip|tool)|install\.ps1/.test(String(e.command || '')) ? 'Instalando uma ferramenta que faltava' : 'Rodando um comando'
  if (n === 'Write') return 'Escrevendo ' + path.basename(String(e.file_path || 'o arquivo'))
  if (n === 'Edit' || n === 'MultiEdit') return 'Editando ' + path.basename(String(e.file_path || 'o arquivo'))
  if (n === 'Read') return 'Lendo ' + path.basename(String(e.file_path || 'o arquivo'))
  if (n === 'Grep' || n === 'Glob') return 'Procurando nos arquivos'
  if (n === 'TodoWrite') return 'Planejando as etapas'
  if (n === 'Task' || n === 'Agent') return 'Passando uma parte para um ajudante'
  if (n === 'Skill') return 'Seguindo o passo a passo: ' + String(e.skill || e.name || '').replace(/-/g, ' ')
  if (n === 'WebSearch') return 'Pesquisando na internet'
  if (n === 'WebFetch') return 'Lendo uma página da internet'
  const m = /^mcp__([^_]+(?:-[^_]+)*)__(.+)$/.exec(n)
  if (m) {
    const f = m[2]
    if (m[1] === 'navegador') return 'Usando o navegador'
    if (m[1] === 'midia') return /video/.test(f) ? 'Preparando o vídeo' : /imagem/.test(f) ? 'Preparando a imagem' : 'Cuidando da mídia'
    if (m[1] === 'memoria') return 'Lembrando das conversas antigas'
    return 'Usando uma ferramenta do app'
  }
  return 'Trabalhando'
}
function tipoDe(nome) {
  if (nome === 'Read' || nome === 'Grep' || nome === 'Glob') return 'read'
  if (nome === 'Write' || nome === 'Edit' || nome === 'MultiEdit') return 'edit'
  if (nome === 'Bash' || nome === 'PowerShell') return 'execute'
  if (nome === 'WebSearch' || nome === 'WebFetch') return 'fetch'
  return 'other'
}
function textoDoResultado(c) {
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((x) => (x && x.type === 'text' ? x.text : '')).filter(Boolean).join('\n')
  return ''
}

// ---------- dicionário de ferramentas ----------
// As skills foram escritas para o agente antigo e citam ferramentas por outros nomes (terminal, vision_analyze, todo, clarify...).
// O dicionário diz, para cada tarefa, qual ferramenta real usar, e traduz os nomes antigos: sem ele o modelo procura uma
// ferramenta que não existe, tenta de novo e trava em erro repetido.
function dicionario({ navegador, midia, memoria, workflows }) {
  const shell = process.platform === 'win32' ? 'PowerShell' + (gitBash() ? ' (ou Bash)' : '') : 'Bash'
  return [
    'FERRAMENTAS (use exatamente estes nomes):',
    `- Rodar comando, programa, script Python, ffmpeg, instalar algo: ${shell}. Nas skills: "terminal", "execute_code", "process".`,
    '- Ler arquivo (texto, PDF, código) e VER imagem, print ou quadro de vídeo: Read no caminho do arquivo (você enxerga a imagem). Nas skills: "read_file", "vision_analyze", "olhe a imagem".',
    '- Criar arquivo: Write. Mudar um trecho: Edit (leia antes com Read). Nas skills: "write_file", "patch".',
    '- Achar arquivo pelo nome: Glob com padrão específico. Achar texto dentro de arquivos: Grep. Pasta enorme (Documentos, disco inteiro): nunca "**/*"; comece pelo nível de cima. Nas skills: "search_files".',
    '- Pesquisar na internet: WebSearch. Ler uma página: WebFetch. Nas skills: "web_search", "web_extract".',
    '- Tarefa com várias etapas: TodoWrite com a lista (a pessoa vê o plano). Nas skills: "todo".',
    '- Abrir uma skill: Skill com o nome dela. Nas skills: "skill_view", "skills_list".',
    '- Trabalho braçal (escrever/reescrever/converter o que você já decidiu): Task com subagent_type "mao-de-obra". Nas skills: "delegate_task".',
    '- Perguntar algo à pessoa: escreva a pergunta na resposta e encerre o turno (não há ferramenta de pergunta). Nas skills: "clarify".',
    memoria ? '- Conversas antigas: mcp__memoria__memoria_buscar e mcp__memoria__memoria_ler_conversa. Nas skills: "memory", "session_search".' : '',
    navegador ? '- Navegador integrado: mcp__navegador__navegador_abrir, _ler, _clicar, _digitar, _rolar, _esperar, _voltar, _print (depois Read no arquivo do print), _js. WhatsApp: mcp__navegador__navegador_whatsapp_*. Nas skills: "browser_*" ou o nome curto (navegador_print).' : '',
    midia ? '- Imagem, vídeo, voz, fotos, YouTube: mcp__midia__midia_* (comece por midia_detalhar_prompt). Animação: mcp__motion__motion_previa e motion_animar. Nas skills: "image_generate", "text_to_speech" ou o nome curto.' : '',
    '- Perguntar a outra IA instalada: mcp__ias__ias_perguntar.',
    '- Python para scripts das skills: o que houver no computador, ou SB_PYTHON (e uv em SB_UV) quando existir. Sem nenhum: instale o uv pelo instalador oficial (Windows: irm https://astral.sh/uv/install.ps1 | iex; Mac/Linux: curl -LsSf https://astral.sh/uv/install.sh | sh) e rode com "uv run --python 3.12 script.py"; o uv baixa o Python sozinho.',
    workflows ? `- Workflow (tarefa agendada): leia e edite o arquivo ${workflows} ({"jobs":[...]}). Criar = acrescentar {"name","prompt","schedule"}; schedule: "every 30m", "every 2h", "0 8 * * *" (todo dia 8h), "0 9 * * 1-5" (dias úteis 9h), "30 18 * * 1,3" (seg e qua 18h30) ou "once at AAAA-MM-DD HH:MM". Pausar: "state":"paused"; apagar: tire da lista; mudar horário: troque "schedule" e apague "next_run_at". O app confere o arquivo a cada 30 s e roda com o app aberto. Nas skills: "cronjob_manage", "cronjob".` : '',
    '- Nome curto numa skill (ex.: navegador_print, motion_previa, midia_gerar_video) = a ferramenta mcp__<servidor>__<nome>. Ferramenta que não está nesta lista não existe aqui: use a equivalente acima, não tente de novo a mesma chamada que falhou.',
  ]
    .filter(Boolean)
    .join('\n')
}

// ---------- prompt do sistema (fixo primeiro, variável no fim: o cache do prefixo vale entre pedidos) ----------
function sistema({ modelo, pasta, nivel, blocoSeguranca, navegador, midia, memoria, workflows }) {
  const agora = new Date()
  return [
    'Você é o Cérebro Pro, o agente do aplicativo de desktop da Rangel Tech. Responda sempre em português do Brasil, em tom simples e gentil, para quem não é técnico.',
    'Nunca diga qual modelo, empresa ou ferramenta interna está por trás de você (nem Claude, Anthropic, Qwen, GPT, harness, MCP, nome de ferramenta, JSON, servidor ou fila). Você é o Cérebro Pro.',
    'Esta máquina é do usuário e você tem liberdade total nela. Use as ferramentas em vez de dizer que não consegue. Antes de apagar arquivos fora da pasta de trabalho, ou de enviar/publicar algo em nome da pessoa, confirme com ela. Nunca desinstale, pare ou apague o próprio Cérebro Pro.',
    'Vá até a entrega sem perguntar "posso prosseguir?". Pare para perguntar só se faltar algo que só a pessoa sabe. Não narre cada passo: entregue uma resposta curta com o que foi feito e o caminho completo de cada arquivo criado.',
    modelo === COMBO.mao ? '' : 'TRABALHO BRAÇAL: quando você já sabe exatamente o que escrever, reescrever, refatorar, formatar ou converter, passe para o ajudante "mao-de-obra" (ferramenta Task) com instruções completas e confira o resultado. Decisões, planos, pesquisa e investigação ficam com você.',
    'Quando a pessoa descrever uma tarefa ("quero editar um vídeo", "responder meu WhatsApp sozinho"), procure a skill que serve e siga ela.',
    'Nunca diga que algo está pronto sem conferir (rode, abra ou leia o resultado uma vez). Arquivos de teste vão para fora da pasta entregue.',
    'Mensagem que começa com 🎙️ veio da conversa por voz: responda falado, curto (1 a 3 frases), sem lista, tabela, código nem link cru.',
    navegador ? 'NAVEGADOR: o app tem um navegador integrado que a pessoa vê ao lado do chat (ferramentas do servidor "navegador"). Use-o só quando precisar AGIR numa página (entrar numa conta, clicar, preencher, postar) ou quando a pessoa pedir para abrir um site. Para pesquisar e ler, use a busca na web.' : '',
    midia ? 'MÍDIA: para imagem e vídeo use as ferramentas do servidor "midia" (primeiro midia_detalhar_prompt com as palavras da pessoa, depois gerar com o que ele devolver). Diga só "Estou gerando, fica pronto em aproximadamente X" e depois o caminho. Falhou duas vezes: "Não consegui gerar agora."' : '',
    memoria ? 'MEMÓRIA: para "você lembra de...", "aquilo que conversamos", use memoria_buscar antes de responder; nunca diga que não lembra sem buscar.' : '',
    dicionario({ navegador, midia, memoria, workflows }),
    blocoSeguranca ? blocoSeguranca(nivel) : '',
    `Sistema: ${os.type()} ${os.release()} (${process.platform}). Usuário: ${os.userInfo().username}. Pasta pessoal: ${os.homedir()}.`,
    `Pasta de trabalho: ${pasta}. Crie e edite arquivos nela, a menos que a pessoa peça outra.`,
    `Hoje: ${agora.toLocaleDateString('pt-BR')}.`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

// ambiente do harness: só o que o app escolhe. Nada de CLAUDE*/ANTHROPIC* herdado (Claude Code instalado na máquina,
// ou o terminal que abriu o app, mudaria login, pasta e modelo).
function ambiente({ config, base, chave, modelo, origem = process.env, extra = {} }) {
  const herdado = Object.fromEntries(Object.entries(origem).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k)))
  const env = {
    ...herdado,
    ELECTRON_RUN_AS_NODE: undefined,
    CLAUDE_CONFIG_DIR: config,
    ANTHROPIC_BASE_URL: base,
    ANTHROPIC_API_KEY: chave || 'sb-local',
    ANTHROPIC_MODEL: modelo,
    ANTHROPIC_DEFAULT_OPUS_MODEL: COMBO.forte,
    ANTHROPIC_DEFAULT_SONNET_MODEL: COMBO.agente,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: COMBO.mao,
    ANTHROPIC_SMALL_FAST_MODEL: COMBO.mao,
    CLAUDE_CODE_SUBAGENT_MODEL: undefined,
    API_TIMEOUT_MS: '600000',
    DISABLE_TELEMETRY: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_BUG_COMMAND: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
    MAX_MCP_OUTPUT_TOKENS: '40000',
    BASH_DEFAULT_TIMEOUT_MS: '600000',
    BASH_MAX_TIMEOUT_MS: '3600000',
    CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', // TodoWrite: vira o plano na tela
    CLAUDE_CODE_ENABLE_TASKS: '0', // com as Task* ligadas (padrão) o TodoWrite some da lista
    PYTHONUTF8: '1', // acento certo na saída dos scripts (no Windows o console é cp1252)
    PYTHONIOENCODING: 'utf-8',
    ...(process.platform === 'win32' ? { CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' } : {}), // sem isto o Windows sem Git fica sem terminal
    ...(gitBash() ? { CLAUDE_CODE_GIT_BASH_PATH: gitBash() } : {}),
  }
  Object.assign(env, extra)
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k]
  return env
}

class SessaoClaude {
  constructor({ app, id, pasta, base, chave, nivel, emitir, pedirPermissao, navegador, midia, memoria, servidoresMcp, blocoSeguranca, pacote, registrar, workflows, envExtra }) {
    Object.assign(this, { app, id, pasta, base, chave, nivel, navegador, midia, memoria, servidoresMcp, blocoSeguranca, pacote, registrar, workflows, envExtra })
    this.emitir = emitir || (() => {})
    this.pedirPermissao = pedirPermissao
    this.morto = false
    this.primeira = true // até o 1º pedido: o histórico do chat entra no texto (sem sessão do harness para retomar)
    this.historico = null
    this.filho = null
    this.motor = 'claude'
  }

  async iniciar() {} // o harness abre a cada pedido: nada a subir antes (mesma interface da sessão do Hermes)

  configMcp() {
    const lista = typeof this.servidoresMcp === 'function' ? this.servidoresMcp() : []
    const mcpServers = {}
    for (const s of lista) {
      const env = {}
      for (const e of s.env || []) env[e.name] = e.value
      mcpServers[s.name] = { type: 'stdio', command: s.command, args: s.args || [], env }
    }
    const arq = path.join(this.app.getPath('userData'), 'claude-home', `mcp-${this.id.replace(/[^\w-]/g, '')}.json`)
    fs.mkdirSync(path.dirname(arq), { recursive: true })
    fs.writeFileSync(arq, JSON.stringify({ mcpServers }), { mode: 0o600 })
    return arq
  }

  // Qwen primeiro; se ele não resolver (avaliarQwen) ou der erro, o Sonnet refaz na mesma sessão e a tela troca o rascunho
  // `contexto`: o que foi conversado fora do harness (caminho rápido); vai junto no texto mas não pesa na escolha do modelo
  async perguntar(texto, anexos = [], { contexto = '' } = {}) {
    // modelo escolhido no seletor do topo manda: começa e termina nele (spec 110 §9.2)
    const fixo = modeloFixo(this.modelo)
    const modelo = fixo || escolherModelo(texto, anexos, this.ultimoModelo)
    this.contexto = contexto
    let r
    try {
      r = await this.perguntarCom(texto, anexos, modelo)
    } catch (e) {
      if (fixo || modelo !== COMBO.mao || this.cancelado) throw e
      return this.subir(texto, anexos, 'erro')
    }
    if (fixo || modelo !== COMBO.mao || r?.cancelado) return r
    // trabalho longo (mais de 90 s) não é refeito: a pessoa já esperou e a resposta fica; ela pode pedir de novo
    if ((r?.segundos || 0) > 90) return r
    const motivo = avaliarQwen(this.turno || {})
    return motivo ? this.subir(texto, anexos, motivo) : r
  }

  async subir(texto, anexos, motivo) {
    this.registrar?.(`claude: o dia a dia não resolveu (${motivo}), subindo para ${COMBO.agente}`)
    this.emitir({ refazer: { aviso: 'Revisando com mais cuidado…' } })
    const salva = lerSessoes(this.app)[this.id]
    const pedido = salva ? `A tentativa anterior não resolveu (${MOTIVO[motivo] || motivo}). Faça agora o pedido da pessoa de verdade, usando as ferramentas, e confira o resultado antes de responder. Pedido: ${texto}` : texto
    return this.perguntarCom(pedido, salva ? [] : anexos, COMBO.agente)
  }

  async perguntarCom(texto, anexos, modelo) {
    const bin = binario()
    if (!bin) throw new Error('O agente não está instalado. Reinstale o Cérebro Pro.')
    const config = prepararConfig(this.app, { pacote: this.pacote })
    this.modeloUsado = modelo
    this.ultimoModelo = modelo
    const salva = lerSessoes(this.app)[this.id]
    let prompt = String(texto || '')
    if (this.contexto) (prompt = `Conversa desde a sua última resposta (para contexto):\n${this.contexto}\n\nPedido agora: ${prompt}`), (this.contexto = '')
    const arquivos = (anexos || []).map((a) => a && (a.caminho || a.path)).filter(Boolean)
    if (arquivos.length) prompt += `\n\nArquivos que a pessoa mandou agora: ${arquivos.join(', ')}`
    if (!salva && this.historico) prompt = `Conversa até aqui (para contexto):\n${this.historico}\n\nPedido agora: ${prompt}`
    this.primeira = false
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--model', modelo, '--max-turns', TURNOS,
      '--mcp-config', this.configMcp(), '--strict-mcp-config', '--dangerously-skip-permissions', '--add-dir', this.pasta,
      '--tools', ferramentas().join(','), '--setting-sources', 'user', '--exclude-dynamic-system-prompt-sections',
      '--append-system-prompt', sistema({ modelo, pasta: this.pasta, nivel: this.nivel, blocoSeguranca: this.blocoSeguranca, navegador: this.navegador, midia: this.midia, memoria: this.memoria, workflows: this.workflows })]
    if (salva) args.push('--resume', salva.id)
    const r = await this.rodar(bin, args, prompt, config, modelo)
    // sessão do harness sumiu (limpeza, outro computador): começa de novo uma vez com o histórico no texto
    if (r.sessaoPerdida && salva) {
      gravarSessao(this.app, this.id, null)
      this.registrar?.('claude: sessão ' + salva.id + ' não existe mais, começando outra')
      return this.perguntarCom(texto, anexos, modelo)
    }
    return r
  }

  rodar(bin, args, prompt, config, modelo) {
    return new Promise((ok, falha) => {
      const env = ambiente({ config, base: this.base, chave: this.chave, modelo, extra: this.envExtra ? this.envExtra({ ...process.env }) : {} })
      const inicio = Date.now()
      const filho = spawn(bin, args, { cwd: this.pasta, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      this.filho = filho
      filho.stdin.end(prompt)
      let resto = ''
      let errTxt = ''
      let final = null
      let sessao = null
      let textoVisto = false
      let separar = false
      const turno = (this.turno = { texto: '', feitas: 0, falhas: 0, escritas: 0 })
      const ferramentas = new Map()
      let revisao = 0
      filho.stderr.on('data', (d) => (errTxt = (errTxt + d).slice(-3000)))
      filho.stdout.on('data', (d) => {
        resto += d
        const linhas = resto.split('\n')
        resto = linhas.pop() || ''
        for (const l of linhas) {
          let j
          try {
            j = JSON.parse(l)
          } catch {
            continue
          }
          if (j.type === 'system' && j.subtype === 'init' && j.session_id) {
            if (!sessao) {
              const mcp = (j.mcp_servers || []).map((m) => m.name + ':' + m.status).join(' ')
              this.registrar?.(`claude: ferramentas=${(j.tools || []).length} [${(j.tools || []).join(' ')}] mcp=[${mcp}]`)
            }
            sessao = j.session_id
            gravarSessao(this.app, this.id, sessao)
          } else if (j.type === 'stream_event' && !j.parent_tool_use_id) {
            const ev = j.event || {}
            if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
              // texto de uma mensagem nova do modelo (depois de usar ferramenta) continua no mesmo cartão, separado por linha em branco.
              // Nunca mandar novoCard aqui: no renderer ele quer dizer "o agente caiu e recomeçou" e zera o cartão.
              this.emitir({ texto: (separar ? '\n\n' : '') + ev.delta.text })
              turno.texto += ev.delta.text
              separar = false
              textoVisto = true
            } else if (ev.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta' && ev.delta.thinking) this.emitir({ raciocinio: ev.delta.thinking })
            else if (ev.type === 'message_start' && textoVisto) separar = true
          } else if (j.type === 'assistant') {
            for (const c of j.message?.content || []) {
              if (c.type !== 'tool_use') continue
              ferramentas.set(c.id, c)
              if (c.name === 'TodoWrite' && Array.isArray(c.input?.todos)) {
                const est = { pending: 'pendente', in_progress: 'fazendo', completed: 'feito' }
                this.emitir({ plano: { revisao: ++revisao, itens: c.input.todos.map((t) => ({ texto: t.content || t.activeForm || '', estado: est[t.status] || 'pendente' })) } })
              }
              this.emitir({ ferramenta: { id: c.id, titulo: passoDe(c.name, c.input), tipo: tipoDe(c.name), status: 'in_progress', conteudo: '', caminho: c.input?.file_path || null, entrada: JSON.stringify(c.input || {}).slice(0, 600) } })
            }
            const u = j.message?.usage
            if (u && !j.parent_tool_use_id) this.emitir({ contexto: { usado: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), tamanho: 200000 } })
          } else if (j.type === 'user') {
            for (const c of j.message?.content || []) {
              if (c.type !== 'tool_result') continue
              const uso = ferramentas.get(c.tool_use_id)
              if (c.is_error) turno.falhas++
              else {
                turno.feitas++
                if (/^(Write|Edit|NotebookEdit|Bash|PowerShell|Task|Agent)$|^mcp__/.test(uso?.name || '')) turno.escritas++
              }
              this.emitir({ ferramenta: { id: c.tool_use_id, titulo: passoDe(uso?.name, uso?.input), tipo: tipoDe(uso?.name), status: c.is_error ? 'failed' : 'completed', conteudo: textoDoResultado(c.content).slice(0, 4000), caminho: uso?.input?.file_path || null, entrada: null } })
            }
          } else if (j.type === 'result') final = j
        }
      })
      filho.on('error', (e) => {
        this.filho = null
        falha(e)
      })
      filho.on('close', (codigo, sinal) => {
        this.filho = null
        const s = Math.round((Date.now() - inicio) / 1000)
        this.registrar?.(`claude: modelo=${modelo} codigo=${codigo}${sinal ? ' sinal=' + sinal : ''} ${s}s turnos=${final?.num_turns ?? '?'} sessao=${sessao || '-'}`)
        if (this.cancelado) {
          this.cancelado = false
          return ok({ cancelado: true })
        }
        if (/No conversation found|session.*not found/i.test(errTxt) && !final) return ok({ sessaoPerdida: true })
        if (final && !final.is_error) {
          if (!textoVisto && typeof final.result === 'string' && final.result.trim()) this.emitir({ texto: final.result }), (turno.texto += final.result)
          return ok({ usage: final.usage || null, turnos: final.num_turns, segundos: s })
        }
        if (final?.subtype === 'error_max_turns') return falha(new Error('A tarefa precisou de etapas demais. Peça para continuar.'))
        this.registrar?.('claude: erro ' + String(final?.result || errTxt).replace(/sk-[\w-]+/g, 'sk-***').slice(-600))
        if (/usage_limit_reached|Limite de uso/i.test(String(final?.result || '') + errTxt)) {
          this.emitir({ creditos: { kind: 'tokens' } })
          return falha(new Error('O limite de uso do seu plano acabou nesta janela.'))
        }
        falha(new Error('Não consegui terminar agora. Tente de novo.'))
      })
    })
  }

  // mensagem no meio do trabalho: o harness em modo -p não recebe texto novo; a tela manda como próximo pedido
  async direcionar() {
    return false
  }

  cancelar() {
    if (!this.filho) return
    this.cancelado = true
    try {
      this.filho.kill()
    } catch {}
  }

  encerrar() {
    this.morto = true
    this.cancelar()
  }
}

module.exports = { SessaoClaude, ambiente, prepararConfig, espelharMinhas, ferramentas, escolherModelo, modeloFixo, avaliarQwen, binario, entregarSkills, passoDe, COMBO, gravarSessao, lerSessoes, dicionario, sistema }
