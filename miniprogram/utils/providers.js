/**
 * Provider registry — the ONLY place in the miniprogram aware of agent vendors.
 *
 * Vendor differences (protocol, approval semantics, tool names) are normalized
 * by the hub/connector into the existing message block model. The miniprogram
 * only reads `provider` + `capabilities` from session payloads and renders
 * through this registry. Never write `if (provider === 'codex')` in pages.
 *
 * Backward compatibility: sessions without provider/capabilities fields
 * (older hubs) resolve to claude with full capabilities — identical to
 * today's behavior.
 */

const PROVIDERS = {
  claude: { key: 'claude', label: 'Claude', badgeClass: 'badge-agent' },
  // persistent: the session lives in a store, not a terminal process — idle
  // only means no turn is running. Sending can open the existing session.
  // deletable: false: the connector has no delete to call for it, so 「删除」
  // on the phone only hides the session there (utils/hidden-sessions).
  codex:  { key: 'codex',  label: 'Codex',  badgeClass: 'badge-codex', persistent: true, deletable: false },
  zcode:  { key: 'zcode',  label: 'ZCode',  badgeClass: 'badge-zcode', persistent: true, deletable: false },
  deva:   { key: 'deva',   label: 'Deva',   badgeClass: 'badge-deva', persistent: true, deletable: false },
  dsh:    { key: 'dsh',    label: 'DSH',    badgeClass: 'badge-dsh' },
}

// Full-capability default: any missing field means "supported", so an older
// hub that sends nothing behaves exactly like today (claude-only, all on).
const DEFAULT_CAPS = {
  send: true, stop: true, resume: true, approve: true,
  question: true, attachments: true, permissionMode: true,
  queue: true, compact: true, share: true, spawn: true,
  // The one that is off until the session says on: how a message sent
  // while the agent answers is taken (SEND_MODES) is the agent's own to offer
  sendNow: false,
}

// How a message sent while the agent answers is taken — the choice the phone
// offers for a session with `sendNow`. ZCode's three, under its names: the
// message waits for the answer (queue), cuts it short and goes now (startNow),
// or steers the answer without stopping it (guide).
const SEND_MODES = [
  { key: 'queue', label: '排队', item: '加入队列（等当前回答结束）' },
  { key: 'startNow', label: '立即发送', item: '立即发送（会中断当前回答）' },
  { key: 'guide', label: '引导', item: '引导当前任务（不中断）' },
]

/**
 * Resolve the provider of a session object (list row or detail).
 * Accepts metadata.provider / provider / metadata.flavor; unknown → claude.
 */
function providerOf(session) {
  if (!session) return PROVIDERS.claude
  const meta = session.metadata || {}
  const key = meta.provider || session.provider || meta.flavor || String(session.id || '').split(':')[0]
  return PROVIDERS[key] || PROVIDERS.claude
}

/**
 * Read capabilities from a session; missing/invalid → all-capable default.
 * Only boolean values for known keys are merged (unknown keys ignored).
 */
function capsOf(session) {
  const caps = session && session.capabilities
  if (!caps || typeof caps !== 'object') return { ...DEFAULT_CAPS }
  const merged = { ...DEFAULT_CAPS }
  for (const k of Object.keys(DEFAULT_CAPS)) {
    if (typeof caps[k] === 'boolean') merged[k] = caps[k]
  }
  return merged
}

// Approval card titles by normalized request kind (hub maps vendor-native
// approval types onto these; anything unknown renders as the generic one).
const KIND_LABELS = {
  command: '命令确认',
  file: '文件修改确认',
  permission: '权限请求',
  question: '问题确认',
  plan: '计划审批',
}
function kindLabel(kind) {
  return KIND_LABELS[kind] || KIND_LABELS.permission
}

const FALLBACK_PROVIDERS = [
  { key: 'claude', label: 'Claude', spawn: true, cwdRequired: true, available: true, reason: '' },
]

/**
 * Normalize GET /api/providers response (older hubs 404 → callers use
 * FALLBACK_PROVIDERS). Output: [{key,label,spawn,cwdRequired,reason,personas,defaultPersona}],
 * claude always present (first if missing from response).
 */
function normalizeProviders(data) {
  const raw = (data && (Array.isArray(data) ? data : data.providers)) || []
  const out = []
  for (const item of raw) {
    const p = PROVIDERS[item && item.key]
    if (!p) continue
    // Roles a new session may start as (absent or empty → no role picker)
    const personas = Array.isArray(item.personas)
      ? item.personas
        .filter(r => r && typeof r.id === 'string' && r.id)
        .map(r => ({ id: r.id, name: typeof r.name === 'string' && r.name ? r.name : r.id }))
      : []
    out.push({
      key: p.key,
      label: p.label,
      spawn: item.spawn !== false,
      cwdRequired: item.cwdRequired !== false,
      available: item.available !== false,
      reason: typeof item.reason === 'string' ? item.reason : '',
      personas,
      defaultPersona: personas.some(r => r.id === item.defaultPersona)
        ? item.defaultPersona
        : (personas[0] ? personas[0].id : ''),
    })
  }
  if (!out.some(p => p.key === 'claude')) {
    out.unshift({ key: 'claude', label: 'Claude', spawn: true, cwdRequired: true, available: true, reason: '' })
  }
  return out
}

// Module-level cache so index (new-session picker) and settings (agent list)
// share one normalized list per app run instead of double-fetching.
let _cached = null
function setCachedProviders(list) { _cached = list }
function getCachedProviders() { return _cached }

module.exports = {
  PROVIDERS,
  DEFAULT_CAPS,
  SEND_MODES,
  providerOf,
  capsOf,
  KIND_LABELS,
  kindLabel,
  FALLBACK_PROVIDERS,
  normalizeProviders,
  setCachedProviders,
  getCachedProviders,
}
