// Clerk asked live, between Celldega's panel, the window's views and the host:
// with stand-ins for all three.

const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

let live
before(async () => {
  live = await import(pathToFileURL(path.join(__dirname, '../src/renderer/clerk_live.mjs')).href)
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

// A view with Celldega's view API, which answers a `view_request` as the real
// ones do (in `view_result`)
const make_view = (kind, values = {}) => {
  const listeners = new Map()
  const state = { ...values }
  const view = {
    asked: [],
    replay: { space: 'spatial', view: { zoom: 1 } },
    model: {
      get: (key) => state[key] ?? null,
      set: (key, value) => {
        state[key] = value
        if (key === 'view_request') {
          view.asked.push(['view_request', value])
          if (!view.silent) Promise.resolve().then(() => view.model.set('view_result', { id: value.id, shown: true }))
        }
        for (const fn of [...(listeners.get(`change:${key}`) ?? [])]) fn()
      },
      on: (name, fn) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn) },
      off: (name, fn) => listeners.get(name)?.delete(fn),
      save_changes: () => {},
    },
    snapshot: async (options) => { view.asked.push(['snapshot', options]); return { kind, image: { png: 'png' } } },
    apply_state: async (changes) => {
      view.asked.push(['apply_state', changes])
      if (view.refuse) throw new Error(view.refuse)
      return Object.keys(changes).map((key) => `${key} changed`)
    },
    get_replay_state: () => view.replay,
    get_state: () => ({
      viewport: { genes: [{ name: 'EPCAM' }, { name: 'PTPRC' }] },
      available: { clusters: { names: ['1', '2'] } },
    }),
  }
  return view
}

const setup = async ({ views, host = {} } = {}) => {
  const calls = { asks: [], resumes: [], replies: [], resets: 0, saves: [], rendered: [], finalized: 0, changes: [] }
  const shown = views || {
    landscape: make_view('landscape'),
    clustergram: make_view('clustergram', { row_names: ['CD3E', 'MS4A1'], col_names: ['1', '2', '3'] }),
  }
  const api = {
    ask: async (payload) => { calls.asks.push(payload); return host.ask || { ok: true } },
    resume: async (payload) => { calls.resumes.push(payload); return host.resume || { ok: true } },
    reply: async (payload) => { calls.replies.push(payload); return { ok: true } },
    reset: async () => { calls.resets += 1; return { ok: true } },
    save_conversation: async (file) => { calls.saves.push(file); return host.save || { ok: true, path: '/tmp/c.json' } },
  }
  const celldega = {
    // The panel pings for a kernel as it is built, as Celldega's does
    render_clerk: async ({ model, el }) => {
      const panel = { model, el, pongs: 0 }
      model.on('msg:custom', (message) => { if (message?.event === 'pong') panel.pongs += 1 })
      model.send({ event: 'ping' })
      calls.rendered.push(panel)
      return { finalize: () => { calls.finalized += 1 } }
    },
  }
  const clerk = await live.create_live_clerk({
    celldega, el: {}, api, get_views: () => shown, height: 600, celldega_version: '0.30.0',
    on_change: (what, detail) => calls.changes.push([what, detail]),
  })
  const request = (fields) => clerk.model.set('request', { id: `r${Math.random()}`, ...fields })
  return { clerk, calls, views: shown, request, api }
}

test('the model is one the panel can ask through', async () => {
  const sent = []
  const model = live.make_live_model({ messages: [] }, (content) => sent.push(content))
  assert.equal(model.get('nothing'), null)
  let changes = 0
  const listener = () => { changes += 1 }
  model.on('change:messages', listener)
  const messages = model.get('messages')
  model.set('messages', messages)
  assert.equal(changes, 0)  // the same value is no change
  model.set('messages', [...messages, { role: 'user' }])
  assert.equal(changes, 1)
  model.off('change:messages', listener)
  model.set('messages', [])
  assert.equal(changes, 1)
  model.send({ event: 'ping' })
  assert.deepEqual(sent, [{ event: 'ping' }])
  const heard = []
  model.on('msg:custom', (message) => heard.push(message))
  model.receive({ event: 'pong' })
  assert.deepEqual(heard, [{ event: 'pong' }])
})

test('the panel finds a kernel: its ping is answered', async () => {
  const { calls } = await setup()
  await tick()
  assert.equal(calls.rendered[0].pongs, 1)
})

