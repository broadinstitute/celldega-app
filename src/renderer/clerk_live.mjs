// Live Clerk: asking Clerk, Celldega's AI tool, about what a window shows.
//
// The panel is Celldega's own (`celldega.render_clerk`), the one its notebook
// widget draws. There it talks to Python through a widget model; here the model
// is this module's, and what the notebook's Python does is split in two:
//
//   - Clerk's workflow and its model calls run in the app's Clerk host
//     (python/clerk_host.py, reached through main: see src/clerk_sessions.js).
//     A question goes there; its messages come back as events.
//   - The views are in this window. When the host needs one -- a screenshot and
//     state to send the model, a change the model asked for -- it asks, and
//     the request is carried out here, on the view's own API. Evidence links in
//     the conversation (a gene, a cluster, a cited view) are followed here
//     too, without the host.
//
// Nothing here draws. See clerk_case.mjs for a saved conversation, which is
// the same panel read without a host.

// What the host may ask a view for (main checks this as well)
export const VIEW_METHODS = ['snapshot', 'apply_state']
export const VIEW_WIDGETS = ['clustergram', 'landscape']

// The saved-conversation format Celldega reads (Clerk.load_conversation in
// Python, celldega.clerk() in a page)
export const CONVERSATION_VERSION = 1

// How long an evidence link waits for a view to say it has shown it
const RESULT_WAIT_MS = 8000

// A widget model as the panel expects one, with the two things a notebook
// kernel adds: `send` (one-off messages to Python) and `msg:custom` (its
// one-off messages back). The panel takes a model that has `send`, and whose
// `ping` is answered with `pong`, for one it can ask through.
export const make_live_model = (values = {}, on_send = () => {}) => {
  const state = { ...values }
  const listeners = new Map()
  const fire = (event, ...args) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
  }
  return {
    // Unset keys read as null, as in Celldega's own standalone model
    get: (key) => state[key] ?? null,
    set: (key, value) => {
      if (Object.is(state[key], value)) return
      state[key] = value
      fire(`change:${key}`)
    },
    on: (event, listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
    },
    off: (event, listener) => {
      if (listener) listeners.get(event)?.delete(listener)
      else listeners.delete(event)
    },
    save_changes: () => {},
    send: (content) => on_send(content),
    // A one-off message from the "kernel" side
    receive: (content) => fire('msg:custom', content),
  }
}

// The settings a cited view may change, per view (as the panel's own list)
const VIEW_SETTINGS = {
  landscape: ['clusters', 'genes', 'view', 'zoom_to', 'reset_view', 'space', 'cell_attribute',
    'xy', 'layers', 'channels', 'sliders', 'image_source'],
  clustergram: ['matrix', 'marker_level', 'mode', 'size', 'focus_gene', 'view', 'order', 'crop',
    'dendrogram', 'selection'],
}

const pick = (settings, keys) =>
  Object.fromEntries(Object.entries(settings || {}).filter(([key]) => keys.includes(key)))

// An evidence link as requests for the views: `[view, { changes } | { snapshot }]`
// pairs, in the order to make them. The same requests the panel makes itself
// when it is read without a host (its `browser_requests`).
export const evidence_requests = (fields = {}) => {
  const requests = []
  if (Array.isArray(fields.show_genes)) {
    const genes = fields.show_genes
    const clustergram = { selection: { highlighted_genes: genes } }
    // Zoom to a single gene clicked; several genes keep the current focus
    if (genes.length === 1 && fields.focus === genes[0]) clustergram.focus_gene = genes[0]
    else if (!genes.length) clustergram.focus_gene = ''
    requests.push(['clustergram', { changes: clustergram }])
    requests.push(['landscape', { changes: { genes } }])
  } else if (Array.isArray(fields.show_clusters)) {
    requests.push(['landscape', { changes: { clusters: fields.show_clusters } }])
  } else if (fields.apply_view) {
    // The Clustergram first: its focus, selection or crop can change a linked
    // Landscape, which then gets its own settings last
    for (const name of VIEW_WIDGETS) {
      const changes = pick(fields.apply_view[name], VIEW_SETTINGS[name])
      if (Object.keys(changes).length) requests.push([name, { changes }])
    }
  } else if (fields.show_snapshot) {
    for (const name of VIEW_WIDGETS) {
      const snapshot = fields.show_snapshot[name]
      if (snapshot) requests.push([name, { snapshot }])
    }
  }
  return requests
}

