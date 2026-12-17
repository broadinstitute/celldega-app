// What the built-in examples show: the published stores each one reads and the
// options it opens them with. Every URL names a fixed revision, so data changed
// upstream later cannot alter what this app release shows.

const SUPPORTING_DATA = 'https://huggingface.co/datasets/broadinstitute/Celldega_Supporting_Data/resolve'

// ------------------------------------------------------------ Tabula Sapiens

// The same published stores and initial view as Celldega's Tabula gallery.
const DATA = `${SUPPORTING_DATA}/df537e04ad0e51a91f3d68a53b788efb61552913/Tabula_Sapiens`

export const tabula_landscape = {
  zarr_url: `${DATA}/tabula_sapiens.zarr`,
  zarr_layer: 'log1p_csc',
  gene_signature_url: `${DATA}/tabula_sapiens_cell_type_signatures.zarr`,
  cell_attr: ['cell_type', 'tissue_in_publication', 'compartment'],
  cluster_attr: 'cell_type',
  landscape_state: 'umap',
  dataset_name: 'Tabula Sapiens · All Cells',
  ini_zoom: -4.6, ini_x: 5000, ini_y: 5000,
}

export const tabula_clustergram = {
  url: `${DATA}/tabula_sapiens_cell_type_markers.zarr`,
  label: 'Tabula Sapiens', category: 'cell_type', dot_plot: true, rank_dim: 3,
  scope_id: tabula_landscape.zarr_url,
  dataset: {
    kind: 'remote', detail: tabula_landscape.zarr_url, label: 'Tabula Sapiens',
    landscape_options: tabula_landscape,
    // The example this Landscape is when it is shown without its Clustergram
    gallery_alone: 'tabula_sapiens',
  },
}

// -------------------------------------------------------------- Atera kidney

// The DegaFiles of the Atera kidney section: the default example, the guided
// demo's dataset, and the tissue the Clerk case is about.
export const ATERA_KIDNEY =
  'https://raw.githubusercontent.com/broadinstitute/' +
  'Celldega_Atera_v1_WTA_Kidney_non_diseased_FFPE/' +
  '3a46ab4db67821eef3b8ff8d1c3704fb7b3bb48f'

// The section in image pixels: the middle of its cells, and their extent with a
// margin (the figures Celldega's own Atera kidney pages use).
const ATERA_KIDNEY_SECTION = { center: [28965, 16350], width: 59700, height: 34700 }

/**
 * The camera that shows the whole of `extent` in a view `width` x `height` px,
 * as Landscape options. Without an extent there is nothing to set: Celldega
 * then fits the dataset itself.
 */
export const fit_view = (extent, width, height) => {
  if (!extent || !(width > 0) || !(height > 0)) return {}
  const fit = Math.log2(Math.min(width / extent.width, height / extent.height))
  // A tenth of a zoom level at a time, rounded outwards so nothing is cut off
  return { ini_x: extent.center[0], ini_y: extent.center[1], ini_zoom: Math.floor(fit * 10) / 10 }
}

// ---------------------------------------------------------------- Clerk case

// A conversation with Clerk, Celldega's AI tool for interpreting its
// visualizations, saved with its Clustergram: the case Celldega's gallery
// publishes. Reading it needs neither Python nor Claude -- its links change the
// views, and nothing is sent anywhere.
const CLERK_CASE = `${SUPPORTING_DATA}/ed9aa6291b601f789daf27ea4116a3248a27ccd4/clerk/atera_kidney`

export const clerk_case = {
  label: 'Atera Kidney',
  conversation_url: `${CLERK_CASE}/conversations/conversation.json`,
  // The dataset the conversation is about. Its windows share this scope with
  // any other window over the same tissue, as every view of a dataset does.
  scope_id: ATERA_KIDNEY,
  // The Clustergram's size when the conversation carries no saved view to take
  // it from (see clerk_case.mjs)
  clustergram_size: { width: 400, height: 500 },
  clustergram: {
    url: `${CLERK_CASE}/kidney_leiden_markers.zarr`,
    label: 'Atera Kidney', category: 'leiden', viz_mode: 'dotplot', rank_dim: 10,
    scope_id: ATERA_KIDNEY,
    dataset: {
      kind: 'remote', detail: ATERA_KIDNEY, label: 'Atera Kidney',
      landscape_detail: 'Atera v1 WTA · non-diseased kidney · FFPE',
      pills: ['Xenium', 'Streamed from GitHub'],
      fit: ATERA_KIDNEY_SECTION,
      landscape_options: {
        base_url: ATERA_KIDNEY,
        technology: 'Xenium',
        dataset_name: 'Atera kidney — default clusters',
      },
    },
  },
}

// Where a Clerk case's parts are, by the example opened: everything in one
// window; the two views here with the conversation in a window of its own; or
// that window, holding the conversation alone.
export const CLERK_LAYOUTS = {
  clerk_atera_kidney: 'merged',
  clerk_atera_kidney_views: 'views',
  clerk_atera_kidney_panel: 'panel',
}

// ------------------------------------------------------------ group Landscape

// Three colon cancer sections (the cohort Celldega's group Landscape guide
// shows), each a DegaFiles repository of its own.
const CRC_SECTIONS = [
  ['P1', '5a132909033f194db5c9ec7e3ac84df7d8bc69a4'],
  ['P2', '71c75811db26329bbd1d59b727cf1d9fdf8e6b0b'],
  ['P5', '8344f747086e32c9ea9f900374a603fe22d0cee3'],
].map(([name, commit]) => {
  const outs = `Xenium_V1_Human_Colon_Cancer_${name}_CRC_Add_on_FFPE_outs`
  return {
    url: `https://raw.githubusercontent.com/broadinstitute/celldega_${outs}/${commit}/${outs}`,
    label: name,
    short_label: name,
  }
})

// A group Landscape: several datasets side by side under one camera. Zooming in
// on one, or clicking one of its cells, brings it into focus.
export const crc_group_landscape = {
  kind: 'demo',
  label: 'Colon Cancer cohort',
  detail: 'Xenium V1 · sections P1, P2 and P5 side by side',
  // Not one dataset, so not one dataset's scope: a key of its own
  scope_id: 'celldega-app:example:crc_group_landscape',
  pills: ['Group Landscape', `${CRC_SECTIONS.length} datasets`, 'Streamed from GitHub'],
  landscape_options: {
    technology: 'Xenium',
    base_url: CRC_SECTIONS[0].url,
    base_urls: CRC_SECTIONS,
    grid: [1, CRC_SECTIONS.length],
  },
}
