#!/usr/bin/env node

/**
 * CodePocket — 你的全能 AI 随身控制台
 *
 *   npx codepocket          启动 Claude Code + 自动连接手机
 *   npx codepocket --key X  首次配对（保存 Key）
 *   npx cpkt                短命令
 */

const { WebSocket } = require('ws')
const { spawn, execSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')
const readline = require('readline')
const crypto = require('crypto')
const nacl = require('tweetnacl')
const { HttpsProxyAgent } = require('https-proxy-agent')
const { startMcpServer, handlePhoneActionResponse: onPhoneActionResponse } = require('../src/mcp-server')
const agents = require('../src/agents')

// Agent (codex/zcode) state changes surface as SSE events so the phone
// refreshes — sendToRelay fans out one encrypted copy per paired device.
// Throttled: bursts (poll loops, reconnect churn) must not flood the phone
// with reload-triggering events (observed WeChat service-thread timeouts).
let _lastAgentBroadcast = 0
agents.onSessionEvent(() => {
  const now = Date.now()
  if (now - _lastAgentBroadcast < 3000) return
  _lastAgentBroadcast = now
  sendToRelay({ type: 'sse-event', event: { type: 'session-updated' } })
})

// ── Proxy detection ──

/**
 * Detect proxy URL from standard environment variables.
 * Returns the proxy URL string or null if no proxy is configured.
 */
function detectProxyUrl() {
  return (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    null
  )
}

/**
 * Create a proxy agent if a proxy is configured, otherwise return undefined.
 * Used for both fetch() and WebSocket connections.
 */
function createProxyAgent() {
  const proxyUrl = detectProxyUrl()
  if (!proxyUrl) return undefined
  try {
    return new HttpsProxyAgent(proxyUrl)
  } catch (err) {
    log(`[codepocket] ⚠ 代理配置无效: ${err.message}`)
    return undefined
  }
}

// ── Config ──

const CONFIG_DIR = path.join(os.homedir(), '.codepocket')
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json')
const SESSION_FILE = path.join(CONFIG_DIR, 'session.json')
const HOME_ENV = { CODEPOCKET_HOME: path.join(os.homedir(), '.codepocket') }

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8')) } catch { return {} }
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2))
}

function injectMcpConfig(port) {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json')
  let settings = {}
  try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) } catch {}
  if (!settings.mcpServers) settings.mcpServers = {}
  if (settings.mcpServers['codepocket-phone']) return
  settings.mcpServers['codepocket-phone'] = {
    type: 'sse',
    url: `http://127.0.0.1:${port}/sse`,
  }
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2))
}

// ── Helpers ──

/**
 * Encode a directory path the same way Claude Code does:
 * resolve() then replace non-alphanumeric with '-'
 */
function encodeProjectPath(dir) {
  return path.resolve(dir).replace(/[^a-zA-Z0-9]/g, '-')
}

/**
 * Find the Claude Code session ID (.jsonl file) for a given working directory.
 * Tries to match by directory encoding; falls back to most recent valid file.
 */
function findClaudeSessionFile(directory) {
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
  const projectId = encodeProjectPath(directory)
  const projectDir = path.join(claudeConfigDir, 'projects', projectId)

  if (!fs.existsSync(projectDir)) return null

  try {
    const files = fs.readdirSync(projectDir)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => {
        const filePath = path.join(projectDir, f)
        try {
          const stat = fs.statSync(filePath)
          // Check file has real content (at least one line with uuid)
          const data = fs.readFileSync(filePath, 'utf-8').split('\n')
          const hasContent = data.some(line => {
            try { return typeof JSON.parse(line).uuid === 'string' }
            catch { return false }
          })
          return { name: f.replace('.jsonl', ''), mtime: stat.mtime.getTime(), hasContent }
        } catch { return null }
      })
      .filter(f => f && f.hasContent)
      .sort((a, b) => b.mtime - a.mtime)

    return files.length > 0 ? files[0].name : null
  } catch { return null }
}

function findHubBin() {
  // 1. Platform-specific npm package via optionalDependencies
  //    npm hoists optionalDeps to top-level node_modules alongside the main package,
  //    so the sibling path covers both global and local installs.
  const platformTag = `${process.platform}-${process.arch}`
  const platformBinName = process.platform === 'win32' ? 'codepocket.exe' : 'codepocket'
  const platformCandidates = [
    path.join(__dirname, '..', '..', `codepocket-${platformTag}`, 'bin', platformBinName),
    path.join(__dirname, '..', 'node_modules', '@tina_summer', `codepocket-${platformTag}`, 'bin', platformBinName),
  ]
  for (const p of platformCandidates) {
    if (fs.existsSync(p)) return p
  }

  // 2. Bundled vendor binary (dev mode)
  const vendorBinName = process.platform === 'win32' ? 'cpkt-hub.exe'
                    : process.platform === 'linux' ? 'cpkt-hub-linux'
                    : 'cpkt-hub'
  const bundledBin = path.join(__dirname, '..', 'vendor', vendorBinName)
  if (fs.existsSync(bundledBin)) return bundledBin

  // 3. User-installed binary via `codepocket install-hub`
  const userBinName = process.platform === 'win32' ? 'cpkt-hub.exe' : 'cpkt-hub'
  const userBin = path.join(CONFIG_DIR, 'bin', userBinName)
  if (fs.existsSync(userBin)) return userBin

  // 4. System PATH
  const cmd = process.platform === 'win32' ? 'where cpkt-hub' : 'which cpkt-hub 2>/dev/null'
  try { const r = execSync(cmd).toString().trim().split(/\r?\n/)[0]; if (r) return r } catch {}
  return null
}

// ── install-hub subcommand ──

async function installHub() {
  const platformKey = `${process.platform}-${process.arch}`
  const assetName = process.platform === 'win32'
    ? 'cpkt-hub.exe'
    : process.platform === 'linux'
    ? 'cpkt-hub-linux'
    : 'cpkt-hub'
  const url = `https://github.com/TinaSummer/CodePocket/releases/latest/download/${assetName}`

  const binDir = path.join(CONFIG_DIR, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  const destName = process.platform === 'win32' ? 'cpkt-hub.exe' : 'cpkt-hub'
  const destPath = path.join(binDir, destName)

  // Skip download if already installed (idempotent for re-runs)
  if (fs.existsSync(destPath)) {
    console.log(`[codepocket] ✓ Hub 已安装: ${destPath}`)
    return
  }

  console.log(`[codepocket] 正在下载 Hub 二进制 (${platformKey})...`)
  console.log(`[codepocket] URL: ${url}`)

  // Use curl for proxy compatibility (HTTPS_PROXY env var)
  const proxy = detectProxyUrl()
  const curlArgs = ['-L', '--fail', '-o', destPath]
  if (proxy) curlArgs.push('--proxy', proxy)
  curlArgs.push(url)
  try {
    execSync(`curl ${curlArgs.map(a => `'${a}'`).join(' ')}`, { stdio: 'inherit' })
  } catch (err) {
    console.error(`[codepocket] ✗ 下载失败`)
    console.error(`[codepocket] 手动下载: ${url}`)
    console.error(`[codepocket] 放到 ${destPath} 或 PATH 中的任意位置`)
    try { fs.unlinkSync(destPath) } catch {}
    process.exit(1)
  }

  if (process.platform !== 'win32') {
    fs.chmodSync(destPath, 0o755)
  }
  console.log(``)
  console.log(`[codepocket] ✓ 已安装到 ${destPath}`)
  console.log(`[codepocket] 现在可以运行: codepocket`)
}

// ── Parse args ──

const args = process.argv.slice(2)

if (args[0] === 'install-hub') {
  installHub()
  return
}

async function isHubRunning(hubUrl) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2000)
    const res = await fetch(`${hubUrl}/api/sessions`, { signal: controller.signal })
    clearTimeout(timer)
    return res.status > 0 // Any HTTP response means hub is up
  } catch { return false }
}

