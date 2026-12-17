const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { JSDOM } = require('jsdom')

// app.js is evaluated as a script with its imports stripped (see setup), so
// what it imports is handed to it as globals: the modules that need no
// browser are the real ones, and the guided demo (which loads Celldega) is a
// stand-in.
const renderer_module = (name) =>
  import(pathToFileURL(path.join(__dirname, '../src/renderer', name)).href)
let gallery
let clerk_module
let clerk_live_module
before(async () => {
  gallery = await renderer_module('gallery.mjs')
  clerk_module = await renderer_module('clerk_case.mjs')
  clerk_live_module = await renderer_module('clerk_live.mjs')
})

// What a view answers Clerk with: Celldega's view API
const view_api = (kind, calls) => ({
  snapshot: async (options) => ({ kind, options, image: { png: 'png' } }),
  get_state: () => ({ viewport: { genes: [{ name: 'EPCAM' }] }, available: { clusters: { names: ['1', '2'] } } }),
  get_replay_state: () => ({ kind, view: { zoom: 2 }, genes: ['EPCAM'] }),
  apply_state: async (changes) => { calls.applied.push([kind, changes]); return [] },
})

const model = (values = {}) => {
  const listeners = new Map()
  return {
    get: (key) => values[key] ?? null,
    set: (key, value) => { values[key] = value; listeners.get(`change:${key}`)?.forEach((fn) => fn()) },
    on: (name, fn) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn) },
    off: (name, fn) => listeners.get(name)?.delete(fn),
  }
}

const setup = (t, { crlf = false } = {}) => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8')
  const dom = new JSDOM(html, { url: 'http://localhost/?dev=1', runScripts: 'outside-only' })
  t.after(() => dom.window.close())
  const w = dom.window
  const calls = { published: [], windows: [], galleries: [], window_states: [], finalizes: 0, demo: [],
    landscapes: [], clustergrams: [], clerks: [], applied: [], clerk: [], panels: [], opened: [] }
  // The window's Clerk host, as main answers for it
  const host = (name, answer = () => ({ ok: true })) => async (payload) => {
    calls.clerk.push([name, payload])
    return answer(payload)
  }
  const api = {
    get_saved_clustergrams: async () => [],
    open_clustergram_window: async (spec) => { calls.windows.push(spec); return { ok: true } },
    open_gallery_window: async (options) => { calls.galleries.push(options); return { ok: true } },
    on_job_event() {}, on_menu_action() {}, on_python_setup_progress() {},
    get_versions: async () => ({ celldega_js: '0.30.0', app: '0.0.0' }),
    open_external: async (url) => { calls.opened.push(url) },
    clerk: {
      start: host('start', () => calls.clerk_status || { type: 'status', state: 'starting', claude: null }),
      close: host('close'), stop: host('stop'), refresh: host('refresh'), reset: host('reset'),
      ask: host('ask'), resume: host('resume'), reply: host('reply'),
      save_conversation: host('save_conversation'),
      on_event: (fn) => { calls.clerk_event = fn },
    },
    obs_app: { set_window: async (_id, patch) => { calls.window_states.push(patch) },
      set_channel: async (...args) => calls.published.push(args),
      snapshot: async () => ({ windows: calls.other_windows || {} }),
      on_change: (fn) => { calls.change = fn } },
  }
  w.celldega_app = api
  w.celldega = {
    landscape: async (_el, opts) => {
      calls.landscapes.push(opts)
      return { model: model(), finalize: () => calls.finalizes++, ...view_api('landscape', calls) }
    },
    clustergram: async (_el, opts) => {
      calls.clustergrams.push(opts)
      return { model: model({ rank_dim: opts.rank_dim, viz_mode: opts.viz_mode, row_names: ['CD3E'], col_names: ['1', '2'] }),
        finalize: () => calls.finalizes++, ...view_api('clustergram', calls) }
    },
    // Celldega's Clerk panel, as Clerk asked live draws it
    render_clerk: async ({ model: panel_model }) => {
      calls.panels.push(panel_model)
      return { finalize: () => calls.finalizes++ }
    },
    clerk: async (_el, opts) => {
      calls.clerks.push(opts)
      return { model: model(), finalize: () => calls.finalizes++ }
    },
    link_models: (source, key, target, targetKey) => {
      const listener = () => target.set(targetKey, source.get(key))
      source.on(`change:${key}`, listener)
      return () => source.off(`change:${key}`, listener)
    },
  }
  Object.assign(w, gallery, clerk_module, clerk_live_module)
  w.fetch_conversation = async () => calls.conversation
  w.create_guided_demo = () => ({
    play: () => calls.demo.push('play'), dispose: () => calls.demo.push('dispose'),
  })
  w.tabula_landscape = { zarr_url: 'https://example.org/atlas.zarr' }
  w.tabula_clustergram = {}
  w.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 700, height: 800, bottom: 800 })
  let source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8')
  if (crlf) source = source.replace(/\r?\n/g, '\r\n')
  const js = source.replace(/\r\n/g, '\n')
    .replace(/^import .*\n/gm, '').replace(/\ninit\(\)\s*$/, '')
  w.eval(`${js}\nwindow.test_app = {state, render_clustergram, open_linked_clustergram, show_start, apply_selection, wire_events, scope_id_for, generate_clustergram, publish_selection, open_gallery_demo, open_gallery_separate, open_clerk_case, load_dataset, open_live_clerk, close_live_clerk};`)
  const app = w.test_app
  app.wire_events()
  return { app, w, api, calls }
}