test('evidence links become requests for the views, the Clustergram first', () => {
  const { evidence_requests } = live
  assert.deepEqual(evidence_requests({ show_genes: ['CD3E'], focus: 'CD3E' }), [
    ['clustergram', { changes: { selection: { highlighted_genes: ['CD3E'] }, focus_gene: 'CD3E' } }],
    ['landscape', { changes: { genes: ['CD3E'] } }],
  ])
  assert.deepEqual(evidence_requests({ show_genes: ['CD3E', 'MS4A1'] })[0][1],
    { changes: { selection: { highlighted_genes: ['CD3E', 'MS4A1'] } } })
  assert.deepEqual(evidence_requests({ show_genes: [] })[0][1],
    { changes: { selection: { highlighted_genes: [] }, focus_gene: '' } })
  assert.deepEqual(evidence_requests({ show_clusters: ['4'] }), [['landscape', { changes: { clusters: ['4'] } }]])
  // A cited view changes only what a view may set
  assert.deepEqual(evidence_requests({ apply_view: {
    caption: 'x', landscape: { genes: ['CD3E'], selected_cells: ['c1'] }, clustergram: { mode: 'heatmap', categories: {} },
  } }), [['clustergram', { changes: { mode: 'heatmap' } }], ['landscape', { changes: { genes: ['CD3E'] } }]])
  assert.deepEqual(evidence_requests({ show_snapshot: { landscape: { kind: 'landscape' } } }),
    [['landscape', { snapshot: { kind: 'landscape' } }]])
  assert.deepEqual(evidence_requests({}), [])
})

test('a question goes to the host with the conversation, the views and their names', async () => {
  const { clerk, calls, request } = await setup()
  clerk.model.set('messages', [
    { role: 'user', content: 'Earlier?', image: 'thumb', snapshots: { landscape: {} }, evidence: ['Landscape view'] },
    { role: 'assistant', content: 'Earlier answer.', genes: ['CD3E'] },
  ])
  clerk.model.set('model', 'haiku')
  clerk.model.set('effort', 'low')
  request({ question: '  What is cluster 2?  ', gene_list: ['MS4A1'], enrichr_terms: [] })
  await tick()

  const [asked] = calls.asks
  assert.equal(asked.question, 'What is cluster 2?')
  assert.deepEqual(asked.views, ['clustergram', 'landscape'])
  // The previews stay in the panel; the host gets what was said
  assert.deepEqual(asked.history, [
    { role: 'user', content: 'Earlier?', evidence: ['Landscape view'] },
    { role: 'assistant', content: 'Earlier answer.', genes: ['CD3E'] },
  ])
  assert.deepEqual(asked.names, { rows: ['CD3E', 'MS4A1'], columns: ['1', '2', '3'],
    genes: ['EPCAM', 'PTPRC'], clusters: ['1', '2'] })
  assert.deepEqual([asked.model, asked.effort, asked.gene_list], ['haiku', 'low', ['MS4A1']])
  assert.equal(clerk.model.get('pending'), true)
  assert.equal(clerk.is_pending(), true)
  assert.deepEqual(clerk.model.get('messages').at(-1), { role: 'user', content: 'What is cluster 2?' })
  assert.deepEqual(clerk.model.get('cluster_names'), ['1', '2', '3'])

  // While it is answered, another question is not sent
  request({ question: 'And cluster 3?' })
  await tick()
  assert.equal(calls.asks.length, 1)

  const turn = asked.id
  clerk.deliver({ type: 'question', turn, fields: { evidence: ['Landscape view'], image: 'thumb' } })
  clerk.deliver({ type: 'message', turn, message: { role: 'assistant', content: 'B cells.' } })
  clerk.deliver({ type: 'labels', cluster_labels: { 2: 'B cells (Clerk, tentative)' } })
  clerk.deliver({ type: 'done', turn, paused: false, failed: false })
  const messages = clerk.model.get('messages')
  assert.deepEqual(messages.at(-2), { role: 'user', content: 'What is cluster 2?', evidence: ['Landscape view'], image: 'thumb' })
  assert.deepEqual(messages.at(-1), { role: 'assistant', content: 'B cells.' })
  assert.deepEqual(clerk.model.get('cluster_labels'), { 2: 'B cells (Clerk, tentative)' })
  assert.equal(clerk.model.get('pending'), false)
  assert.deepEqual(calls.changes.map(([what, detail]) => [what, detail?.pending]),
    [['pending', true], ['pending', false]])

  // The next question continues the same conversation
  request({ question: 'And cluster 3?' })
  await tick()
  assert.equal(calls.asks[1].conversation, asked.conversation)
  assert.equal(calls.asks[1].history.length, 4)
})

test('a question the host does not take is answered with why', async () => {
  const { clerk, request } = await setup({ host: { ask: { ok: false, error: 'Clerk is not running' } } })
  request({ question: 'Anything?' })
  await tick()
  assert.equal(clerk.model.get('pending'), false)
  assert.deepEqual(clerk.model.get('messages').at(-1),
    { role: 'error', content: 'Clerk could not be asked: Clerk is not running' })
  assert.equal(clerk.is_pending(), false)
})

