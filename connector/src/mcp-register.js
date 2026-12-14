/**
 * Claude Code registration for the phone MCP server (the `phone_*` tools).
 *
 * Claude Code reads MCP servers from ~/.claude.json (user and local scope) and
 * from .mcp.json — NOT from `mcpServers` in ~/.claude/settings.json, where
 * older versions of this CLI wrote it, so the phone tools never reached any
 * session. ~/.claude.json is rewritten by Claude Code itself, so it is edited
 * through `claude mcp add` rather than by hand.
 *
 * CODEPOCKET_NO_MCP=1 keeps the tools out of Claude Code: nothing is
 * registered, and a registration this CLI made earlier is taken back out.
 * Without it every `codepocket` start makes sure the registration exists —
 * for every Claude Code session of this user, not only the ones started
 * through CodePocket.
 */
const { execFile } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const MCP_SERVER_NAME = 'codepocket-phone'

function isDisabled(env = process.env) {
  return env.CODEPOCKET_NO_MCP === '1'
}

function claudeJsonPath() {
  return path.join(os.homedir(), '.claude.json')
}

/** URL registered at user scope for our server; undefined when it is not registered. */
function registeredUrl() {
  try {
    return JSON.parse(fs.readFileSync(claudeJsonPath(), 'utf-8')).mcpServers?.[MCP_SERVER_NAME]?.url
  } catch { return undefined }
}

// Only an entry pointing at a loopback SSE server is ours (the port changes
// when 3007 is taken); anything else under this name was put there by hand.
const OWN_URL = /^http:\/\/127\.0\.0\.1:\d+\/sse$/

function runClaude(args) {
  return new Promise((resolve) => execFile('claude', args,
    // npm's Windows shim is a .cmd, which only spawns through a shell
    { timeout: 30000, shell: process.platform === 'win32' },
    (err, stdout, stderr) => resolve({ err, out: String(stdout || '') + String(stderr || '') })))
}

/**
 * Make Claude Code know the phone MCP server on `port`. Re-run on every
 * start: the registration follows the port. Resolves with lines for the log.
 */
async function register(port) {
  const url = `http://127.0.0.1:${port}/sse`
  if (registeredUrl() === url) return []
  if (registeredUrl() !== undefined) await runClaude(['mcp', 'remove', '-s', 'user', MCP_SERVER_NAME])
  const r = await runClaude(['mcp', 'add', '-s', 'user', '-t', 'sse', MCP_SERVER_NAME, url])
  if (registeredUrl() !== url) {
    return [
      `could not register the phone MCP server with Claude Code: ${(r.err && r.err.message) || r.out}`.trim(),
      `add it by hand: claude mcp add -s user -t sse ${MCP_SERVER_NAME} ${url}`,
    ]
  }
  return [`phone MCP server registered with Claude Code: ${url}`]
}

/** Take our registration back out (CODEPOCKET_NO_MCP=1). Resolves with lines for the log. */
async function unregister() {
  const url = registeredUrl()
  if (!url) return []
  if (!OWN_URL.test(url)) return []   // not ours: leave it alone
  const r = await runClaude(['mcp', 'remove', '-s', 'user', MCP_SERVER_NAME])
  if (registeredUrl() !== undefined) {
    return [
      `could not remove the phone MCP server from Claude Code: ${(r.err && r.err.message) || r.out}`.trim(),
      `remove it by hand: claude mcp remove ${MCP_SERVER_NAME} -s user`,
    ]
  }
  return [`phone MCP server removed from Claude Code (CODEPOCKET_NO_MCP=1)`]
}

/**
 * Drop the `mcpServers` entry older versions of this CLI wrote to
 * ~/.claude/settings.json. Claude Code ignores it there, and it only causes
 * confusion ("it's configured, why doesn't it work?"). Resolves with a log
 * line when something was removed.
 */
function forgetSettingsMcpEntry() {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json')
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))
    if (!settings.mcpServers || !settings.mcpServers[MCP_SERVER_NAME]) return []
    delete settings.mcpServers[MCP_SERVER_NAME]
    if (!Object.keys(settings.mcpServers).length) delete settings.mcpServers
    // Write beside the file and swap it in, so a crash can't leave it half-written
    const tmp = settingsPath + '.codepocket-tmp'
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), { mode: fs.statSync(settingsPath).mode })
    fs.renameSync(tmp, settingsPath)
    return [`removed the unused codepocket-phone entry from ${settingsPath}`]
  } catch { return [] }
}

/**
 * Bring Claude Code's config in line with this start: the server registered
 * on `port`, or — under CODEPOCKET_NO_MCP=1 — not registered at all.
 * Resolves with lines for the log.
 */
async function syncRegistration(port) {
  const lines = isDisabled() ? await unregister() : await register(port)
  return lines.concat(forgetSettingsMcpEntry())
}

module.exports = { MCP_SERVER_NAME, isDisabled, registeredUrl, register, unregister, forgetSettingsMcpEntry, syncRegistration }