const spec = () => ({ label: 'Test atlas', url: 'https://example.org/matrix.zarr',
  scope_id: 'https://example.org/atlas.zarr', category: 'cell_type', rank_dim: 3,
  dataset: { detail: 'https://example.org/atlas.zarr', label: 'Test atlas',
    landscape_options: { zarr_url: 'https://example.org/atlas.zarr' } } })

test('renderer harness accepts Windows line endings', async (t) => {
  const { app, w } = setup(t, { crlf: true })
  await app.render_clustergram({ url: 'https://example.org/matrix.zarr' })
  assert.equal(w.document.getElementById('cgm_status').hidden, true)
})

test('same-window Clustergram links via models and publishes to other windows', async (t) => {
  const { app, w, calls } = setup(t)
  await app.open_linked_clustergram(spec())
  assert.equal(w.document.getElementById('linked_view').hidden, false)
  for (const id of ['viewer', 'cgm_view']) {
    assert.equal(w.document.getElementById(id).parentElement.id, 'linked_panels')
    assert.equal(w.document.getElementById(id).hidden, false)
  }
  const click = { type: 'row_label', value: { name: 'CD3D', entity: 'gene', attr: 'name' } }
  app.state.clustergram_view.model.set('click_info', click)
  assert.equal(app.state.landscape.model.get('update_trigger'), click)
  assert.equal(calls.published.length, 1)
  assert.equal(calls.published[0][0], spec().scope_id)
  assert.equal(calls.published[0][2].values[0], 'CD3D')
  app.show_start()
  assert.equal(calls.finalizes, 2)
  assert.equal(w.document.getElementById('viewer').parentElement.className, 'app')
})

test('separate-window selections respect scope and suppress programmatic echoes', async (t) => {
  const { app, calls } = setup(t)
  let updates = 0
  app.state.scope_id = 'dataset-a'
  app.state.landscape = {
    update_matrix_gene: async () => {
      updates++
      // The legacy controller reports programmatic selections as well.
      app.publish_selection('gene', ['CD3D'], 'landscape')
      await Promise.resolve()
    },
  }
  calls.change({ type: 'channel', scope_id: 'dataset-b', channel: 'selection',
    origin_window_id: 'window_2', value: { entity: 'gene', values: ['CD3D'] } })
  assert.equal(updates, 0)
  calls.change({ type: 'channel', scope_id: 'dataset-a', channel: 'selection',
    origin_window_id: 'window_2', value: { entity: 'gene', values: ['CD3D'] } })
  assert.equal(updates, 1)
  assert.equal(calls.published.length, 0)
})

test('a saved Matrix renders without AnnData or Python', async (t) => {
  const { app, w } = setup(t)
  await app.render_clustergram({ url: 'http://localhost/data/matrix', key: 'abcdef0123456789' })
  assert.equal(w.document.getElementById('cgm_view').hidden, false)
  assert.equal(w.document.getElementById('btn_cgm_save_table').hidden, true)
  assert.equal(w.document.getElementById('btn_cgm_export').hidden, false)
})