// ── Background mode helpers ──

const PID_FILE = path.join(CONFIG_DIR, 'codepocket.pid')
const LOG_DIR = path.join(CONFIG_DIR, 'logs')

function getLogFile() {
  const d = new Date()
  const ts = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return path.join(LOG_DIR, `${ts}.log`)
}

function checkRunning() {
  try {
    const pid = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim())
    if (pid && process.kill(pid, 0)) return pid
  } catch {}
  try { fs.unlinkSync(PID_FILE) } catch {}
  return 0
}

// 'stop' subcommand
if (args[0] === 'stop') {
  const pid = checkRunning()
  if (!pid) {
    // Even with no recorded daemon PID, clean up orphaned hub/runner from prior runs
    const orphans = killOrphans()
    console.log(orphans
      ? `[codepocket] 清理残留进程: ${orphans}`
      : '[codepocket] Not running')
    process.exit(0)
  }
  const sig = process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM'
  // Kill the whole process group (daemon is a group leader via detached:true,
  // so -pid kills daemon + hub + runner together)
  try { process.kill(-pid, sig) } catch {}
  // Fallback: kill just the daemon if group kill failed
  try { process.kill(pid, sig) } catch {}
  try { fs.unlinkSync(PID_FILE) } catch {}
  // Wait briefly, then sweep up any orphans that escaped the group kill
  setTimeout(() => {
    const orphans = killOrphans()
    const extra = orphans ? `，清理残留: ${orphans}` : ''
    console.log(`[codepocket] Stopped (PID ${pid})${extra}`)
    process.exit(0)
  }, 300)
  // CRITICAL: do not fall through. The exit is scheduled 300ms out; without
  // this return, execution continues to run(), whose foreground path sees
  // "no daemon running", auto-starts a NEW daemon (stop never sticks), and
  // spawns a claude session with the CLI args as prompt (trust banner +
  // "--print needs input" error noise).
  return
}

// Kill orphaned hub processes (cross-platform). Only `hub start` mode is
// targeted — the same binary also runs claude session wrappers and the
// runner, so never match the bare binary name. Covers the shipped path
// (`.../bin/codepocket hub start`) and dev/legacy `cpkt-hub` builds.
function killOrphans() {
  const killed = []
  const run = (cmd) => { try { execSync(cmd, { stdio: 'ignore' }); return true } catch { return false } }
  if (process.platform === 'win32') {
    if (run('powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'codepocket.exe\' or Name=\'cpkt-hub.exe\'\\" | Where-Object { $_.CommandLine -match \'hub start\' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"')) killed.push('hub')
  } else {
    if (run('pkill -f "bin/codepocket hub start"')) killed.push('hub')
    if (run('pkill -f "cpkt-hub hub start"')) killed.push('hub')
  }
  return [...new Set(killed)].join('+')
}

// 'logs' subcommand
if (args[0] === 'logs') {
  const logFile = getLogFile()
  if (!fs.existsSync(logFile)) {
    console.log('[codepocket] No log file for today')
    process.exit(1)
  }
  const lines = parseInt(args[1]) || 50
  try {
    if (process.platform === 'win32') {
      // Windows: read last N lines and keep watching
      const content = fs.readFileSync(logFile, 'utf-8').split('\n').slice(-lines).join('\n')
      process.stdout.write(content)
      const watcher = fs.watch(logFile, () => {
        try {
          const updated = fs.readFileSync(logFile, 'utf-8').split('\n').slice(-1)[0]
          process.stdout.write(updated + '\n')
        } catch {}
      })
      process.on('SIGINT', () => { watcher.close(); process.exit(0) })
    } else {
      spawn('tail', ['-n', String(lines), '-f', logFile], { stdio: 'inherit' })
    }
  } catch {}
  process.exit(0)
}

// 'status' subcommand
if (args[0] === 'status') {
  const pid = checkRunning()
  if (pid) {
    console.log(`[codepocket] Running (PID ${pid})`)
  } else {
    console.log('[codepocket] Not running')
  }
  process.exit(0)
}

// Determine mode
const CONNECT_ONLY = ['connect', 'c'].includes(args[0])
const filteredArgs = CONNECT_ONLY ? args.slice(1) : args

if (filteredArgs.includes('--version') || filteredArgs.includes('-v')) {
  console.log(require('../package.json').version)
  process.exit(0)
}

let hubUrl = process.env.CPKT_HUB_URL || process.env.HAPI_HUB_URL || 'http://127.0.0.1:3006'
// Must match miniprogram/utils/config.local.js default — otherwise new users running
// `codepocket --key XXX` (no --relay) silently fail to connect.
const DEFAULT_RELAY_URL = 'wss://bkstory.cn/ws'
let relayUrl = process.env.RELAY_WS_URL || process.env.RELAY_URL || DEFAULT_RELAY_URL
let relayKey = process.env.RELAY_KEY || ''
let noHub = false

const passThroughArgs = []
for (let i = 0; i < filteredArgs.length; i++) {
  const arg = filteredArgs[i]
  if (arg.startsWith('--hub=')) hubUrl = arg.slice(6).replace(/\/+$/, '')
  else if (arg === '--hub' && filteredArgs[i + 1]) { hubUrl = filteredArgs[++i].replace(/\/+$/, '') }
  else if (arg.startsWith('--relay=')) relayUrl = arg.slice(8)
  else if (arg === '--relay' && filteredArgs[i + 1]) { relayUrl = filteredArgs[++i] }
  else if (arg.startsWith('--key=')) relayKey = arg.slice(6)
  else if (arg === '--key' && filteredArgs[i + 1]) { relayKey = filteredArgs[++i] }
  else if (arg === '--no-hub') noHub = true
  else passThroughArgs.push(arg)
}

