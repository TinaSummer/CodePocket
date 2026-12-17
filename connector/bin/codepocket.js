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
const { HttpsProxyAgent } = require('https-proxy-agent')
const { startMcpServer, handlePhoneActionResponse: onPhoneActionResponse } = require('../src/mcp-server')
const agents = require('../src/agents')
const { throttleTrailing } = require('../src/throttle')
const { syncRegistration: syncMcpRegistration } = require('../src/mcp-register')

// Agent (codex/zcode) state changes surface as SSE events so the phone
// refreshes. Throttled: bursts (poll loops, reconnect churn, stream deltas)
// must not flood the phone with reload-triggering events. Trailing edge: an
// event inside the window is coalesced into one deferred broadcast, so the
// last event of a burst (turn finished, relay went ready) is never dropped.
const AGENT_BROADCAST_INTERVAL = 1000
agents.onSessionEvent(throttleTrailing(() => {
  sendToRelay({ type: 'sse-event', event: { type: 'session-updated' } })
}, AGENT_BROADCAST_INTERVAL))

// ── Proxy detection (direct by default; opt-in via CODEPOCKET_USE_PROXY=1) ──

function isNoProxyTarget(targetUrl) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || ''
  if (!noProxy || !targetUrl) return false
  let host = ''
  try { host = new URL(targetUrl).hostname.toLowerCase() } catch { return false }
  for (const raw of noProxy.split(',')) {
    const rule = raw.trim().toLowerCase()
    if (!rule) continue
    if (rule === '*') return true
    if (host === rule || host.endsWith('.' + rule.replace(/^\./, ''))) return true
  }
  return false
}

/**
 * CodePocket's own relay traffic connects directly by default (system proxies
 * like Clash add extra hops/latency to the domestic relay). Set
 * CODEPOCKET_USE_PROXY=1 to opt into HTTPS_PROXY/HTTP_PROXY/ALL_PROXY.
 */
