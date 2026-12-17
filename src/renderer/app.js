// Renderer. This is the whole app: resolve a base URL, read the manifest,
// work out an initial view, and hand off to Celldega.js. No visualization
// logic lives here by design -- Celldega.js owns all of it.

import celldega from '/vendor/celldega.js'
import { AwsClient } from '/vendor/aws4fetch.js'
import { tabula_landscape, tabula_clustergram, clerk_case, CLERK_LAYOUTS, crc_group_landscape, fit_view } from './gallery.mjs'
import { fetch_conversation, clustergram_spec, connect_clerk, serve_views, REQUEST_CHANNEL, RESULT_CHANNEL } from './clerk_case.mjs'
import { create_guided_demo } from './guided_demo.mjs'
import { create_live_clerk } from './clerk_live.mjs'

const api = window.celldega_app

const $ = (id) => document.getElementById(id)

// One top-level view is visible. In the linked layout, the viewer sections
// move into a shared grid; standalone layouts move them back to the app root.
// Clerk is a further pane of that grid: a saved conversation shown with its
// views, or Clerk asked live beside whatever the window shows (one view or two).
const VIEWS = ['start_screen', 'viewer', 'card_view', 'yb_view', 'cgm_view', 'clerk_view', 'linked_view']
const PANES = ['viewer', 'cgm_view', 'clerk_view']
// The views Clerk can be asked beside
const CLERK_HOSTS = ['viewer', 'cgm_view', 'linked_view']

const show_view = (id) => {
  state.view = id
  const linked = id === 'linked_view'
  const live = Boolean(state.clerk_live) && CLERK_HOSTS.includes(id)
  const saved_case = linked && state.clerk_layout === 'merged'
  const views = linked ? ['viewer', 'cgm_view'] : live ? [id] : []
  const in_grid = live || saved_case ? [...views, 'clerk_view'] : views
  for (const pane of PANES) {
    const parent = in_grid.includes(pane) ? $('linked_panels') : document.querySelector('.app')
    if ($(pane).parentElement !== parent) parent.appendChild($(pane))
  }
  $('linked_panels').classList.toggle('with-clerk', saved_case)
  $('linked_panels').classList.toggle('live-clerk', live && views.length === 2)
  $('linked_panels').classList.toggle('one-with-clerk', live && views.length === 1)
  // Panes that share the grid show inside the linked view, whichever was asked for
  const shown = in_grid.length ? 'linked_view' : id
  for (const view of VIEWS) $(view).hidden = view !== shown
  for (const pane of in_grid) $(pane).hidden = false
  // The start screen's demo holds a live Landscape only while it is in view
  if (id !== 'start_screen') state.guided_demo?.dispose()
}

// 3D orbit technologies use a different render path and have no image pyramid
// to fit the camera to. Out of scope for v0.1.0 -- flagged explicitly so they
// fail with an explanation instead of a blank canvas.
const ORBIT_TECHNOLOGIES = ['point-cloud', 'neighborhood-cloud', 'cell-cloud']

// Which window this renderer is. Supplied by main as a query param, and used to
// scope this window's obs_app state and to ignore the echo of its own changes.
const window_id = new URLSearchParams(location.search).get('window_id') || 'window_1'

const state = {
  source: null,
  cleanup: null,
  resize_timer: null,
  // The controller returned by landscape_ist, used to drive a rendered
  // Landscape from a selection published by another window
  landscape: null,
  clustergram: null,
  clustergram_view: null,
  linked: false,
  gallery: null,
  unlink_model: null,
  // A saved Clerk conversation: the rendered panel, and where its parts are --
  // 'merged' (with its views here), 'views' (the views here, the conversation
  // in another window) or 'panel' (the conversation alone). See clerk_case.mjs.
  clerk: null,
  clerk_layout: null,
  clerk_conversation: null,
  // What connects the conversation and the views: this window's panel to the
  // views it can reach, and this window's views to a panel elsewhere
  clerk_link: null,
  views_link: null,
  // Clerk asked live in this window (clerk_live.mjs): its panel, what its
  // host last said of itself, and which data its conversation is about
  clerk_live: null,
  // The view last asked for (show_view), whatever panes share the window
  view: null,
  // The start screen's guided demo (guided_demo.mjs)
  guided_demo: null,
  // yearbook_api: update_gene / update_cluster / update_page / update_query
  yearbook: null,
  yearbook_spec: null,
  // { path, info, column, meta, stats } once an .h5ad is attached
  anndata: null,
  // Where these DegaFiles were converted from, when the app produced them
  raw_source: null,
  // Which scope this window's shared state belongs to. Windows sharing a scope
  // are linked; windows over different data are not. Today this is the dataset,
  // later it may be a cohort spanning several datasets -- so it is treated as an
  // opaque key and never parsed.
  scope_id: null,
}

// A dataset's stable identity.
//
// Must come from where the data actually lives, never from `detail` -- for demo
// entries `detail` is a human-readable description, and several demos share the
// same one ("Xenium Prime · FFPE" covers both Human Skin and Ovarian Cancer),
// which would put unrelated datasets in one scope and wrongly link them.
//
// dataset_dir for local (canonical, and stable across the per-launch mount id),
// base_url for remote (the original URL, not the proxy fallback, so the same
// dataset resolves to one scope either way).
//
// An example that is not one dataset (several side by side) names its own.
const scope_id_for = (source) => source.scope_id || source.dataset_dir || source.base_url || null

// --------------------------------------------------------------- helpers

// Celldega reads widget state through an anywidget model. Standalone there is
// no widget, and we must pass a BARE object -- not a stub with a get() method.
//
// Celldega branches on `typeof model?.get === 'function'` to decide whether it
// is running inside a widget. A stub makes that check true, so it takes the
// widget path and then reads undefined for every trait (which fails with
// "Cannot convert undefined or null to object"). With {} the check is false and
// it correctly uses the standalone defaults, fetching everything from base_url.
// This is what the published gallery embed passes.
const make_standalone_model = () => ({})

// The descriptive labels in a view's toolbar. A pill shortens with an ellipsis
// when its pane is narrow, so the whole text is also its tooltip.
const set_pills = (row_id, items) => {
  const row = $(row_id)
  row.replaceChildren()
  for (const text of items) {
    if (!text) continue
    const pill = document.createElement('span')
    pill.className = 'pill'
    pill.textContent = text
    pill.title = text
    row.appendChild(pill)
  }
}

// Returns the fetch to use for this dataset's own pre-flight requests.
//
// Celldega signs its internal requests itself when handed `creds`, but the
// manifest and .dzi are fetched *here*, before Celldega is ever called. Using a
// plain fetch for those means a private bucket rejects them with 403 and the
// dataset never loads, however valid the credentials are.
//
// Mirrors Celldega's own AwsClient setup (see landscape_ist.js) so both halves
// sign identically -- including the hardcoded us-east-1, which is what Celldega
// uses regardless of where the bucket actually lives.
const make_fetcher = (creds) => {
  if (!creds || !creds.accessKeyId) return (url, init) => fetch(url, init)

  const aws = new AwsClient({
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    sessionToken: creds.sessionToken,
    region: 'us-east-1',
    service: 's3',
  })
  return (url, init) => aws.fetch(url, init)
}

const fetch_manifest = async (base_url, do_fetch = fetch) => {
  const response = await do_fetch(`${base_url}/landscape_parameters.json`, { cache: 'no-store' })
  if (!response.ok) {
    const err = new Error(`Server returned HTTP ${response.status} for landscape_parameters.json`)
    err.is_http_error = true
    err.status = response.status
    throw err
  }
  return response.json()
}

// Direct first, proxy only on a genuine network/CORS failure.
//
// A thrown fetch means the browser refused the request (CORS, DNS, TLS) --
// that is exactly what the proxy fixes. An HTTP error status means we reached
// the server and it said no, so retrying through the proxy would just repeat
// the same answer; we report it straight away instead.
const resolve_base_url = async (source, do_fetch) => {
  try {
    const manifest = await fetch_manifest(source.base_url, do_fetch)
    return { base_url: source.base_url, manifest, via_proxy: false }
  } catch (err) {
    if (err.is_http_error || !source.proxy_url) throw err

    // The proxy relays requests unsigned, so it cannot reach a private bucket.
    // Falling back to it would only turn a network error into a confusing 403.
    if (source.creds && source.creds.accessKeyId) throw err

    const manifest = await fetch_manifest(source.proxy_url, do_fetch)
    return { base_url: source.proxy_url, manifest, via_proxy: true }
  }
}

// Image dimensions come from the Deep Zoom sidecar, e.g.
// pyramid_images/dapi.dzi -> <Size Width="24134" Height="8571"/>
const fetch_image_dimensions = async (base_url, image_name, do_fetch = fetch) => {
  try {
    const response = await do_fetch(`${base_url}/pyramid_images/${image_name}.dzi`, {
      cache: 'no-store',
    })
    if (!response.ok) return null

    const doc = new DOMParser().parseFromString(await response.text(), 'application/xml')
    const size = doc.getElementsByTagName('Size')[0]
    if (!size) return null

    const width = Number(size.getAttribute('Width'))
    const height = Number(size.getAttribute('Height'))
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return null
    }
    return { width, height }
  } catch {
    return null
  }
}

// Celldega auto-fits the camera when ini_x/ini_y/ini_z/ini_zoom are all zero:
// set_initial_view_state falls back to viz_state.spatial's center_x/center_y/
// ini_zoom, which it derives from the dataset's own extent. That is better than
// computing a fit here -- it works for every technology and needs no image
// pyramid. The gallery embeds pass hand-tuned values only to open on a specific
// region; for a general viewer, whole-dataset is the right default.
const AUTO_FIT_VIEW = { ini_x: 0, ini_y: 0, ini_z: 0, ini_zoom: 0 }

// ---------------------------------------------------------- anndata

// Fallback palette when the .h5ad carries no uns['<column>_colors'].
// Okabe-Ito extended -- colourblind-safe, and consistent with the app chrome.
const FALLBACK_COLORS = [
  '#0072b2', '#e69f00', '#009e73', '#d55e00', '#cc79a7',
  '#56b4e9', '#f0e442', '#8c564b', '#7f7f7f', '#279e68', '#aa40fc',
]

// Convert one categorical obs column into the exact shape landscape_ist wants.
//
// Celldega's own parquet path (objects_from_parquet) produces meta_cell as
// { cell_id: [v0, v1, ...] } -- a POSITIONAL array matched to meta_cell_attr,
// not an object keyed by attribute name. meta_cluster is the same idea, with
// meta_cluster_attr naming the positions, and set_cluster_metadata looking up
// 'color' and 'count' by index. Matching that exactly is what makes this work
// without any change to Celldega.js.
//
// Only one attribute is passed at a time, which also settles which one is
// displayed: with a bare {} model there is no cluster_attr trait, so celldega
// falls back to meta_cell_attr[0].
const build_meta_from_column = (col) => {
  const colors = col.colors || col.categories.map((_, i) => FALLBACK_COLORS[i % FALLBACK_COLORS.length])

  const meta_cell = {}
  const { cell_ids, codes, categories } = col
  for (let i = 0; i < cell_ids.length; i += 1) {
    const code = codes[i]
    // code < 0 is AnnData's NaN category; leave the cell out entirely so it
    // renders unstyled rather than being lumped into the first category.
    if (code >= 0) meta_cell[cell_ids[i]] = [categories[code]]
  }

  const meta_cluster = {}
  categories.forEach((name, i) => {
    meta_cluster[name] = [colors[i], col.counts[i]]
  })

  return {
    meta_cell,
    meta_cell_attr: [col.column],
    meta_cluster,
    meta_cluster_attr: ['color', 'count'],
    n_labelled: Object.keys(meta_cell).length,
  }
}

const render_color_by_options = () => {
  const wrap = $('color_by_wrap')
  const select = $('color_by')
  const ann = state.anndata

  // The Clustergram needs an annotation to group by, so it appears exactly when
  // COLOR BY does -- both are gated on an AnnData being attached.
  const has_columns = Boolean(ann && ann.info && ann.info.columns.length > 0)
  $('btn_clustergram').hidden = !has_columns

  if (!has_columns) {
    wrap.hidden = true
    return
  }

  select.innerHTML = ''
  for (const c of ann.info.columns) {
    const opt = document.createElement('option')
    opt.value = c.name
    opt.textContent = `${c.name} (${c.n_categories})`
    if (c.name === ann.column) opt.selected = true
    select.appendChild(opt)
  }
  wrap.hidden = false
}

