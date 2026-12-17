// Standalone check for the two connector functions touched by the ask_user fix.
// Run: node scripts/check-ask-card.js   (from the repo root; no test framework in this repo)
const fs = require('fs')
const path = require('path')

const src = fs.readFileSync(path.join(__dirname, '..', 'connector/src/agents/devaLive.js'), 'utf8')
const grab = (name) => {
  // match `async function name(` too — the `async` would otherwise be cut off
  const start = src.search(new RegExp('(?:async\\s+)?function\\s+' + name + '\\('))
  if (start < 0) throw new Error('not found: ' + name)
  let depth = 0
  const open = src.indexOf('{', start)
  for (let j = open; j < src.length; j++) {
    if (src[j] === '{') depth++
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1)
  }
  throw new Error('unbalanced: ' + name)
}

// `respond` needs these from module scope; stub them enough to see the frame it builds.
const frames = []
const prompts = new Map()
const sandbox = {
  ensureConnected: async () => ({
    rid: 0,
    prompts,
    request: async (frame) => { frames.push(frame); return { t: 'result', ok: true, message: '' } },
  }),
  isOpen: (p) => !!p && p.view && p.view.state === 'open',
  reply: (f) => f,
}
const mod = new Function(...Object.keys(sandbox),
  grab('requestOf') + '\n' + grab('respond') + '\nreturn { requestOf, respond }')(...Object.values(sandbox))
const { requestOf, respond } = mod

let failed = 0
const eq = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failed++
  console.log((ok ? 'ok   ' : 'FAIL ') + label)
  if (!ok) console.log('     got : ' + JSON.stringify(got) + '\n     want: ' + JSON.stringify(want))
}

// ── requestOf ──
// The exact shape Deva sent: one pickable question + one option-less optional one.
const mixed = {
  kind: 'ask', key: 'k1', sessionId: 's1', state: 'open',
  questions: [
    { question: '退出微信并继续？', options: [{ label: '退出并继续（推荐）', description: '我来退' }, { label: '我自己退', description: '退好告诉你' }] },
    { question: '补充说明', options: [], required: false },
  ],
}
const r1 = requestOf('k1', { view: mixed })
eq('mixed: both questions kept', r1.questions.length, 2)
eq('mixed: pickable one has no freeText flag', r1.questions[0].freeText, undefined)
eq('mixed: option-less one flagged freeText', r1.questions[1].freeText, true)
eq('mixed: optional flag carried through', r1.questions[1].required, false)
eq('mixed: no desktop-only fallback text', r1.arguments, '')

const allPick = requestOf('k2', { view: { kind: 'ask', key: 'k2', sessionId: 's1', state: 'open', questions: [
  { question: 'A?', options: [{ label: 'a' }] }, { question: 'B?', options: [{ label: 'b' }] },
] } })
eq('all pickable: unchanged shape', allPick.questions.map(q => q.freeText), [undefined, undefined])

const empty = requestOf('k3', { view: { kind: 'ask', key: 'k3', sessionId: 's1', state: 'open', questions: [] } })
eq('empty: still an empty card with a hint', [empty.questions.length, empty.arguments], [0, '（这道题没有内容，请在电脑上作答）'])

// ── respond ──
prompts.set('k1', { view: mixed })
;(async () => {
  await respond('s1', 'k1', 'approve', { answers: { 0: '我自己退', 1: '稍等五分钟' } })
  const f = frames[frames.length - 1]
  eq('respond: pick goes to q0', f.form.q0, '我自己退')
  eq('respond: free text goes to q1_text', f.form.q1_text, '稍等五分钟')
  eq('respond: no stray q1 pick', f.form.q1, undefined)
  eq('respond: value is the ask kind + key', f.value, { k: 'ask', key: 'k1' })

  // Optional free-text left blank → nothing sent for it (Deva only enforces required ones)
  await respond('s1', 'k1', 'approve', { answers: { 0: '我自己退' } })
  const f2 = frames[frames.length - 1]
  eq('respond: blank optional omitted', ['q1_text' in f2.form, 'q1' in f2.form], [false, false])

  // Multi-select still goes out as an array (unchanged behaviour)
  await respond('s1', 'k1', 'approve', { answers: { 0: ['a', 'b'] } })
  eq('respond: array pick kept as array', frames[frames.length - 1].form.q0, ['a', 'b'])

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed')
  process.exit(failed ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