function detectProxyUrl(targetUrl) {
  if (process.env.CODEPOCKET_USE_PROXY !== '1') return null
  if (isNoProxyTarget(targetUrl)) return null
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

function createProxyAgent(targetUrl) {
  const proxyUrl = detectProxyUrl(targetUrl)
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

  // Use curl for proxy compatibility; like the relay connection, the proxy is
  // only honored when CODEPOCKET_USE_PROXY=1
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
      // Windows has no `tail`: print the last N lines, then follow the file and
      // emit only lines completed since the previous event (a write can fire
      // several events, and one event can carry several lines)
      const all = fs.readFileSync(logFile, 'utf-8').split('\n')
      let seen = all.length
      process.stdout.write(all.slice(-lines).join('\n'))
      const watcher = fs.watch(logFile, () => {
        try {
          const current = fs.readFileSync(logFile, 'utf-8').split('\n')
          // The last element is the (possibly still partial) current line
          if (current.length > seen) {
            process.stdout.write(current.slice(seen - 1, current.length - 1).join('\n') + '\n')
          }
          seen = current.length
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

// ── Deva subcommands: pair / unpair / status for Deva's phone channel ──
// Pairing talks to the desktop app, so it cannot exit synchronously like the
// commands above; `devaCommand` makes run() at the bottom of this file stand down.
const devaCommand = /^deva-(pair|unpair|status)$/.test(args[0] || '')
if (devaCommand) {
  const devaLive = require('../src/agents/devaLive')
  const ask = (q) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(q, (answer) => { rl.close(); resolve(answer.trim()) })
  })
  const PAIR_HINT = '在 Deva 的「手机」面板点上方「+」添加「Deva 手机版」（未开启时点「启用」），二维码上方选「局域网」，点「复制链接」（10 分钟内有效、只能用一次）'
  ;(async () => {
    if (args[0] === 'deva-status') {
      const s = devaLive.status()
      console.log('[codepocket] Deva 手机通道')
      console.log(`  配对: ${s.paired ? `已配对（设备 ${s.device}）` : '未配对'}`)
      const ch = s.channel
      console.log(`  Deva 侧: ${ch ? `「Deva 手机版」${ch.enabled ? '已启用' : '已停用'}，本设备走${ch.via === 'relay' ? '中转' : '局域网'}，共 ${ch.devices} 台设备` : '未在 Deva 里添加「Deva 手机版」（需 Deva 0.1.16+）'}`)
      if (!s.paired) console.log(`  下一步: ${PAIR_HINT}，然后运行 codepocket deva-pair <链接>`)
      return
    }
    if (args[0] === 'deva-unpair') {
      devaLive.unpair()
      console.log('[codepocket] ✓ 已解除 Deva 配对（后台服务会在约 10 秒内断开）')
      console.log('  如需彻底移除这台设备，请在 Deva 的「手机」面板里移除名为 CodePocket 的设备')
      return
    }
    const link = args[1] || await ask('  粘贴 Deva 手机版的配对链接: ')
    if (!link) throw new Error('没有提供配对链接')
    const r = await devaLive.pair(link)
    console.log('[codepocket] ✓ Deva 已配对')
    console.log(`  设备 ${r.device}${r.deskId ? ` · 桌面 ${r.deskId}` : ''}`)
    console.log('  后台服务会在约 10 秒内自动连接（未运行则下次启动时连接）')
    console.log('  小程序的会话列表里即可看到 Deva 会话；配对信息保存在 ~/.codepocket/deva.json（仅本机可读）')
  })().then(
    () => process.exit(0),
    (e) => {
      console.error(`[codepocket] ✗ Deva 配对失败: ${e.message}`)
      console.error(`  请确认 Deva 正在运行，并重新复制链接: ${PAIR_HINT}`)
      process.exit(1)
    }
  )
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
// Empty when neither env nor --relay is given — resolved from the saved config
// below, so a self-hosted relay survives a plain `codepocket` after pairing.
let relayUrl = process.env.RELAY_WS_URL || process.env.RELAY_URL || ''
let relayKey = process.env.RELAY_KEY || ''
let keyFromArg = false  // --key given: a fresh pairing command from the mini-program
let noHub = false

const passThroughArgs = []
for (let i = 0; i < filteredArgs.length; i++) {
  const arg = filteredArgs[i]
  if (arg.startsWith('--hub=')) hubUrl = arg.slice(6).replace(/\/+$/, '')
  else if (arg === '--hub' && filteredArgs[i + 1]) { hubUrl = filteredArgs[++i].replace(/\/+$/, '') }
  else if (arg.startsWith('--relay=')) relayUrl = arg.slice(8)
  else if (arg === '--relay' && filteredArgs[i + 1]) { relayUrl = filteredArgs[++i] }
  else if (arg.startsWith('--key=')) { relayKey = arg.slice(6); keyFromArg = true }
  else if (arg === '--key' && filteredArgs[i + 1]) { relayKey = filteredArgs[++i]; keyFromArg = true }
  else if (arg === '--no-hub') noHub = true
  else passThroughArgs.push(arg)
}

// Load/merge config
const saved = loadConfig()
if (relayKey) {
  // `--key` comes from the mini-program's pairing command: without an explicit
  // --relay it was issued for the hosted default, so start from there.
  if (!relayUrl && keyFromArg) relayUrl = DEFAULT_RELAY_URL
  // Otherwise the relay saved by the pairing wins over the hosted default, so
  // a self-hosted relay survives a plain `codepocket`.
  if (!relayUrl) relayUrl = saved.relayUrl || DEFAULT_RELAY_URL
  saveConfig({ ...saved, relayKey, relayUrl })
} else {
  relayKey = saved.relayKey || ''
  if (!relayUrl) relayUrl = saved.relayUrl || DEFAULT_RELAY_URL
}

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
            try {
              const evt = JSON.parse(line.slice(5).trim())
              // Skip Hub's 10s heartbeat noise — WS has its own ping/pong keepalive
              if (evt && evt.type === 'heartbeat') continue
              // Slim message-received payloads before pushing over WS so the phone
              // can render them directly at 0-RTT without pulling 500KB+ base64 images
              if (evt && evt.type === 'message-received' && evt.message) {
                sendToRelay({ type: 'sse-event', event: { ...evt, message: slimMessage(evt.message) } })
              } else {
                sendToRelay({ type: 'sse-event', event: evt })
              }
            } catch {}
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

// ── Relay (direct WSS/TLS transport, no app-layer E2E overhead) ──

function connectRelay() {
  let savedSession = null

  // Warn about insecure ws:// connections to non-localhost
  if (relayUrl && relayUrl.startsWith('ws://') && !relayUrl.includes('127.0.0.1') && !relayUrl.includes('localhost')) {
    log(`[codepocket] ⚠ 警告: 使用非加密 ws:// 连接到远程服务器，建议使用 wss://`)
  }
  try { savedSession = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8')) } catch {}

  if (relayPingInterval) { clearInterval(relayPingInterval); relayPingInterval = null }
  if (relayWs) { try { relayWs.removeAllListeners() } catch {} try { relayWs.close() } catch {} relayWs = null }

  // Direct by default; opt-in proxy only when CODEPOCKET_USE_PROXY=1
  const proxyAgent = createProxyAgent(relayUrl)
  if (proxyAgent) {
    log(`[codepocket] 使用代理: ${detectProxyUrl(relayUrl)}`)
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
    }))
    // Pong watchdog: relay replies to app-level ping. If it goes silent
    // (zombie TCP after a relay restart / NAT drop), close() alone may never
    // fire — force a reconnect instead of buffering into the void forever.
    relayLastPong = Date.now()
    relayPingInterval = setInterval(() => {
      if (relayWs?.readyState !== WebSocket.OPEN) return
      if (Date.now() - relayLastPong > 45000) {
        log('[codepocket] ⚠ Relay 45s 无 pong,强制重连')
        try { relayWs.removeAllListeners() } catch {}
        try { relayWs.close() } catch {}
        relayWs = null
        setTimeout(connectRelay, 500)
        return
      }
      relayWs.send(JSON.stringify({ type: 'ping' }))
    }, 15000)
  })

  relayWs.on('message', (raw) => {
    // Any traffic proves the relay is alive (pong included)
    relayLastPong = Date.now()
    let msg
    try { msg = JSON.parse(raw.toString()) } catch { return }
    if (msg.type === 'pong') return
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
        log(`[DEBUG:relay] >>> spawn-session received, directory=${msg.directory}, provider=${msg.provider || 'claude'}${msg.personaId ? `, persona=${msg.personaId}` : ''}`)
        handleSpawnSession(msg.requestId, msg.directory, msg.provider, msg.personaId)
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
        log(`[codepocket]   已使用代理 ${detectProxyUrl(relayUrl)} 但仍无法连接`)
        log(`[codepocket]   检查代理端口是否正确、代理是否支持 WebSocket`)
      } else {
        log(`[codepocket]   可能是网络限制拦截了 WebSocket 连接`)
        log(`[codepocket]   方案 1: 手机开热点, 电脑连热点重试`)
        log(`[codepocket]   方案 2: 设环境变量 CODEPOCKET_USE_PROXY=1 HTTPS_PROXY=http://127.0.0.1:端口号 走代理`)
        log(`[codepocket]   方案 3: 联系 IT 开白名单`)
      }
    }
    setTimeout(connectRelay, 1500)
  })
  relayWs.on('error', () => { relayWs?.close() })
}