test('generation keeps the separate-window choice', async (t) => {
  const { app, w, api, calls } = setup(t)
  app.state.anndata = { path: '/data/a.h5ad' }
  app.state.source = { kind: 'remote', label: 'Test', base_url: 'https://example.org/dataset' }
  app.state.scope_id = 'https://example.org/dataset'
  w.document.getElementById('cgm_category').innerHTML = '<option value="cell_type">cell_type</option>'
  w.document.getElementById('cgm_layout').value = 'separate'
  api.generate_clustergram = async (options) => {
    assert.equal(options.dataset.detail, app.state.source.base_url)
    return { ok: true, spec: spec() }
  }
  await app.generate_clustergram()
  assert.equal(calls.windows.length, 1)
  assert.equal(app.state.landscape, null)
})


test('closing a loading Matrix prevents it from resurrecting the viewer', async (t) => {
  const { app, w, calls } = setup(t)
  let complete
  w.celldega.clustergram = () => new Promise(resolve => { complete = resolve })
  const loading = app.render_clustergram({ url: 'https://example.org/slow.zarr' })
  app.show_start()
  complete({ model: model(), finalize: () => calls.finalizes++ })
  await loading
  assert.equal(app.state.clustergram_view, null)
  assert.equal(w.document.getElementById('start_screen').hidden, false)
  assert.equal(calls.finalizes, 1)
})

test('a missing Landscape does not prevent opening its saved Clustergram', async (t) => {
  const { app, w, api } = setup(t)
  api.reopen_local_path = async () => ({ ok: false, error: 'Folder was moved' })
  const saved = spec()
  saved.dataset = { kind: 'local', detail: '/moved/dataset' }
  await app.open_linked_clustergram(saved)
  assert.equal(w.document.getElementById('cgm_view').hidden, false)
  assert.equal(w.document.getElementById('cgm_message').hidden, false)
  assert.equal(app.state.clustergram_view !== null, true)
})

// ------------------------------------------------- examples added with 0.30

// A saved Clerk conversation: its Clustergram views were saved on a 500 x 600 canvas.
const conversation = () => ({
  clustergram_categories: { leiden: { 10: 'Thick ascending limb' } },
  messages: [{ role: 'user', snapshots: { clustergram: { viewport: { width: 500, height: 600 } } } }],
})
const asked = (id) => ({ id, name: '', at: 1, changes: { genes: ['UMOD'] } })
// Objects made inside the JSDOM window are of its realm: compared by content
const plain = (value) => JSON.parse(JSON.stringify(value))
const shown = (w, ...ids) => ids.map((id) => !w.document.getElementById(id).hidden)
const from_other_window = (scope_id, channel, value) =>
  ({ type: 'channel', scope_id, channel, value, origin_window_id: 'window_2' })

test('a Clerk case opens with its conversation beside both of its views', async (t) => {
  const { app, w, calls } = setup(t)
  calls.conversation = conversation()
  // JSDOM lays nothing out: give the Landscape's pane a width to be fitted to
  Object.defineProperty(w.document.getElementById('landscape'), 'clientWidth', { value: 800 })
  await app.open_gallery_demo('clerk_atera_kidney')

  const panels = w.document.getElementById('linked_panels')
  for (const id of ['viewer', 'cgm_view', 'clerk_view']) {
    assert.equal(w.document.getElementById(id).parentElement, panels)
    assert.equal(w.document.getElementById(id).hidden, false)
  }
  assert.equal(panels.classList.contains('with-clerk'), true)
  assert.equal(app.state.clerk_layout, 'merged')
  assert.equal(app.state.scope_id, gallery.clerk_case.scope_id)
  // Drawn at the size the conversation's views were saved at, with its labels
  const drawn = calls.clustergrams.at(-1)
  assert.deepEqual([drawn.width, drawn.height], [400, 500])
  assert.deepEqual(drawn.manual_cat, calls.conversation.clustergram_categories)
  // The Landscape opens on the whole section
  assert.equal(calls.landscapes.at(-1).base_url, gallery.ATERA_KIDNEY)
  const fit = gallery.fit_view(gallery.clerk_case.clustergram.dataset.fit, 800, calls.landscapes.at(-1).height)
  assert.equal(calls.landscapes.at(-1).ini_zoom, fit.ini_zoom)
  assert.equal(calls.landscapes.at(-1).ini_x, 28965)
  // Read-only: the panel is handed the saved conversation and nothing to ask with
  assert.equal(calls.clerks.length, 1)
  assert.equal(calls.clerks[0].conversation, calls.conversation)

  // A link of the conversation changes the Landscape, whose answer comes back
  const request = asked('1')
  app.state.clerk.model.set('landscape_request', request)
  assert.equal(app.state.landscape.model.get('view_request'), request)
  app.state.landscape.model.set('view_result', { id: '1', shown: 'UMOD' })
  assert.deepEqual(app.state.clerk.model.get('landscape_result'), { id: '1', shown: 'UMOD' })
  // ...within the window: nothing of it is broadcast
  assert.deepEqual(app.state.clerk_link.remote, [])
  assert.equal(calls.published.some((args) => args[1] === 'view_request' || args[1] === 'view_result'), false)
  // Reloaded, the window opens the case again
  assert.equal(calls.window_states.filter((patch) => 'gallery' in patch).at(-1).gallery, 'clerk_atera_kidney')

  app.show_start()
  assert.equal(app.state.clerk, null)
  assert.equal(app.state.clerk_layout, null)
  assert.equal(panels.classList.contains('with-clerk'), false)
  assert.equal(w.document.getElementById('clerk_view').parentElement.className, 'app')
  assert.equal(calls.window_states.at(-1).gallery, null)
})