const attach_anndata = async () => {
  const result = await api.pick_anndata_file()
  if (result.canceled) return
  if (!result.ok) {
    show_status('Could not read that AnnData', result.error, {
      spinner: false,
      dismissable: true,
    })
    return
  }

  if (result.columns.length === 0) {
    show_status(
      'No categorical annotations found',
      `${result.file_name} has ${result.n_obs.toLocaleString()} cells but no categorical obs column with more than one category. Only categorical annotations can be used to colour cells.`,
      { spinner: false, dismissable: true }
    )
    return
  }

  state.anndata = { path: result.path, info: result, column: result.columns[0].name }
  render_color_by_options()
  await apply_color_by(state.anndata.column)
}

// Load an .h5ad and one of its categorical columns into state, ready for the
// next render. Shared by the open form, the COLOR BY dropdown, and reopening a
// recent dataset that had an AnnData attached.
const prepare_anndata = async (file_path, column) => {
  const info = await api.anndata_inspect(file_path)
  if (!info.ok) return { ok: false, error: info.error }
  if (info.columns.length === 0) {
    return { ok: false, error: 'No categorical annotation to colour by' }
  }

  // A remembered column may be gone if the file was regenerated
  const names = info.columns.map((c) => c.name)
  const chosen = column && names.includes(column) ? column : names[0]

  const col = await api.anndata_read_column(file_path, chosen)
  if (!col.ok) return { ok: false, error: col.error }

  state.anndata = {
    path: file_path,
    info,
    column: chosen,
    meta: build_meta_from_column(col),
    stats: {
      n_obs: col.n_obs,
      n_categories: col.categories.length,
      has_colors: Boolean(col.colors),
      unassigned: col.unassigned,
    },
  }
  return { ok: true, column: chosen, requested: column }
}

const apply_color_by = async (column) => {
  const ann = state.anndata
  if (!ann || !state.source) return

  show_status('Reading annotation…', `${column} from ${ann.info.file_name}`)

  const prepared = await prepare_anndata(ann.path, column)
  if (!prepared.ok) {
    show_status('Could not read that annotation', prepared.error, {
      spinner: false,
      dismissable: true,
    })
    return
  }

  // The Landscape takes cell metadata at construction, so recolouring means
  // rebuilding. That is acceptable here -- the camera is auto-fit anyway, and
  // it avoids needing an in-place update API in Celldega.js.
  await load_dataset(state.source)
}

// ----------------------------------------------------- dataset card

// One dataset's components (DegaFiles, AnnData) and the views that can be
// opened from it. Everything on a card shares one scope, so the card is the
// linking group made visible -- which is why it needs no link-graph UI.
//
// A door, not a turnstile: clicking a recent still opens its Landscape
// directly. The card is for when you want to see or change what is attached.

const card_state = { entry: null, anndata: null }

const show_dataset_card = async (entry) => {
  card_state.entry = entry
  card_state.anndata = entry.anndata_path
    ? { path: entry.anndata_path, column: entry.anndata_column }
    : null

  show_view('card_view')
  $('card_error').hidden = true

  $('card_title').textContent = entry.label
  $('card_subtitle').textContent = entry.kind === 'local' ? 'Local dataset' : 'Remote dataset'
  $('card_dega_detail').textContent = entry.detail
  $('card_dega_note').textContent = entry.kind === 'local' ? 'Folder on this machine' : 'Streamed over HTTP'

  // Provenance, when the DegaFiles were produced by the app rather than found
  $('card_raw_row').hidden = !entry.raw_source
  if (entry.raw_source) $('card_raw_detail').textContent = entry.raw_source

  await refresh_card_anndata()
}

const refresh_card_anndata = async () => {
  const ann = card_state.anndata
  const cgm_button = $('btn_card_clustergram')

  if (!ann) {
    $('card_ann_detail').textContent = 'Not attached'
    $('card_ann_note').textContent = 'Attach an .h5ad to colour cells and enable Clustergrams.'
    $('btn_card_attach').textContent = 'Attach…'
    $('card_cgm_note').textContent = 'Requires an AnnData.'
    cgm_button.disabled = true
    return
  }

  $('btn_card_attach').textContent = 'Change…'
  $('card_ann_detail').textContent = ann.path.split('/').pop()

  // Read the columns so the card reports what is actually usable, rather than
  // just that a file is attached -- a file with no categorical column cannot
  // drive anything, and saying so here avoids a dead end later.
  const info = await api.anndata_inspect(ann.path)
  if (!info.ok) {
    $('card_ann_note').textContent = info.error
    $('card_cgm_note').textContent = 'The attached AnnData could not be read.'
    cgm_button.disabled = true
    return
  }

  card_state.anndata.info = info
  const names = info.columns.map((c) => `${c.name} (${c.n_categories})`).join(', ')
  $('card_ann_note').textContent = names
    ? `${info.n_obs.toLocaleString()} cells · ${names}`
    : `${info.n_obs.toLocaleString()} cells · no categorical annotation`

  const usable = info.columns.length > 0
  cgm_button.disabled = !usable
  $('card_cgm_note').textContent = usable
    ? 'Aggregate expression per group and cluster it. Uses Python.'
    : 'Needs a categorical annotation to group by.'
}

const card_attach_anndata = async () => {
  const result = await api.pick_anndata_file()
  if (result.canceled) return
  if (!result.ok) {
    $('card_error').textContent = result.error
    $('card_error').hidden = false
    return
  }
  card_state.anndata = { path: result.path, column: result.columns[0] && result.columns[0].name }
  await refresh_card_anndata()
}

// Open the Landscape this card describes in its own window, carrying its
// AnnData across so the first render is already coloured. Every view opens a
// window, so the card stays a launcher rather than becoming one of its views.
const card_open_landscape = async () => {
  const entry = card_state.entry
  if (!entry) return
  await api.open_landscape({
    detail: entry.detail,
    kind: entry.kind,
    label: entry.label,
    scope_id: entry.detail,
    anndata_path: card_state.anndata ? card_state.anndata.path : null,
    anndata_column: card_state.anndata ? card_state.anndata.column : null,
  })
}

// A Clustergram needs only the AnnData and a scope, so it can be generated
// straight from the card without opening the Landscape first.
const card_generate_clustergram = async () => {
  const entry = card_state.entry
  const ann = card_state.anndata
  if (!entry || !ann || !ann.info) return

  state.anndata = { path: ann.path, info: ann.info, column: ann.column || ann.info.columns[0].name }
  state.scope_id = entry.detail
  state.source = { label: entry.label, detail: entry.detail, kind: entry.kind }
  await open_clustergram_modal()
}

// --------------------------------------------------------- yearbook

// Fills a window better than celldega's own 2x3 default, which leaves most of
// the space empty at the sizes these windows open at.
const YB_DEFAULT_ROWS = 3
const YB_DEFAULT_COLS = 5

// A gallery of individual cells. Takes the same meta_cell / meta_cluster shape
// as the Landscape, so an attached AnnData carries over with no extra work.
const render_yearbook = async (spec) => {
  const el = $('yearbook')
  state.yearbook?.finalize?.()
  state.yearbook = null
  show_view('yb_view')

  $('yb_label').textContent = spec.label || 'Yearbook'
  $('yb_status_text').textContent = 'Loading dataset…'
  $('yb_status_sub').textContent = spec.detail || ''
  $('yb_status').hidden = false

  // Re-resolve the dataset here rather than being handed a base_url: a local
  // mount id is per-launch, so a window that outlives a restart would hold a
  // dead URL.
  let source
  if (spec.kind === 'local') {
    const result = await api.reopen_local_path(spec.detail)
    if (!result.ok) {
      $('yb_spinner').hidden = true
      $('yb_status_text').textContent = 'Could not open that dataset'
      $('yb_status_sub').textContent = result.error
      return
    }
    source = result.source
  } else {
    const result = await api.resolve_remote_dataset(spec.detail, null)
    if (!result.ok) {
      $('yb_spinner').hidden = true
      $('yb_status_text').textContent = 'Could not open that dataset'
      $('yb_status_sub').textContent = result.error
      return
    }
    source = result.source
  }

  state.source = source
  state.scope_id = scope_id_for(source)

  // Read the annotation in this window rather than shipping 122k entries over
  // IPC -- a column read is ~70ms.
  let meta = { meta_cell: {}, meta_cell_attr: [], meta_cluster: {}, meta_cluster_attr: [] }
  if (spec.anndata_path) {
    $('yb_status_text').textContent = 'Reading annotation…'
    const prepared = await prepare_anndata(spec.anndata_path, spec.anndata_column)
    if (prepared.ok) meta = state.anndata.meta
  }

  const do_fetch = make_fetcher(source.creds)
  const { base_url, manifest } = await resolve_base_url(source, do_fetch)

  $('yb_detail').textContent = state.anndata
    ? `${manifest.technology} · ${state.anndata.column}`
    : manifest.technology || ''

  set_pills('yb_pills', [
    state.anndata && `${state.anndata.column} · ${state.anndata.stats.n_categories} categories`,
  ])

  $('yb_status_text').textContent = 'Rendering…'

  try {
    const scroller = $('yb_scroll')
    const toolbar = document.querySelector('#yb_view .toolbar')
    const toolbar_h = toolbar ? Math.round(toolbar.getBoundingClientRect().height) : 60
    const width = scroller.clientWidth - 16
    const height = window.innerHeight - toolbar_h - 16

    el.innerHTML = ''
    state.yearbook = await celldega.yearbook(
      el,
      make_standalone_model(),
      '', // token
      base_url,
      '', // dataset_name
      [], // cells -- empty picks a default selection
      spec.num_rows || YB_DEFAULT_ROWS,
      spec.num_cols || YB_DEFAULT_COLS,
      50, // portrait_size_um
      4, // portrait_gap
      width,
      height,
      meta.meta_cell,
      meta.meta_cell_attr,
      meta.meta_cluster,
      meta.meta_cluster_attr,
      'default', // segmentation
      source.creds || {}
    )
    state.yearbook_spec = spec
    $('yb_grid').value = `${spec.num_rows || 2}x${spec.num_cols || 3}`
    $('yb_status').hidden = true
  } catch (err) {
    $('yb_spinner').hidden = true
    $('yb_status_text').textContent = 'Could not render Yearbook'
    $('yb_status_sub').textContent = String(err && err.message ? err.message : err)
  }
}

const card_open_yearbook = async () => {
  const entry = card_state.entry
  if (!entry) return
  await api.open_yearbook({
    detail: entry.detail,
    kind: entry.kind,
    label: entry.label,
    scope_id: entry.detail,
    anndata_path: card_state.anndata ? card_state.anndata.path : null,
    anndata_column: card_state.anndata ? card_state.anndata.column : null,
  })
}

// ------------------------------------------------------- clustergram