// Load/merge config
const saved = loadConfig()
if (relayKey) {
  saveConfig({ ...saved, relayKey, relayUrl: relayUrl || saved.relayUrl || '' })
} else {
  relayKey = saved.relayKey || ''
}
if (!relayUrl) relayUrl = saved.relayUrl || ''

// ── 'start' subcommand — pure background daemon (no Claude Code) ──
if (args[0] === 'start') {
  if (process.env.CODEPOCKET_DAEMON) {
    // We ARE the daemon — fall through to run()
  } else {
    const pid = checkRunning()
    if (pid) {
      console.log(`[codepocket] Already running (PID ${pid})`)
      process.exit(0)
    }
    fs.mkdirSync(LOG_DIR, { recursive: true })
    const logFile = getLogFile()
    const out = fs.openSync(logFile, 'a')
    const daemonArgs = process.argv.slice(2).slice(1) // remove 'start'
    const child = spawn(process.argv[0], [process.argv[1], 'start', ...daemonArgs], {
      stdio: ['ignore', out, out],
      detached: true,
      env: { ...process.env, CODEPOCKET_DAEMON: '1' },
    })
    child.unref()
    fs.writeFileSync(PID_FILE, String(child.pid))
    console.log(`[codepocket] ✓ 已后台启动 (PID ${child.pid})`)
    console.log(`  日志: ${logFile}`)
    console.log(`  codepocket stop   停止`)
    console.log(`  codepocket logs   查看日志`)
    process.exit(0)
  }
}

// ── State ──

let jwt = ''
let relayWs = null
let relayPingInterval = null
let relayLastPong = 0
let _relayOpenedAt = 0
let hubBin = findHubBin()
let relayConnectFailures = 0

// ── Logging: write to log file when running with Claude Code foreground ──

let _logStream = null
function log(msg) {
  const ts = new Date().toISOString().slice(11, 19)
  const line = `${ts} ${msg}\n`
  if (process.env.CODEPOCKET_DAEMON || CONNECT_ONLY) {
    // daemon/connect-only: write to stdout (redirected to log file by start)
    process.stdout.write(line)
  } else {
    // foreground (Claude Code running): write to log file only
    if (!_logStream) {
      fs.mkdirSync(LOG_DIR, { recursive: true })
      _logStream = fs.openSync(getLogFile(), 'a')
    }
    fs.writeSync(_logStream, line)
  }
}

// ── Hub ──

function waitForHub() {
  return new Promise((resolve) => {
    if (noHub) { resolve(); return }
    isHubRunning(hubUrl).then(up => { if (up) { resolve(); return } })
    let attempts = 0
    const check = setInterval(() => {
      attempts++
      isHubRunning(hubUrl).then(up => {
        if (up) { clearInterval(check); resolve() }
        else if (attempts > 30) { clearInterval(check); resolve() }
      })
    }, 1000)
  })
}

async function startHub(hubBin) {
  if (noHub) return
  if (await isHubRunning(hubUrl)) return
  if (!hubBin) return

  return new Promise((resolve) => {
    const hub = spawn(hubBin, ['hub', 'start'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      env: { ...process.env, ...HOME_ENV },
    })

    let started = false
    hub.stdout.on('data', () => {}) // swallow
    hub.stderr.on('data', (data) => {
      const text = data.toString()
      if (!started && (text.includes('listening') || text.includes('ready') || text.includes('started'))) {
        started = true
        resolve()
      }
    })

    setTimeout(async () => {
      if (!started && await isHubRunning(hubUrl)) { started = true }
      resolve()
    }, 8000)

    hub.on('exit', () => resolve())
  })
}

// ── Auth ──

async function findHubToken() {
  const hubHome = process.env.CODEPOCKET_HOME || HOME_ENV.CODEPOCKET_HOME
  const settingsPath = path.join(hubHome, 'settings.json')
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))
    if (settings.cliApiToken) return settings.cliApiToken
  } catch {}
  if (process.env.CLI_API_TOKEN) return process.env.CLI_API_TOKEN
  throw new Error('找不到 Hub token')
}