test('a Clerk case still opens its views when the conversation cannot be read', async (t) => {
  const { app, w } = setup(t)
  w.fetch_conversation = async () => { throw new Error('Server returned HTTP 503 for the conversation') }
  await app.open_gallery_demo('clerk_atera_kidney')
  assert.deepEqual(shown(w, 'viewer', 'cgm_view', 'clerk_view', 'clerk_status'), [true, true, true, true])
  assert.equal(app.state.clerk, null)
  assert.match(w.document.getElementById('clerk_status_sub').textContent, /HTTP 503/)
  assert.equal(app.state.clustergram_view !== null, true)
})

test('a conversation in a window of its own reaches the views through its scope', async (t) => {
  const { app, w, calls } = setup(t)
  calls.conversation = conversation()
  await app.open_clerk_case('panel')
  const scope = gallery.clerk_case.scope_id
  assert.deepEqual(shown(w, 'clerk_view', 'linked_view', 'viewer', 'cgm_view'), [true, false, false, false])
  assert.equal(calls.landscapes.length + calls.clustergrams.length, 0)
  assert.deepEqual(app.state.clerk_link.remote, ['clustergram', 'landscape'])
  assert.equal(calls.window_states.at(-1).gallery, 'clerk_atera_kidney_panel')
  // No window holds the views yet, and it says so
  assert.equal(w.document.getElementById('clerk_message').hidden, false)

  const request = asked('1')
  app.state.clerk.model.set('landscape_request', request)
  assert.deepEqual(calls.published.at(-1).slice(0, 3), [scope, 'view_request', { widget: 'landscape', request }])

  // Answers of another dataset's views, and this window's own echo, are not for it
  const answer = { widget: 'landscape', result: { id: '1', shown: 'UMOD' } }
  calls.change(from_other_window('another-dataset', 'view_result', answer))
  calls.change({ ...from_other_window(scope, 'view_result', answer), origin_window_id: 'window_1' })
  assert.equal(app.state.clerk.model.get('landscape_result'), null)
  calls.change(from_other_window(scope, 'view_result', answer))
  assert.equal(app.state.clerk.model.get('landscape_result'), answer.result)

  // Once a window with the views is open, the message goes
  calls.other_windows = { window_2: { scope_id: scope, gallery: 'clerk_atera_kidney_views' } }
  calls.change({ type: 'window', window_id: 'window_2' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(w.document.getElementById('clerk_message').hidden, true)
})

test('views answer a conversation that is in another window', async (t) => {
  const { app, w, calls } = setup(t)
  calls.conversation = conversation()
  await app.open_clerk_case('views')
  const scope = gallery.clerk_case.scope_id
  assert.deepEqual(shown(w, 'viewer', 'cgm_view', 'clerk_view', 'btn_cgm_clerk'), [true, true, false, true])
  assert.equal(app.state.clerk, null)
  assert.equal(calls.clerks.length, 0)
  assert.equal(w.document.getElementById('linked_panels').classList.contains('with-clerk'), false)
  assert.equal(calls.window_states.filter((patch) => 'gallery' in patch).at(-1).gallery, 'clerk_atera_kidney_views')

  // Before any conversation asks, the views announce nothing to other windows
  app.state.clustergram_view.model.set('view_result', { id: null, shown: '' })
  assert.equal(calls.published.some((args) => args[1] === 'view_result'), false)

  const request = asked('1')
  calls.change(from_other_window(scope, 'view_request', { widget: 'clustergram', request }))
  assert.equal(app.state.clustergram_view.model.get('view_request'), request)
  const result = { id: '1', shown: '' }
  app.state.clustergram_view.model.set('view_result', result)
  assert.deepEqual(calls.published.at(-1).slice(0, 3), [scope, 'view_result', { widget: 'clustergram', result }])

  // "Clerk in this window" brings the conversation in beside them
  w.document.getElementById('btn_cgm_clerk').click()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(app.state.clerk_layout, 'merged')
  assert.equal(app.state.clerk !== null, true)
  assert.deepEqual(shown(w, 'viewer', 'cgm_view', 'clerk_view'), [true, true, true])
})

test('separating a Clerk case keeps its views and opens the conversation alone', async (t) => {
  const { app, w, calls } = setup(t)
  calls.conversation = conversation()
  await app.open_gallery_demo('clerk_atera_kidney')
  app.state.clustergram_view.model.set('rank_dim', 5)
  w.document.getElementById('btn_clerk_separate').click()
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(plain(calls.galleries), [{ gallery: 'clerk_atera_kidney_panel', width: 560, height: 940 }])
  assert.equal(app.state.clerk_layout, 'views')
  assert.equal(app.state.clerk, null)
  assert.deepEqual(shown(w, 'viewer', 'cgm_view', 'clerk_view'), [true, true, false])
  // What was set on the Clustergram is kept when it is drawn again
  assert.equal(calls.clustergrams.at(-1).rank_dim, 5)

  // From the start screen, the card's second link does the same in one step
  app.show_start()
  await app.open_gallery_separate('clerk_atera_kidney')
  assert.equal(calls.galleries.at(-1).gallery, 'clerk_atera_kidney_panel')
  assert.equal(app.state.clerk_layout, 'views')
})

test('the group Landscape example hands all of its sections to Celldega', async (t) => {
  const { app, w, calls } = setup(t)
  const opening = app.open_gallery_demo('crc_group_landscape')
  // Declared before anything has loaded, after the start screen's reset
  assert.deepEqual(calls.window_states.filter((patch) => 'gallery' in patch).map((patch) => patch.gallery),
    [null, 'crc_group_landscape'])
  await opening

  const options = calls.landscapes.at(-1)
  assert.equal(options.base_urls.length, 3)
  assert.deepEqual(options.grid, [1, 3])
  assert.equal(options.base_url, options.base_urls[0].url)
  // No camera of the app's: Celldega frames the whole grid
  assert.equal('ini_zoom' in options, false)
  assert.equal(app.state.scope_id, 'celldega-app:example:crc_group_landscape')
  assert.equal(w.document.querySelector('#viewer .toolbar-title strong').textContent, 'Colon Cancer cohort')
  assert.deepEqual(shown(w, 'viewer', 'btn_attach_anndata', 'btn_clustergram'), [true, false, false])
  // Pills say what it is, each with its text as a tooltip (a narrow toolbar drops pills whole)
  const pills = [...w.document.getElementById('viewer_pills').children]
  assert.deepEqual(pills.map((pill) => pill.textContent), ['Group Landscape', '3 datasets', 'Streamed from GitHub'])
  assert.equal(pills.every((pill) => pill.title === pill.textContent), true)

  await app.open_gallery_separate('crc_group_landscape')
  assert.deepEqual(plain(calls.galleries.at(-1)), { gallery: 'crc_group_landscape' })
})

test('the guided demo plays on the start screen and closes on leaving it', async (t) => {
  const { app, w, calls } = setup(t)
  w.document.getElementById('btn_demo_play').click()
  assert.deepEqual(calls.demo, ['play'])
  // Going back to the start screen is not leaving it
  app.show_start()
  assert.deepEqual(calls.demo, ['play'])
  await app.open_gallery_demo('crc_group_landscape')
  assert.deepEqual(calls.demo, ['play', 'dispose'])
})

// ------------------------------------------------------------ live Clerk

const atlas = () => ({ kind: 'demo', label: 'Test atlas', detail: 'Single-cell atlas',
  base_url: 'https://example.org/atlas.zarr', landscape_options: { zarr_url: 'https://example.org/atlas.zarr' } })
const ready = () => ({ type: 'status', session: 1, state: 'ready', error: null, busy: false,
  claude: { available: true, logged_in: true } })
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)) }
const clerk_calls = (calls, name) => calls.clerk.filter(([called]) => called === name).map(([, payload]) => plain(payload ?? null))
const status_text = (w) => (w.document.getElementById('clerk_status').hidden
  ? null : w.document.getElementById('clerk_status_text').textContent)