// Public options API reads a clustered Matrix Zarr directly. Python is only
// involved when generating a new matrix; saved results and gallery stores do
// not need it. The same renderer serves both window layouts.
const render_clustergram = async (spec, { linked = false } = {}) => {
  state.unlink_model?.()
  state.unlink_model = null
  state.clustergram_view?.finalize?.()
  state.clustergram_view = null
  const render_id = state.matrix_render_id = (state.matrix_render_id || 0) + 1
  state.clustergram = spec
  state.scope_id = spec.scope_id || null
  state.linked = linked
  // A live Clerk conversation about other data ends before this one is laid out
  sync_live_clerk()
  show_view(linked ? 'linked_view' : 'cgm_view')
  $('cgm_label').textContent = spec.label || 'Clustergram'
  $('cgm_detail').textContent = spec.category ? `grouped by ${spec.category}` : 'Saved Matrix'
  $('btn_cgm_export').hidden = !spec.key
  $('btn_cgm_save_table').hidden = !spec.anndata_path
  // A Clerk case is laid out as a whole (see open_clerk_case), so its
  // Clustergram is not split off on its own
  $('btn_cgm_separate').hidden = !linked || Boolean(state.clerk_layout)
  $('btn_cgm_link').hidden = linked || !spec.dataset
  $('btn_cgm_clerk').hidden = state.clerk_layout !== 'views'
  // Beside a Landscape, Clerk is opened from the Landscape's toolbar
  $('btn_cgm_ask_clerk').hidden = linked || Boolean(state.clerk_layout)
  $('cgm_message').hidden = true
  set_pills('cgm_pills', [
    spec.stats && `${spec.stats.n_rows} genes × ${spec.stats.n_cols} groups${spec.cached ? ' · saved' : ''}`,
  ])
  $('cgm_status_text').textContent = 'Loading Clustergram…'
  $('cgm_status_sub').textContent = ''
  $('cgm_spinner').hidden = false
  $('cgm_status').hidden = false
  try {
    const scroller = $('cgm_scroll')
    // Matrix canvas adds a 100px gutter. Measure the actual pane, including
    // the current control bar, instead of assuming the full window size.
    const available = scroller.getBoundingClientRect()
    // A spec may fix the size: a saved view of a Clustergram holds its camera
    // in canvas pixels, so it is only shown again on one of the same size.
    const fixed = spec.width > 0 && spec.height > 0
    const draw = (height) => celldega.clustergram($('clustergram'), {
      ...(spec.url ? { url: spec.url } : { base_url: spec.base_url, name: spec.name }),
      width: fixed ? spec.width : Math.max(280, Math.floor(available.width - 116)),
      height: fixed ? spec.height : Math.max(200, Math.floor(height)),
      viz_mode: spec.viz_mode || (spec.dot_plot === false ? 'heatmap' : undefined),
      rank_dim: spec.rank_dim,
      // Saved row and column labels, such as the cell types of a Clerk case
      ...(spec.manual_cat ? { manual_cat: spec.manual_cat } : {}),
    })
    let viz = await draw(available.height - 240)
    if (state.matrix_render_id !== render_id) { viz.finalize(); return }
    const overflow = $('clustergram').getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom
    if (!fixed && overflow > 8) {
      viz.finalize()
      viz = await draw(available.height - 240 - overflow)
      if (state.matrix_render_id !== render_id) { viz.finalize(); return }
    }
    state.clustergram_view = viz
    state.unlink_model?.()
    state.unlink_model = linked && state.landscape?.model ? link_views(viz, state.landscape) : null
    connect_views()
    viz.model.on('change:click_info', () => {
      const click = viz.model.get('click_info')
      if (!click?.value) return
      const value = click.value
      const entity = value.entity === 'gene' ? 'gene' : 'cell_cluster'
      const values = value.selected_names || (value.name ? [value.name] : [])
      publish_selection(entity, values, 'clustergram', click)
    })
    $('cgm_status').hidden = true
    api.obs_app.set_window(window_id, {
      title: `${spec.label || 'Clustergram'} — ${linked ? 'Linked views' : 'Clustergram'}`,
      view_type: linked ? 'linked' : 'clustergram', scope_id: spec.scope_id || state.scope_id,
      label: spec.label, clustergram: spec,
    })
  } catch (err) {
    if (state.matrix_render_id !== render_id) return
    $('cgm_spinner').hidden = true
    $('cgm_status_text').textContent = 'Could not render Clustergram'
    $('cgm_status_sub').textContent = err.message || String(err)
  }
}

// A Clustergram's clicks color or select the Landscape's cells. In a Clerk case
// the clusters selected in the tissue also show as its blue columns, as on the
// case's page in Celldega's gallery.
const link_views = (clustergram, landscape) => {
  const stops = [celldega.link_models(clustergram.model, 'click_info', landscape.model, 'update_trigger')]
  if (state.clerk_layout) {
    stops.push(celldega.link_models(landscape.model, 'selected_clusters', clustergram.model, 'highlighted_cols'))
  }
  return () => stops.forEach((stop) => stop())
}

const dataset_spec = () => ({
  kind: state.source.kind === 'local' ? 'local' : 'remote',
  detail: state.source.dataset_dir || state.source.base_url || state.source.detail,
  label: state.source.label,
  anndata_path: state.anndata?.path,
  anndata_column: state.anndata?.column,
  landscape_options: state.source.landscape_options,
})

const open_linked_clustergram = async (spec) => {
  if (!spec.dataset) return render_clustergram(spec)
  const request_id = state.linked_request_id = (state.linked_request_id || 0) + 1
  const dataset = spec.dataset
  if (state.landscape) teardown_viewer()
  state.linked = true
  show_view('linked_view')
  if (dataset.landscape_options) {
    await load_dataset({ kind: 'demo', label: dataset.label,
      detail: dataset.landscape_detail || 'Single-cell atlas · UMAP',
      base_url: dataset.detail, landscape_options: dataset.landscape_options,
      pills: dataset.pills, fit: dataset.fit, gallery_alone: dataset.gallery_alone }, { linked: true })
  } else {
    const result = dataset.kind === 'local'
      ? await api.reopen_local_path(dataset.detail)
      : await api.resolve_remote_dataset(dataset.detail, null)
    if (state.linked_request_id !== request_id) return
    if (!result.ok) {
      await render_clustergram(spec)
      $('cgm_message').className = 'banner banner-error'
      $('cgm_message').textContent = `The Landscape could not open: ${result.error}. The saved Clustergram is still available.`
      $('cgm_message').hidden = false
      return
    }
    state.anndata = null
    if (dataset.anndata_path) await prepare_anndata(dataset.anndata_path, dataset.anndata_column)
    await load_dataset({ ...result.source, label: dataset.label }, { linked: true })
  }
  if (state.linked_request_id === request_id) await render_clustergram(spec, { linked: true })
}

const open_saved_clustergram = async (key, separate = false) => {
  const result = await api.open_saved_clustergram(key)
  if (!result.ok) return show_start_error(result.error)
  if (separate) return api.open_clustergram_window(result.spec)
  state.scope_id = result.spec.scope_id
  if (result.spec.dataset) await open_linked_clustergram(result.spec)
  else { teardown_viewer(); await render_clustergram(result.spec) }
}

const render_saved_clustergrams = async () => {
  const entries = await api.get_saved_clustergrams()
  $('saved_section').hidden = !entries.length
  $('saved_grid').replaceChildren()
  for (const spec of entries) $('saved_grid').appendChild(make_card({
    name: spec.label || spec.category,
    detail: `${spec.stats.n_rows} genes × ${spec.stats.n_cols} groups · ${spec.category}`,
    meta: 'Saved locally · reopens without Python',
    on_click: () => open_saved_clustergram(spec.key),
    secondary_label: 'Separate window',
    on_secondary: () => open_saved_clustergram(spec.key, true),
  }))
}

const open_clustergram_modal = async () => {
  const ann = state.anndata
  if (!ann) return

  $('cgm_error').hidden = true

  const select = $('cgm_category')
  select.innerHTML = ''
  for (const c of ann.info.columns) {
    const opt = document.createElement('option')
    opt.value = c.name
    opt.textContent = `${c.name} (${c.n_categories})`
    if (c.name === ann.column) opt.selected = true
    select.appendChild(opt)
  }

  // Suggest a gene count whose rows stay legible at this window size. Rows
  // divide the available height between them, so more genes means thinner rows.
  if (!$('cgm_top_genes').value) {
    const usable = (window.innerHeight || 900) - 260 - 100
    const fits = Math.max(10, Math.floor(usable / 12))
    $('cgm_top_genes').value = String(fits)
    $('cgm_top_genes_note').textContent =
      `About ${fits} genes keeps rows readable at this window size. More still works — rows just get thinner. Clear the box to keep every gene.`
  }

  $('cgm_modal').hidden = false

  // Report the Python situation up front rather than after a click that fails.
  const status = $('cgm_python_status')
  status.className = 'banner banner-info'
  status.textContent = 'Checking for Python…'
  status.hidden = false

  await refresh_python_status()
}

// Report the Python situation up front, and offer a way out of it. Without the
// setup button a machine with no suitable Python reaches a dead end here: the
// managed environment exists but nothing would ever create it.
const refresh_python_status = async () => {
  const status = $('cgm_python_status')
  const setup = $('cgm_python_setup')
  const generate = $('btn_cgm_generate')

  const py = await api.python_status()

  if (py.ok) {
    const managed = py.using_managed ? ' · managed environment' : ''
    const wanted = py.wanted_celldega
    const found = py.packages && py.packages.celldega
    // Flag a mismatch rather than hiding it -- an editable install reports the
    // version recorded when it was installed, which is how a checkout at 0.24.1
    // ends up claiming 0.16.0a1.
    const drift = wanted && found && found !== wanted ? ` (app pins ${wanted})` : ''

    status.className = 'banner banner-info'
    status.textContent = `Python ${py.version} · celldega ${found}${drift}${managed}`
    setup.hidden = py.using_managed || !py.managed || py.managed.exists
    generate.disabled = false
    return
  }

  status.className = 'banner banner-error'
  status.textContent = py.error
  setup.hidden = false
  generate.disabled = true
}

// ------------------------------------------------- convert to DegaFiles

const convert_state = { job_id: null, output: null, source: null, technology: null, stages: [] }

const open_convert_modal = () => {
  convert_state.job_id = null
  convert_state.output = null
  $('convert_error').hidden = true
  $('convert_progress').hidden = true
  $('btn_convert_cancel').hidden = true
  $('btn_convert_open').hidden = true
  $('btn_convert_start').hidden = false
  $('convert_modal').hidden = false
  validate_convert_source()
}

const validate_convert_source = async () => {
  const raw = $('convert_source').value.trim()
  const start = $('btn_convert_start')
  start.disabled = true

  if (!raw) return set_status('convert_source_status', '')

  set_status('convert_source_status', 'Checking…', 'busy')
  const info = await api.inspect_raw_dataset(raw)
  if (!info.ok) return set_status('convert_source_status', info.error, 'bad')

  convert_state.source = raw
  convert_state.technology = info.technology
  set_status(
    'convert_source_status',
    `${info.technology} · ${info.sample}${info.has_morphology ? ' · morphology image' : ''}`,
    'ok'
  )
  if (!$('convert_output').value) $('convert_output').value = info.suggested_output
  start.disabled = false
}

const render_convert_stages = (current) => {
  if (!convert_state.stages.includes(current)) convert_state.stages.push(current)
  const list = $('convert_stages')
  list.innerHTML = ''
  convert_state.stages.forEach((stage, index) => {
    const li = document.createElement('li')
    li.textContent = stage
    li.className = index === convert_state.stages.length - 1 ? 'active' : 'done'
    list.appendChild(li)
  })
  list.scrollTop = list.scrollHeight
}

const start_conversion = async () => {
  $('convert_error').hidden = true
  convert_state.stages = []
  $('convert_stages').innerHTML = ''
  $('convert_bar').style.width = '0%'
  $('convert_stage').textContent = 'Starting…'
  $('convert_progress').hidden = false
  $('btn_convert_start').hidden = true
  $('btn_convert_cancel').hidden = false

  const result = await api.convert_to_degafiles({
    source: $('convert_source').value.trim(),
    output: $('convert_output').value.trim(),
    tile_size: Number($('convert_tile_size').value),
    image_tile_layer: $('convert_layers').value,
  })

  if (!result.ok) {
    $('convert_error').textContent =
      result.reason === 'not_found' || result.reason === 'missing_packages'
        ? `${result.error} — set up the analysis runtime from File > Analysis Runtime.`
        : result.error
    $('convert_error').hidden = false
    $('btn_convert_start').hidden = false
    $('btn_convert_cancel').hidden = true
    return
  }
  convert_state.job_id = result.job_id
}

const on_job_event = (job) => {
  if (!convert_state.job_id || job.job_id !== convert_state.job_id) return

  if (job.stage) {
    $('convert_stage').textContent = job.stage
    render_convert_stages(job.stage)
  }
  if (typeof job.fraction === 'number') {
    $('convert_bar').style.width = `${Math.round(job.fraction * 100)}%`
  }

  if (job.status === 'complete') {
    convert_state.output = job.output
    $('convert_stage').textContent = 'Finished'
    $('btn_convert_cancel').hidden = true
    $('btn_convert_open').hidden = false
  } else if (job.status === 'failed') {
    $('convert_error').textContent = job.error || 'Conversion failed'
    $('convert_error').hidden = false
    $('btn_convert_cancel').hidden = true
    $('btn_convert_start').hidden = false
  } else if (job.status === 'cancelled') {
    $('convert_stage').textContent = 'Cancelled'
    $('btn_convert_cancel').hidden = true
    $('btn_convert_start').hidden = false
  }
}

const open_converted_dataset = async () => {
  if (!convert_state.output) return
  $('convert_modal').hidden = true
  await api.open_landscape({
    detail: convert_state.output,
    kind: 'local',
    label: convert_state.output.split('/').pop(),
    scope_id: convert_state.output,
    // Where it came from, so the card can show provenance
    raw_source: convert_state.source,
  })
}

