// The built-in examples (gallery.mjs) and the wiring of a saved Clerk
// conversation to its views (clerk_case.mjs). Neither module touches the DOM,
// so both are tested as they are, without a window.
const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const renderer_module = (name) =>
  import(pathToFileURL(path.join(__dirname, '../src/renderer', name)).href)
let gallery
let clerk
before(async () => {
  gallery = await renderer_module('gallery.mjs')
  clerk = await renderer_module('clerk_case.mjs')
})

// A model as Celldega's options API makes them: `set` announces a change
// unless the value is the same one.
const model = (values = {}) => {
  const listeners = new Map()
  return {
    get: (key) => values[key] ?? null,
    set: (key, value) => {
      if (Object.is(values[key], value)) return
      values[key] = value
      listeners.get(`change:${key}`)?.forEach((fn) => fn())
    },
    on: (name, fn) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn) },
    off: (name, fn) => listeners.get(name)?.delete(fn),
    listening: () => [...listeners.values()].reduce((count, fns) => count + fns.size, 0),
  }
}
const celldega = {
  link_models: (source, key, target, target_key) => {
    const listener = () => target.set(target_key, source.get(key))
    source.on(`change:${key}`, listener)
    return () => source.off(`change:${key}`, listener)
  },
}
const request = (id, changes = { genes: ['UMOD'] }) => ({ id, name: '', at: 1, changes })

// ------------------------------------------------------------------ gallery