async function authenticateHub(token) {
  const res = await fetch(`${hubUrl}/api/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken: token }),
  })
  if (!res.ok) throw new Error(`Hub auth failed: ${res.status}`)
  return (await res.json()).token
}

// ── SSE ──

async function startSSE() {
  const url = `${hubUrl}/api/events?all=true`
  try {
    let res = await fetch(url, { headers: { Accept: 'text/event-stream', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) } })
    // JWT expired — refresh and retry once before entering the retry loop
    if (res.status === 401) {
      try { const token = await findHubToken(); jwt = await authenticateHub(token) } catch {}
      res = await fetch(url, { headers: { Accept: 'text/event-stream', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) } })
    }
    if (!res.ok || !res.body) { log(`[codepocket] SSE connect failed: ${res.status}, retry in 5s`); setTimeout(startSSE, 5000); return }
    log('[codepocket] SSE connected')
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let lastDataAt = Date.now()
    // Watchdog: hub emits heartbeat every 10s. If silent for 45s, the TCP
    // connection is zombie (NAT/Nginx/CF silent drop) — force reconnect.
    const watchdog = setInterval(() => {
      if (Date.now() - lastDataAt > 45000) {
        log('[codepocket] SSE watchdog: no data for 45s, forcing reconnect')
        clearInterval(watchdog)
        try { reader.cancel() } catch {}
      }
    }, 15000)
    async function pump() {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        lastDataAt = Date.now()
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''
        for (const line of lines) {
          if (line.startsWith('data:')) {
            try { sendToRelay({ type: 'sse-event', event: JSON.parse(line.slice(5).trim()) }) } catch {}
          }
        }
      }
      clearInterval(watchdog)
      log('[codepocket] SSE stream ended, reconnecting in 5s')
      setTimeout(startSSE, 5000)
    }
    pump().catch(() => { clearInterval(watchdog); setTimeout(startSSE, 5000) })
  } catch (e) { log(`[codepocket] SSE error: ${e?.message}, retry in 5s`); setTimeout(startSSE, 5000) }
}

// ── End-to-end encryption (X25519 + XSalsa20-Poly1305) ──
// The relay only forwards e2ePubKey + opaque `enc` envelopes; it cannot decrypt.
// Nonces are counter-based with a direction tag to avoid reuse across directions
// under the same shared key: connector uses 0xFF prefix, phone uses 0x00.
//
// MULTI-CLIENT: several devices (phone 体验版/正式版, DevTools) may pair with the
// same key. Each client has its own keypair, so we keep ONE shared key PER client
// pubkey. A single global key would let only the last-paired client decrypt —
// every other device silently received `data: undefined`.

let e2eKeypair = null                       // { publicKey, secretKey } Uint8Arrays (X25519)
const e2eClientKeys = new Map()             // clientPubKeyB64 -> Uint8Array(32) shared key
const e2eNonceCounters = new Map()          // clientPubKeyB64 -> counter (connector→phone)
const e2ePeerByRequest = new Map()          // requestId -> clientPubKeyB64 (route responses)

function ensureE2EKeypair() {
  if (e2eKeypair) return e2eKeypair
  // Node has crypto.randomBytes — nacl.box.keyPair auto-detects it
  e2eKeypair = nacl.box.keyPair()
  return e2eKeypair
}

function getE2EPubKeyB64() {
  return Buffer.from(ensureE2EKeypair().publicKey).toString('base64')
}

function setPeerE2EPubKey(peerPubKeyB64) {
  if (!peerPubKeyB64 || typeof peerPubKeyB64 !== 'string') return
  try {
    const peerPub = Buffer.from(peerPubKeyB64, 'base64')
    if (peerPub.length !== 32) return
    e2eClientKeys.set(peerPubKeyB64, nacl.box.before(peerPub, ensureE2EKeypair().secretKey))
    log(`[codepocket] ✓ E2E 加密通道已建立 (client ${peerPubKeyB64.slice(0, 6)}..., 共 ${e2eClientKeys.size} 个客户端)`)
  } catch (e) {
    log(`[codepocket] E2E 密钥协商失败: ${e.message}`)
  }
}

function nextNonce(pubKeyB64) {
  const c = (e2eNonceCounters.get(pubKeyB64) || 0) + 1
  e2eNonceCounters.set(pubKeyB64, c)
  const n = new Uint8Array(24)
  n[0] = 0xFF  // connector→phone direction tag
  let rest = c
  for (let i = 6; i >= 1; i--) { n[i] = rest & 0xff; rest = Math.floor(rest / 256) }
  return n
}

// Encrypt for ONE specific client. Unknown peer → undefined (caller sends plaintext).
function e2eEncryptFor(pubKeyB64, obj) {
  const key = e2eClientKeys.get(pubKeyB64)
  if (!key) return undefined
  try {
    const msgBytes = Buffer.from(JSON.stringify(obj), 'utf8')
    const nonce = nextNonce(pubKeyB64)
    const cipher = nacl.secretbox(msgBytes, nonce, key)
    if (!cipher) return undefined
    return { n: Buffer.from(nonce).toString('base64'), c: Buffer.from(cipher).toString('base64') }
  } catch { return undefined }
}

// Inbound may come from ANY connected client — try every known key.
// Returns { content, from: clientPubKeyB64 } or undefined.
function e2eDecrypt(envelope) {
  if (!envelope || typeof envelope !== 'object') return undefined
  if (typeof envelope.n !== 'string' || typeof envelope.c !== 'string') return undefined
  if (e2eClientKeys.size === 0) return undefined
  try {
    const nonce = new Uint8Array(Buffer.from(envelope.n, 'base64'))
    const cipher = new Uint8Array(Buffer.from(envelope.c, 'base64'))
    for (const [pub, key] of e2eClientKeys) {
      const plain = nacl.secretbox.open(cipher, nonce, key)
      if (plain) return { content: JSON.parse(Buffer.from(plain).toString('utf8')), from: pub }
    }
  } catch {}
  return undefined
}

// Pack a message for sending: moves sensitive fields into an `enc` envelope.
// Routing fields (type, requestId, actionId, success, status, ok) stay plaintext.
// peerPubB64: respond to a specific client. undefined → single-client fallback
// (broadcast callers use sendToRelay which fans out per client instead).
function encryptMessage(msg, peerPubB64) {
  if (e2eClientKeys.size === 0) return msg
  const routing = ['type', 'requestId', 'actionId', 'success', 'status', 'ok', 'reconnected']
  const content = {}
  for (const [k, v] of Object.entries(msg)) {
    if (!routing.includes(k) && k !== '_e2eFrom') content[k] = v
  }
  if (Object.keys(content).length === 0) return msg
  const enc = e2eEncryptFor(peerPubB64, content)
  if (!enc) return msg
  const out = { type: msg.type }
  for (const k of routing) if (k in msg) out[k] = msg[k]
  out.enc = enc
  return out
}

// Unpack a received message: merges decrypted content back from `enc`,
// remembering which client sent it so the response can be encrypted for them.
function decryptMessage(msg) {
  if (!msg || !msg.enc || e2eClientKeys.size === 0) return msg
  const r = e2eDecrypt(msg.enc)
  if (r) {
    delete msg.enc
    Object.assign(msg, r.content)
    msg._e2eFrom = r.from
    if (msg.requestId) e2ePeerByRequest.set(msg.requestId, r.from)
  } else {
    log(`[E2E] 解密失败(未知客户端密钥) requestId=${msg.requestId || '?'}`)
  }
  return msg
}

// Pop the originating client for a request (one-shot; deleted after read).
function takePeer(requestId) {
  if (!requestId) return undefined
  const p = e2ePeerByRequest.get(requestId)
  e2ePeerByRequest.delete(requestId)
  return p
}

// ── Relay ──

function connectRelay() {
  let savedSession = null

  // Warn about insecure ws:// connections to non-localhost
  if (relayUrl && relayUrl.startsWith('ws://') && !relayUrl.includes('127.0.0.1') && !relayUrl.includes('localhost')) {
    log(`[codepocket] ⚠ 警告: 使用非加密 ws:// 连接到远程服务器，建议使用 wss://`)
  }
  try { savedSession = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8')) } catch {}

  if (relayPingInterval) { clearInterval(relayPingInterval); relayPingInterval = null }
  if (relayWs) { try { relayWs.removeAllListeners() } catch {} try { relayWs.close() } catch {} relayWs = null }

  // Detect proxy from env vars (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY)
  const proxyAgent = createProxyAgent()
  if (proxyAgent) {
    log(`[codepocket] 使用代理: ${detectProxyUrl()}`)
  }
  // handshakeTimeout: a wedged TLS/WS upgrade (TCP accepted but no response,
  // e.g. CF edge holding the connection) fires neither open/close/error —
  // without a timeout the daemon stays CONNECTING forever and the phone
  // sees hub_offline while the process looks alive.
  const wsOptions = { handshakeTimeout: 15000, ...(proxyAgent ? { agent: proxyAgent } : {}) }

  relayWs = new WebSocket(relayUrl, wsOptions)

  relayWs.on('open', () => {
    _relayOpenedAt = Date.now()
    relayConnectFailures = 0
    relayWs.send(JSON.stringify({
      type: 'register',
      key: relayKey,
      sessionToken: savedSession?.sessionToken || undefined,
      e2ePubKey: getE2EPubKeyB64(),
    }))
    // Pong watchdog: relay replies to app-level ping. If it goes silent
    // (zombie TCP after a relay restart / NAT drop), close() alone may never
    // fire — force a reconnect instead of buffering into the void forever.
    relayLastPong = Date.now()
    relayPingInterval = setInterval(() => {
      if (relayWs?.readyState !== WebSocket.OPEN) return
      if (Date.now() - relayLastPong > 75000) {
        log('[codepocket] ⚠ Relay 75s 无 pong,强制重连')
        try { relayWs.removeAllListeners() } catch {}
        try { relayWs.close() } catch {}
        relayWs = null
        setTimeout(connectRelay, 1000)
        return
      }
      relayWs.send(JSON.stringify({ type: 'ping' }))
    }, 25000)
  })

  relayWs.on('message', (raw) => {
    // Any traffic proves the relay is alive (pong included)
    relayLastPong = Date.now()
    let msg
    try { msg = JSON.parse(raw.toString()) } catch { return }
    if (msg.type === 'pong') return
    msg = decryptMessage(msg)
    switch (msg.type) {
      case 'registered': {
        try {
          fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true })
          fs.writeFileSync(SESSION_FILE, JSON.stringify({ sessionToken: msg.sessionToken, hubUrl, relayUrl }))
        } catch {}
        if (msg.reconnected) {
          log('[codepocket] ✓ 已重新连接')
        } else {
          log('[codepocket] ✓ 已连接中继')
        }
        break
      }
      case 'client-connected': {
        if (msg.clientE2EPubKey) setPeerE2EPubKey(msg.clientE2EPubKey)
        log('[codepocket] ✓ 小程序已连接')
        break
      }
      case 'rest-request': {
        log(`[DEBUG:relay] rest-request: ${msg.method} ${msg.path}`)
        forwardToHub(msg.requestId, msg.method, msg.path, msg.body)
        break
      }
      case 'auth-request': {
        log(`[DEBUG:relay] auth-request`)
        handleAuthRequest(msg.requestId, msg.accessToken)
        break
      }
      case 'register-error': {
        log(`[codepocket] ✗ ${msg.error}`)
        break
      }
      case 'phone-action-response': {
        onPhoneActionResponse(msg)
        break
      }
      case 'spawn-session': {
        log(`[DEBUG:relay] >>> spawn-session received, directory=${msg.directory}, provider=${msg.provider || 'claude'}`)
        handleSpawnSession(msg.requestId, msg.directory, msg.provider)
        break
      }
      case 'resume-session': {
        log(`[DEBUG:relay] >>> resume-session received, sessionId=${msg.sessionId}`)
        handleResumeSession(msg.requestId, msg.sessionId)
        break
      }
      case 'list-dir': {
        handleListDir(msg.requestId, msg.path)
        break
      }
    }
  })

  relayWs.on('close', (code, reason) => {
    log(`[DEBUG:relay] ws closed: code=${code} reason=${reason ? Buffer.from(reason).toString() : ''} livedSec=${Math.round((Date.now() - _relayOpenedAt) / 1000)}`)
    if (relayPingInterval) { clearInterval(relayPingInterval); relayPingInterval = null }
    relayWs = null
    relayConnectFailures++
    // After 3 consecutive failures, show network troubleshooting hint
    if (relayConnectFailures === 3) {
      log(`[codepocket] ⚠ 连续 ${relayConnectFailures} 次连接 Relay 失败`)
      if (proxyAgent) {
        log(`[codepocket]   已使用代理 ${detectProxyUrl()} 但仍无法连接`)
        log(`[codepocket]   检查代理端口是否正确、代理是否支持 WebSocket`)
      } else {
        log(`[codepocket]   可能是网络限制拦截了 WebSocket 连接`)
        log(`[codepocket]   方案 1: 手机开热点, 电脑连热点重试`)
        log(`[codepocket]   方案 2: 设环境变量 HTTPS_PROXY=http://127.0.0.1:端口号 走代理`)
        log(`[codepocket]   方案 3: 联系 IT 开白名单`)
      }
    }
    setTimeout(connectRelay, 3000)
  })
  relayWs.on('error', () => { relayWs?.close() })
}

