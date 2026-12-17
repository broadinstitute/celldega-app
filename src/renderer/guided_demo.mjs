// The start screen's guided demo: the tour of the Atera kidney Landscape that
// Celldega's documentation plays on its landing page, with the same script and
// the same engine (see docs_demo/README.md).
//
// The documentation loads its Landscape with the page. Here the start screen
// shows a picture of it instead, and the Landscape loads when the play button
// is pressed: the app opens without the network, without a WebGL view, and
// without reading the demo's code, until someone asks for the demo.

// The Landscape's height in px, below its control panel (the documentation's).
const VIEW_HEIGHT = 450

// The documentation's own files, read when the demo is first played.
const load_docs_demo = async () => {
  const [landscape, helpers, engine] = await Promise.all([
    import('./docs_demo/atera_kidney_landscape.js'),
    import('./docs_demo/demo_helpers.js'),
    import('./docs_demo/viz_demo.js'),
  ])
  return {
    make_landscape: landscape.atera_kidney_landscape,
    make_steps: landscape.atera_kidney_demo,
    add_demo: engine.add_demo,
    pace: helpers.DEMO_PACE,
  }
}

/**
 * @param {object} parts
 * @param {HTMLElement} parts.poster - The picture and its play button.
 * @param {HTMLElement} parts.view - Where the Landscape is rendered.
 * @param {HTMLElement} parts.status - Says why the demo could not load.
 * @param {(live: boolean) => void} [parts.on_change] - Called when the live
 *   Landscape appears or goes.
 * @param {() => Promise<object>} [parts.load] - Gives the demo's parts (the
 *   documentation's, unless a test supplies its own).
 */
export const create_guided_demo = ({
  poster, view, status, on_change = () => {}, load: load_parts = load_docs_demo,
}) => {
  let viz = null
  let demo = null
  // Counts loads, so that one overtaken by dispose() is dropped when it lands
  let load = 0

  const say = (text) => {
    status.textContent = text
    status.hidden = !text
  }

  // Back to the picture, with nothing of the Landscape left behind.
  const dispose = () => {
    load += 1
    const was_live = Boolean(viz)
    try { demo?.remove() } catch { /* a demo that will not stop must not block leaving */ }
    try { viz?.finalize?.() } catch { /* nor a view that will not close */ }
    demo = null
    viz = null
    view.replaceChildren()
    view.hidden = true
    poster.hidden = false
    if (was_live) on_change(false)
  }

  // Load the Landscape if it is not there yet, then play from the start.
  const play = async () => {
    if (demo) return demo.play()
    const mine = (load += 1)
    say('')
    poster.hidden = true
    // Shown before rendering: the Landscape is fitted to the width it finds
    view.hidden = false
    try {
      const parts = await load_parts()
      if (mine !== load) return
      const made = await parts.make_landscape(view, {
        height: VIEW_HEIGHT,
        loading_label: 'Loading the Atera kidney section…',
      })
      if (mine !== load) {
        made.finalize?.()
        return
      }
      viz = made
      demo = parts.add_demo(view, viz, parts.make_steps(view, viz), { pace: parts.pace })
      on_change(true)
      // The play button was already pressed, on the picture
      await demo.play()
    } catch (err) {
      if (mine !== load) return
      dispose()
      say(
        `The demo could not load (${err && err.message ? err.message : err}). ` +
          'It streams the dataset from GitHub, so check the connection and try again.'
      )
    }
  }

  return {
    play,
    dispose,
    is_live: () => Boolean(viz),
    // 'idle', 'playing', 'paused', 'resuming' or 'restoring' (the engine's)
    state: () => (demo ? demo.state() : 'idle'),
  }
}