test('every example streams from a fixed revision', () => {
  const urls = [
    gallery.tabula_landscape.zarr_url,
    gallery.tabula_landscape.gene_signature_url,
    gallery.tabula_clustergram.url,
    gallery.ATERA_KIDNEY,
    gallery.clerk_case.conversation_url,
    gallery.clerk_case.clustergram.url,
    gallery.clerk_case.clustergram.dataset.landscape_options.base_url,
    gallery.crc_group_landscape.landscape_options.base_url,
    ...gallery.crc_group_landscape.landscape_options.base_urls.map((section) => section.url),
  ]
  for (const url of urls) {
    assert.match(url, /^https:\/\/(raw\.githubusercontent\.com|huggingface\.co)\//, url)
    assert.match(url, /\/[0-9a-f]{40}(\/|$)/, `${url} names no commit`)
  }
})

test('fit_view frames an extent, a tenth of a zoom level outwards', () => {
  const extent = { center: [100, 50], width: 1000, height: 500 }
  assert.deepEqual(gallery.fit_view(extent, 500, 500), { ini_x: 100, ini_y: 50, ini_zoom: -1 })
  // log2(300 / 1000) = -1.74: rounded away from the extent, so none of it is cut off
  assert.deepEqual(gallery.fit_view(extent, 300, 500), { ini_x: 100, ini_y: 50, ini_zoom: -1.8 })
  // The tighter of the two directions decides
  assert.equal(gallery.fit_view(extent, 2000, 125).ini_zoom, -2)
  // Nothing to frame, or nowhere to frame it: Celldega fits the dataset itself
  assert.deepEqual(gallery.fit_view(undefined, 500, 500), {})
  assert.deepEqual(gallery.fit_view(extent, 0, 500), {})
})

test('the Clerk case has one example id for each layout, over the kidney scope', () => {
  assert.deepEqual(Object.values(gallery.CLERK_LAYOUTS).sort(), ['merged', 'panel', 'views'])
  const { clerk_case } = gallery
  assert.equal(clerk_case.scope_id, gallery.ATERA_KIDNEY)
  assert.equal(clerk_case.clustergram.scope_id, clerk_case.scope_id)
  assert.equal(clerk_case.clustergram.dataset.landscape_options.base_url, gallery.ATERA_KIDNEY)
})

test('the group Landscape lays its sections out in one row', () => {
  const { landscape_options: options, scope_id } = gallery.crc_group_landscape
  assert.equal(options.base_urls.length, 3)
  assert.deepEqual(options.grid, [1, 3])
  assert.equal(options.base_url, options.base_urls[0].url)
  assert.deepEqual(options.base_urls.map((section) => section.label), ['P1', 'P2', 'P5'])
  assert.equal(new Set(options.base_urls.map((section) => section.url)).size, 3)
  // Several datasets, so not any one dataset's scope
  assert.equal(options.base_urls.some((section) => section.url === scope_id), false)
})

// --------------------------------------------------------------- clerk case

test('a saved conversation is read, and anything else refused', async () => {
  const reply = (body, ok = true, status = 200) => async () => ({ ok, status, json: async () => body })
  const conversation = { messages: [{ role: 'user' }] }
  assert.equal(await clerk.fetch_conversation('u', reply(conversation)), conversation)
  await assert.rejects(clerk.fetch_conversation('u', reply({}, false, 404)), /HTTP 404/)
  await assert.rejects(clerk.fetch_conversation('u', reply({ error: 'gone' })), /Not a saved Clerk conversation/)
  await assert.rejects(clerk.fetch_conversation('u', reply(null)), /Not a saved Clerk conversation/)
})

test('the Clustergram is drawn at the size its views were saved at', () => {
  const saved = { messages: [{}, { snapshots: { clustergram: { viewport: { width: 500, height: 600 } } } }] }
  assert.deepEqual(clerk.saved_clustergram_size(saved, { width: 1, height: 2 }), { width: 400, height: 500 })
  // No saved view, or one too small to be a canvas: the case's own size
  const fallback = { width: 400, height: 500 }
  assert.deepEqual(clerk.saved_clustergram_size({ messages: [] }, fallback), fallback)
  assert.deepEqual(clerk.saved_clustergram_size(null, fallback), fallback)
  assert.deepEqual(clerk.saved_clustergram_size(
    { messages: [{ snapshots: { clustergram: { viewport: { width: 90, height: 600 } } } }] }, fallback), fallback)
  assert.notEqual(clerk.saved_clustergram_size(null, fallback), fallback)
})

test('the cell types Clerk recorded are read from either place a conversation keeps them', () => {
  const labels = { leiden: { 10: 'Thick ascending limb' } }
  assert.equal(clerk.saved_labels({ annotations: { manual_cat: labels } }), labels)
  assert.equal(clerk.saved_labels({ clustergram_categories: labels }), labels)
  assert.equal(clerk.saved_labels({ annotations: { manual_cat: labels }, clustergram_categories: {} }), labels)
  assert.equal(clerk.saved_labels({}), undefined)
  assert.equal(clerk.saved_labels(null), undefined)
})

test('a case spec carries the saved size and labels', () => {
  const labels = { leiden: { 10: 'Thick ascending limb' } }
  const spec = clerk.clustergram_spec(gallery.clerk_case, {
    clustergram_categories: labels,
    messages: [{ snapshots: { clustergram: { viewport: { width: 700, height: 800 } } } }],
  })
  assert.equal(spec.url, gallery.clerk_case.clustergram.url)
  assert.deepEqual([spec.width, spec.height], [600, 700])
  assert.equal(spec.manual_cat, labels)
  // Without the conversation the views still open, at the case's size
  const bare = clerk.clustergram_spec(gallery.clerk_case, null)
  assert.deepEqual([bare.width, bare.height], [400, 500])
  assert.equal(bare.manual_cat, undefined)
})

test('a panel and views in one window are linked model to model', () => {
  const panel = { model: model() }
  const views = { landscape: { model: model() }, clustergram: { model: model() } }
  const published = []
  const link = clerk.connect_clerk(celldega, panel, views, (message) => published.push(message))
  assert.deepEqual(link.remote, [])

  const asked = request('a')
  panel.model.set('landscape_request', asked)
  assert.equal(views.landscape.model.get('view_request'), asked)
  assert.equal(views.clustergram.model.get('view_request'), null)
  const answer = { id: 'a', shown: 'UMOD' }
  views.landscape.model.set('view_result', answer)
  assert.equal(panel.model.get('landscape_result'), answer)
  assert.equal(panel.model.get('clustergram_result'), null)
  // Nothing leaves the window, and nothing from outside is taken for an answer
  assert.deepEqual(published, [])
  assert.equal(link.deliver({ widget: 'landscape', result: { id: 'x' } }), false)
  assert.equal(panel.model.get('landscape_result'), answer)

  link.stop()
  panel.model.set('landscape_request', request('b'))
  assert.equal(views.landscape.model.get('view_request'), asked)
  assert.equal(panel.model.listening() + views.landscape.model.listening() + views.clustergram.model.listening(), 0)
})

test('a panel alone sends its requests out and takes the answers in', () => {
  const panel = { model: model() }
  const published = []
  const link = clerk.connect_clerk(celldega, panel, {}, (message) => published.push(message))
  assert.deepEqual(link.remote, ['clustergram', 'landscape'])

  const asked = request('a')
  panel.model.set('clustergram_request', asked)
  assert.deepEqual(published, [{ widget: 'clustergram', request: asked }])
  // A cleared request is not one
  panel.model.set('clustergram_request', null)
  panel.model.set('landscape_request', {})
  assert.equal(published.length, 1)

  const answer = { id: 'a', shown: '' }
  assert.equal(link.deliver({ widget: 'clustergram', result: answer }), true)
  assert.equal(panel.model.get('clustergram_result'), answer)
  for (const not_an_answer of [null, {}, { widget: 'clustergram' }, { widget: 'yearbook', result: answer }]) {
    assert.equal(link.deliver(not_an_answer), false)
  }

  link.stop()
  panel.model.set('landscape_request', request('b'))
  assert.equal(published.length, 1)
})

test('a view this window lacks is reached through the channel, the other directly', () => {
  const panel = { model: model() }
  const views = { clustergram: { model: model() }, landscape: null }
  const published = []
  const link = clerk.connect_clerk(celldega, panel, views, (message) => published.push(message))
  assert.deepEqual(link.remote, ['landscape'])
  panel.model.set('clustergram_request', request('c'))
  panel.model.set('landscape_request', request('l'))
  assert.equal(views.clustergram.model.get('view_request').id, 'c')
  assert.deepEqual(published.map((message) => [message.widget, message.request.id]), [['landscape', 'l']])
  // An answer for the view that is here does not come through the channel
  assert.equal(link.deliver({ widget: 'clustergram', result: { id: 'c' } }), false)
})

test('views stay quiet until a conversation elsewhere asks them', () => {
  const views = { landscape: { model: model() }, clustergram: { model: model() } }
  const published = []
  const served = clerk.serve_views(views, (message) => published.push(message))

  // Their own announcements, with no conversation anywhere, go nowhere
  views.landscape.model.set('view_result', { id: null, shown: 'UMOD' })
  assert.deepEqual(published, [])

  const asked = request('a')
  assert.equal(served.deliver({ widget: 'landscape', request: asked }), true)
  assert.equal(views.landscape.model.get('view_request'), asked)
  const answer = { id: 'a', shown: 'UMOD' }
  views.landscape.model.set('view_result', answer)
  assert.deepEqual(published, [{ widget: 'landscape', result: answer }])
  // Only the view that was asked answers
  views.clustergram.model.set('view_result', { id: null, shown: '' })
  assert.equal(published.length, 1)

  for (const not_a_request of [null, {}, { widget: 'landscape' }, { widget: 'landscape', request: {} },
    { widget: 'yearbook', request: asked }]) {
    assert.equal(served.deliver(not_a_request), false)
  }

  served.stop()
  views.landscape.model.set('view_result', { id: 'late', shown: '' })
  assert.equal(published.length, 1)
})

test('a conversation in one window drives the views of another', () => {
  // Two windows and the scope's two channels between them
  const panel = { model: model() }
  const views = { landscape: { model: model() }, clustergram: { model: model() } }
  let served
  const link = clerk.connect_clerk(celldega, panel, {}, (message) => served.deliver(message))
  served = clerk.serve_views(views, (message) => link.deliver(message))

  // The views answer as Celldega's do: when a request arrives
  for (const widget of clerk.VIEW_WIDGETS) {
    views[widget].model.on('change:view_request', () => {
      const asked = views[widget].model.get('view_request')
      views[widget].model.set('view_result', { id: asked.id, shown: widget })
    })
  }
  panel.model.set('clustergram_request', request('1'))
  panel.model.set('landscape_request', request('2'))
  assert.deepEqual(panel.model.get('clustergram_result'), { id: '1', shown: 'clustergram' })
  assert.deepEqual(panel.model.get('landscape_result'), { id: '2', shown: 'landscape' })
})