function sendToRelay(msg, peerPubB64) {
  if (relayWs?.readyState !== WebSocket.OPEN) return
  if (peerPubB64 !== undefined) {
    // Routed response — encrypt for the requesting client only
    relayWs.send(JSON.stringify(encryptMessage(msg, peerPubB64)))
  } else if (e2eClientKeys.size <= 1) {
    const pub = e2eClientKeys.size ? e2eClientKeys.keys().next().value : undefined
    relayWs.send(JSON.stringify(encryptMessage(msg, pub)))
  } else {
    // Broadcast (sse-event / phone-action): one copy per client key so every
    // paired device can decrypt its own; others ignore the opaque copy.
    for (const pub of e2eClientKeys.keys()) {
      relayWs.send(JSON.stringify(encryptMessage(msg, pub)))
    }
  }
}

function sendSpawnResult(requestId, sessionId, error) {
  const peer = takePeer(requestId)
  const msg = error
    ? { type: 'spawn-session-result', requestId, success: false, error }
    : { type: 'spawn-session-result', requestId, success: true, sessionId }
  // Retry sending if relay connection is temporarily down
  if (relayWs?.readyState === WebSocket.OPEN) {
    relayWs.send(JSON.stringify(encryptMessage(msg, peer)))
  } else {
    log(`[codepocket] Relay not open, retrying spawn result in 2s...`)
    setTimeout(() => {
      if (relayWs?.readyState === WebSocket.OPEN) {
        relayWs.send(JSON.stringify(encryptMessage(msg, peer)))
      } else {
        log(`[codepocket] Failed to send spawn result, relay still down`)
      }
    }, 2000)
  }
}