test('what the host asks of a view is done on the view, and answered', async () => {
  const { clerk, calls, views } = await setup()
  clerk.deliver({ type: 'request', session: 3, id: 1, widget: 'landscape', method: 'snapshot',
    args: { state: { available: true } } })
  clerk.deliver({ type: 'request', session: 3, id: 2, widget: 'clustergram', method: 'apply_state',
    args: { changes: { mode: 'heatmap' } } })
  views.landscape.refuse = 'genes not in this dataset: NOPE'
  clerk.deliver({ type: 'request', session: 3, id: 3, widget: 'landscape', method: 'apply_state',
    args: { changes: { genes: ['NOPE'] } } })
  // Only what Clerk may ask for, and only of a view that is open
  clerk.deliver({ type: 'request', session: 3, id: 4, widget: 'landscape', method: 'finalize', args: {} })
  clerk.deliver({ type: 'request', session: 3, id: 5, widget: 'yearbook', method: 'snapshot', args: {} })
  await tick()
  assert.deepEqual(views.landscape.asked[0], ['snapshot', { state: { available: true } }])
  // (a refusal is answered at once, so the answers are not in the order asked)
  assert.deepEqual(calls.replies.sort((a, b) => a.id - b.id), [
    { session: 3, id: 1, result: { kind: 'landscape', image: { png: 'png' } } },
    { session: 3, id: 2, result: ['mode changed'] },
    { session: 3, id: 3, error: 'genes not in this dataset: NOPE' },
    { session: 3, id: 4, error: 'finalize on landscape is not something Clerk may ask for' },
    { session: 3, id: 5, error: 'snapshot on yearbook is not something Clerk may ask for' },
  ])

  const alone = await setup({ views: { landscape: make_view('landscape'), clustergram: null } })
  alone.clerk.deliver({ type: 'request', session: 1, id: 9, widget: 'clustergram', method: 'snapshot', args: {} })
  await tick()
  assert.deepEqual(alone.calls.replies, [{ session: 1, id: 9, error: 'The Clustergram is not open' }])
})

test('what is left of a stopped or ended question is dropped', async () => {
  const { clerk, calls, request } = await setup()
  request({ question: 'First?' })
  await tick()
  const turn = calls.asks[0].id
  clerk.deliver({ type: 'stopped', turn })
  assert.equal(clerk.model.get('pending'), false)
  assert.deepEqual(clerk.model.get('messages').at(-1), { role: 'note', content: 'Stopped.' })
  const count = clerk.model.get('messages').length
  clerk.deliver({ type: 'message', turn, message: { role: 'assistant', content: 'Too late.' } })
  clerk.deliver({ type: 'done', turn })
  assert.equal(clerk.model.get('messages').length, count)

  request({ question: 'Second?' })
  await tick()
  clerk.deliver({ type: 'exit', turn: calls.asks[1].id, error: 'It crashed' })
  assert.equal(clerk.model.get('pending'), false)
  assert.match(clerk.model.get('messages').at(-1).content, /Clerk stopped unexpectedly \(It crashed\)/)
})

test('a question that failed for want of a login says so to the app', async () => {
  const { clerk, calls, request } = await setup()
  request({ question: 'Anything?' })
  await tick()
  clerk.deliver({ type: 'done', turn: calls.asks[0].id, failed: true, login: true })
  assert.deepEqual(calls.changes.at(-1), ['login', undefined])
})

test('a paused question is continued', async () => {
  const { clerk, calls, request } = await setup()
  request({ continue: true })
  await tick()
  assert.equal(calls.resumes.length, 1)
  assert.equal(clerk.model.get('pending'), true)
  clerk.deliver({ type: 'done', turn: calls.resumes[0].id })
  assert.equal(clerk.model.get('pending'), false)
})

