// A saved Clerk conversation and the views it is about.
//
// Celldega's Clerk panel follows its own links (a gene, a cluster, a cited
// view, "Show this view") by writing a request to its model, one for each view,
// and waiting for that view's answer:
//
//   clerk.model   landscape_request / clustergram_request   { id, name, at, changes | snapshot }
//   view.model    view_request -> view_result                { id, shown, error? }
//
// In one window the two models are linked directly, as on Celldega's gallery
// page. With the conversation in a window of its own, the same requests and
// answers cross through two obs_app channels of the dataset's scope. They are
// small (settings or a saved view's record, never an image), which is what
// makes a broadcast channel an acceptable carrier for them.
//
// Nothing here touches the DOM or the app's state: the functions take the
// models they work on, so they can be tested without a window.

// The Clustergram first: its selection can change a linked Landscape, which
// then gets its own settings last. The panel sends its requests in this order.
export const VIEW_WIDGETS = ['clustergram', 'landscape']

export const REQUEST_CHANNEL = 'view_request'
export const RESULT_CHANNEL = 'view_result'

/** Read a saved conversation, refusing anything that is not one. */
export const fetch_conversation = async (url, do_fetch = fetch) => {
  const response = await do_fetch(url)
  if (!response.ok) throw new Error(`Server returned HTTP ${response.status} for the conversation`)
  const conversation = await response.json()
  if (!Array.isArray(conversation?.messages)) throw new Error('Not a saved Clerk conversation')
  return conversation
}

/**
 * The Clustergram's size when the conversation's views of it were saved.
 *
 * A saved Clustergram view holds its camera in canvas pixels, so "Show this
 * view" only returns to what the scientist saw on a Clustergram of that size.
 * The canvas is the matrix plus a 100px margin for labels and dendrograms.
 */
export const saved_clustergram_size = (conversation, fallback) => {
  const canvas = (conversation?.messages || [])
    .map((message) => message?.snapshots?.clustergram?.viewport)
    .find((viewport) => viewport?.width > 100 && viewport?.height > 100)
  return canvas ? { width: canvas.width - 100, height: canvas.height - 100 } : { ...fallback }
}

/** The cell types Clerk put on the Clustergram (`clustergram_categories` before 0.29.1). */
export const saved_labels = (conversation) =>
  conversation?.annotations?.manual_cat ?? conversation?.clustergram_categories ?? undefined

/** The Clustergram spec of a case, sized and labelled as its conversation was saved. */
export const clustergram_spec = (clerk_case, conversation) => ({
  ...clerk_case.clustergram,
  ...saved_clustergram_size(conversation, clerk_case.clustergram_size),
  manual_cat: saved_labels(conversation),
})

/**
 * Connect a Clerk panel to the views it can reach.
 *
 * A view in this window is linked model to model. For a view that is not here,
 * the panel's requests go out through `publish` and its answers come back
 * through the returned `deliver`.
 *
 * @param {object} celldega - For `link_models`.
 * @param {{model: object}} clerk - The panel.
 * @param {{landscape?: object, clustergram?: object}} views - This window's views.
 * @param {(message: {widget: string, request: object}) => void} publish
 * @returns {{remote: string[], deliver: Function, stop: Function}} `remote` names
 *   the views reached through the channel.
 */
export const connect_clerk = (celldega, clerk, views, publish) => {
  const stops = []
  const remote = []
  for (const widget of VIEW_WIDGETS) {
    const view = views?.[widget]
    if (view?.model) {
      stops.push(celldega.link_models(clerk.model, `${widget}_request`, view.model, 'view_request'))
      stops.push(celldega.link_models(view.model, 'view_result', clerk.model, `${widget}_result`))
      continue
    }
    remote.push(widget)
    const send = () => {
      const request = clerk.model.get(`${widget}_request`)
      if (request?.id) publish({ widget, request })
    }
    clerk.model.on(`change:${widget}_request`, send)
    stops.push(() => clerk.model.off(`change:${widget}_request`, send))
  }
  return {
    remote,
    deliver: (message) => {
      if (!message || !remote.includes(message.widget) || !message.result) return false
      clerk.model.set(`${message.widget}_result`, message.result)
      return true
    },
    stop: () => stops.forEach((stop) => stop()),
  }
}

/**
 * Let this window's views answer a Clerk panel in another window.
 *
 * `deliver` hands a request from the channel to the view it names. From the
 * first one on, every answer and announcement of that view is published: the
 * panel waits for the answer to its request, and marks which view is shown
 * from the rest. Until a request arrives nothing is published, so a window
 * with no conversation anywhere stays quiet.
 *
 * @param {{landscape?: object, clustergram?: object}} views
 * @param {(message: {widget: string, result: object}) => void} publish
 * @returns {{deliver: Function, stop: Function}}
 */
export const serve_views = (views, publish) => {
  const asked = new Set()
  const stops = []
  for (const widget of VIEW_WIDGETS) {
    const view = views?.[widget]
    if (!view?.model) continue
    const answer = () => {
      const result = view.model.get('view_result')
      if (asked.has(widget) && result) publish({ widget, result })
    }
    view.model.on('change:view_result', answer)
    stops.push(() => view.model.off('change:view_result', answer))
  }
  return {
    deliver: (message) => {
      const view = message && views?.[message.widget]
      if (!view?.model || !message.request?.id) return false
      asked.add(message.widget)
      view.model.set('view_request', message.request)
      return true
    },
    stop: () => stops.forEach((stop) => stop()),
  }
}
