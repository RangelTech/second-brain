// Baixa o harness do Claude Code (binário nativo, versão FIXA, a mesma do Gesthor) para build/claude-code/<os>-<arch>/ (spec 110).
// O electron-builder copia a pasta do sistema/arquitetura do pacote para resources/claude-code (extraResources com ${os}-${arch}).
// Uso: node scripts/baixar-claude-code.js [win-x64 mac-arm64 ...]   Sem argumento: o que o build deste sistema precisa.
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFileSync } = require('child_process')
const crypto = require('crypto')

const VERSAO = require('../package.json').claudeCode || '2.1.334'
const NPM = { win: 'win32', mac: 'darwin', linux: 'linux' }
const padrao = { win32: ['win-x64'], darwin: ['mac-x64', 'mac-arm64'], linux: ['linux-x64'] }[process.platform] || []
const alvos = process.argv.slice(2).length ? process.argv.slice(2) : padrao

async function baixar(alvo) {
  const [so, arch] = alvo.split('-')
  const nome = so === 'win' ? 'claude.exe' : 'claude'
  const destino = path.join(__dirname, '..', 'build', 'claude-code', alvo)
  const bin = path.join(destino, nome)
  const marca = path.join(destino, '.versao')
  if (fs.existsSync(bin) && fs.existsSync(marca) && fs.readFileSync(marca, 'utf8') === VERSAO) return console.log(`${alvo}: já tem ${VERSAO}`)
  const pacote = `@anthropic-ai/claude-code-${NPM[so]}-${arch}`
  const meta = await (await fetch(`https://registry.npmjs.org/${pacote}/${VERSAO}`)).json()
  const url = meta?.dist?.tarball
  if (!url) throw new Error(`${pacote}@${VERSAO} não existe no npm`)
  const r = await fetch(url)
  if (!r.ok) throw new Error(`${url}: ${r.status}`)
  const tgz = Buffer.from(await r.arrayBuffer())
  // integridade publicada pelo npm (sha512)
  const [alg, esperado] = String(meta.dist.integrity || '').split('-')
  if (alg && crypto.createHash(alg).update(tgz).digest('base64') !== esperado) throw new Error(`${alvo}: integridade não confere`)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-'))
  const arq = path.join(tmp, 'p.tgz')
  fs.writeFileSync(arq, tgz)
  execFileSync('tar', ['-xzf', 'p.tgz'], { cwd: tmp }) // relativo: o tar do Git Bash lê "C:" como host remoto
  fs.rmSync(destino, { recursive: true, force: true })
  fs.mkdirSync(destino, { recursive: true })
  fs.copyFileSync(path.join(tmp, 'package', nome), bin)
  if (so !== 'win') fs.chmodSync(bin, 0o755)
  fs.writeFileSync(marca, VERSAO)
  fs.rmSync(tmp, { recursive: true, force: true })
  console.log(`${alvo}: ${VERSAO} (${(fs.statSync(bin).size / 1048576).toFixed(0)} MB)`)
}

;(async () => {
  for (const a of alvos) await baixar(a)
})().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