test('evidence links change the views, and Return puts them back', async () => {
  const { clerk, views, request } = await setup()
  views.landscape.replay = { space: 'umap', genes: ['EPCAM'] }
  request({ show_genes: ['CD3E'], focus: 'CD3E' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const sent = (view) => view.asked.filter(([what]) => what === 'view_request').map(([, value]) => value)
  assert.deepEqual(sent(views.clustergram)[0].changes,
    { selection: { highlighted_genes: ['CD3E'] }, focus_gene: 'CD3E' })
  assert.deepEqual(sent(views.landscape)[0].changes, { genes: ['CD3E'] })
  assert.ok(sent(views.landscape)[0].id && sent(views.landscape)[0].at)
  assert.equal(clerk.model.get('can_restore'), true)

  // A second link keeps the view from before the first
  views.landscape.replay = { space: 'umap', genes: ['CD3E'] }
  request({ show_clusters: ['2'] })
  request({ show_snapshot: { landscape: { kind: 'landscape', state: {} } } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(sent(views.landscape)[1].changes, { clusters: ['2'] })
  assert.deepEqual(sent(views.landscape)[2].snapshot, { kind: 'landscape', state: {} })

  request({ restore_view: true })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(views.landscape.asked.at(-1), ['apply_state', { space: 'umap', genes: ['EPCAM'] }])
  assert.equal(clerk.model.get('can_restore'), false)
})

test('the conversation is saved as a file Celldega reads, and opened from one', async () => {
  const { clerk, calls, request } = await setup()
  clerk.model.set('messages', [{ role: 'user', content: 'Q?' }, { role: 'assistant', content: 'A.' }])
  request({ save_conversation: true })
  await tick()
  const [file] = calls.saves
  assert.equal(file.celldega_clerk_conversation, 1)
  assert.equal(file.celldega, '0.30.0')
  assert.deepEqual(file.messages, [{ role: 'user', content: 'Q?' }, { role: 'assistant', content: 'A.' }])
  assert.deepEqual(file.cluster_names, ['1', '2', '3'])
  assert.match(file.saved, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
  assert.deepEqual(clerk.model.get('messages').at(-1),
    { role: 'note', content: 'Saved the conversation to /tmp/c.json.' })

  // Opening one replaces the conversation, and the model starts afresh
  clerk.model.send({ event: 'load_conversation', name: 'kidney.json', text: JSON.stringify({
    celldega_clerk_conversation: 1, messages: [{ role: 'user', content: 'Saved Q?' }],
    cluster_labels: { 4: 'T cells' }, context_info: 'Kidney',
  }) })
  assert.deepEqual(clerk.model.get('messages'), [
    { role: 'user', content: 'Saved Q?' },
    { role: 'note', content: 'Opened the conversation saved in kidney.json.' },
  ])
  assert.deepEqual(clerk.model.get('cluster_labels'), { 4: 'T cells' })
  assert.equal(clerk.model.get('context_info'), 'Kidney')
  assert.equal(calls.resets, 1)

  for (const [text, why] of [
    ['not json', 'it is not a JSON file'],
    ['{"questions": []}', 'it is not a saved Clerk conversation'],
    ['{"celldega_clerk_conversation": 2, "messages": []}', 'its version (2) is not one this app reads'],
  ]) {
    clerk.model.send({ event: 'load_conversation', name: 'bad.json', text })
    assert.deepEqual(clerk.model.get('messages').at(-1),
      { role: 'error', content: `Couldn't open bad.json: ${why}.` })
  }
})

test('a new conversation clears this one and the model session behind it', async () => {
  const { clerk, calls, request } = await setup()
  request({ question: 'First?' })
  await tick()
  const first = calls.asks[0]
  assert.equal(clerk.clear(), false)  // not while it is answered
  clerk.deliver({ type: 'done', turn: first.id })
  assert.equal(clerk.clear(), true)
  assert.deepEqual(clerk.model.get('messages'), [])
  assert.equal(clerk.has_messages(), false)
  assert.equal(calls.resets, 1)
  request({ question: 'Second?' })
  await tick()
  assert.notEqual(calls.asks[1].conversation, first.conversation)
  assert.deepEqual(calls.asks[1].history, [])
})

test('what the app cannot do yet is said, not done', async () => {
  const { clerk, request } = await setup()
  request({ export: true, report_title: 'Kidney' })
  assert.match(clerk.model.get('messages').at(-1).content, /Reports are not available in the app yet/)
  clerk.model.send({ event: 'label_clustergram', id: 'x' })
  assert.match(clerk.model.get('messages').at(-1).content, /Labelling the Clustergram.*not available/)
  clerk.model.send({ event: 'draft_notebook', id: 'x' })
  assert.match(clerk.model.get('messages').at(-1).content, /notebooks are not available/)
})

test('the panel is drawn again at another height, with the same conversation', async () => {
  const { clerk, calls } = await setup()
  clerk.model.set('messages', [{ role: 'user', content: 'Q?' }])
  await clerk.resize(600)
  assert.equal(calls.rendered.length, 1)  // the same height: nothing to do
  await clerk.resize(480)
  assert.equal(calls.rendered.length, 2)
  assert.equal(calls.finalized, 1)
  assert.equal(calls.rendered[1].model, clerk.model)
  assert.equal(clerk.model.get('height'), 480)
  clerk.finalize()
  assert.equal(calls.finalized, 2)
  // Nothing more is done once it is closed
  clerk.deliver({ type: 'request', session: 1, id: 1, widget: 'landscape', method: 'snapshot', args: {} })
  await tick()
  assert.deepEqual(calls.replies, [])
})
