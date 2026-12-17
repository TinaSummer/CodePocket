/**
 * Shared message parser — used by chat page and share preview page.
 *
 * Creates isolated parser instances so multiple sessions can be parsed
 * without shared mutable state (tool-call tracking maps).
 */

const { parseMarkdown } = require('./markdown')
const { kindLabel } = require('./providers')

// ── Utility functions (stateless) ──

function formatTime(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, '0')
  if (isNaN(d.getTime())) return ''
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function isObject(v) { return v && typeof v === 'object' && !Array.isArray(v) }

function generateId() { return `blk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }

function extractUserText(content) {
  if (typeof content === 'string') return content
  if (isObject(content) && content.type === 'text' && typeof content.text === 'string') return content.text
  if (Array.isArray(content)) {
    return content
      .filter(b => isObject(b) && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text).join('\n')
  }
  return ''
}

// Legacy: the persona feature was removed, but historical messages sent
// while it was active still carry the injected "[系统人设指令]..." prefix —
// keep stripping it so old conversations render clean.
function stripPersonaPrefix(text) {
  if (!text || typeof text !== 'string') return text
  return text.replace(/^\[系统人设指令\][\s\S]*?\n\n/, '')
}

function extractToolResultText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter(c => isObject(c) && typeof c.text === 'string')
      .map(c => c.text).join('\n')
  }
  if (isObject(content) && typeof content.text === 'string') return content.text
  return ''
}

function unwrapEnvelope(raw) {
  const c = raw.content
  if (!c || typeof c !== 'object') return null
  if (c.role && 'content' in c) return c
  if (isObject(c.message) && c.message.role) return c.message
  if (isObject(c.data) && isObject(c.data.message) && c.data.message.role) return c.data.message
  if (isObject(c.payload) && isObject(c.payload.message) && c.payload.message.role) return c.payload.message
  return null
}

function buildInputDisplay(name, input) {
  if (!isObject(input)) return ''
  switch (name) {
    case 'Edit': case 'MultiEdit': case 'Write': return input.file_path || ''
    case 'Bash': return input.command || input.cmd || ''
    case 'Grep': return input.pattern || input.query || ''
    case 'Glob': return input.pattern || ''
    case 'Read': return input.file_path || ''
    case 'List': return input.dir_path || input.path || ''
    // codex tool names (connector adapter normalizes inputs to {command} etc.)
    case 'exec': case 'shell': case 'local_shell': return input.command || input.cmd || ''
    case 'apply_patch': return (input.changes || []).map(c => c.path || '').filter(Boolean).join(', ')
    default: return input.file_path || input.path || input.query || input.command || ''
  }
}

function buildDiff(name, input) {
  if (!isObject(input)) return null
  if (name === 'Edit') {
    const lines = []
    ;(input.old_string || '').split('\n').forEach(l => lines.push({ type: 'old', text: l }))
    ;(input.new_string || '').split('\n').forEach(l => lines.push({ type: 'new', text: l }))
    return { filePath: input.file_path || '', lines }
  }
  if (name === 'MultiEdit') {
    const lines = []
    const edits = Array.isArray(input.edits) ? input.edits : []
    for (const edit of edits) {
      ;(edit.old_string || '').split('\n').forEach(l => lines.push({ type: 'old', text: l }))
      ;(edit.new_string || '').split('\n').forEach(l => lines.push({ type: 'new', text: l }))
    }
    return { filePath: input.file_path || '', lines }
  }
  if (name === 'Write') {
    const content = input.content || input.text || ''
    const lines = content.split('\n').map(l => ({ type: 'new', text: l }))
    return { filePath: input.file_path || '', lines }
  }
  // codex apply_patch: {changes: [{path, old_string, new_string}...]}
  if (name === 'apply_patch' && Array.isArray(input.changes)) {
    const lines = []
    for (const change of input.changes) {
      if (!isObject(change)) continue
      if (typeof change.old_string === 'string' && typeof change.new_string === 'string') {
        change.old_string.split('\n').forEach(l => lines.push({ type: 'old', text: l }))
        change.new_string.split('\n').forEach(l => lines.push({ type: 'new', text: l }))
      } else if (typeof change.new_string === 'string') {
        change.new_string.split('\n').forEach(l => lines.push({ type: 'new', text: l }))
      }
    }
    if (lines.length) return { filePath: input.changes.map(c => c.path || '').filter(Boolean).join(', '), lines }
  }
  return null
}

function buildParamSummary(name, input) {
  if (!isObject(input)) return ''
  switch (name) {
    case 'Read': case 'Edit': case 'MultiEdit': case 'Write': {
      const p = input.file_path || ''
      return p ? p.split('/').pop() : ''
    }
    case 'Bash': return input.command || input.cmd || ''
    case 'Grep': {
      const parts = []
      if (input.pattern) parts.push(`"${input.pattern}"`)
      if (input.path) parts.push(`in ${input.path.split('/').pop()}`)
      else if (input.glob) parts.push(`in ${input.glob}`)
      return parts.join(' ')
    }
    case 'Glob': return input.pattern || ''
    case 'List': {
      const d = input.dir_path || input.path || ''
      return d ? d.split('/').pop() : ''
    }
    default: return input.file_path || input.path || input.query || input.command || ''
  }
}

// Tools that name the file they wrote in an input field — Claude Code's and Deva's
const WRITES_FILE_PATH = ['Write', 'Edit', 'MultiEdit']
const WRITES_PATH = ['write_file', 'edit_file']
// Tools that report what they did in their output; the path is fished out there
const REPORTS_IN_OUTPUT = ['Bash', 'run_command', 'exec']
// Tools that open a file to look at it — a picture there is one the phone can show too
const READS_A_FILE = ['Read', 'read_file']
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|svg|heic|heif)$/i
// Deva's present_files hands over a whole delivery at once: each file gets a card
const MAX_PRESENTED = 12

function extractPreviewFilePath(toolName, input, resultDisplay) {
  if (WRITES_FILE_PATH.indexOf(toolName) >= 0) {
    return (input && input.file_path) || ''
  }
  if (WRITES_PATH.indexOf(toolName) >= 0) {
    return (input && input.path) || ''
  }
  if (READS_A_FILE.indexOf(toolName) >= 0) {
    // Only a picture: every chat is full of Read cards for code
    const file = (input && (input.file_path || input.path)) || ''
    return IMAGE_FILE.test(String(file)) ? file : ''
  }
  if (toolName === 'present_files') {
    // Deva handing files to the user: the first is what the tool card's own
    // 预览 opens (every one of them gets a card — see noteProducedFile)
    const paths = (input && Array.isArray(input.paths)) ? input.paths : []
    const first = paths.find(p => typeof p === 'string' && p)
    return first || ''
  }
  if (REPORTS_IN_OUTPUT.indexOf(toolName) >= 0) {
    const reported = commandReportedPath(resultDisplay)
    if (reported) return reported
    const extPattern = /\.(?:txt|md|html|css|js|ts|py|go|rs|json|yaml|yml|xml|svg|png|jpg|jpeg|gif|pdf|doc|xls|ppt|sh|sql)$/i
    // the path has to stand on its own: "out/report.md" must not yield
    // "/report.md", and a URL ("…/file?path=%2Fx.png") is not a path
    const pathMatch = (resultDisplay || '').match(/(?:^|[\s"'(])((?:\/|~\/)[^\s"'()?%&=]+\.\w{1,10})/g)
    if (pathMatch) {
      const found = pathMatch.map(p => p.trim()).find(p => extPattern.test(p))
      if (found) return found.replace(/^[\s"'(]+/, '')
    }
    return ''
  }
  return ''
}

// ── Attachments ──

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic', 'heif']

function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''))
  return m ? m[1].toLowerCase() : ''
}

/** 2048 → "2 KB", 1536 → "1.5 MB"; empty for an unknown size. */
function formatSize(bytes) {
  if (typeof bytes !== 'number' || !(bytes > 0)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/**
 * An attachment as the page renders it: an image stays an image, anything
 * else becomes a file chip (name, extension, size). `isImage` is decided
 * here because wxml cannot.
 *
 * `remote-image` is a picture that only exists on the computer (ZCode and
 * Deva history): a chip until utils/remote-images has fetched it, and an
 * image from then on (image-cache turns it over when it finds a local copy).
 */
function normalizeAttachments(list) {
  const out = []
  for (const att of Array.isArray(list) ? list : []) {
    if (!isObject(att)) continue
    const filename = att.filename || att.name || ''
    const mime = String(att.mimeType || att.mime || '').toLowerCase()
    const remoteImage = att.type === 'remote-image'
    // An explicit kind wins: a picture sent through the file picker is a file
    const isImage = remoteImage ? false
      : att.type ? att.type === 'image'
      : mime.startsWith('image/') || (!mime && IMAGE_EXTS.includes(extOf(filename)))
    const ext = extOf(filename)
    out.push({
      ...att,
      filename,
      isImage,
      remoteImage,
      ext: ext ? ext.toUpperCase() : 'FILE',
      sizeText: formatSize(att.size),
    })
  }
  return out
}

/**
 * The file a command says it wrote — "saved /x/y.png", "created /x/report.md".
 * The rest of the line is the path, so a name may contain spaces; when more
 * follows on the line ("created /a/b.py and 2 more"), only the first word counts.
 */
function commandReportedPath(resultDisplay) {
  const text = String(resultDisplay || '')
  const pattern = /(?:wrote to|created|saved|written to)[ \t]+(\S[^\n]*)/gi
  let match
  while ((match = pattern.exec(text))) {
    const rest = match[1].trim().replace(/[.,;:)+]+$/, '').trim()
    // only an absolute path (or one from ~) — a relative one cannot be opened
    if (!/^[~/]/.test(rest)) continue
    if (/^[~/]\S.*\.[A-Za-z0-9]{1,8}$/.test(rest)) return rest
    const first = /^([~/]\S+?\.[A-Za-z0-9]{1,8})(?:\s|$)/.exec(rest)
    if (first) return first[1]
  }
  return ''
}

/**
 * Mark, on a tool card that has its result, the file it may have produced —
 * what puts 预览 on the card and, for a picture or document, a file card
 * under the reply. Both shapes of stored result go through here (a result
 * inside the agent message, and Claude Code's standalone result message).
 */
function noteProducedFile(toolBlock) {
  if (toolBlock.isError) return
  const filePath = extractPreviewFilePath(toolBlock.name, toolBlock.input, toolBlock.resultDisplay)
  if (!filePath) return
  toolBlock.hasPreviewableFile = true
  toolBlock.previewFilePath = filePath
  // present_files: a delivery is every path it names, not only the first
  if (toolBlock.name === 'present_files') {
    const all = (toolBlock.input && Array.isArray(toolBlock.input.paths) ? toolBlock.input.paths : [])
      .filter(p => typeof p === 'string' && p).slice(0, MAX_PRESENTED)
    if (all.length > 1) toolBlock.previewFilePaths = all
  }
  // Where the name comes from decides whether the chat page cards it:
  //   handled — the tool read or wrote this very file (Write, Edit, Deva's
  //             write_file, a Read of a picture)
  //   command — the command said it wrote it ("saved /x/y.png"), or Deva's
  //             present_files hands it over
  //   mention — a path that merely appears in the output: a log line, a file
  //             that is gone. 预览 only, never a card.
  const name = toolBlock.name
  toolBlock.previewSource =
    WRITES_FILE_PATH.indexOf(name) >= 0 || WRITES_PATH.indexOf(name) >= 0 || READS_A_FILE.indexOf(name) >= 0 ? 'handled'
      : (name === 'present_files' || commandReportedPath(toolBlock.resultDisplay) === filePath) ? 'command'
      : 'mention'
}

// ── Parser factory ──

/**
 * Create an isolated message parser instance.
 * Each instance tracks its own tool-call state so multiple
 * sessions can be parsed independently.
 */
function createParser() {
  const _toolCallBlocks = new Map()
  const _submittedQuestions = new Set()

  function parseAgentBlocks(contentArray) {
    const blocks = []
    if (!Array.isArray(contentArray)) return blocks

    for (const block of contentArray) {
      if (!isObject(block)) continue

      // Text block
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        blocks.push({
          type: 'text',
          text: block.text,
          segments: parseMarkdown(block.text),
        })
      }

      // Thinking block
      else if (block.type === 'thinking') {
        const thinkingText = typeof block.text === 'string' ? block.text : (block.thinking || '')
        if (thinkingText.trim()) {
          blocks.push({
            type: 'thinking',
            text: thinkingText,
            summary: thinkingText.split('\n')[0].slice(0, 60),
            collapsed: true,
          })
        }
        continue
      }

      // Tool use block
      else if (block.type === 'tool_use') {
        const name = block.name || 'Tool'
        const toolId = block.id || generateId()

        if (name === 'AskUserQuestion' || name === 'ask_user_question') {
          if (_submittedQuestions.has(toolId)) continue
          const rawQuestions = (isObject(block.input) && Array.isArray(block.input.questions))
            ? block.input.questions : []
          const permBlock = {
            type: 'permission',
            requestId: null,
            toolId,
            tool: name,
            input: block.input,
            kind: 'question',
            kindLabel: kindLabel('question'),
            // mark option-less questions so the card renders an input, not a pick list
            questions: rawQuestions.map(q => (isObject(q) && Array.isArray(q.options) && q.options.length === 0)
              ? { ...q, freeText: true }
              : q),
            selectedAnswers: {},
          }
          blocks.push(permBlock)
          _toolCallBlocks.set(toolId, permBlock)
        } else {
          const toolBlock = {
            type: 'tool-call',
            toolId,
            name,
            input: block.input || {},
            inputDisplay: buildInputDisplay(name, block.input),
            paramSummary: buildParamSummary(name, block.input),
            state: 'running',
            result: null,
            resultDisplay: '',
            expanded: false,
            resultExpanded: false,
            diff: buildDiff(name, block.input),
            isError: false,
          }
          blocks.push(toolBlock)
          _toolCallBlocks.set(toolId, toolBlock)
        }
      }

      // Tool result block
      else if (block.type === 'tool_result') {
        const toolUseId = block.tool_use_id
        const toolBlock = _toolCallBlocks.get(toolUseId)
        if (toolBlock) {
          if (toolBlock.type === 'permission') {
            toolBlock.hidden = true
            continue
          }
          toolBlock.state = 'completed'
          toolBlock.result = block.content
          toolBlock.resultDisplay = extractToolResultText(block.content)
          toolBlock.isError = !!block.is_error
          noteProducedFile(toolBlock)

          if (isObject(block.content) && block.content.permissions) {
            if (block.content.result === 'approved') {
              toolBlock.state = 'approved'
            }
          }
        }
      }
    }

    return blocks
  }

  function parseOutputData(data) {
    if (!isObject(data)) return null

    if (data.type === 'assistant') {
      const msg = isObject(data.message) ? data.message : null
      if (!msg) return null
      const contentArray = Array.isArray(msg.content) ? msg.content : [msg.content]
      const blocks = parseAgentBlocks(contentArray)
      if (blocks.length === 0) return null
      return { role: 'agent', blocks }
    }

    if (data.type === 'user') {
      const msg = isObject(data.message) ? data.message : null
      if (!msg) return null
      const contentArray = Array.isArray(msg.content) ? msg.content : [msg.content]
      for (const block of contentArray) {
        if (isObject(block) && block.type === 'tool_result') {
          const toolUseId = block.tool_use_id
          const toolBlock = _toolCallBlocks.get(toolUseId)
          if (toolBlock) {
            toolBlock.state = 'completed'
            toolBlock.result = block.content
            toolBlock.resultDisplay = extractToolResultText(block.content)
            toolBlock.isError = !!block.is_error
            // Claude Code stores each result as a message of its own — this is
            // the path its cards take, so the file note belongs here as well
            noteProducedFile(toolBlock)
          }
        }
      }
      return null
    }

    if (data.type === 'summary' && typeof data.summary === 'string' && data.summary.trim()) {
      return {
        role: 'agent',
        blocks: [{ type: 'text', text: data.summary, segments: parseMarkdown(data.summary) }],
      }
    }

    return null
  }

  function parseMessage(m) {
    if (!m || !m.id) return null

    const unwrapped = unwrapEnvelope(m)
    if (!unwrapped) {
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
      return {
        id: m.id, role: 'agent', timeStr: formatTime(m.createdAt),
        blocks: [{ type: 'text', text, segments: parseMarkdown(text) }],
      }
    }

    const { role, content } = unwrapped

    // User message
    if (role === 'user') {
      const rawText = extractUserText(content)
      const text = stripPersonaPrefix(rawText)
      const att = (isObject(content) && content.attachments)
        || (isObject(m.content) && (m.content.attachments || m.content.meta?.attachments))
      const parsed = {
        id: m.id, role: 'user', timeStr: formatTime(m.createdAt), text,
        blocks: [{ type: 'text', text, segments: [] }],
        attachments: normalizeAttachments(att),
      }
      // Sent, but still waiting behind the answer that is running: the server
      // leaves invokedAt empty until it picks the message up (chat.js counts
      // these as「排队中」)
      if (m.invokedAt === null && m.status !== 'failed') {
        parsed.queued = true
        // What a command about this one waiting message names it by
        if (typeof m.queueItemId === 'string') parsed.queueItemId = m.queueItemId
      }
      return parsed
    }

    // Agent message
    if (role === 'agent') {
      if (!isObject(content) || typeof content.type !== 'string') {
        const text = typeof content === 'string' ? content : JSON.stringify(content)
        return {
          id: m.id, role: 'agent', timeStr: formatTime(m.createdAt),
          blocks: [{ type: 'text', text, segments: parseMarkdown(text) }],
        }
      }

      if (content.type === 'output') {
        const result = parseOutputData(content.data)
        if (result) {
          return { id: m.id, role: result.role, timeStr: formatTime(m.createdAt), blocks: result.blocks }
        }
        return null
      }

      // Process crash / fatal events must be VISIBLE — dropping them leaves the
      // last visible message as the user's, which the chat page's heuristic
      // reads as "still thinking" → spinner forever with no reply.
      if (content.type === 'event') {
        const evt = content.data || {}
        const msgText = typeof evt.message === 'string' ? evt.message : ''
        if (/Process exited|unexpectedly|fatal/i.test(msgText)) {
          return {
            id: m.id, role: 'agent', timeStr: formatTime(m.createdAt),
            isError: true,
            blocks: [{ type: 'text', text: `⚠️ ${msgText}`, segments: [] }],
          }
        }
        return null
      }

      const text = JSON.stringify(content)
      return {
        id: m.id, role: 'agent', timeStr: formatTime(m.createdAt),
        blocks: [{ type: 'text', text, segments: parseMarkdown(text) }],
      }
    }

    return null
  }

  function captureExpandState(messages) {
    const groupExpanded = {}
    const toolExpanded = {}
    if (!messages) return { groupExpanded, toolExpanded }
    let gi = 0
    for (const msg of messages) {
      if (!msg || !msg.blocks) continue
      for (const block of msg.blocks) {
        if (block.type === 'tool-group') {
          groupExpanded[gi++] = !!block.expanded
          if (block.tools) {
            for (const tool of block.tools) {
              if (tool.toolId) toolExpanded[tool.toolId] = !!tool.expanded
            }
          }
        } else if (block.type === 'tool-call' && block.toolId) {
          toolExpanded[block.toolId] = !!block.expanded
        }
      }
    }
    return { groupExpanded, toolExpanded }
  }

  function mergeToolCallMessages(messages, prevState) {
    if (!messages || messages.length === 0) return messages
    const { groupExpanded = {}, toolExpanded = {} } = prevState || {}
    const result = []
    let accumTools = null
    let accumMsg = null
    let groupIdx = 0

    for (const msg of messages) {
      const isToolOnly = msg.role === 'agent' && msg.blocks &&
        msg.blocks.length > 0 &&
        msg.blocks.every(b => b.type === 'tool-call')

      if (isToolOnly) {
        if (!accumTools) { accumTools = []; accumMsg = msg }
        accumTools.push(...msg.blocks)
      } else {
        if (accumTools) {
          if (accumTools.length === 1) {
            accumMsg.blocks = accumTools
          } else {
            accumMsg.blocks = [{
              type: 'tool-group', tools: accumTools,
              expanded: groupExpanded[groupIdx] !== undefined ? !!groupExpanded[groupIdx] : false,
            }]
            groupIdx++
          }
          result.push(accumMsg)
          accumTools = null; accumMsg = null
        }
        result.push(msg)
      }
    }

    if (accumTools) {
      if (accumTools.length === 1) {
        accumMsg.blocks = accumTools
      } else {
        accumMsg.blocks = [{
          type: 'tool-group', tools: accumTools,
          expanded: groupExpanded[groupIdx] !== undefined ? !!groupExpanded[groupIdx] : false,
        }]
      }
      result.push(accumMsg)
    }

    for (const msg of result) {
      if (!msg.blocks) continue
      for (const block of msg.blocks) {
        if (block.type === 'tool-group' && block.tools) {
          for (const tool of block.tools) {
            tool.expanded = tool.toolId && toolExpanded[tool.toolId] !== undefined
              ? toolExpanded[tool.toolId] : false
          }
        } else if (block.type === 'tool-call' && block.toolId && toolExpanded[block.toolId] !== undefined) {
          block.expanded = toolExpanded[block.toolId]
        }
      }
    }

    return result
  }

  // Drops tool-call tracking only. Submitted question ids survive: chat.js
  // marks a card as answered right before sending the answer, and the next
  // reload can land before the tool_result is stored — clearing them here
  // brought an already-answered AskUserQuestion card straight back.
  function reset() {
    _toolCallBlocks.clear()
  }

  function markQuestionSubmitted(toolId) {
    _submittedQuestions.add(toolId)
  }

  // The answer could not be sent: allow the card to be shown again
  function unmarkQuestionSubmitted(toolId) {
    _submittedQuestions.delete(toolId)
  }

  return { parseMessage, mergeToolCallMessages, captureExpandState, reset, markQuestionSubmitted, unmarkQuestionSubmitted }
}

module.exports = {
  createParser,
  // Standalone stateless utilities for reuse
  formatTime,
  isObject,
  generateId,
  unwrapEnvelope,
  extractUserText,
  stripPersonaPrefix,
  extractToolResultText,
  buildInputDisplay,
  buildDiff,
  buildParamSummary,
  extractPreviewFilePath,
  noteProducedFile,
  normalizeAttachments,
  formatSize,
  extOf,
}