// The conversation as the host is sent it: without the previews and saved
// views, which only the panel uses.
const PANEL_ONLY = ['image', 'clustergram_image', 'yearbook_image', 'snapshots']
export const history_of = (messages) =>
  (messages || []).map((message) =>
    Object.fromEntries(Object.entries(message).filter(([key]) => !PANEL_ONLY.includes(key))))

// The names the conversation can link, and Clerk's requests can use: a
// Clustergram's rows and columns, and what the Landscape lists.
export const names_of = (views = {}) => {
  const names = { rows: [], columns: [], genes: [], clusters: [] }
  const model = views.clustergram?.model
  if (model?.get) {
    names.rows = [...(model.get('row_names') || [])].map(String)
    names.columns = [...(model.get('col_names') || [])].map(String)
  }
  if (views.landscape?.get_state) {
    try {
      // Every gene and cluster the bar charts hold, not only their first few
      const state = views.landscape.get_state({ max_bars: 100000, available: true })
      names.genes = (state?.viewport?.genes || []).map((gene) => String(gene.name))
      names.clusters = (state?.available?.clusters?.names || []).map(String)
    } catch {
      // A Landscape still loading has no names yet
    }
  }
  return names
}

const linkable_clusters = (names) => (names.columns.length ? names.columns : names.clusters)

const timestamp = (date = new Date()) => {
  const two = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ` +
    `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
}

// The conversation as a file Celldega reads again: in the panel's Open, in
// `Clerk.load_conversation` in a notebook, and with `celldega.clerk()` in a page.
export const conversation_file = (model, { celldega_version = '', title = '' } = {}) => ({
  celldega_clerk_conversation: CONVERSATION_VERSION,
  title,
  saved: timestamp(),
  celldega: celldega_version,
  context_info: model.get('context_info') || '',
  model: model.get('model') || '',
  effort: model.get('effort') || '',
  cluster_names: [...(model.get('cluster_names') || [])],
  cluster_labels: { ...(model.get('cluster_labels') || {}) },
  annotations: {},
  sources: {},
  messages: (model.get('messages') || []).map((message) => ({ ...message })),
  record: [],
  findings: [],
})

// Messages from a file the panel's Open read. Throws what to tell the scientist.
export const read_conversation = (text) => {
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('it is not a JSON file')
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.messages)) {
    throw new Error('it is not a saved Clerk conversation')
  }
  if ('celldega_clerk_conversation' in data && data.celldega_clerk_conversation !== CONVERSATION_VERSION) {
    throw new Error(`its version (${data.celldega_clerk_conversation}) is not one this app reads`)
  }
  return {
    messages: data.messages.filter((message) => message && typeof message === 'object'),
    cluster_labels: data.cluster_labels && typeof data.cluster_labels === 'object' ? data.cluster_labels : {},
    context_info: typeof data.context_info === 'string' ? data.context_info : '',
  }
}