async function doForwardToHub(requestId, method, p, body) {
  const init = {
    method,
    headers: { 'Content-Type': 'application/json', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
  }
  if (body && method !== 'GET') init.body = JSON.stringify(body)
  return fetch(`${hubUrl}${p}`, init)
}

async function forwardToHub(requestId, method, p, body) {
  const peer = takePeer(requestId)
  // Only allow proxying to /api/ paths
  if (!p || !p.startsWith('/api/')) {
    sendToRelay({ type: 'rest-response', requestId, status: 403, data: { error: 'Forbidden path' } }, peer)
    return
  }

  // ── Agent routes: provider registry, codex/zcode namespaced sessions ──
  // These are served by the connector itself (local files + codex app-server)
  // and never reach the hub binary.
  const pathOnly = p.split('?')[0]
  try {
    if (method === 'GET' && pathOnly === '/api/sessions') {
      // Merge hub (claude) + agent sessions; agent sessions stay readable
      // even when the hub is unreachable.
      let hubData = {}
      try {
        let res = await doForwardToHub(requestId, method, p, body)
        if (res.status === 401) {
          try {
            const token = await findHubToken()
            jwt = await authenticateHub(token)
            res = await doForwardToHub(requestId, method, p, body)
          } catch {}
        }
        hubData = await res.json().catch(() => ({}))
      } catch {}
      sendToRelay({ type: 'rest-response', requestId, status: 200, data: agents.mergeSessionLists(hubData) }, peer)
      return
    }
    const agentRes = await agents.handleRest(method, pathOnly, body)
    if (agentRes) {
      sendToRelay({ type: 'rest-response', requestId, status: agentRes.status, data: agentRes.data }, peer)
      return
    }
  } catch (agentErr) {
    sendToRelay({ type: 'rest-response', requestId, status: 500, data: { error: agentErr.message } }, peer)
    return
  }

  try {
    let res = await doForwardToHub(requestId, method, p, body)
    if (res.status === 401) {
      try {
        const token = await findHubToken()
        jwt = await authenticateHub(token)
        res = await doForwardToHub(requestId, method, p, body)
      } catch {}
    }
    const data = await res.json().catch(() => ({}))
    sendToRelay({ type: 'rest-response', requestId, status: res.status, data }, peer)
  } catch (err) {
    sendToRelay({ type: 'rest-response', requestId, status: 502, data: { error: err.message } }, peer)
  }
}

async function handleAuthRequest(requestId, accessToken) {
  const peer = takePeer(requestId)
  try {
    const res = await fetch(`${hubUrl}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken }),
    })
    sendToRelay({ type: 'auth-response', requestId, ok: res.ok, data: await res.json() }, peer)
  } catch (err) {
    sendToRelay({ type: 'auth-response', requestId, ok: false, data: { error: err.message } }, peer)
  }
}

async function handleSpawnSession(requestId, directory, provider) {
  log(`[DEBUG:spawn] === START spawn-session ===`)
  log(`[DEBUG:spawn] requestId=${requestId}, raw directory=${directory}, provider=${provider || 'claude'}`)
  log(`[DEBUG:spawn] hubBin=${hubBin}, hubUrl=${hubUrl}, jwt=${jwt ? 'set' : 'EMPTY'}`)

  // Agent selection: 'claude' (default, omit-safe for older miniprogram
  // versions) or a connector-side agent backend.
  const agentKey = (typeof provider === 'string' && provider) ? provider : 'claude'
  if (!['claude', 'codex', 'zcode'].includes(agentKey)) {
    sendSpawnResult(requestId, null, `${agentKey} 会话不能从手机创建（在对应客户端内新建）`)
    return
  }

  if (!directory || typeof directory !== 'string') {
    log(`[DEBUG:spawn] FAIL: directory invalid`)
    sendSpawnResult(requestId, null, 'Directory is required')
    return
  }

  // Expand ~ and enforce the same home-only boundary for every agent
  directory = directory.replace(/^~/, os.homedir())
  const absDir = path.resolve(directory)
  const home = os.homedir()
  if (!absDir.startsWith(home)) {
    log(`[DEBUG:spawn] FAIL: directory outside home: ${absDir}`)
    sendSpawnResult(requestId, null, 'Access denied: directory outside home')
    return
  }
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    log(`[DEBUG:spawn] FAIL: directory does not exist: ${absDir}`)
    sendSpawnResult(requestId, null, 'Directory does not exist')
    return
  }

  // Codex: connector-side adapter (codex app-server) — no hub involved
  if (agentKey === 'codex') {
    try {
      const sessionId = await agents.spawn('codex', absDir)
      sendSpawnResult(requestId, sessionId)
    } catch (e) {
      sendSpawnResult(requestId, null, e.message || 'Codex 会话启动失败')
    }
    return
  }

  // ZCode/GLM: created on the desktop via the ws2 relay (createSession command).
  // The desktop's active workspace is used — dir selection is advisory only.
  if (agentKey === 'zcode') {
    try {
      const sessionId = await agents.spawn('zcode', absDir)
      sendSpawnResult(requestId, sessionId)
    } catch (e) {
      sendSpawnResult(requestId, null, e.message || 'GLM 会话创建失败（需 ZCode 桌面端在线并开启远控）')
    }
    return
  }

  if (!hubBin) {
    log(`[DEBUG:spawn] FAIL: hubBin is null`)
    sendSpawnResult(requestId, null, 'Hub binary not found')
    return
  }

  log(`[DEBUG:spawn] Expanded directory: ${absDir}`)

  try {
    const spawnArgs = ['claude', '--codepocket-starting-mode', 'remote']
    log(`[DEBUG:spawn] Spawning: ${hubBin} ${spawnArgs.join(' ')} in ${absDir}`)

    const child = spawn(hubBin, spawnArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      cwd: absDir,
      env: { ...process.env, ...HOME_ENV },
    })
    log(`[DEBUG:spawn] Process spawned, PID=${child.pid}`)
    let spawnStderr = ''
    child.stderr.on('data', (d) => {
      const text = d.toString().trim()
      if (text) {
        spawnStderr += text + '\n'
        log(`[DEBUG:spawn] stderr: ${text.slice(0, 500)}`)
      }
    })
    child.stdout.on('data', (d) => {
      const text = d.toString().trim()
      if (text) log(`[DEBUG:spawn] stdout: ${text.slice(0, 500)}`)
    })
    child.unref()
    child.on('error', (err) => {
      log(`[DEBUG:spawn] Process error: ${err.message}`)
    })
    child.on('exit', (code, signal) => {
      log(`[DEBUG:spawn] Process exited: code=${code}, signal=${signal}, PID=${child.pid}`)
      if (spawnStderr) log(`[DEBUG:spawn] Full stderr:\n${spawnStderr.slice(0, 2000)}`)
    })

    // Refresh JWT before polling
    log(`[DEBUG:spawn] Refreshing JWT...`)
    try {
      const token = await findHubToken()
      jwt = await authenticateHub(token)
      log(`[DEBUG:spawn] JWT refreshed OK`)
    } catch (err) {
      log(`[DEBUG:spawn] JWT refresh failed: ${err.message}`)
    }

    // Wait for session to be created by polling /sessions
    const spawnTime = Date.now()
    let sessionId = null
    let sessionActive = false
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 1000))
      try {
        let res = await fetch(`${hubUrl}/api/sessions`, {
          headers: jwt ? { Authorization: `Bearer ${jwt}` } : {},
        })
        // Refresh JWT on 401
        if (res.status === 401) {
          log(`[DEBUG:spawn] Poll #${i + 1}: got 401, refreshing JWT...`)
          try {
            const token = await findHubToken()
            jwt = await authenticateHub(token)
            res = await fetch(`${hubUrl}/api/sessions`, {
              headers: { Authorization: `Bearer ${jwt}` },
            })
          } catch (err) {
            log(`[DEBUG:spawn] JWT refresh on 401 failed: ${err.message}`)
          }
        }
        const data = await res.json()
        const sessions = data.sessions || (Array.isArray(data) ? data : [])
        log(`[DEBUG:spawn] Poll #${i + 1}: ${sessions.length} sessions, status=${res.status}`)

        // Match by path AND updated after spawn (avoid stale sessions)
        const match = sessions.find(s =>
          s.metadata?.path === absDir && s.id
          && (!s.updatedAt || s.updatedAt * 1000 >= spawnTime - 5000)
        )
        if (match) {
          sessionId = match.id
          sessionActive = !!match.active
          log(`[DEBUG:spawn] Poll #${i + 1}: FOUND session=${sessionId}, active=${sessionActive}`)
          if (sessionActive) break  // found and active, done
          // Session exists but not yet active — keep polling
        }
      } catch (err) {
        log(`[DEBUG:spawn] Poll #${i + 1}: fetch error: ${err.message}`)
      }
    }

    if (sessionId) {
      log(`[DEBUG:spawn] RESULT: sessionId=${sessionId}, active=${sessionActive}`)
    } else {
      log(`[DEBUG:spawn] RESULT: session NOT FOUND after 30 polls, directory=${absDir}`)
    }
    sendSpawnResult(requestId, sessionId)
  } catch (err) {
    log(`[DEBUG:spawn] EXCEPTION: ${err.message}`)
    sendSpawnResult(requestId, null, err.message)
  }
}

