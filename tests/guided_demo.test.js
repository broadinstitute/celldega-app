// The start screen's guided demo: the files copied from Celldega's
// documentation (src/renderer/docs_demo/), and the module that plays them.
const { test, before } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { JSDOM } = require('jsdom')

const pkg = require('../package.json')
const renderer = path.join(__dirname, '../src/renderer')
const docs_demo = path.join(renderer, 'docs_demo')

// docs/assets/js/ of broadinstitute/celldega at this tag. Replace the files and
// these three values together when the Celldega pin moves (docs_demo/README.md).
const COPIED_FROM = 'v0.30.0'
const CHECKSUMS = {
  'viz_demo.js': '66c045a74f17d9b104f0ddd1bb07801f1b840838c1fe43ba2fbf1789a4de0fc0',
  'demo_helpers.js': 'a30ea276e99d9e30832a04f661decbc7df904e218acfbb8fbaf0b7d40eb638f3',
  'atera_kidney_landscape.js': 'e85540b5311e0ea358257afc846b74c045ad28eac1d447481d5f0820119074be',
}

let create_guided_demo
before(async () => {
  ({ create_guided_demo } = await import(pathToFileURL(path.join(renderer, 'guided_demo.mjs')).href))
})

test('the copied demo files are the documentation\'s, unedited', () => {
  for (const [name, expected] of Object.entries(CHECKSUMS)) {
    // As committed (LF): a Windows checkout may hand the files back with CRLF
    const committed = fs.readFileSync(path.join(docs_demo, name), 'utf8').replace(/\r\n/g, '\n')
    const actual = crypto.createHash('sha256').update(committed).digest('hex')
    assert.equal(actual, expected, `${name} differs from Celldega ${COPIED_FROM}`)
  }
})

test('the copied demo files belong to the pinned Celldega', () => {
  // The demo drives that version's controls and Viz API
  assert.equal(COPIED_FROM, `v${pkg.dependencies.celldega}`,
    'the Celldega pin moved: refresh src/renderer/docs_demo/ (see its README)')
  const readme = fs.readFileSync(path.join(docs_demo, 'README.md'), 'utf8')
  assert.equal(readme.includes(`(\`${COPIED_FROM}\`)`), true)
  assert.equal(readme.includes(`TAG=${COPIED_FROM}`), true)
})

test('the copied demo files reach Celldega only through the app\'s own bundle', () => {
  const imports = (name) => [...fs.readFileSync(path.join(docs_demo, name), 'utf8')
    .matchAll(/^\s*(?:import|export)\b[^'"]*\bfrom\s*['"]([^'"]+)['"]/gm)].map((match) => match[1])
  const local = new Set(['./celldega.js', ...Object.keys(CHECKSUMS).map((name) => `./${name}`)])
  for (const name of Object.keys(CHECKSUMS)) {
    for (const specifier of imports(name)) assert.equal(local.has(specifier), true, `${name} imports ${specifier}`)
  }
  // The one file written for the app stands in for the documentation's bundle
  assert.deepEqual(imports('celldega.js'), ['/vendor/celldega.js'])
})

test('the start screen shows the picture the demo starts from', () => {
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8')
  const dom = new JSDOM(html)
  const picture = dom.window.document.querySelector('#btn_demo_play img')
  assert.equal(fs.existsSync(path.join(renderer, picture.getAttribute('src'))), true)
  assert.equal(dom.window.document.getElementById('demo_view').hidden, true)
  assert.equal(dom.window.document.getElementById('btn_demo_open').hidden, true)
})

// ------------------------------------------------------------- the module

const setup = (t, parts = {}) => {
  const dom = new JSDOM('<button id="poster"></button><div id="view" hidden></div><div id="status" hidden></div>')
  t.after(() => dom.window.close())
  const $ = (id) => dom.window.document.getElementById(id)
  const calls = { loads: 0, landscapes: [], plays: 0, removed: 0, finalized: 0, live: [] }
  const load = async () => {
    calls.loads += 1
    return {
      pace: 1.1,
      make_landscape: async (el, options) => {
        calls.landscapes.push(options)
        el.append(dom.window.document.createElement('canvas'))
        return { finalize: () => { calls.finalized += 1 } }
      },
      make_steps: () => ['step'],
      add_demo: (_el, _viz, steps, options) => {
        calls.demo_options = { steps, ...options }
        return { play: async () => { calls.plays += 1 }, remove: () => { calls.removed += 1 }, state: () => 'playing' }
      },
      ...parts,
    }
  }
  const demo = create_guided_demo({
    poster: $('poster'), view: $('view'), status: $('status'), load,
    on_change: (live) => calls.live.push(live),
  })
  return { demo, calls, poster: $('poster'), view: $('view'), status: $('status') }
}

test('nothing of the demo is loaded until play is pressed', async (t) => {
  const { demo, calls, poster, view } = setup(t)
  assert.equal(calls.loads, 0)
  assert.deepEqual([demo.is_live(), demo.state(), poster.hidden, view.hidden], [false, 'idle', false, true])

  await demo.play()
  assert.equal(calls.loads, 1)
  assert.equal(calls.landscapes[0].height, 450)
  assert.deepEqual(calls.demo_options, { steps: ['step'], pace: 1.1 })
  assert.deepEqual([demo.is_live(), demo.state(), poster.hidden, view.hidden], [true, 'playing', true, false])
  assert.deepEqual(calls.live, [true])
  assert.equal(calls.plays, 1)

  // Played again, the Landscape that is there is used
  await demo.play()
  assert.deepEqual([calls.loads, calls.landscapes.length, calls.plays], [1, 1, 2])
})

test('leaving puts the picture back and closes the Landscape', async (t) => {
  const { demo, calls, poster, view } = setup(t)
  await demo.play()
  demo.dispose()
  assert.deepEqual([calls.removed, calls.finalized], [1, 1])
  assert.deepEqual([demo.is_live(), demo.state(), poster.hidden, view.hidden, view.children.length],
    [false, 'idle', false, true, 0])
  assert.deepEqual(calls.live, [true, false])
  // Harmless with nothing loaded, and it says nothing
  demo.dispose()
  assert.deepEqual(calls.live, [true, false])
  await demo.play()
  assert.equal(calls.landscapes.length, 2)
})

test('a Landscape that arrives after leaving is closed, not shown', async (t) => {
  let arrive
  const { demo, calls, poster, view } = setup(t, {
    make_landscape: () => new Promise((resolve) => { arrive = resolve }),
  })
  const playing = demo.play()
  await new Promise((resolve) => setImmediate(resolve))
  demo.dispose()
  arrive({ finalize: () => { calls.finalized += 1 } })
  await playing
  assert.equal(calls.finalized, 1)
  assert.deepEqual([demo.is_live(), poster.hidden, view.hidden, calls.live.length], [false, false, true, 0])
})

test('a demo that cannot load says why and puts the picture back', async (t) => {
  const { demo, calls, poster, view, status } = setup(t, {
    make_landscape: async () => { throw new Error('Failed to fetch') },
  })
  await demo.play()
  assert.deepEqual([demo.is_live(), poster.hidden, view.hidden, status.hidden], [false, false, true, false])
  assert.match(status.textContent, /could not load \(Failed to fetch\)/)
  assert.deepEqual(calls.live, [])
  // Trying again clears the message
  const again = demo.play()
  assert.equal(status.hidden, true)
  await again
})