test('Ask Clerk opens beside a Landscape, which keeps what it showed', async (t) => {
  const { app, w, calls } = setup(t)
  calls.clerk_status = ready()
  await app.load_dataset(atlas())
  w.document.getElementById('btn_clerk').click()
  await settle()

  const panels = w.document.getElementById('linked_panels')
  assert.deepEqual(shown(w, 'linked_view', 'viewer', 'clerk_view', 'cgm_view'), [true, true, true, false])
  assert.equal(panels.classList.contains('one-with-clerk'), true)
  assert.equal(w.document.getElementById('btn_clerk').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(shown(w, 'btn_clerk_close', 'btn_clerk_back', 'btn_clerk_stop', 'btn_clerk_new'),
    [true, false, false, false])
  // It says where a question goes before one is asked
  const notice = () => w.document.getElementById('clerk_message_text').textContent
  assert.match(notice(), /your own Claude login, with a screenshot of the Landscape and a summary of what it shows/)
  // The host was started, and the Landscape drawn again in its narrower pane as it was
  assert.equal(clerk_calls(calls, 'start').length, 1)
  assert.equal(calls.landscapes.length, 2)
  assert.deepEqual(plain(calls.applied), [['landscape', { kind: 'landscape', view: { zoom: 2 }, genes: ['EPCAM'] }]])
  assert.equal(calls.panels.length, 1)
  assert.equal(status_text(w), null)
  // The panel links the Landscape's clusters
  assert.deepEqual(plain(calls.panels[0].get('cluster_names')), ['1', '2'])

  // A question goes to the host with what the views are and hold
  calls.panels[0].set('request', { id: 'q1', question: 'What is here?' })
  await settle()
  const [asked_of_host] = clerk_calls(calls, 'ask')
  assert.equal(asked_of_host.question, 'What is here?')
  assert.deepEqual(asked_of_host.views, ['landscape'])
  assert.deepEqual(asked_of_host.names.genes, ['EPCAM'])
  assert.deepEqual(shown(w, 'btn_clerk_stop', 'btn_clerk_new'), [true, false])

  // The host asks for the view, and is answered from it
  calls.clerk_event({ type: 'request', session: 1, id: 'r1', turn: asked_of_host.id, widget: 'landscape',
    method: 'snapshot', args: { state: { available: true } } })
  await settle()
  assert.deepEqual(clerk_calls(calls, 'reply'), [{ session: 1, id: 'r1',
    result: { kind: 'landscape', options: { state: { available: true } }, image: { png: 'png' } } }])

  // Its answer is shown, and the question ends
  calls.clerk_event({ type: 'message', turn: asked_of_host.id, message: { role: 'assistant', content: 'Epithelium.' } })
  calls.clerk_event({ type: 'done', turn: asked_of_host.id })
  assert.deepEqual(plain(calls.panels[0].get('messages')).map((message) => message.role), ['user', 'assistant'])
  assert.deepEqual(shown(w, 'btn_clerk_stop', 'btn_clerk_new'), [false, true])

  // Closing the pane ends the host and gives the Landscape its width back
  w.document.getElementById('btn_clerk_close').click()
  await settle()
  assert.equal(app.state.clerk_live, null)
  assert.deepEqual(shown(w, 'viewer', 'clerk_view', 'linked_view'), [true, false, false])
  assert.equal(panels.classList.contains('one-with-clerk'), false)
  assert.equal(w.document.getElementById('viewer').parentElement.className, 'app')
  assert.equal(w.document.getElementById('btn_clerk').getAttribute('aria-pressed'), 'false')
  assert.equal(calls.landscapes.length, 3)
  assert.equal(clerk_calls(calls, 'close').length >= 1, true)
})

test('Ask Clerk sits beside linked views and beside a Clustergram alone', async (t) => {
  const { app, w, calls } = setup(t)
  calls.clerk_status = ready()
  await app.open_linked_clustergram(spec())
  await app.open_live_clerk()
  const panels = w.document.getElementById('linked_panels')
  assert.deepEqual(shown(w, 'linked_view', 'viewer', 'cgm_view', 'clerk_view'), [true, true, true, true])
  assert.equal(panels.classList.contains('live-clerk'), true)
  const notice = () => w.document.getElementById('clerk_message_text').textContent
  assert.match(notice(), /a screenshot of the Landscape and a summary of what both views show/)
  // Both views are Clerk's to read, and the Clustergram's columns are what it links
  calls.panels[0].set('request', { id: 'q1', question: 'Which clusters are T cells?' })
  await settle()
  const [asked_of_host] = clerk_calls(calls, 'ask')
  assert.deepEqual(asked_of_host.views, ['clustergram', 'landscape'])
  assert.deepEqual(asked_of_host.names.rows, ['CD3E'])
  assert.deepEqual(plain(calls.panels[0].get('cluster_names')), ['1', '2'])
  // The Clustergram's camera belonged to the canvas it was on
  assert.deepEqual(plain(calls.applied.find(([kind]) => kind === 'clustergram')),
    ['clustergram', { kind: 'clustergram', genes: ['EPCAM'] }])

  // A Clustergram on its own has its own button
  app.show_start()
  await settle()
  assert.equal(app.state.clerk_live, null)
  await app.render_clustergram({ url: 'https://example.org/matrix.zarr' })
  assert.equal(w.document.getElementById('btn_cgm_ask_clerk').hidden, false)
  w.document.getElementById('btn_cgm_ask_clerk').click()
  await settle()
  assert.deepEqual(shown(w, 'linked_view', 'viewer', 'cgm_view', 'clerk_view'), [true, false, true, true])
  assert.equal(panels.classList.contains('one-with-clerk'), true)
  // A Clustergram is not sent as a picture, and the pane does not say it is
  assert.match(notice(), /with a summary of what the Clustergram shows/)
  assert.doesNotMatch(notice(), /screenshot/)
})

test('the Clerk pane says what stands between the scientist and a question', async (t) => {
  const { app, w, calls } = setup(t)
  await app.load_dataset(atlas())
  // The host is still loading Celldega
  await app.open_live_clerk()
  assert.equal(status_text(w), 'Starting Clerk…')

  // A question asked meanwhile waits for it
  calls.panels[0].set('request', { id: 'q1', question: 'What is here?' })
  await settle()
  assert.equal(clerk_calls(calls, 'ask').length, 0)

  const actions = () => shown(w, 'btn_clerk_runtime', 'btn_clerk_install', 'btn_clerk_retry')
  calls.clerk_event({ ...ready(), claude: { available: false, logged_in: false } })
  assert.equal(status_text(w), 'Claude Code was not found')
  assert.deepEqual(actions(), [false, true, true])
  await settle()
  assert.equal(clerk_calls(calls, 'ask').length, 1)

  calls.clerk_event({ ...ready(), claude: { available: true, logged_in: false } })
  assert.equal(status_text(w), 'Sign in to Claude')
  assert.match(w.document.getElementById('clerk_status_sub').textContent, /claude auth login/)
  assert.deepEqual(actions(), [false, false, true])
  // Signed in since: the running host can find that out
  w.document.getElementById('btn_clerk_retry').click()
  await settle()
  assert.equal(clerk_calls(calls, 'refresh').length, 1)
  calls.clerk_event(ready())
  assert.equal(status_text(w), null)

  // No runtime, or a host that ended: started afresh on "Check again"
  calls.clerk_event({ type: 'status', session: 1, state: 'no_runtime', claude: null, error: 'none' })
  assert.equal(status_text(w), 'Clerk needs the analysis runtime')
  assert.deepEqual(actions(), [true, false, true])
  calls.clerk_status = ready()
  w.document.getElementById('btn_clerk_retry').click()
  await settle()
  assert.equal(clerk_calls(calls, 'start').length, 2)
  assert.equal(status_text(w), null)

  calls.clerk_event({ type: 'exit', session: 1, turn: null, error: 'exit code 1' })
  assert.equal(status_text(w), 'Clerk could not start')
  assert.match(w.document.getElementById('clerk_status_sub').textContent, /exit code 1/)
  // Most often the runtime's doing, so its setup is offered here too
  assert.deepEqual(actions(), [true, false, true])
})

test('a question asked after a Stop waits for the host that replaces it', async (t) => {
  const { app, w, calls } = setup(t)
  calls.clerk_status = ready()
  await app.load_dataset(atlas())
  await app.open_live_clerk()
  calls.panels[0].set('request', { id: 'q1', question: 'What is here?' })
  await settle()
  const [first] = clerk_calls(calls, 'ask')

  w.document.getElementById('btn_clerk_stop').click()
  assert.equal(clerk_calls(calls, 'stop').length, 1)
  // As main does: the question is stopped, and another host starts
  calls.clerk_event({ type: 'stopped', session: 1, turn: first.id })
  calls.clerk_event({ type: 'status', session: 2, state: 'starting', claude: null })
  assert.equal(plain(calls.panels[0].get('messages')).at(-1).content, 'Stopped.')
  // The conversation stays in view while it does
  assert.equal(status_text(w), null)

  calls.panels[0].set('request', { id: 'q2', question: 'And here?' })
  await settle()
  assert.equal(clerk_calls(calls, 'ask').length, 1)
  calls.clerk_event({ ...ready(), session: 2 })
  await settle()
  assert.equal(clerk_calls(calls, 'ask').length, 2)
  // The model is told what was said before the Stop
  assert.deepEqual(clerk_calls(calls, 'ask')[1].history.map((message) => message.role), ['user', 'note'])
})

test('a conversation ends when the window shows other data', async (t) => {
  const { app, w, calls } = setup(t)
  calls.clerk_status = ready()
  await app.load_dataset(atlas())
  await app.open_live_clerk()
  const closes = () => clerk_calls(calls, 'close').length
  const before = closes()

  // A Clustergram of the same dataset joins the conversation
  await app.open_linked_clustergram(spec())
  assert.equal(app.state.clerk_live !== null, true)
  assert.equal(closes(), before)
  assert.equal(w.document.getElementById('linked_panels').classList.contains('live-clerk'), true)
  assert.deepEqual(shown(w, 'viewer', 'cgm_view', 'clerk_view'), [true, true, true])

  // Another dataset does not
  await app.load_dataset({ ...atlas(), label: 'Another atlas', base_url: 'https://example.org/other.zarr',
    landscape_options: { zarr_url: 'https://example.org/other.zarr' } })
  assert.equal(app.state.clerk_live, null)
  assert.equal(closes(), before + 1)
  assert.deepEqual(shown(w, 'viewer', 'clerk_view'), [true, false])

  // A host whose pane has gone is still answered, so its question can end
  calls.clerk_event({ type: 'request', session: 1, id: 'r9', turn: 1, widget: 'landscape', method: 'snapshot' })
  await settle()
  assert.deepEqual(clerk_calls(calls, 'reply').at(-1), { session: 1, id: 'r9', error: 'Clerk was closed' })
})

test('a saved Clerk conversation has no Ask Clerk of its own', async (t) => {
  const { app, w, calls } = setup(t)
  calls.conversation = conversation()
  calls.clerk_status = ready()
  await app.open_gallery_demo('clerk_atera_kidney')
  assert.deepEqual(shown(w, 'btn_clerk', 'btn_cgm_ask_clerk'), [false, false])
  await app.open_live_clerk()
  assert.equal(app.state.clerk_live, null)
  assert.equal(clerk_calls(calls, 'start').length, 0)

  // Opening the case ends a live conversation
  app.show_start()
  await app.load_dataset(atlas())
  await app.open_live_clerk()
  assert.equal(app.state.clerk_live !== null, true)
  await app.open_gallery_demo('clerk_atera_kidney')
  assert.equal(app.state.clerk_live, null)
  assert.equal(app.state.clerk_layout, 'merged')
  assert.deepEqual(shown(w, 'btn_clerk_back', 'btn_clerk_close'), [true, false])
})