async function handleResumeSession(requestId, sessionId) {
  log(`[DEBUG:resume] === START resume-session ===`)
  log(`[DEBUG:resume] requestId=${requestId}, sessionId=${sessionId}`)
  const peer = takePeer(requestId)

  // Agent-namespaced sessions are persistent (codex rollout / zcode desktop) —
  // "resume" is a no-op that returns the same id; the chat page opens directly.
  if (typeof sessionId === 'string' && (sessionId.startsWith('codex:') || sessionId.startsWith('zcode:'))) {
    sendToRelay({ type: 'resume-session-result', requestId, success: true, sessionId }, peer)
    return
  }

  if (!hubBin) {
    sendToRelay({ type: 'resume-session-result', requestId, success: false, error: 'Hub binary not found' }, peer)
    return
  }
  if (!sessionId) {
    sendToRelay({ type: 'resume-session-result', requestId, success: false, error: 'Session ID is required' }, peer)
    return
  }

  try {
    // 1. Fetch session metadata to get the working directory
    let res = await fetch(`${hubUrl}/api/sessions/${sessionId}`, {
      headers: jwt ? { Authorization: `Bearer ${jwt}` } : {},
    })
    if (res.status === 401) {
      const token = await findHubToken()
      jwt = await authenticateHub(token)
      res = await fetch(`${hubUrl}/api/sessions/${sessionId}`, {
        headers: { Authorization: `Bearer ${jwt}` },
      })
    }
    if (!res.ok) {
      sendToRelay({ type: 'resume-session-result', requestId, success: false, error: `Session not found (${res.status})` }, peer)
      return
    }
    const data = await res.json()
    const session = data.session || data
    const directory = (session.metadata?.path || '').replace(/^~/, os.homedir())
    if (!directory) {
      sendToRelay({ type: 'resume-session-result', requestId, success: false, error: 'Session has no working directory' }, peer)
      return
    }

    // 2. Spawn in remote mode with --resume to load old conversation context
    let claudeSessionId = session.metadata?.agentSessionId || session.metadata?.claudeSessionId
    if (!claudeSessionId) {
      claudeSessionId = findClaudeSessionFile(directory)
      log(`[DEBUG:resume] claudeSessionId from file scan: ${claudeSessionId || 'NOT FOUND'}`)
    }
    // Stale resume target: the conversation file was deleted (claude retention
    // cleanup) — launching with --resume crashes claude instantly with
    // "No conversation found" (exit 1) and the phone spins "thinking" forever.
    if (claudeSessionId) {
      const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
      const convFile = path.join(claudeConfigDir, 'projects', encodeProjectPath(directory), `${claudeSessionId}.jsonl`)
      if (!fs.existsSync(convFile)) {
        log(`[DEBUG:resume] conversation file missing (${claudeSessionId}) — starting fresh instead of --resume`)
        claudeSessionId = null
      }
    }
    const spawnArgs = ['claude', '--codepocket-starting-mode', 'remote']
    if (claudeSessionId) {
      spawnArgs.push('--resume', claudeSessionId)
    }
    log(`[DEBUG:resume] claudeSessionId: ${claudeSessionId || 'NONE'}`)

    // Log sessions BEFORE spawn
    try {
      const beforeRes = await fetch(`${hubUrl}/api/sessions`, {
        headers: jwt ? { Authorization: `Bearer ${jwt}` } : {},
      })
      const beforeData = await beforeRes.json()
      const beforeSessions = beforeData.sessions || []
      const dirSessions = beforeSessions.filter(s => s.metadata?.path === directory)
      log(`[DEBUG:resume] BEFORE spawn: ${dirSessions.length} sessions for ${directory}: ${dirSessions.map(s => `${s.id}(active=${s.active})`).join(', ')}`)
    } catch {}

    log(`[DEBUG:resume] Spawning: ${hubBin} ${spawnArgs.join(' ')} (cwd=${directory})`)
    log(`[DEBUG:resume] ENV CODEPOCKET_HOME=${process.env.CODEPOCKET_HOME || HOME_ENV.CODEPOCKET_HOME}`)
    const child = spawn(hubBin, spawnArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      cwd: directory,
      env: { ...process.env, ...HOME_ENV },
    })
    log(`[DEBUG:resume] Process spawned, PID=${child.pid}`)

    // Check if process is still alive after 500ms
    setTimeout(() => {
      try {
        process.kill(child.pid, 0)
        log(`[DEBUG:resume] Health check: PID=${child.pid} is alive`)
      } catch (e) {
        log(`[DEBUG:resume] Health check: PID=${child.pid} is DEAD already: ${e.message}`)
      }
    }, 500)

    let resumeStderr = ''
    child.stderr.on('data', (d) => {
      const text = d.toString().trim()
      if (text) {
        resumeStderr += text + '\n'
        log(`[DEBUG:resume] stderr: ${text.slice(0, 500)}`)
      }
    })
    child.stdout.on('data', (d) => {
      const text = d.toString().trim()
      if (text) log(`[DEBUG:resume] stdout: ${text.slice(0, 500)}`)
    })
    child.unref()
    child.on('error', (err) => {
      log(`[DEBUG:resume] Process error: ${err.message}`)
    })
    child.on('exit', (code, signal) => {
      log(`[DEBUG:resume] Process exited: code=${code}, signal=${signal}, PID=${child.pid}`)
      if (resumeStderr) log(`[DEBUG:resume] Full stderr:\n${resumeStderr.slice(0, 2000)}`)
    })

    // 3. Refresh JWT and poll for new session
    try {
      const token = await findHubToken()
      jwt = await authenticateHub(token)
    } catch (err) {
      log(`[DEBUG:resume] JWT refresh failed: ${err.message}`)
    }

    const spawnTime = Date.now()
    let newSessionId = null
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 1000))
      try {
        let pollRes = await fetch(`${hubUrl}/api/sessions`, {
          headers: jwt ? { Authorization: `Bearer ${jwt}` } : {},
        })
        if (pollRes.status === 401) {
          const token = await findHubToken()
          jwt = await authenticateHub(token)
          pollRes = await fetch(`${hubUrl}/api/sessions`, {
            headers: { Authorization: `Bearer ${jwt}` },
          })
        }
        const pollData = await pollRes.json()
        const sessions = pollData.sessions || (Array.isArray(pollData) ? pollData : [])
        // Find a NEW session (created after spawn) for the same directory
        const match = sessions.find(s =>
          s.metadata?.path === directory && s.id
          && (!s.updatedAt || s.updatedAt * 1000 >= spawnTime - 5000)
          && s.id !== sessionId
        )
        if (match) {
          newSessionId = match.id
          log(`[DEBUG:resume] Poll #${i + 1}: FOUND new session=${match.id}, active=${!!match.active}`)
          if (match.active) break
        }
      } catch (err) {
        log(`[DEBUG:resume] Poll #${i + 1}: error: ${err.message}`)
      }
    }

    if (newSessionId) {
      // Don't delete old session — mini-program needs it for message history
      log(`[DEBUG:resume] RESULT: new session=${newSessionId}, old session=${sessionId} preserved for history`)
      sendToRelay({ type: 'resume-session-result', requestId, success: true, sessionId: newSessionId, oldSessionId: sessionId }, peer)
    } else {
      log(`[DEBUG:resume] RESULT: no new session found after 30 polls`)
      sendToRelay({ type: 'resume-session-result', requestId, success: true, sessionId: null, warning: 'Session resuming' }, peer)
    }
  } catch (err) {
    log(`[DEBUG:resume] EXCEPTION: ${err.message}`)
    sendToRelay({ type: 'resume-session-result', requestId, success: false, error: err.message }, peer)
  }
}