function sendToRelay(msg) {
  if (relayWs?.readyState !== WebSocket.OPEN) return
  relayWs.send(JSON.stringify(msg))
}

function sendSpawnResult(requestId, sessionId, error) {
  const msg = error
    ? { type: 'spawn-session-result', requestId, success: false, error }
    : { type: 'spawn-session-result', requestId, success: true, sessionId }
  // Retry sending if relay connection is temporarily down
  if (relayWs?.readyState === WebSocket.OPEN) {
    relayWs.send(JSON.stringify(msg))
  } else {
    log(`[codepocket] Relay not open, retrying spawn result in 2s...`)
    setTimeout(() => {
      if (relayWs?.readyState === WebSocket.OPEN) {
        relayWs.send(JSON.stringify(msg))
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
  // Only allow proxying to /api/ paths
  if (!p || !p.startsWith('/api/')) {
    sendToRelay({ type: 'rest-response', requestId, status: 403, data: { error: 'Forbidden path' } })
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
      sendToRelay({ type: 'rest-response', requestId, status: 200, data: agents.mergeSessionLists(hubData) })
      return
    }
    // Agent routes see the query too (history paging: limit / beforeSeq)
    const query = Object.fromEntries(new URLSearchParams(p.split('?')[1] || ''))
    // Folders and files on this computer — served for every session alike
    const files = await agents.handleFs(method, pathOnly, query)
    if (files) {
      sendToRelay({ type: 'rest-response', requestId, status: files.status, data: files.data })
      return
    }
    // Uploads come in pieces for every agent, hub sessions included: the
    // piece store sits in front of the routes, and a hub upload carries on
    // below as one reassembled request
    const upload = await agents.handleUpload(method, pathOnly, body)
    if (upload && upload.forward) {
      body = upload.forward
    } else if (upload) {
      sendToRelay({ type: 'rest-response', requestId, status: upload.status, data: upload.data })
      return
    }
    // A file path written as ~/… is expanded here, where the home folder is
    // known — the hub's and the stores' readers want an absolute path
    if (typeof query.path === 'string' && /^~(?=$|[\\/])/.test(query.path)) {
      query.path = os.homedir() + query.path.slice(1)
      p = p.replace(/([?&]path=)[^&]*/, (_, lead) => lead + encodeURIComponent(query.path))
    }
    const agentRes = await agents.handleRest(method, pathOnly, body, query)
    if (agentRes) {
      sendToRelay({ type: 'rest-response', requestId, status: agentRes.status, data: agentRes.data })
      return
    }
  } catch (agentErr) {
    sendToRelay({ type: 'rest-response', requestId, status: 500, data: { error: agentErr.message } })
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
    let data = await res.json().catch(() => ({}))
    let status = res.status
    // The hub reads files only inside the session's working directory. A
    // file kept elsewhere under home (Desktop, Downloads, a dot-folder the
    // agent wrote into…) is served by the connector instead — as a preview
    // (computerFiles.previewRead: home is the line, hidden is forgiven),
    // not through the 电脑文件 browser's stricter rule. When the connector
    // refuses too, its reason is the precise one (missing, too large).
    if (method === 'GET' && !res.ok && /^\/api\/sessions\/[^/]+\/file$/.test(pathOnly) &&
        /outside the working directory/i.test(String(data && data.error))) {
      const local = await agents.handleFs('GET', '/api/fs/preview', { path: new URLSearchParams(p.split('?')[1] || '').get('path') })
      data = local.data; status = local.status
    }
    const outData = (method === 'GET' && status === 200 && /^\/api\/sessions\/[^/]+\/messages$/.test(pathOnly) && !p.includes('full=1'))
      ? slimMessagesResponse(data)
      : data
    sendToRelay({ type: 'rest-response', requestId, status, data: outData })
  } catch (err) {
    sendToRelay({ type: 'rest-response', requestId, status: 502, data: { error: err.message } })
  }
}

// Trim bulky intermediate payloads (tool_result outputs & base64 images,
// thinking signatures, large Write/Edit inputs) before sending over the
// mobile relay WS pipe. Final assistant text & user messages stay 100% intact.
const SLIM_TRUNC = 600
function slimClip(s) {
  return (typeof s === 'string' && s.length > SLIM_TRUNC)
    ? `${s.slice(0, SLIM_TRUNC)}\n…(已省略 ${s.length - SLIM_TRUNC} 字符)`
    : s
}

// The line where a command names the file it wrote is what the phone turns
// into a file card under the reply (message-parser's commandReportedPath).
// Commands tend to print it last, so it would be the first to go at the cut.
const REPORTED_FILE_LINE = /(?:wrote to|created|saved|written to)[ \t]+[~/]\S[^\n]*/gi
function slimResult(s) {
  const clipped = slimClip(s)
  if (typeof s !== 'string' || s.length <= SLIM_TRUNC) return clipped
  let last = ''
  for (const m of s.matchAll(REPORTED_FILE_LINE)) last = m[0]
  if (!last || clipped.includes(last)) return clipped
  return `${clipped}\n${last.slice(0, 400)}`
}

function slimBlocks(blocks) {
  if (!Array.isArray(blocks)) return blocks
  return blocks.map((b) => {
    if (!b || typeof b !== 'object') return b
    if (b.type === 'thinking') {
      return { type: 'thinking', thinking: slimClip(b.thinking) }
    }
    if (b.type === 'tool_result') {
      let content = b.content
      if (typeof content === 'string') {
        content = slimResult(content)
      } else if (Array.isArray(content)) {
        content = content.map((c) => {
          if (!c || typeof c !== 'object') return c
          if (c.type === 'text') return { ...c, text: slimResult(c.text) }
          // Claude Read() on screenshots embeds 500KB+ base64 images in tool_result;
          // mobile doesn't render them — strip so refreshes stay tiny & instant.
          if (c.type === 'image') return { type: 'text', text: '[图片]' }
          return c
        })
      }
      return { ...b, content }
    }
    if (b.type === 'tool_use' && b.input && typeof b.input === 'object') {
      let changed = false
      const input = {}
      for (const [k, v] of Object.entries(b.input)) {
        if (typeof v === 'string' && v.length > SLIM_TRUNC) {
          input[k] = slimClip(v)
          changed = true
        } else {
          input[k] = v
        }
      }
      return changed ? { ...b, input } : b
    }
    return b
  })
}

function slimMessage(m) {
  const msgObj = m?.content?.content?.data?.message
  if (!msgObj || !Array.isArray(msgObj.content)) return m
  return {
    ...m,
    content: {
      ...m.content,
      content: {
        ...m.content.content,
        data: {
          ...m.content.content.data,
          message: {
            ...msgObj,
            content: slimBlocks(msgObj.content),
          },
        },
      },
    },
  }
}

function slimMessagesResponse(data) {
  if (!data || !Array.isArray(data.messages)) return data
  return {
    ...data,
    messages: data.messages.map(slimMessage),
  }
}

async function handleAuthRequest(requestId, accessToken) {
  try {
    const res = await fetch(`${hubUrl}/api/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken }),
    })
    sendToRelay({ type: 'auth-response', requestId, ok: res.ok, data: await res.json() })
  } catch (err) {
    sendToRelay({ type: 'auth-response', requestId, ok: false, data: { error: err.message } })
  }
}

/**
 * `p` with every symlink resolved as far as it exists: the nearest existing
 * ancestor is real-pathed and the missing tail is appended unchanged.
 */
function resolveMaybe(p) {
  const tail = []
  let cur = p
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...tail) } catch {}
    const parent = path.dirname(cur)
    if (parent === cur) return p
    tail.unshift(path.basename(cur))
    cur = parent
  }
}

/**
 * True when `abs` is the home directory itself or lives underneath it. Path
 * components are compared after resolving symlinks: a startsWith(home) check
 * also accepts /Users/<name>-suffix, and a link inside $HOME could otherwise
 * reach anywhere.
 */
function isWithinHome(abs) {
  const rel = path.relative(resolveMaybe(os.homedir()), resolveMaybe(abs))
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

async function handleSpawnSession(requestId, directory, provider, personaId) {
  log(`[DEBUG:spawn] === START spawn-session ===`)
  log(`[DEBUG:spawn] requestId=${requestId}, raw directory=${directory}, provider=${provider || 'claude'}`)
  log(`[DEBUG:spawn] hubBin=${hubBin}, hubUrl=${hubUrl}, jwt=${jwt ? 'set' : 'EMPTY'}`)

  // Agent selection: 'claude' (default, omit-safe for older miniprogram
  // versions) or a connector-side agent backend.
  const agentKey = (typeof provider === 'string' && provider) ? provider : 'claude'
  if (!['claude', 'codex', 'zcode', 'deva'].includes(agentKey)) {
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
  if (!isWithinHome(absDir)) {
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
      sendSpawnResult(requestId, null, e.message || 'ZCode 会话创建失败（需 ZCode 桌面端在线并开启远控）')
    }
    return
  }

  // Deva: created on the desktop via its phone channel. The persona's own
  // folder applies — dir selection is advisory only.
  if (agentKey === 'deva') {
    try {
      const sessionId = await agents.spawn('deva', absDir, { personaId })
      sendSpawnResult(requestId, sessionId)
    } catch (e) {
      sendSpawnResult(requestId, null, e.message || 'Deva 会话创建失败（需 Deva 桌面端在线并完成配对）')
    }
    return
  }

  if (!hubBin) {
    log(`[DEBUG:spawn] FAIL: hubBin is null`)
    sendSpawnResult(requestId, null, 'Hub binary not found')
    return
  }

  log(`[DEBUG:spawn] Expanded directory: ${absDir}`)

  // Refresh the JWT and snapshot this directory's sessions BEFORE spawning:
  // the poll below only accepts ids that are new since here, so an older
  // session in the same directory (even an active one) is never mistaken for
  // the one this spawn creates.
  const knownIds = new Set()
  log(`[DEBUG:spawn] Refreshing JWT...`)
  try {
    const token = await findHubToken()
    jwt = await authenticateHub(token)
    log(`[DEBUG:spawn] JWT refreshed OK`)
    const preRes = await fetch(`${hubUrl}/api/sessions`, { headers: { Authorization: `Bearer ${jwt}` } })
    const preSessions = (await preRes.json()).sessions || []
    for (const s of preSessions) if (s.metadata?.path === absDir && s.id) knownIds.add(s.id)
    log(`[DEBUG:spawn] Known sessions in ${absDir}: ${knownIds.size}`)
  } catch (err) {
    log(`[DEBUG:spawn] JWT refresh failed: ${err.message}`)
  }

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

        // Match by path AND new since the pre-spawn snapshot (avoid stale
        // sessions). Hub updatedAt is in ms; the slack covers a session created
        // between spawn() and the spawnTime timestamp below.
        const match = sessions.find(s =>
          s.metadata?.path === absDir && s.id
          && !knownIds.has(s.id)
          && (!s.updatedAt || s.updatedAt >= spawnTime - 5000)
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

  if (typeof sessionId === 'string' && sessionId.startsWith('codex:')) {
    try {
      const codexLive = require('../src/agents/codexLive')
      await codexLive.resumeSession(sessionId)
      sendToRelay({ type: 'resume-session-result', requestId, success: true, sessionId })
    } catch (error) {
      sendToRelay({ type: 'resume-session-result', requestId, success: false, error: error.message })
    }
    return
  }

  if (typeof sessionId === 'string' && ['zcode:', 'deva:'].some(p => sessionId.startsWith(p))) {
    sendToRelay({ type: 'resume-session-result', requestId, success: true, sessionId })
    return
  }

  if (!hubBin) {
    sendToRelay({ type: 'resume-session-result', requestId, success: false, error: 'Hub binary not found' })
    return
  }
  if (!sessionId) {
    sendToRelay({ type: 'resume-session-result', requestId, success: false, error: 'Session ID is required' })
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
      sendToRelay({ type: 'resume-session-result', requestId, success: false, error: `Session not found (${res.status})` })
      return
    }
    const data = await res.json()
    const session = data.session || data
    const directory = (session.metadata?.path || '').replace(/^~/, os.homedir())
    if (!directory) {
      sendToRelay({ type: 'resume-session-result', requestId, success: false, error: 'Session has no working directory' })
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

    // Snapshot + log sessions BEFORE spawn: the poll below only accepts ids
    // that are new since here (see handleSpawnSession)
    const knownIds = new Set()
    try {
      const beforeRes = await fetch(`${hubUrl}/api/sessions`, {
        headers: jwt ? { Authorization: `Bearer ${jwt}` } : {},
      })
      const beforeData = await beforeRes.json()
      const beforeSessions = beforeData.sessions || []
      const dirSessions = beforeSessions.filter(s => s.metadata?.path === directory)
      for (const s of dirSessions) if (s.id) knownIds.add(s.id)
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
        // Find a NEW session (not in the pre-spawn snapshot) for the same directory
        const match = sessions.find(s =>
          s.metadata?.path === directory && s.id
          && !knownIds.has(s.id)
          && s.id !== sessionId
          && (!s.updatedAt || s.updatedAt >= spawnTime - 5000)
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
      sendToRelay({ type: 'resume-session-result', requestId, success: true, sessionId: newSessionId, oldSessionId: sessionId })
    } else {
      log(`[DEBUG:resume] RESULT: no new session found after 30 polls`)
      sendToRelay({ type: 'resume-session-result', requestId, success: true, sessionId: null, warning: 'Session resuming' })
    }
  } catch (err) {
    log(`[DEBUG:resume] EXCEPTION: ${err.message}`)
    sendToRelay({ type: 'resume-session-result', requestId, success: false, error: err.message })
  }
}

function handleListDir(requestId, dirPath) {
  try {
    const resolved = (dirPath || '~').replace(/^~/, os.homedir())
    const abs = path.resolve(resolved)
    // Only allow listing under home directory
    if (!isWithinHome(abs)) {
      sendToRelay({ type: 'list-dir-result', requestId, error: 'Access denied: directory outside home' })
      return
    }
    const entries = fs.readdirSync(abs, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => ({ name: d.name, path: path.join(abs, d.name) }))
      .sort((a, b) => a.name.localeCompare(b.name))
    sendToRelay({ type: 'list-dir-result', requestId, path: abs, entries })
  } catch (err) {
    sendToRelay({ type: 'list-dir-result', requestId, error: err.message })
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
    // Not awaited: `claude mcp add` takes a moment and must not hold up the relay connection
    syncMcpRegistration(mcpPort)
      .then((lines) => lines.forEach((line) => log(`[DEBUG:bg] ${line}`)))
      .catch((err) => log(`[DEBUG:bg] MCP registration failed: ${err.message}`))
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
    console.log('[codepocket] 首次使用，需要 Key')
    console.log('  打开 CodePocket 小程序 →「开始配对」，复制它生成的命令到终端运行')
    console.log('  或者在下面粘贴 Key：')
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
    agents.startLive()
    connectInBackground()
    console.log('[codepocket] ✓ 后台服务已就绪，等待小程序...')
    return
  }

  // 3. Connect-only mode (same as old daemon for manual use)
  if (CONNECT_ONLY) {
    if (!noHub) await startHub(hubBin)
    agents.startLive()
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

if (!devaCommand) {
  run().catch((err) => {
    console.error('[codepocket] ✗ 启动失败:', err.message)
    process.exit(1)
  })
}
