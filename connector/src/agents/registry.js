/**
 * Agent registry — connector-side provider detection & /api/providers shape.
 *
 * The hub binary owns claude sessions; this registry reports what the
 * connector itself can serve (codex/zcode/deva/dsh) plus the hub-backed claude.
 * Detection is presence-based and cached; nothing here starts processes.
 */
const { execSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const deva = require('./devaIndex')
const devaLive = require('./devaLive')

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const ZCODE_HOME = path.join(os.homedir(), '.zcode')
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')

let _codexBinCache = null
let _codexBinChecked = 0

/**
 * Locate the codex CLI binary. Cached for 10 minutes. Precedence:
 * env override → PATH → common install locations. Returns path or null.
 */
function findCodexBin() {
  const now = Date.now()
  if (_codexBinCache !== null && now - _codexBinChecked < 10 * 60 * 1000) return _codexBinCache
  _codexBinChecked = now
  _codexBinCache = _detectCodexBin()
  return _codexBinCache
}

function _detectCodexBin() {
  const isWin = process.platform === 'win32'
  const candidates = []
  if (process.env.CODEPOCKET_CODEX_BIN) candidates.push(process.env.CODEPOCKET_CODEX_BIN)
  candidates.push('codex')
  const home = os.homedir()
  candidates.push(
    path.join(home, '.local', 'bin', 'codex'),
    path.join(home, '.npm-global', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    // npm's global bin dir on Windows holds a .cmd shim
    ...(isWin ? [path.join(home, 'AppData', 'Roaming', 'npm', 'codex.cmd')] : []),
  )
  for (const cand of candidates) {
    if (cand === 'codex') {
      try {
        // `where` lists every extension variant (codex, codex.cmd, ...); on
        // Windows only a shim or exe is spawnable
        const out = execSync(isWin ? 'where codex' : 'command -v codex', { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().trim()
        if (out) {
          if (!isWin) return out
          const hit = out.split(/\r?\n/).map(s => s.trim()).find(p => /\.(cmd|bat|exe)$/i.test(p))
          if (hit) return hit
        }
      } catch {}
      continue
    }
    try { if (fs.existsSync(cand)) return cand } catch {}
  }
  return null
}

function codexHomeExists() {
  try { return fs.statSync(path.join(CODEX_HOME, 'sessions')).isDirectory() } catch { return false }
}

function zcodeIndexExists() {
  try { return fs.statSync(path.join(ZCODE_HOME, 'v2', 'tasks-index.sqlite')).isFile() } catch { return false }
}

function dshHomeExists() {
  try { return fs.statSync(DSH_HOME).isDirectory() } catch { return false }
}

/**
 * /api/providers payload — consumed by the miniprogram's normalizeProviders.
 * Semantics:
 *   spawn:true   — new sessions can be created from the phone
 *   reason       — human-readable why-not string for non-spawn/disabled agents
 */
function listProviders() {
  const codexBin = findCodexBin()
  const codexData = codexHomeExists()
  const zcodeData = zcodeIndexExists()
  const dshData = dshHomeExists()
  const devaData = deva.available()
  const devaPaired = devaLive.isPaired()
  const devaReady = devaLive.isReady()
  const devaPersonas = devaPaired ? deva.personas() : []
  const providers = []

  providers.push({ key: 'claude', label: 'Claude', spawn: true, cwdRequired: true, available: true })

  providers.push({
    key: 'codex', label: 'Codex',
    spawn: !!codexBin, cwdRequired: true, available: !!codexBin || codexData,
    reason: codexBin ? '' : (codexData
      ? '检测到 Codex 会话记录（只读）。安装 codex CLI 后可发消息: npm i -g @openai/codex'
      : '未检测到 codex CLI（npm i -g @openai/codex）'),
  })

  providers.push({
    key: 'zcode', label: 'ZCode', spawn: zcodeData, cwdRequired: false, available: zcodeData,
    reason: zcodeData
      ? 'ZCode 会话：可查看历史、发送消息、从手机新建（需 ZCode 桌面端在线并开启手机远控）'
      : '未检测到 ZCode 桌面端',
  })

  providers.push({
    key: 'deva', label: 'Deva', spawn: devaPaired, cwdRequired: false, available: devaData || devaPaired,
    reason: devaReady
      ? 'Deva 会话：可查看历史、发送消息、从手机新建（需 Deva 桌面端在线）'
      : devaPaired
        ? 'Deva 已配对，等待桌面端上线（打开 Deva 后自动连接）'
        : devaData
          ? 'Deva 会话（只读）：发送消息需先配对，运行 codepocket deva-pair <配对链接>'
          : '未检测到 Deva 桌面端',
    // Roles the phone's new-session dialog offers (none → no picker) and the
    // one a session starts as when the phone names no role
    personas: devaPersonas,
    defaultPersona: deva.defaultPersona(devaPersonas),
  })

  providers.push({
    key: 'dsh', label: 'DSH', spawn: false, cwdRequired: false, available: dshData,
    reason: dshData
      ? 'DeepSeek Harness 接入插件开发中'
      : '未检测到 DeepSeek Harness（~/.dsh）',
  })

  return { providers }
}

module.exports = {
  findCodexBin,
  listProviders,
  CODEX_HOME,
  ZCODE_HOME,
}