// ------------------------------------------------------ runtime settings

const format_size = (bytes) =>
  bytes == null ? '—' : bytes > 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`

const open_runtime_modal = async () => {
  $('runtime_error').hidden = true
  $('runtime_modal').hidden = false
  await refresh_runtime_modal()
}

const refresh_runtime_modal = async () => {
  const status = $('runtime_status')
  const row = $('runtime_detail_row')
  const build = $('btn_runtime_build')
  const remove = $('btn_runtime_remove')

  status.className = 'banner banner-info'
  status.textContent = 'Checking…'
  row.hidden = true
  remove.hidden = true

  const info = await api.runtime_info()

  // An environment left where 0.4.x kept it. Reported rather than silently
  // stranding ~1.2 GB, but never reused -- it was not built by us.
  const legacy = info.legacy || {}
  $('runtime_legacy_row').hidden = !legacy.exists
  if (legacy.exists) $('runtime_legacy_size').textContent = format_size(legacy.size_bytes)

  if (!info.exists) {
    status.className = 'banner banner-info'
    status.textContent = `Not installed. About 1.3 GB will be downloaded, once. Python ${info.wanted_python} · celldega ${info.wanted_celldega}.`
    build.textContent = 'Set up'
    build.hidden = false
    return
  }

  row.hidden = false
  remove.hidden = false
  $('runtime_versions').textContent = info.packages
    ? `Python ${info.python} · celldega ${info.packages.celldega}`
    : `Python ${info.python || 'unknown'}`
  $('runtime_path').textContent = info.path || ''
  $('runtime_size').textContent = format_size(info.size_bytes)

  // Stale is not broken -- it still runs, but it was built from a different
  // pinned set than this app release expects, so results would not match what
  // the release was tested with.
  if (info.stale) {
    status.className = 'banner banner-error'
    status.textContent = `Needs rebuilding — ${info.stale_reason}.`
    build.textContent = 'Rebuild'
  } else if (!info.usable) {
    status.className = 'banner banner-error'
    status.textContent = 'Installed but not working. Rebuilding should fix it.'
    build.textContent = 'Repair'
  } else {
    status.className = 'banner banner-info'
    status.textContent = 'Ready.'
    build.textContent = 'Rebuild'
  }
  build.hidden = false
}

const runtime_build = async () => {
  const build = $('btn_runtime_build')
  const status = $('runtime_status')
  $('runtime_error').hidden = true

  build.disabled = true
  status.className = 'banner banner-info'
  status.textContent = 'Setting up…'

  const result = await api.setup_python_env()
  build.disabled = false

  if (!result.ok) {
    $('runtime_error').textContent = result.error
    $('runtime_error').hidden = false
    return
  }
  await refresh_runtime_modal()
}

const runtime_remove = async () => {
  const result = await api.remove_python_env()
  if (!result.ok) {
    $('runtime_error').textContent = result.error
    $('runtime_error').hidden = false
    return
  }
  await refresh_runtime_modal()
}

const setup_python_env = async () => {
  const button = $('btn_python_setup')
  const status = $('cgm_python_status')

  button.disabled = true
  status.className = 'banner banner-info'
  status.textContent = 'Setting up…'

  const result = await api.setup_python_env()

  button.disabled = false
  if (!result.ok) {
    status.className = 'banner banner-error'
    status.textContent = result.error
    return
  }
  await refresh_python_status()
}

const close_clustergram_modal = () => { $('cgm_modal').hidden = true }

const generate_clustergram = async () => {
  const ann = state.anndata
  if (!ann) return

  const error_el = $('cgm_error')
  error_el.hidden = true

  const top_raw = $('cgm_top_genes').value.trim()
  const options = {
    anndata_path: ann.path,
    category: $('cgm_category').value,
    zscore: $('cgm_zscore').checked ? 'row' : null,
    top_genes: top_raw ? Number(top_raw) : null,
    dot_plot: $('cgm_dot_plot').checked,
    scope_id: state.scope_id,
    label: state.source ? state.source.label : null,
    dataset: state.source ? dataset_spec() : null,
  }

  const button = $('btn_cgm_generate')
  button.disabled = true
  button.textContent = 'Generating…'

  const result = await api.generate_clustergram(options)

  button.disabled = false
  button.textContent = 'Generate'

  if (!result.ok) {
    error_el.textContent = result.error
    error_el.hidden = false
    return
  }
  close_clustergram_modal()
  if ($('cgm_layout').value === 'separate') {
    await api.open_clustergram_window(result.spec)
  } else {
    await open_linked_clustergram(result.spec)
  }
  await render_saved_clustergrams()
}

const save_signature_table = async () => {
  const spec = state.clustergram
  if (!spec?.anndata_path) return
  const error_el = $('cgm_message')
  error_el.hidden = true
  const result = await api.save_signature_table({
    key: spec.key, category: spec.category,
  })
  if (result.canceled) return
  if (!result.ok) {
    error_el.textContent = result.error
    error_el.hidden = false
    return
  }
  error_el.className = 'banner banner-info'
  error_el.textContent = `Saved ${result.n_rows} × ${result.n_cols} to ${result.out_file}`
  error_el.hidden = false
}

// Apply a selection published by another window in the same scope.
//
// Modern Zarr Landscapes receive Celldega's full click payload. Existing
// DegaFiles and Yearbook controllers keep their legacy selection adapter.
const publish_selection = (entity, values, source_view, click_info) => {
  if (!state.scope_id || (source_view === 'landscape' && state.applying_selection)) return
  const selection = { entity, values, source_view, click_info }
  if (source_view !== 'landscape' && !state.unlink_model) apply_selection(selection)
  api.obs_app.set_channel(state.scope_id, 'selection', selection, window_id)
}

const apply_selection = async (selection) => {
  if (!selection.values || (!selection.values.length && !selection.click_info)) return

  state.applying_selection = (state.applying_selection || 0) + 1
  // Each view exposes a different controller shape for the same two operations
  // -- see future/js_api.md, where a common interface is the third proposal.
  // Until then this branch is the translation layer.
  try {
    const landscape = state.landscape
    if (landscape?.model && selection.click_info) {
      landscape.model.set('update_trigger', selection.click_info)
    } else if (landscape) {
      if (selection.entity === 'gene') {
        await landscape.update_matrix_gene(selection.values[0])
      } else if (selection.entity === 'cell_cluster') {
        if (selection.values.length === 1) await landscape.update_matrix_col(selection.values[0])
        else await landscape.update_matrix_dendro_col(selection.values)
      }
    }

    const yearbook = state.yearbook
    if (yearbook) {
      if (selection.entity === 'gene' && typeof yearbook.update_gene === 'function') {
        await yearbook.update_gene(selection.values[0])
      } else if (
        selection.entity === 'cell_cluster' &&
        typeof yearbook.update_cluster === 'function'
      ) {
        await yearbook.update_cluster(selection.values[0])
      }
    }
  } catch (err) {
    console.log(`[link] could not apply selection: ${err && err.message}`)
  } finally {
    state.applying_selection -= 1
  }
}

// ----------------------------------------------------------- clerk case

// A saved conversation with Clerk, Celldega's AI tool, shown with the Landscape
// and Clustergram it is about. It is read, not asked: following its links
// changes the views, and needs neither Python nor Claude.
//
// The conversation is a pane beside the views ('merged') or a window of its own
// ('panel', with the views in a 'views' window). Either way the panel and the
// views exchange the same requests; connect_views decides how they travel.

const publish_to_scope = (channel) => (message) => {
  if (state.scope_id) api.obs_app.set_channel(state.scope_id, channel, message, window_id)
}

// Connect whatever this window now holds. Called whenever a view or the panel
// is drawn again or closed, since each time its model is a new one.
//   - a panel here is linked to the views here, and reaches the rest through
//     the scope's channels;
//   - the views here answer a panel in another window too (one left open
//     after its conversation was brought back here still works).
const connect_views = () => {
  state.clerk_link?.stop()
  state.views_link?.stop()
  const views = { landscape: state.landscape, clustergram: state.clustergram_view }
  state.clerk_link = state.clerk
    ? connect_clerk(celldega, state.clerk, views, publish_to_scope(REQUEST_CHANNEL)) : null
  state.views_link = serve_views(views, publish_to_scope(RESULT_CHANNEL))
  // Clerk asked live links the names of the views as they are now, and says
  // what of them a question sends
  state.clerk_live?.panel?.refresh_names()
  show_live_notice()
}

const drop_clerk_panel = () => {
  try { state.clerk?.finalize?.() } catch { /* closing must not fail */ }
  state.clerk = null
  // Clerk asked live draws in the same place, and is closed on its own terms
  if (!state.clerk_live) $('clerk_panel').replaceChildren()
}

const teardown_clerk = () => {
  // Overtakes a case still loading, so that it does not appear after this
  state.clerk_request_id = (state.clerk_request_id || 0) + 1
  drop_clerk_panel()
  state.clerk_layout = null
  $('btn_cgm_clerk').hidden = true
  connect_views()
}

// `sub` is text, or text and `{ code }` parts (a command to type); `actions`
// names the buttons to offer under it.
const CLERK_ACTIONS = { runtime: 'btn_clerk_runtime', install: 'btn_clerk_install', retry: 'btn_clerk_retry' }
const show_clerk_status = (text, sub = '', { loading = true, actions = [] } = {}) => {
  $('clerk_status_text').textContent = text
  $('clerk_status_sub').replaceChildren(...[sub].flat().map((part) => {
    if (typeof part === 'string') return document.createTextNode(part)
    const code = document.createElement('code')
    code.textContent = part.code
    return code
  }))
  $('clerk_spinner').hidden = !loading
  for (const [name, id] of Object.entries(CLERK_ACTIONS)) $(id).hidden = !actions.includes(name)
  $('clerk_status_actions').hidden = !actions.length
  $('clerk_status').hidden = false
}

// Whether a window holding this case's views is open: without one, the links
// of a conversation in a window of its own have nothing to change.
const CLERK_VIEW_LAYOUTS = ['merged', 'views']
const refresh_clerk_message = async () => {
  if (state.clerk_layout !== 'panel') {
    $('clerk_message').hidden = true
    return
  }
  const snapshot = await api.obs_app.snapshot()
  if (state.clerk_layout !== 'panel') return
  const has_views = Object.entries(snapshot?.windows || {}).some(([id, win]) =>
    id !== window_id && win && win.scope_id === state.scope_id &&
    CLERK_VIEW_LAYOUTS.includes(CLERK_LAYOUTS[win.gallery]))
  $('clerk_message_text').textContent =
    'The Landscape and Clustergram this conversation is about are not open, so its links have nothing to show.'
  $('clerk_message').hidden = has_views
}

const render_clerk_panel = async (conversation) => {
  const request_id = state.clerk_request_id
  drop_clerk_panel()
  show_clerk_status('Loading the conversation…')
  // The panel takes its container's width and a height in pixels
  const box = $('clerk_scroll').getBoundingClientRect()
  const panel = await celldega.clerk($('clerk_panel'), {
    conversation,
    width: 0,
    height: Math.max(320, Math.floor(box.height)),
    // The status above is the loading mark while it renders
    loading: false,
  })
  if (state.clerk_request_id !== request_id) { panel.finalize?.(); return }
  state.clerk = panel
  $('clerk_status').hidden = true
  connect_views()
}

// `view` carries what the scientist changed on the Clustergram (its marker
// level and mode) across a redraw.
const open_clerk_case = async (layout, view = {}) => {
  const request_id = state.clerk_request_id = (state.clerk_request_id || 0) + 1
  const stale = () => state.clerk_request_id !== request_id
  const gallery = Object.keys(CLERK_LAYOUTS).find((id) => CLERK_LAYOUTS[id] === layout)

  // A saved conversation takes the pane Clerk asked live would use
  close_live_clerk({ redraw: false })
  set_clerk_toolbar('saved')
  state.gallery = gallery
  state.clerk_layout = layout
  state.scope_id = clerk_case.scope_id
  if (layout === 'views') drop_clerk_panel()
  $('clerk_label').textContent = 'Clerk'
  $('clerk_detail').textContent = `${clerk_case.label} · saved conversation`
  set_pills('clerk_pills', ['Read-only'])
  $('btn_clerk_separate').hidden = layout !== 'merged'
  $('clerk_message').hidden = true
  $('btn_clerk_views').hidden = false
  if (layout !== 'views') show_clerk_status('Loading the conversation…')
  show_view(layout === 'panel' ? 'clerk_view' : 'linked_view')
  // Said before anything loads, so the case's other window finds this one
  api.obs_app.set_window(window_id, {
    title: `${clerk_case.label} — ${layout === 'panel' ? 'Clerk' : 'Clerk case'}`,
    view_type: 'gallery', gallery, scope_id: state.scope_id, label: clerk_case.label,
  })

  let conversation = state.clerk_conversation
  let failure = null
  if (!conversation) {
    try {
      conversation = await fetch_conversation(clerk_case.conversation_url)
    } catch (err) {
      failure = err
    }
    if (stale()) return
    state.clerk_conversation = conversation
  }

  // The views first, then the conversation, so its links reach views that are
  // ready for them. Without the conversation they still open, unlabelled.
  if (layout !== 'panel') {
    await open_linked_clustergram({ ...clustergram_spec(clerk_case, conversation), ...view })
    if (stale()) return
  }
  if (layout === 'views') return

  if (!conversation) {
    show_clerk_status('Could not load the conversation',
      `${failure.message}. It is read from Hugging Face, so check the connection and reopen the example.`,
      { loading: false })
    return
  }
  try {
    await render_clerk_panel(conversation)
  } catch (err) {
    if (stale()) return
    show_clerk_status('Could not show the conversation', err.message || String(err), { loading: false })
    return
  }
  if (!stale()) await refresh_clerk_message()
}

// What the scientist set on the Clustergram, to keep when it is drawn again
// (nothing while there is no Clustergram: its spec's own settings then stand)
const clustergram_view_settings = () => {
  const model = state.clustergram_view?.model
  return model ? { rank_dim: model.get('rank_dim'), viz_mode: model.get('viz_mode') } : {}
}

// The conversation moves to a window of its own; the views stay here.
const separate_clerk = async () => {
  const view = clustergram_view_settings()
  await api.open_gallery_window({ gallery: 'clerk_atera_kidney_panel', width: 560, height: 940 })
  await open_clerk_case('views', view)
}

// ----------------------------------------------------------- live clerk

// Clerk asked live: a pane beside the window's views, in which the scientist
// asks about what they show. Clerk sees a screenshot and a summary of each
// view, can look things up (markers, Enrichr, PubMed) and can change the views.
//
// Its workflow and model calls run in the app's Clerk host, which reaches
// Claude through the `claude` command-line tool and the login it has (see
// clerk_live.mjs, src/clerk_sessions.js and python/clerk_host.py). What the
// pane shows until that works -- no analysis runtime, no CLI, not signed in --
// says what to do about it.

// What leaves the computer with a question, said before one is asked. A
// Landscape is sent as a screenshot and a summary (its camera, the clusters
// and genes in view); a Clustergram as a summary only (its genes, groups and
// values): its picture in the conversation is for the scientist.
const live_notice = () => {
  const { landscape, clustergram } = live_views()
  const sent = landscape
    ? `a screenshot of the Landscape and a summary of what ${clustergram ? 'both views show' : 'it shows'}`
    : 'a summary of what the Clustergram shows'
  return `Each question goes to Claude through your own Claude login, with ${sent}, ` +
    'and counts toward your Claude usage.'
}

const show_live_notice = () => {
  const { landscape, clustergram } = live_views()
  // Not while the views are being drawn again
  if (state.clerk_live && (landscape || clustergram)) $('clerk_message_text').textContent = live_notice()
}

// The views Clerk can read and change: those with Celldega's view API
const live_views = () => {
  const usable = (view) => (view && typeof view.snapshot === 'function' ? view : null)
  return { landscape: usable(state.landscape), clustergram: usable(state.clustergram_view) }
}

// Which data the window shows: a conversation is about that, and ends when
// the window shows other data. Adding or removing a Clustergram of the same
// dataset keeps it.
const view_key = () => {
  if (state.source) return `dataset:${scope_id_for(state.source) || state.source.label || ''}`
  const spec = state.clustergram
  return spec ? `clustergram:${spec.key || spec.url || `${spec.base_url || ''}/${spec.name || ''}`}` : null
}

const sync_live_clerk = () => {
  if (state.clerk_live && state.clerk_live.key !== view_key()) close_live_clerk({ redraw: false })
}

// What the views show, kept across a redraw: a view is built for one size, so
// a pane that changes width means building it again.
const capture_view_states = () => {
  const saved = {}
  for (const [name, view] of Object.entries(live_views())) {
    try {
      if (view?.get_replay_state) saved[name] = view.get_replay_state()
    } catch {
      // A view that cannot say what it shows starts over
    }
  }
  return saved
}

const restore_view_states = async (saved) => {
  const views = live_views()
  for (const name of ['clustergram', 'landscape']) {
    if (!saved[name] || !views[name]?.apply_state) continue
    // A Clustergram's camera is in pixels of the canvas it was on
    const { view: _camera, ...settings } = saved[name]
    try {
      await views[name].apply_state(name === 'clustergram' ? settings : saved[name])
    } catch (err) {
      console.log(`[clerk] the ${name} was drawn again without its earlier state: ${err && err.message}`)
    }
  }
}

// Draw the window's views again at the size their panes have now.
const redraw_views = async () => {
  if (state.linked && state.clustergram) {
    await open_linked_clustergram({ ...state.clustergram, ...clustergram_view_settings() })
  } else if (state.view === 'cgm_view' && state.clustergram) {
    await render_clustergram({ ...state.clustergram, ...clustergram_view_settings() })
  } else if (state.source) {
    await load_dataset(state.source, { linked: state.linked })
  }
}

const redraw_keeping_views = async () => {
  const saved = capture_view_states()
  await redraw_views()
  await restore_view_states(saved)
}

// The Clerk pane's own buttons: a saved conversation's, or live Clerk's
const set_clerk_toolbar = (mode) => {
  const live = mode === 'live'
  $('btn_clerk_back').hidden = live
  if (live) $('btn_clerk_separate').hidden = true
  $('btn_clerk_close').hidden = !live
  $('btn_clerk_stop').hidden = true
  $('btn_clerk_new').hidden = true
  for (const id of ['btn_clerk', 'btn_cgm_ask_clerk']) $(id).setAttribute('aria-pressed', String(live))
}

const sync_clerk_buttons = () => {
  const panel = state.clerk_live?.panel
  if (!panel) return
  $('btn_clerk_stop').hidden = !panel.is_pending()
  $('btn_clerk_new').hidden = panel.is_pending() || !panel.has_messages()
}

const clerk_panel_height = () => Math.max(320, Math.floor($('clerk_scroll').getBoundingClientRect().height))

// What stands between the scientist and asking, if anything.
const show_live_status = () => {
  const live = state.clerk_live
  if (!live) return
  const status = live.status
  if (!status || status.state === 'starting') {
    // A host started again after a Stop does not cover the conversation
    if (!live.was_ready) show_clerk_status('Starting Clerk…', 'Loading Celldega in the analysis runtime')
    return
  }
  if (status.state === 'no_runtime') {
    return show_clerk_status('Clerk needs the analysis runtime',
      'Clerk runs in Python with Celldega: the runtime the Clustergram and conversion features use. ' +
      'Set it up, then check again.', { loading: false, actions: ['runtime', 'retry'] })
  }
  if (status.state !== 'ready') {
    // Most often the runtime's doing (a Celldega too old to have Clerk, say)
    return show_clerk_status('Clerk could not start', status.error || 'Its process ended.',
      { loading: false, actions: ['runtime', 'retry'] })
  }
  const claude = status.claude || {}
  if (!claude.available) {
    return show_clerk_status('Claude Code was not found', [
      'Clerk asks Claude through Claude Code’s command-line tool and the login it has, so it needs no ' +
      'API key. Install Claude Code, run ', { code: 'claude' }, ' once in a terminal to sign in, then check again.',
    ], { loading: false, actions: ['install', 'retry'] })
  }
  if (!claude.logged_in) {
    return show_clerk_status('Sign in to Claude', [
      'Open a terminal, run ', { code: 'claude auth login' }, ' and sign in through the page it opens, ' +
      'then check again. The login stays with Claude Code: the app never sees or stores it.',
    ], { loading: false, actions: ['retry'] })
  }
  live.was_ready = true
  $('clerk_status').hidden = true
}

// A question waits for a host that is starting: when Clerk is opened, and
// again after a Stop, which ends the host and starts another.
const host_settled = async (live) => {
  while (state.clerk_live === live && (!live.status || live.status.state === 'starting')) {
    await new Promise((resolve) => live.waiting.push(resolve))
  }
}

const settle_host = (live) => {
  for (const resolve of live.waiting.splice(0)) resolve()
}

// The host's own events for this window (see src/clerk_sessions.js).
const on_clerk_event = (event) => {
  const live = state.clerk_live
  if (!live) {
    // A host whose pane has closed still gets its answer, so its question ends
    if (event.type === 'request') {
      api.clerk.reply({ session: event.session, id: event.id, error: 'Clerk was closed' }).catch(() => {})
    }
    return
  }
  if (event.type === 'status') {
    live.status = event
    if (event.state !== 'starting') settle_host(live)
    show_live_status()
    return
  }
  if (event.type === 'exit') {
    live.status = { state: 'failed', error: event.error || 'Its process ended unexpectedly.' }
    settle_host(live)
  }
  live.panel?.deliver(event)
  if (event.type === 'exit') show_live_status()
  sync_clerk_buttons()
}

// Start this window's host, or start it again. Resolves once it has said
// whether it is ready.
const start_clerk_host = async (live, { restart = false } = {}) => {
  live.status = null
  if (restart) {
    live.was_ready = false
    await api.clerk.close()
  }
  show_live_status()
  const status = await api.clerk.start()
  if (state.clerk_live !== live) return
  // The answer to start says as much as its first event does
  if (!live.status || status.state !== 'starting') {
    live.status = status
    if (status.state !== 'starting') settle_host(live)
    show_live_status()
  }
}

const open_live_clerk = async () => {
  if (state.clerk_live || state.clerk_layout || !CLERK_HOSTS.includes(state.view)) return
  const live = state.clerk_live = {
    panel: null,
    status: null,
    key: view_key(),
    was_ready: false,
    // Questions waiting for the host to have started
    waiting: [],
  }
  set_clerk_toolbar('live')
  $('clerk_label').textContent = 'Clerk'
  $('clerk_detail').textContent = 'asks Claude about these views'
  set_pills('clerk_pills', [])
  show_live_notice()
  $('btn_clerk_views').hidden = true
  $('clerk_message').hidden = false
  $('clerk_panel').replaceChildren()

  // Python takes a few seconds to load Celldega: begun now, while the views
  // are drawn again beside the new pane
  const starting = start_clerk_host(live)
  const saved = capture_view_states()
  show_view(state.view)
  await redraw_views()
  if (state.clerk_live !== live) return
  await restore_view_states(saved)
  if (state.clerk_live !== live) return

  let celldega_version = ''
  try { celldega_version = (await api.get_versions()).celldega_js || '' } catch { /* only for a saved file */ }
  const panel = await create_live_clerk({
    celldega,
    el: $('clerk_panel'),
    api: {
      ...api.clerk,
      // A question asked while the host starts (again) waits for it
      ask: async (payload) => { await host_settled(live); return api.clerk.ask(payload) },
      resume: async (payload) => { await host_settled(live); return api.clerk.resume(payload) },
      reset: async () => { await host_settled(live); return api.clerk.reset() },
    },
    get_views: live_views,
    height: clerk_panel_height(),
    celldega_version,
    on_change: (what) => {
      sync_clerk_buttons()
      // A question that failed for want of a login: the host is asked again,
      // and the pane then says how to sign in
      if (what === 'login') api.clerk.refresh()
    },
  })
  if (state.clerk_live !== live) { panel.finalize(); return }
  live.panel = panel
  panel.model.on('change:messages', sync_clerk_buttons)
  await starting
}

// `redraw: false` when the caller is about to draw the views itself.
const close_live_clerk = async ({ redraw = true } = {}) => {
  const live = state.clerk_live
  if (!live) return
  state.clerk_live = null
  settle_host(live)
  live.panel?.finalize()
  api.clerk.close().catch(() => {})
  $('clerk_panel').replaceChildren()
  $('clerk_message').hidden = true
  $('clerk_status').hidden = true
  set_clerk_toolbar('saved')
  if (!redraw) {
    if (CLERK_HOSTS.includes(state.view)) show_view(state.view)
    return
  }
  const saved = capture_view_states()
  show_view(state.view)
  await redraw_views()
  await restore_view_states(saved)
}

const toggle_live_clerk = () => (state.clerk_live ? close_live_clerk() : open_live_clerk())

// "Check again": after the scientist set up the runtime, installed Claude
// Code or signed in.
const retry_live_clerk = async () => {
  const live = state.clerk_live
  if (!live) return
  const signed_out = live.status?.state === 'ready' && live.status.claude?.available
  // Whether it is signed in, the running host can find out; anything else
  // (a runtime, a CLI installed since) needs a host started afresh
  if (signed_out) {
    show_clerk_status('Checking…')
    await api.clerk.refresh()
  } else {
    await start_clerk_host(live, { restart: true })
  }
}

// ------------------------------------------------------------ status ui

const show_status = (text, sub = '', { spinner = true, dismissable = false } = {}) => {
  $('status_text').textContent = text
  $('status_sub').textContent = sub
  $('status_spinner').hidden = !spinner
  $('status_dismiss').hidden = !dismissable
  $('viewer_status').hidden = false
}

const hide_status = () => { $('viewer_status').hidden = true }

const show_start_error = (message) => {
  const el = $('start_error')
  el.textContent = message
  el.hidden = !message
}

// ----------------------------------------------------------- navigation

const show_start = () => {
  clearTimeout(state.resize_timer)
  state.linked_request_id = (state.linked_request_id || 0) + 1
  state.matrix_render_id = (state.matrix_render_id || 0) + 1
  teardown_viewer()
  show_view('start_screen')
  state.source = null
  state.scope_id = null
  state.linked = false
  state.gallery = null
  state.clustergram_view?.finalize?.()
  state.clustergram_view = null
  state.clustergram = null
  close_live_clerk({ redraw: false })
  teardown_clerk()
  render_saved_clustergrams()
  // An attached AnnData belongs to the dataset it was attached to
  state.anndata = null
  $('color_by_wrap').hidden = true
  api.obs_app.set_window(window_id, {
    title: 'Celldega',
    view_type: null,
    label: null,
    scope_id: null,
    // Or a window reloaded on its start screen would reopen its last example
    gallery: null,
  })
}

const show_viewer = (source) => {
  show_start_error('')
  show_view(state.linked ? 'linked_view' : 'viewer')
  $('viewer_label').textContent = source.label
  $('viewer_detail').textContent = source.detail
  // A saved Clerk conversation has the Clerk pane already
  $('btn_clerk').hidden = Boolean(state.clerk_layout)
  set_pills('viewer_pills', [])
}

const set_viewer_pills = (items) => set_pills('viewer_pills', items)

const teardown_viewer = () => {
  state.unlink_model?.()
  state.unlink_model = null
  if (state.cleanup) {
    try {
      if (typeof state.cleanup === 'function') state.cleanup()
      else if (typeof state.cleanup.finalize === 'function') state.cleanup.finalize()
    } catch {
      // A failed teardown should not block navigating away
    }
    state.cleanup = null
  }
  state.landscape = null
  if (state.yearbook) state.yearbook.finalize?.()
  state.yearbook = null
  $('landscape').innerHTML = ''
  connect_views()
}

// ------------------------------------------------------------- load flow

const load_dataset = async (source, { linked = false } = {}) => {
  if (!linked && state.linked) {
    state.clustergram_view?.finalize?.()
    state.clustergram_view = null
    state.clustergram = null
    state.matrix_render_id = (state.matrix_render_id || 0) + 1
  }
  // A dataset opened on its own replaces a Clerk case and its conversation
  if (!linked) teardown_clerk()
  state.linked = linked
  state.source = source
  // A live Clerk conversation about other data ends before this one is laid out
  sync_live_clerk()
  show_viewer(source)
  teardown_viewer()
  show_status('Loading dataset…', source.detail)

  state.scope_id = scope_id_for(source)
  if (source.landscape_options) {
    // These examples take no AnnData, so its buttons are gone from the start
    $('btn_attach_anndata').hidden = true
    $('btn_clustergram').hidden = true
    $('color_by_wrap').hidden = true
    try {
      const width = $('landscape').clientWidth
      const height = Math.max(300, $('landscape').clientHeight - 100)
      const landscape = await celldega.landscape($('landscape'), {
        ...source.landscape_options,
        // An example that names its extent opens on the whole of it
        ...fit_view(source.fit, width, height),
        width,
        height,
      })
      if (state.source !== source) { landscape.finalize?.(); return }
      state.landscape = landscape
      state.cleanup = landscape
      connect_views()
      hide_status()
      set_viewer_pills(source.pills || ['Single-cell UMAP', 'Streamed from Hugging Face'])
      await api.obs_app.set_window(window_id, {
        title: `${source.label} — Celldega`, view_type: state.linked ? 'linked' : 'gallery',
        scope_id: state.scope_id, gallery: state.gallery,
      })
    } catch (err) {
      if (state.source !== source) return
      show_status(`Could not load ${source.label || 'the atlas'}`, err.message, { spinner: false, dismissable: true })
    }
    return
  }
  $('btn_attach_anndata').hidden = false
  render_color_by_options()
  const do_fetch = make_fetcher(source.creds)

  let resolved
  try {
    resolved = await resolve_base_url(source, do_fetch)
  } catch (err) {
    // 401/403 is an access problem, not a wrong path -- saying "check the URL"
    // sends people looking in the wrong place.
    const denied = err.status === 403 || err.status === 401
    const had_creds = Boolean(source.creds && source.creds.accessKeyId)

    let hint
    if (denied && source.creds_from_session) {
      // Reused credentials no longer work -- most likely an expired STS token.
      // Drop them so the next attempt prompts for fresh ones.
      await api.forget_session_creds(source.detail).catch(() => {})
      hint =
        'The credentials saved earlier in this session no longer work — they have most likely ' +
        'expired. They have been discarded; reopen the dataset with File > Open Remote URL to ' +
        'enter fresh ones.'
    } else if (denied && had_creds) {
      hint =
        'Access denied. The credentials were rejected, or they lack permission for this bucket. ' +
        'Check the key and secret, include a session token if they are temporary, and note that ' +
        'buckets outside us-east-1 are not supported yet.'
    } else if (denied) {
      hint =
        'Access denied. This dataset looks private -- reopen it with File > Open Remote URL and ' +
        'fill in the S3 credentials section.'
    } else {
      hint = 'Check the URL points at the folder containing landscape_parameters.json.'
    }

    show_status('Could not reach that dataset', `${err.message}. ${hint}`, {
      spinner: false,
      dismissable: true,
    })
    return
  }

  if (state.source !== source) return
  const { base_url, manifest, via_proxy } = resolved
  const technology = manifest.technology || 'unknown'

  if (ORBIT_TECHNOLOGIES.includes(technology)) {
    show_status(
      'Not supported yet',
      `This is a "${technology}" dataset, which uses the 3D orbit view. Celldega App v0.1.0 renders 2D Landscape datasets only.`,
      { spinner: false, dismissable: true }
    )
    return
  }

  const el = $('landscape')
  const view_width = el.clientWidth
  const view_height = el.clientHeight

  // Fetched only for the dimensions pill -- the camera is auto-fit by celldega
  // eslint-disable-next-line no-unused-vars
  const image_name = manifest.image_info?.[0]?.name
  const dims = image_name ? await fetch_image_dimensions(base_url, image_name, do_fetch) : null
  const { ini_x, ini_y, ini_z, ini_zoom } = AUTO_FIT_VIEW

  const pills = [technology]
  if (dims) pills.push(`${dims.width.toLocaleString()} × ${dims.height.toLocaleString()} px`)
  if (via_proxy) pills.push('proxied')
  if (source.kind === 'authenticated') pills.push('S3 auth')
  if (state.anndata && state.anndata.stats) {
    const s = state.anndata.stats
    pills.push(`${state.anndata.column} · ${s.n_categories} categories`)
    pills.push(`${s.n_obs.toLocaleString()} annotated cells`)
  }
  set_viewer_pills(pills)

  show_status('Rendering…', 'Fetching tiles and cell metadata')

  try {
    const creds = source.creds || {}
    const model = make_standalone_model()
    const meta = (state.anndata && state.anndata.meta) || {
      meta_cell: {},
      meta_cell_attr: [],
      meta_cluster: {},
      meta_cluster_attr: [],
    }

    if (technology === 'h&e') {
      state.cleanup = await celldega.landscape_h_e(
        model,
        el,
        base_url,
        '',
        ini_x,
        ini_y,
        ini_z,
        ini_zoom,
        '',
        view_width,
        view_height,
        creds
      )
    } else {
      // Positional call into Celldega.js. Kept in this single place on purpose:
      // when the upstream API moves to an options object, this is the only
      // call site that changes. See future/js_api.md.
      state.cleanup = await celldega.landscape_ist(
        el,
        model,
        '',            // token
        ini_x,
        ini_y,
        ini_z,
        ini_zoom,
        base_url,
        '',            // dataset_name
        0.25,          // trx_radius
        view_width,
        view_height,
        // Empty means celldega fetches cell metadata from base_url itself.
        // When an AnnData is attached these carry its categories instead.
        meta.meta_cell,
        meta.meta_cell_attr,
        meta.meta_cluster,
        meta.meta_cluster_attr,
        {},            // umap
        {},            // nbhd
        false,         // nbhd_edit
        'spatial',     // landscape_state
        'default',     // segmentation
        creds
      )
    }
    // landscape_ist returns a controller, not just a teardown handle:
    // update_matrix_gene / update_matrix_col / update_matrix_dendro_col drive a
    // rendered Landscape from outside, and on_*_select report back. This is the
    // same surface the Python widgets link through.
    state.landscape = state.cleanup

    if (state.landscape && typeof state.landscape.on_gene_select === 'function') {
      const publish = (entity, values) => publish_selection(entity, values, 'landscape')
      state.landscape.on_gene_select((gene) => publish('gene', [gene]))
      state.landscape.on_cluster_select((cluster) => publish('cell_cluster', [cluster]))
      state.landscape.on_clusters_select((clusters) => publish('cell_cluster', clusters))
    }

    hide_status()
    record_recent(source)

    // Publish what this window is showing. Per-window state, so opening a
    // different dataset in another window does not disturb this one.
    state.scope_id = scope_id_for(source)

    api.obs_app.set_window(window_id, {
      title: `${source.label} — Celldega`,
      view_type: 'landscape',
      label: source.label,
      detail: source.detail,
      technology,
      scope_id: state.scope_id,
      landscape: dataset_spec(),
    })
  } catch (err) {
    show_status('Failed to render dataset', String(err && err.message ? err.message : err), {
      spinner: false,
      dismissable: true,
    })
  }
}

const record_recent = (source) => {
  if (source.kind === 'demo') return
  api.add_recent({
    kind: source.kind,
    label: source.label,
    detail: source.detail,
    // A file path, not a secret, so unlike credentials this is safe to persist
    // -- and it is what makes a remembered dataset come back already coloured.
    anndata_path: state.anndata ? state.anndata.path : null,
    anndata_column: state.anndata ? state.anndata.column : null,
    // A path, like the AnnData one, so it is safe to persist and gives the
    // dataset card provenance after a restart
    raw_source: state.raw_source || null,
  }).then(render_recents).catch(() => {})
}

// -------------------------------------------------------------- open ops

const open_remote_from_modal = async () => {
  const error_el = $('remote_error')
  error_el.hidden = true

  // Validation runs as you type; re-run once here so hitting Enter immediately
  // after typing cannot submit a stale or unchecked value.
  if (!form.validated) await validate_dataset_field()
  if (!form.validated) {
    error_el.textContent = 'Point at a folder or URL containing landscape_parameters.json.'
    error_el.hidden = false
    return
  }

  let source
  if (form.validated.kind === 'remote') {
    source = form.validated.source
  } else {
    const result = await api.reopen_local_path(form.validated.path)
    if (!result.ok) {
      error_el.textContent = result.error
      error_el.hidden = false
      return
    }
    source = result.source
  }

  // Set before loading so the first render is already coloured, rather than
  // drawing once uncoloured and again with the annotation.
  state.anndata = form.anndata
    ? { path: form.anndata.path, info: form.anndata.info, column: form.anndata.info.columns[0].name }
    : null

  close_remote_modal()

  if (state.anndata) {
    const col = await api.anndata_read_column(state.anndata.path, state.anndata.column)
    if (col.ok) {
      state.anndata.meta = build_meta_from_column(col)
      state.anndata.stats = {
        n_obs: col.n_obs,
        n_categories: col.categories.length,
        has_colors: Boolean(col.colors),
        unassigned: col.unassigned,
      }
    } else {
      state.anndata = null
    }
    render_color_by_options()
  }

  await load_dataset(source)
}

const open_remote_url = async (url, label, detail, kind) => {
  const result = await api.resolve_remote_dataset(url, null)
  if (!result.ok) return show_start_error(result.error)

  await load_dataset({
    ...result.source,
    kind: kind || result.source.kind,
    label: label || result.source.label,
    detail: detail || result.source.detail,
  })
}

const reopen_recent = async (entry) => {
  show_start_error('')

  // Restore the AnnData before rendering, so a remembered dataset comes back
  // already coloured rather than drawing plain and then again with labels.
  // The file may have moved or been regenerated since; that must not block
  // reopening the dataset itself.
  state.anndata = null
  let anndata_warning = ''
  if (entry.anndata_path) {
    const prepared = await prepare_anndata(entry.anndata_path, entry.anndata_column)
    if (prepared.ok) {
      render_color_by_options()
      if (prepared.requested && prepared.requested !== prepared.column) {
        anndata_warning = `“${prepared.requested}” is no longer in that AnnData — coloured by “${prepared.column}” instead.`
      }
    } else {
      anndata_warning = `Could not reattach ${entry.anndata_path.split('/').pop()}: ${prepared.error}`
    }
  }

  if (entry.kind === 'local') {
    // Local mount ids are per-launch, so re-resolve the folder path
    const result = await api.reopen_local_path(entry.detail)
    if (!result.ok) return show_start_error(result.error)
    await load_dataset(result.source)
  } else {
    await open_remote_url(entry.detail, entry.label, entry.detail, entry.kind)
  }

  if (anndata_warning) show_start_error(anndata_warning)
}

// ---------------------------------------------------------------- modal

// The open-dataset form takes a local folder or a remote URL in one field and
// validates it as you type, so a wrong path is obvious before you commit to it
// rather than after a failed load.
const form = { validated: null, anndata: null, validate_token: 0, timer: null }

const looks_remote = (value) => /^https?:\/\//i.test(value.trim())

const set_status = (el_id, text, cls = '') => {
  const el = $(el_id)
  el.textContent = text
  el.className = `field-status${cls ? ' ' + cls : ''}`
}

const set_open_enabled = (enabled) => { $('btn_remote_open').disabled = !enabled }

const validate_dataset_field = async () => {
  const raw = $('remote_url').value.trim()
  form.validated = null
  set_open_enabled(false)

  if (!raw) return set_status('ds_status', '')

  const token = ++form.validate_token
  set_status('ds_status', 'Checking…', 'busy')

  try {
    if (looks_remote(raw)) {
      const creds = read_creds_from_form()
      const result = await api.resolve_remote_dataset(raw, creds)
      if (token !== form.validate_token) return
      if (!result.ok) return set_status('ds_status', result.error, 'bad')

      const do_fetch = make_fetcher(result.source.creds)
      const { manifest } = await resolve_base_url(result.source, do_fetch)
      if (token !== form.validate_token) return

      form.validated = { kind: 'remote', source: result.source }
      set_status('ds_status', `Found ${manifest.technology || 'dataset'} · remote`, 'ok')
    } else {
      const result = await api.validate_local_path(raw)
      if (token !== form.validate_token) return
      if (!result.ok) return set_status('ds_status', result.error, 'bad')

      form.validated = { kind: 'local', path: raw }
      const where = result.nested ? ` · found in ${result.dataset_dir.split('/').pop()}` : ''
      set_status('ds_status', `Found ${result.technology} · local folder${where}`, 'ok')
    }
    set_open_enabled(true)
  } catch (err) {
    if (token !== form.validate_token) return
    set_status('ds_status', String(err.message || err), 'bad')
  }
}

const queue_validation = () => {
  clearTimeout(form.timer)
  form.timer = setTimeout(validate_dataset_field, 450)
}

const read_creds_from_form = () => ({
  accessKeyId: $('remote_access_key').value,
  secretAccessKey: $('remote_secret_key').value,
  sessionToken: $('remote_session_token').value,
})

const browse_dataset_folder = async () => {
  const picked = await api.pick_dataset_folder()
  if (!picked.ok) return
  $('remote_url').value = picked.path
  await validate_dataset_field()
}

const browse_anndata = async () => {
  const result = await api.pick_anndata_file()
  if (result.canceled) return
  if (!result.ok) return set_status('ann_status', result.error, 'bad')

  if (result.columns.length === 0) {
    form.anndata = null
    $('ann_path').value = result.file_name
    $('btn_clear_anndata').hidden = false
    return set_status(
      'ann_status',
      `${result.n_obs.toLocaleString()} cells, but no categorical annotation to colour by`,
      'bad'
    )
  }

  form.anndata = { path: result.path, info: result }
  $('ann_path').value = result.file_name
  $('btn_clear_anndata').hidden = false
  const names = result.columns.map((c) => `${c.name} (${c.n_categories})`).join(', ')
  set_status('ann_status', `${result.n_obs.toLocaleString()} cells · ${names}`, 'ok')
}

const clear_anndata_field = () => {
  form.anndata = null
  $('ann_path').value = ''
  $('btn_clear_anndata').hidden = true
  set_status('ann_status', '')
}

const open_remote_modal = () => {
  $('remote_error').hidden = true
  $('remote_modal').hidden = false
  set_open_enabled(Boolean(form.validated))
  $('remote_url').focus()
}

const close_remote_modal = () => { $('remote_modal').hidden = true }

// ----------------------------------------------------------- card lists

const make_card = ({ name, detail, meta, on_click, on_secondary, secondary_label }) => {
  const card = document.createElement('button')
  card.className = 'card'
  card.type = 'button'

  const name_el = document.createElement('div')
  name_el.className = 'name'
  const swatch = document.createElement('span')
  swatch.className = 'swatch'
  // Text lives in its own span so it can be ellipsised independently of the swatch
  const label_el = document.createElement('span')
  label_el.className = 'label'
  label_el.textContent = name
  name_el.append(swatch, label_el)

  const detail_el = document.createElement('div')
  detail_el.className = 'detail'
  detail_el.textContent = detail

  // Truncated in the card, so expose the full values on hover
  card.title = detail ? `${name}\n${detail}` : name

  card.append(name_el, detail_el)

  if (meta) {
    const meta_el = document.createElement('div')
    meta_el.className = 'meta'
    meta_el.textContent = meta
    card.appendChild(meta_el)
  }

  card.addEventListener('click', on_click)

  if (on_secondary) {
    // A separate control rather than a mode switch: the card itself still does
    // the common thing (open it), and this is the way to inspect instead.
    const link = document.createElement('span')
    link.className = 'card-secondary'
    link.textContent = secondary_label || 'Dataset card'
    link.addEventListener('click', (event) => {
      event.stopPropagation()
      on_secondary()
    })
    card.appendChild(link)
  }

  return card
}

const open_gallery_demo = async (id) => {
  show_start()
  state.gallery = id
  // Said before anything loads: a window reloaded while its example is still
  // loading opens that example again, not the start screen
  api.obs_app.set_window(window_id, { view_type: 'gallery', gallery: id })
  if (id in CLERK_LAYOUTS) {
    await open_clerk_case(CLERK_LAYOUTS[id])
  } else if (id === 'crc_group_landscape') {
    await load_dataset(crc_group_landscape)
  } else if (id === 'tabula_sapiens_linked') {
    await open_linked_clustergram(tabula_clustergram)
  } else {
    await load_dataset({ kind: 'demo', label: 'Tabula Sapiens',
      detail: 'Single-cell atlas · UMAP', base_url: tabula_landscape.zarr_url,
      landscape_options: tabula_landscape })
  }
}

// An example's other way of opening. A Clerk case keeps its views here and
// puts the conversation in a window of its own; anything else opens whole in a
// new window.
const open_gallery_separate = async (id) => {
  if (CLERK_LAYOUTS[id] === 'merged') {
    show_start()
    // This window declares the case before the other one looks for its views
    const views = open_clerk_case('views')
    await api.open_gallery_window({ gallery: 'clerk_atera_kidney_panel', width: 560, height: 940 })
    await views
  } else {
    await api.open_gallery_window({ gallery: id })
  }
}

const open_demo = (demo) => demo.gallery_id
  ? open_gallery_demo(demo.gallery_id)
  : open_remote_url(demo.base_url, demo.label, demo.detail, 'demo')

const render_demos = async () => {
  const demos = await api.get_demo_datasets()
  const grid = $('demos_grid')
  grid.innerHTML = ''
  // The dataset the guided demo tours, for opening it at full size afterwards
  state.default_demo = demos.find((demo) => demo.is_default) || null
  for (const demo of demos) {
    grid.appendChild(
      make_card({
        name: demo.label,
        detail: demo.detail,
        meta: demo.meta || (demo.gallery_id ? 'Streamed from Hugging Face · no Python'
          : demo.is_default ? 'Suggested · streamed from GitHub' : 'Streamed from GitHub'),
        on_click: () => open_demo(demo),
        ...(demo.separate_label ? {
          secondary_label: demo.separate_label,
          on_secondary: () => open_gallery_separate(demo.gallery_id),
        } : {}),
      })
    )
  }
}

const format_when = (timestamp) => {
  if (!timestamp) return ''
  const days = Math.floor((Date.now() - timestamp) / 86400000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 30) return `${days} days ago`
  return new Date(timestamp).toLocaleDateString()
}

const render_recents = async () => {
  const recents = await api.get_recents()
  const section = $('recents_section')
  const grid = $('recents_grid')

  section.hidden = recents.length === 0
  grid.innerHTML = ''

  for (const entry of recents) {
    grid.appendChild(
      make_card({
        name: entry.label,
        detail: entry.detail,
        meta: [
          entry.kind === 'local' ? 'Local folder' : 'Remote',
          entry.anndata_column ? `AnnData · ${entry.anndata_column}` : null,
          format_when(entry.opened_at),
        ]
          .filter(Boolean)
          .join(' · '),
        on_click: () => reopen_recent(entry),
        on_secondary: () => show_dataset_card(entry),
        secondary_label: 'Dataset card →',
      })
    )
  }
}

// ---------------------------------------------------------------- events

const handle_resize = () => {
  // A Clerk case is drawn again as a whole: its panes share the window, and
  // the conversation's panel has a height in pixels too.
  if (state.clerk_layout) {
    clearTimeout(state.resize_timer)
    state.resize_timer = setTimeout(
      () => open_clerk_case(state.clerk_layout, clustergram_view_settings()), 400)
    return
  }

  // Beside Clerk asked live, the views keep what they show: the conversation
  // is about that, and Clerk may have set it up
  if (state.clerk_live) {
    clearTimeout(state.resize_timer)
    state.resize_timer = setTimeout(async () => {
      // The panel first: it is drawn at once, and a view may take seconds
      await state.clerk_live?.panel?.resize(clerk_panel_height())
      await redraw_keeping_views()
    }, 400)
    return
  }

  // A Clustergram redraws from its saved Matrix, so this costs a
  // re-render but no recomputation.
  if (!$('cgm_view').hidden && state.clustergram) {
    clearTimeout(state.resize_timer)
    state.resize_timer = setTimeout(async () => {
      const spec = { ...state.clustergram, ...clustergram_view_settings() }
      if (state.linked) await open_linked_clustergram(spec)
      else await render_clustergram(spec)
    }, 400)
    return
  }

  if (!state.source || $('viewer').hidden) return
  clearTimeout(state.resize_timer)
  // deck.gl is handed explicit pixel dimensions at construction time, so a
  // resize means rebuilding the view. Debounced hard to avoid thrashing
  // during a window drag.
  state.resize_timer = setTimeout(() => load_dataset(state.source), 400)
}

const wire_events = () => {
  $('btn_open_dataset').addEventListener('click', open_remote_modal)
  $('btn_open_clustergram').addEventListener('click', async () => {
    const result = await api.pick_clustergram()
    if (!result.ok) return
    show_start()
    state.scope_id = null
    await render_clustergram(result.spec)
  })
  $('btn_cgm_back').addEventListener('click', show_start)
  $('btn_cgm_link').addEventListener('click', () => open_linked_clustergram(state.clustergram))
  $('btn_cgm_separate').addEventListener('click', async () => {
    await api.open_clustergram_window({ ...state.clustergram, ...clustergram_view_settings() })
    state.unlink_model?.()
    state.unlink_model = null
    state.clustergram_view?.finalize?.()
    state.clustergram_view = null
    state.clustergram = null
    state.linked = false
    // The Landscape left here is an example of its own, where there is one
    if (state.source.landscape_options) state.gallery = state.source.gallery_alone || null
    await load_dataset(state.source)
  })
  $('btn_cgm_export').addEventListener('click', async () => {
    const result = await api.export_clustergram(state.clustergram.key)
    if (result.canceled) return
    $('cgm_message').className = `banner ${result.ok ? 'banner-info' : 'banner-error'}`
    $('cgm_message').textContent = result.ok ? `Saved ${result.path}` : result.error
    $('cgm_message').hidden = false
  })
  $('btn_make_degafiles').addEventListener('click', open_convert_modal)
  $('btn_back').addEventListener('click', show_start)

  $('btn_clerk_back').addEventListener('click', show_start)
  $('btn_clerk_separate').addEventListener('click', separate_clerk)
  $('btn_cgm_clerk').addEventListener('click', () => open_clerk_case('merged', clustergram_view_settings()))
  $('btn_clerk_views').addEventListener('click', () =>
    api.open_gallery_window({ gallery: 'clerk_atera_kidney_views' }))

  // Clerk asked live
  $('btn_clerk').addEventListener('click', toggle_live_clerk)
  $('btn_cgm_ask_clerk').addEventListener('click', toggle_live_clerk)
  $('btn_clerk_close').addEventListener('click', () => close_live_clerk())
  $('btn_clerk_stop').addEventListener('click', () => api.clerk.stop())
  $('btn_clerk_new').addEventListener('click', () => {
    state.clerk_live?.panel?.clear()
    sync_clerk_buttons()
  })
  $('btn_clerk_runtime').addEventListener('click', open_runtime_modal)
  $('btn_clerk_install').addEventListener('click', () => api.open_external('https://claude.com/claude-code'))
  $('btn_clerk_retry').addEventListener('click', retry_live_clerk)
  api.clerk.on_event(on_clerk_event)

  state.guided_demo = create_guided_demo({
    poster: $('btn_demo_play'),
    view: $('demo_view'),
    status: $('demo_status'),
    on_change: (live) => { $('btn_demo_open').hidden = !live },
  })
  $('btn_demo_play').addEventListener('click', () => state.guided_demo.play())
  $('btn_demo_open').addEventListener('click', () => {
    if (state.default_demo) open_demo(state.default_demo)
  })

  $('remote_url').addEventListener('input', queue_validation)
  $('btn_browse_dataset').addEventListener('click', browse_dataset_folder)
  $('btn_browse_anndata').addEventListener('click', browse_anndata)
  $('btn_clear_anndata').addEventListener('click', clear_anndata_field)
  // Credentials change what a remote URL resolves to, so re-check
  for (const id of ['remote_access_key', 'remote_secret_key', 'remote_session_token']) {
    $(id).addEventListener('input', queue_validation)
  }
  $('status_dismiss').addEventListener('click', show_start)

  $('btn_remote_cancel').addEventListener('click', close_remote_modal)
  $('btn_remote_open').addEventListener('click', open_remote_from_modal)
  $('remote_url').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') open_remote_from_modal()
  })

  $('btn_clear_recents').addEventListener('click', async () => {
    await api.clear_recents()
    render_recents()
  })

  $('btn_open_gallery').addEventListener('click', () =>
    api.open_external('https://broadinstitute.github.io/celldega/gallery/')
  )

  $('remote_modal').addEventListener('click', (event) => {
    if (event.target === $('remote_modal')) close_remote_modal()
  })

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    if (!$('remote_modal').hidden) close_remote_modal()
  })

  window.addEventListener('resize', handle_resize)

  // Available from both the start screen and inside a view -- opening a second
  // window is most often wanted while already looking at something
  $('btn_new_window').addEventListener('click', () => api.new_window())
  $('btn_new_window_view').addEventListener('click', () => api.new_window())

  $('btn_attach_anndata').addEventListener('click', attach_anndata)
  $('color_by').addEventListener('change', (event) => apply_color_by(event.target.value))

  $('btn_card_back').addEventListener('click', () => show_view('start_screen'))
  $('btn_card_attach').addEventListener('click', card_attach_anndata)
  $('btn_card_landscape').addEventListener('click', card_open_landscape)
  $('btn_card_yearbook').addEventListener('click', card_open_yearbook)

  // Grid size is fixed at construction, so changing it re-renders. Cheap: the
  // dataset and annotation are already resolved and cached.
  $('yb_grid').addEventListener('change', (event) => {
    if (!state.yearbook_spec) return
    const [rows, cols] = event.target.value.split('x').map(Number)
    render_yearbook({ ...state.yearbook_spec, num_rows: rows, num_cols: cols })
  })
  $('btn_card_clustergram').addEventListener('click', card_generate_clustergram)

  $('btn_clustergram').addEventListener('click', open_clustergram_modal)
  $('btn_cgm_cancel').addEventListener('click', close_clustergram_modal)
  $('btn_cgm_generate').addEventListener('click', generate_clustergram)
  $('btn_cgm_save_table').addEventListener('click', save_signature_table)
  $('btn_python_setup').addEventListener('click', setup_python_env)

  $('btn_convert_close').addEventListener('click', () => { $('convert_modal').hidden = true })
  $('btn_convert_browse_source').addEventListener('click', async () => {
    const picked = await api.pick_raw_folder()
    if (!picked.ok) return
    $('convert_source').value = picked.path
    $('convert_output').value = ''
    await validate_convert_source()
  })
  $('btn_convert_browse_output').addEventListener('click', async () => {
    const picked = await api.pick_output_folder($('convert_output').value)
    if (picked.ok) $('convert_output').value = picked.path
  })
  $('convert_source').addEventListener('input', () => {
    clearTimeout(form.timer)
    form.timer = setTimeout(validate_convert_source, 450)
  })
  $('btn_convert_start').addEventListener('click', start_conversion)
  $('btn_convert_cancel').addEventListener('click', () => {
    if (convert_state.job_id) api.cancel_job(convert_state.job_id)
  })
  $('btn_convert_open').addEventListener('click', open_converted_dataset)
  api.on_job_event(on_job_event)

  $('btn_runtime_close').addEventListener('click', () => { $('runtime_modal').hidden = true })
  $('btn_runtime_build').addEventListener('click', runtime_build)
  $('btn_runtime_remove').addEventListener('click', runtime_remove)
  $('btn_runtime_remove_legacy').addEventListener('click', async () => {
    const result = await api.remove_legacy_python_env()
    if (!result.ok) {
      $('runtime_error').textContent = result.error
      $('runtime_error').hidden = false
      return
    }
    await refresh_runtime_modal()
  })
  $('runtime_modal').addEventListener('click', (event) => {
    if (event.target === $('runtime_modal')) $('runtime_modal').hidden = true
  })

  // Setup takes a minute or two and downloads a lot; silence would read as a hang
  api.on_python_setup_progress((progress) => {
    const status = $('cgm_python_status')
    status.className = 'banner banner-info'
    status.textContent = progress.message
  })
  $('cgm_modal').addEventListener('click', (event) => {
    if (event.target === $('cgm_modal')) close_clustergram_modal()
  })

  api.on_menu_action((action) => {
    if (action === 'open_local' || action === 'open_remote') open_remote_modal()
    if (action === 'close_dataset') show_start()
    if (action === 'runtime_settings') open_runtime_modal()
    if (action === 'convert_degafiles') open_convert_modal()
  })

  // Channel changes arrive from every window; react only to our own scope.
  //
  // This is the seam that will carry Landscape <-> Clustergram / Yearbook
  // linking, and eventually a Jupyter bridge, without any window referencing
  // another. Nothing subscribes yet -- there is only one view type.
  api.obs_app.on_change((change) => {
    // A conversation in a window of its own says so when its views are gone
    if (change.type !== 'channel') {
      if (state.clerk_layout === 'panel') refresh_clerk_message()
      return
    }
    if (change.origin_window_id === window_id) return // ignore our own echo
    if (!state.scope_id || change.scope_id !== state.scope_id) return // different data
    if (!change.value) return

    // A Clerk conversation in another window asking this window's views, and
    // their answers on the way back (clerk_case.mjs)
    if (change.channel === REQUEST_CHANNEL) state.views_link?.deliver(change.value)
    else if (change.channel === RESULT_CHANNEL) state.clerk_link?.deliver(change.value)
    else if (change.channel === 'selection') apply_selection(change.value)
  })
}

// ------------------------------------------------------------------ init

// Attach an .h5ad by path, bypassing the native file dialog. Used by the
// ?dev=1 hook below so the whole colour-by pipeline can be exercised
// automatically -- a native dialog cannot be driven from a test.
const attach_anndata_path = async (file_path) => {
  const info = await api.anndata_inspect(file_path)
  if (!info.ok || info.columns.length === 0) return info
  state.anndata = { path: file_path, info, column: info.columns[0].name }
  render_color_by_options()
  await apply_color_by(state.anndata.column)
  return info
}

const init = async () => {
  if (navigator.userAgent.includes('Mac OS X')) document.body.classList.add('is-mac')

  // Test hook, opt-in via ?dev=1 on the window URL. Not reachable in normal use.
  if (new URLSearchParams(location.search).get('dev') === '1') {
    window.__dev = { state, form, attach_anndata_path, apply_color_by, build_meta_from_column, open_gallery_demo, open_gallery_separate, open_clerk_case, open_live_clerk, close_live_clerk, live_views, render_clustergram, open_linked_clustergram, show_start, apply_selection, generate_clustergram }
  }

  wire_events()
  // A page loaded again has no Clerk pane: a host left from before it goes
  api.clerk.close().catch(() => {})

  // A window opened to show a Clustergram is told so through its own obs_app
  // state, set by main before the page loaded. Reading it here is what lets a
  // second window render something entirely different from the first.
  const own_state = await api.obs_app.get_window(window_id)
  // A Clerk case is more than its linked views, so it reopens as the example
  if (own_state?.view_type && own_state.gallery in CLERK_LAYOUTS) {
    await open_gallery_demo(own_state.gallery)
    return
  }
  if (own_state?.view_type === 'linked' && own_state.clustergram) {
    await open_linked_clustergram(own_state.clustergram)
    return
  }
  if (own_state?.view_type === 'gallery' && own_state.gallery) {
    await open_gallery_demo(own_state.gallery)
    return
  }
  if (own_state && own_state.view_type === 'clustergram' && own_state.clustergram) {
    state.scope_id = own_state.scope_id || null
    await render_clustergram({ ...own_state.clustergram, label: own_state.label })
    return
  }
  if (own_state && own_state.view_type === 'yearbook' && own_state.yearbook) {
    state.scope_id = own_state.scope_id || null
    await render_yearbook({ ...own_state.yearbook, label: own_state.label })
    return
  }
  if (own_state && own_state.view_type === 'landscape' && own_state.landscape) {
    const spec = own_state.landscape
    state.raw_source = spec.raw_source || null
    // reopen_recent owns attaching the AnnData -- it clears state.anndata first,
    // so preparing it here would just be undone.
    await reopen_recent({
      kind: spec.kind,
      label: own_state.label,
      detail: spec.detail,
      anndata_path: spec.anndata_path,
      anndata_column: spec.anndata_column,
    })
    return
  }

  await Promise.all([render_demos(), render_recents(), render_saved_clustergrams()])

  try {
    const versions = await api.get_versions()
    if (versions.celldega_js) {
      $('pill_celldega').textContent = `Celldega.js ${versions.celldega_js}`
    }
    const pill = document.createElement('span')
    pill.className = 'pill'
    pill.textContent = `v${versions.app}`
    $('version_pills').appendChild(pill)
    if (versions.development) {
      const dev = document.createElement('span')
      dev.className = 'pill'
      dev.textContent = 'Development'
      $('version_pills').appendChild(dev)
    }
  } catch {
    // Version pills are decorative
  }
}

init()