/**
 * A live Clerk panel in `el`.
 *
 * @param {object} options
 * @param {object} options.celldega - Celldega's bundle (for `render_clerk`).
 * @param {HTMLElement} options.el - Where the panel is drawn.
 * @param {object} options.api - The host, through main: `ask`, `resume`,
 *   `reply`, `reset`, `save_conversation` (see preload.js, `clerk`).
 * @param {() => {landscape?: object, clustergram?: object}} options.get_views -
 *   The window's views as they are now. Read each time: a view drawn again
 *   (after a resize, say) is another object.
 * @param {number} options.height - The panel's height in px.
 * @param {string} [options.celldega_version] - For a saved conversation.
 * @param {(what: string, detail?: object) => void} [options.on_change] - The
 *   panel started or finished answering ('pending'), or a question failed for
 *   want of a login ('login').
 * @returns {Promise<{model, deliver, refresh_names, clear, is_pending, has_messages,
 *   resize, finalize}>}
 */
export const create_live_clerk = async ({
  celldega,
  el,
  api,
  get_views,
  height,
  celldega_version = '',
  on_change = () => {},
}) => {
  let finalized = false
  // The question being answered: its id, and the host answering it
  let turn = null
  let turn_counter = 0
  // The model session questions continue in belongs to one conversation
  let conversation = `c${Date.now()}`
  let request_counter = 0
  // The views as they were before an evidence link changed them
  let saved_views = null
  let following = Promise.resolve()

  const on_send = (content) => {
    const event = content?.event
    if (event === 'ping') {
      // Answered later, as a kernel would: the panel is still being built
      Promise.resolve().then(() => { if (!finalized) model.receive({ event: 'pong' }) })
    } else if (event === 'load_conversation') {
      open_conversation(content)
    } else if (event === 'label_clustergram') {
      note('Labelling the Clustergram from Clerk is not available in the app yet.')
    } else if (event === 'run_analysis' || event === 'draft_notebook') {
      note('Analysis notebooks are not available in the app yet.')
    }
  }

  const model = make_live_model({
    width: 0,
    height,
    messages: [],
    cluster_names: [],
    cluster_labels: {},
    context_info: '',
    model: '',
    effort: '',
    gene_list: [],
    pending: false,
    can_restore: false,
    // The panel would fetch Enrichr for the genes selected in it; none are
    // here, and Clerk's own Enrichr lookups run in the host
    fetch_enrichr: false,
    briefing_label: '',
    attachments: [],
  }, on_send)

  const messages = () => model.get('messages') || []
  const append = (message) => model.set('messages', [...messages(), message])
  const note = (content) => append({ role: 'note', content })
  const set_pending = (pending) => {
    model.set('pending', pending)
    on_change('pending', { pending })
  }

  const refresh_names = () => {
    const names = names_of(get_views())
    const clusters = linkable_clusters(names)
    // The names a conversation opened from a file came with stay until the
    // views here know theirs
    if (clusters.length) model.set('cluster_names', clusters)
    return names
  }

  // ------------------------------------------------------------ questions

  const ask = async (request) => {
    const question = String(request.question || '').trim()
    if (!question || turn !== null) return
    const views = get_views()
    const history = history_of(messages())
    const id = turn = ++turn_counter
    append({ role: 'user', content: question })
    set_pending(true)
    let sent
    try {
      sent = await api.ask({
        id,
        conversation,
        question,
        history,
        views: VIEW_WIDGETS.filter((name) => views[name]),
        names: refresh_names(),
        model: model.get('model') || '',
        effort: model.get('effort') || '',
        info: model.get('context_info') || '',
        gene_list: request.gene_list || [],
        enrichr_terms: request.enrichr_terms || [],
        enrichr_library: request.enrichr_library || '',
      })
    } catch (err) {
      sent = { ok: false, error: err.message || String(err) }
    }
    if (finalized || turn !== id) return
    if (!sent.ok) {
      turn = null
      append({ role: 'error', content: `Clerk could not be asked: ${sent.error}` })
      set_pending(false)
    }
  }

  const resume = async () => {
    if (turn !== null) return
    const id = turn = ++turn_counter
    set_pending(true)
    const sent = await api.resume({ id }).catch((err) => ({ ok: false, error: err.message }))
    if (finalized || turn !== id || sent.ok) return
    turn = null
    append({ role: 'error', content: `Clerk could not continue: ${sent.error}` })
    set_pending(false)
  }

  // ------------------------------------------------------- evidence links

  // One request to a view, through its own `view_request`: the view restores a
  // saved view or applies the changes, and says in `view_result` when it has.
  const send_to_view = (view, request) => new Promise((resolve) => {
    const view_model = view?.model
    if (!view_model?.set) return resolve()
    request_counter += 1
    const id = `app-${Date.now()}-${request_counter}`
    let timer = null
    const answered = () => {
      if ((view_model.get('view_result') || {}).id !== id) return
      clearTimeout(timer)
      view_model.off?.('change:view_result', answered)
      resolve()
    }
    timer = setTimeout(() => {
      view_model.off?.('change:view_result', answered)
      resolve()
    }, RESULT_WAIT_MS)
    view_model.on('change:view_result', answered)
    view_model.set('view_request', { id, at: Date.now(), name: '', ...request })
    view_model.save_changes?.()
  })

  const follow = async (fields) => {
    const views = get_views()
    const requests = evidence_requests(fields).filter(([name]) => views[name])
    if (!requests.length) return
    // The scientist's own view, kept on the first link so Return can restore it
    if (!saved_views) {
      saved_views = {}
      for (const name of VIEW_WIDGETS) {
        try {
          if (views[name]?.get_replay_state) saved_views[name] = views[name].get_replay_state()
        } catch {
          // A view that cannot say what it shows is not returned to
        }
      }
      model.set('can_restore', Object.keys(saved_views).length > 0)
    }
    for (const [name, request] of requests) await send_to_view(views[name], request)
  }

  const restore = async () => {
    const saved = saved_views
    saved_views = null
    model.set('can_restore', false)
    if (!saved) return
    const views = get_views()
    for (const name of VIEW_WIDGETS) {
      if (!saved[name] || !views[name]?.apply_state) continue
      try {
        await views[name].apply_state(saved[name])
      } catch (err) {
        console.log(`[clerk] could not return the ${name} to its view: ${err && err.message}`)
      }
    }
  }

  // One at a time, in the order clicked
  const queue = (task) => {
    following = following.then(task).catch((err) => {
      console.log(`[clerk] could not follow a link: ${err && err.message}`)
    })
    return following
  }

  // ------------------------------------------------------ saving, opening

  const save = async () => {
    const file = conversation_file(model, { celldega_version })
    const result = await api.save_conversation(file).catch((err) => ({ ok: false, error: err.message }))
    if (finalized || result.canceled) return
    if (result.ok) note(`Saved the conversation to ${result.path}.`)
    else append({ role: 'error', content: `Couldn't save the conversation: ${result.error}` })
  }

  const open_conversation = ({ name, text }) => {
    const label = String(name || 'the file')
    if (turn !== null) return
    let saved
    try {
      saved = read_conversation(String(text || ''))
    } catch (err) {
      append({ role: 'error', content: `Couldn't open ${label}: ${err.message}.` })
      return
    }
    start_conversation()
    if (saved.context_info && !model.get('context_info')) model.set('context_info', saved.context_info)
    model.set('cluster_labels', saved.cluster_labels)
    model.set('messages', [...saved.messages,
      { role: 'note', content: `Opened the conversation saved in ${label}.` }])
  }

  // Another conversation: what the model was told in the last one stays there
  const start_conversation = () => {
    conversation = `c${Date.now()}-${++request_counter}`
    saved_views = null
    model.set('can_restore', false)
    api.reset().catch(() => {})
  }

  const clear = () => {
    if (turn !== null) return false
    start_conversation()
    model.set('cluster_labels', {})
    model.set('messages', [])
    return true
  }

  // -------------------------------------------------------- panel requests

  let last_request = null
  const on_request = () => {
    const request = model.get('request') || {}
    if (!request.id || request.id === last_request) return
    last_request = request.id
    if (request.export) {
      note('Reports are not available in the app yet. Save keeps the conversation, to reopen here or in a notebook.')
    } else if (request.save_conversation) {
      save()
    } else if (request.remove_attachment) {
      // Snapshots cannot be sent to Clerk from the app yet, so there are none
    } else if (request.show_genes !== undefined || request.show_clusters !== undefined ||
               request.apply_view || request.show_snapshot) {
      // Followed while Clerk answers too
      queue(() => follow(request))
    } else if (request.restore_view) {
      queue(restore)
    } else if (request.continue) {
      resume()
    } else if (typeof request.question === 'string') {
      ask(request)
    }
  }
  model.on('change:request', on_request)

  // ---------------------------------------------------------- host events

  // A request from the host for one of this window's views.
  const serve = async (event) => {
    const answer = (fields) =>
      api.reply({ session: event.session, id: event.id, ...fields }).catch(() => {})
    const view = get_views()[event.widget]
    const title = event.widget === 'landscape' ? 'Landscape' : 'Clustergram'
    if (!VIEW_WIDGETS.includes(event.widget) || !VIEW_METHODS.includes(event.method)) {
      return answer({ error: `${event.method} on ${event.widget} is not something Clerk may ask for` })
    }
    if (!view || typeof view[event.method] !== 'function') {
      return answer({ error: `The ${title} is not open` })
    }
    try {
      const args = event.args || {}
      const result = event.method === 'snapshot'
        ? await view.snapshot({ state: args.state || {} })
        : await view.apply_state(args.changes || {})
      return answer({ result: result === undefined ? null : result })
    } catch (err) {
      return answer({ error: (err && err.message) || String(err) })
    }
  }

  const amend_question = (fields) => {
    const all = [...messages()]
    for (let i = all.length - 1; i >= 0; i -= 1) {
      if (all[i].role !== 'user') continue
      all[i] = { ...all[i], ...fields }
      model.set('messages', all)
      return
    }
  }

  const end_turn = () => {
    turn = null
    set_pending(false)
  }

  // An event from this window's host (see src/clerk_sessions.js).
  const deliver = (event) => {
    if (finalized || !event) return
    if (event.type === 'request') {
      // Served whichever question it is for: the host always gets an answer
      serve(event)
      return
    }
    if (event.type === 'labels') {
      model.set('cluster_labels', { ...(event.cluster_labels || {}) })
      return
    }
    // What follows belongs to the question being answered; anything else is
    // from one that was stopped or has ended
    if (turn === null || event.turn !== turn) return
    if (event.type === 'message') {
      append(event.message)
    } else if (event.type === 'question') {
      amend_question(event.fields || {})
    } else if (event.type === 'done') {
      end_turn()
      if (event.login) on_change('login')
    } else if (event.type === 'stopped') {
      note('Stopped.')
      end_turn()
    } else if (event.type === 'exit') {
      append({
        role: 'error',
        content: 'Clerk stopped unexpectedly' + (event.error ? ` (${event.error})` : '') +
          '. Ask again to start it again.',
      })
      end_turn()
    }
  }

  let panel = await celldega.render_clerk({ model, el })
  refresh_names()

  return {
    model,
    deliver,
    refresh_names,
    clear,
    is_pending: () => turn !== null,
    has_messages: () => messages().length > 0,
    // The panel is drawn for one height: at another it is drawn again, from
    // the same model, so the conversation and a question in flight carry over
    resize: async (next_height) => {
      if (finalized || next_height === model.get('height')) return
      try { panel?.finalize?.() } catch { /* drawn again below */ }
      model.set('height', next_height)
      panel = await celldega.render_clerk({ model, el })
    },
    finalize: () => {
      if (finalized) return
      finalized = true
      model.off('change:request', on_request)
      try { panel?.finalize?.() } catch { /* closing must not fail */ }
    },
  }
}