function handleListDir(requestId, dirPath) {
  const peer = takePeer(requestId)
  try {
    const home = os.homedir()
    const resolved = (dirPath || '~').replace(/^~/, home)
    const abs = path.resolve(resolved)
    // Only allow listing under home directory
    if (!abs.startsWith(home)) {
      sendToRelay({ type: 'list-dir-result', requestId, error: 'Access denied: directory outside home' }, peer)
      return
    }
    const entries = fs.readdirSync(abs, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => ({ name: d.name, path: path.join(abs, d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name))
    sendToRelay({ type: 'list-dir-result', requestId, path: abs, entries }, peer)
  } catch (err) {
    sendToRelay({ type: 'list-dir-result', requestId, error: err.message }, peer)
  }
}

// ── Background connect: auth + MCP + SSE + relay ──

async function connectInBackground() {
  log(`[DEBUG:bg] connectInBackground called, relayUrl=${relayUrl || 'EMPTY'}`)
  if (!relayUrl) {
    log(`[DEBUG:bg] No relay URL configured, skipping background connect`)
    console.log('[codepocket] 未配置 Relay 地址，手机连接功能不可用')
    return
  }
  try {
    const token = await findHubToken()
    jwt = await authenticateHub(token)
    log(`[DEBUG:bg] JWT acquired OK`)
  } catch (err) {
    log(`[DEBUG:bg] JWT acquire failed: ${err.message}`)
  }

  try {
    const mcpPort = await startMcpServer(sendToRelay)
    injectMcpConfig(mcpPort)
    log(`[DEBUG:bg] MCP server started on port ${mcpPort}`)
  } catch (err) {
    log(`[DEBUG:bg] MCP server failed: ${err.message}`)
  }

  startSSE()
  connectRelay()
  log(`[DEBUG:bg] Background connect complete`)
}

// ── Main ──

async function run() {

  // 1. Key setup (interactive if first time)
  if (!relayKey) {
    if (process.env.CODEPOCKET_DAEMON) {
      console.error('[codepocket] ✗ 无 Key，请在前台运行 codepocket 配置')
      process.exit(1)
    }
    console.log('[codepocket] 首次使用，请输入 Key')
    console.log('  在 CodePocket 小程序中获取 Key →')
    relayKey = await new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
      rl.question('  Key: ', (answer) => {
        rl.close()
        resolve(answer.trim())
      })
    })
    if (!relayKey) {
      console.error('[codepocket] ✗ Key 不能为空')
      process.exit(1)
    }
  }

  // 1.5 Relay URL (set RELAY_WS_URL env or --relay flag)
  if (!relayUrl) {
    relayUrl = DEFAULT_RELAY_URL
  }

  if (relayKey) {
    saveConfig({ ...loadConfig(), relayKey, relayUrl })
    console.log('[codepocket] ✓ 配置已保存')
  }

  // 2. Daemon mode: full hub + relay setup
  if (process.env.CODEPOCKET_DAEMON) {
    if (!noHub) await startHub(hubBin)
    connectInBackground()
    console.log('[codepocket] ✓ 后台服务已就绪，等待小程序...')
    return
  }

  // 3. Connect-only mode (same as old daemon for manual use)
  if (CONNECT_ONLY) {
    if (!noHub) await startHub(hubBin)
    connectInBackground()
    console.log('[codepocket] ✓ 已连接，等待小程序...')
    return
  }

  // 4. Foreground: ensure daemon running, then just spawn Claude
  if (!noHub) {
    const daemonPid = checkRunning()
    if (!daemonPid) {
      // Auto-start daemon
      fs.mkdirSync(LOG_DIR, { recursive: true })
      const logFile = getLogFile()
      const out = fs.openSync(logFile, 'a')
      const daemonChild = spawn(process.argv[0], [process.argv[1], 'start'], {
        stdio: ['ignore', out, out],
        detached: true,
        env: { ...process.env, CODEPOCKET_DAEMON: '1' },
      })
      daemonChild.unref()
      fs.writeFileSync(PID_FILE, String(daemonChild.pid))
      console.log(`[codepocket] ✓ 后台服务已启动 (PID ${daemonChild.pid})`)
    } else {
      console.log(`[codepocket] ✓ 后台服务运行中 (PID ${daemonPid})`)
    }
    // Wait for hub to be ready (started by daemon)
    await waitForHub()
  }

  // 5. Launch Claude Code (foreground)
  if (!hubBin) {
    console.error('[codepocket] ✗ 找不到 Hub 二进制')
    process.exit(1)
  }

  const child = spawn(hubBin, passThroughArgs, {
    stdio: 'inherit',
    env: { ...process.env, ...HOME_ENV },
  })
  child.on('exit', (code) => process.exit(code || 0))
}

run().catch((err) => {
  console.error('[codepocket] ✗ 启动失败:', err.message)
  process.exit(1)
})
