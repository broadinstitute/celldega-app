# Celldega-App

A small desktop application for viewing **DegaFiles / Landscape** datasets with
[Celldega.js](https://github.com/broadinstitute/celldega), on macOS, Windows,
and Linux.

Celldega-App is a **desktop shell around Celldega.js**:

> Open a local or remote DegaFiles / Landscape dataset and explore it — as a
> Landscape, a Clustergram, or a Yearbook — with linked Landscape + Clustergram
> panels in one window or selections shared across separate windows.

No visualization logic is duplicated here — all rendering is Celldega.js.
Viewing never needs Python; analysis (Clustergram signatures, converting raw
Xenium/MERSCOPE output into DegaFiles) uses a Python runtime the app
provisions for itself on request.

## Screenshots

![Linked Tabula Sapiens UMAP and Clustergram](docs/screenshots/tabula-sapiens-linked.png)

Browse the [screenshot gallery](docs/screenshots/README.md) for the start screen,
dataset form, Atera Kidney Landscape, and linked or separate Tabula Sapiens
views. The gallery includes capture metadata and instructions for refreshing
the images.

---

## Install

Get the latest build from the [**Releases page**](../../releases). What changed
in each version is in [CHANGELOG.md](CHANGELOG.md).

**You do not need Node.js, npm, or Python.** The download is fully
self-contained — Node is only needed to build from source.

| Platform | File |
| --- | --- |
| macOS (Apple Silicon *and* Intel) | `Celldega-App-<version>-universal.dmg` |
| Windows | `Celldega-Setup.exe` |
| Linux | *not yet available — see [Scope](#scope)* |

macOS ships a single **universal** DMG that runs natively on both Apple Silicon
and Intel, so there is nothing to choose between.

### macOS

1. Download `Celldega-App-<version>-universal.dmg`
2. **Double-click** the `.dmg`
3. **Drag the Celldega icon onto the Applications folder** in the window that opens
4. Open **Celldega** from Applications
5. You will see a security warning the first time — see below

### macOS: getting past the security warning

On first launch macOS shows:

> **"Apple could not verify 'celldega' is free of malware that may harm your Mac
> or compromise your privacy."**

This is expected. It appears because the app is not yet signed with a paid Apple
Developer certificate — **not** because anything is wrong with it. macOS shows
this for every unsigned app. You only need to do this once; afterwards Celldega
opens normally.

**macOS 15 (Sequoia) and newer** — right-click → Open no longer works here,
Apple removed that shortcut:

1. Click **Done** to dismiss the warning
2. Open  → **System Settings** → **Privacy & Security**
3. Scroll down to the **Security** section. You will see
   *"celldega was blocked to protect your Mac."*
4. Click **Open Anyway**
5. Authenticate with Touch ID or your password
6. Click **Open** on the final confirmation

**macOS 14 (Sonoma) and older:** right-click Celldega in Applications → **Open**
→ **Open**.

<details>
<summary>Terminal alternative (any macOS version)</summary>

If you are comfortable in a terminal, this clears the download flag directly and
skips the prompt entirely:

```sh
xattr -dr com.apple.quarantine /Applications/Celldega.app
```

</details>

### Windows

1. Download and run `Celldega-Setup.exe`
2. SmartScreen will warn that the publisher is unrecognised — click
   **More info** → **Run anyway**
3. The installer completes and launches Celldega

### Why the warnings appear

Both warnings mean the same thing: the app is not code-signed. Signing requires
a paid Apple Developer account ($99/year) and an equivalent certificate on
Windows. Once signed and notarized these prompts disappear for everyone — see
[Code signing](#code-signing).

## Python — only for analysis, never for viewing

**Opening and exploring a dataset needs no Python at all.** Landscapes, image
tiles, cell metadata, and colouring by an AnnData annotation are all handled in
JavaScript and WebAssembly.

Python is used for exactly three things today: computing cluster signatures
for a **Clustergram**, converting raw Xenium/MERSCOPE output into DegaFiles
(**Make DegaFiles**), and running Clerk's workflow when you
[ask Clerk](#asking-clerk). Nothing is installed until you ask for one of them.

### How the app finds a Python

In order of preference:

1. **`CELLDEGA_PYTHON`** — an explicit override, for developing against a local
   celldega.py checkout
2. **The app's managed environment**, if you have created one
3. **`uv python find`**, then `python3` / `python` on your `PATH` —
   *development builds only*; a packaged release never falls back to a system
   Python, so a release always computes against the celldega version it pins

A Python is only used if it has `numpy`, `scipy`, `pandas`, `anndata` and
`celldega`. If one is found but is missing packages, the app says so
specifically — *"Found Python 3.12 at …, but it is missing: celldega"* — rather
than reporting no Python at all.

### The managed environment

If nothing suitable is found, the app creates its own environment with
[uv](https://docs.astral.sh/uv/), installing **the same celldega version as the
pinned celldega.js** from a fully pinned lockfile
([python/requirements.lock](python/requirements.lock)), so the Python and
JavaScript halves cannot drift apart — and two installs of the same app release
always resolve identical package versions.

```
location   ~/Library/Application Support/Celldega/python/   (macOS)
size       ~1.3 GB on disk
time       ~30 seconds, plus download
```

That size is on disk only — it is **not** part of the app download, which stays
around 240 MB. It is created on request, never at install time, and deleting
the directory is a complete uninstall; the app will simply offer to recreate it.
The app also detects a **stale** runtime — one built from a different pinned
set than the running release expects — and offers a rebuild from
`File → Analysis Runtime…`.

`uv` itself is downloaded on demand (pinned version, checksum-verified) the
first time you set up the runtime, and cached alongside it. You do not need uv
installed.

### Using your own Python instead

If you already have an environment with celldega, point at it:

```sh
CELLDEGA_PYTHON=/path/to/your/python npm start
```

Or install celldega into a Python already on your `PATH`:

```sh
pip install celldega
```

### Why not bundle Python?

A bundled scientific stack would add hundreds of megabytes to every download,
including for the majority of users who only ever look at Landscapes — and every
native library in it would need signing for notarization. Discovering or
provisioning a Python keeps the base app small and the "just view my data" case
free of it entirely.

### Updating to a new version

There is no auto-update yet (it requires signing). To update: quit Celldega,
drag `/Applications/Celldega.app` to the Trash, then install the new `.dmg` as
above. Your recent-datasets list is preserved.

If the app keeps showing an old icon after updating, macOS has cached it — run
`killall Dock Finder`.

### Trying it without any data

The start screen opens on a **guided demo**: press play and the tour of an
Atera kidney Landscape from Celldega's documentation runs in place, from the
whole section down to single transcripts. Pause it at any point to explore.
Nothing is fetched until play is pressed.

Below it are example datasets streamed from the
[Celldega gallery](https://broadinstitute.github.io/celldega/gallery/). Click
one to confirm everything works — nothing local needed. Two of them show what
Celldega does beyond a single view:

- **Atera Kidney — Clerk case** — a saved conversation with Clerk, Celldega's
  AI tool for interpreting its visualizations, beside the Landscape and
  Clustergram it is about. Click a gene, a cluster or **Show this view** in the
  conversation and the views follow. The card opens all three in one window;
  **Clerk in a separate window** puts the conversation in a window of its own,
  still linked. It is read-only: reading it needs neither Python nor Claude,
  and nothing is sent anywhere. To ask Clerk questions of your own, see
  [Asking Clerk](#asking-clerk).
- **Colon Cancer — group Landscape** — three sections side by side under one
  camera. Zoom in on one, or click one of its cells, to bring it into focus.

### Opening your own data

- **Local folder** — `File → Open Local Dataset…` (`Cmd/Ctrl+O`). Pick the
  directory containing `landscape_parameters.json`. If you select its parent,
  the app looks one level down for a `*_landscape_files` / `*_outs` directory,
  so pointing at the enclosing dataset folder works too.
- **Remote URL** — `File → Open Remote URL…` (`Cmd/Ctrl+L`). Paste the base URL
  of the directory containing `landscape_parameters.json`. Private S3 buckets
  can be reached by filling in the optional credentials section.

### Asking Clerk

**Ask Clerk**, in a Landscape's or a Clustergram's toolbar, opens Clerk
(Celldega's AI tool for interpreting its visualizations) in a pane beside the
views. Ask about what they show: *what is this cluster?*, *which genes mark the
cells in view?* Clerk answers from the views. While it does, it can look up a
cluster's markers in the Clustergram, test gene lists against Enrichr, search
PubMed, and change the views to show what it means: colour the cells by a
gene, highlight a cluster, zoom the Clustergram to a gene. The genes, clusters
and views an answer cites are links that do the same, and **Return** puts the
views back as you had them. **Save** writes the conversation to a file that
**Open** reads again, here or in a Celldega notebook.

Clerk reaches Claude through [Claude Code](https://claude.com/claude-code)'s
command-line tool and the login it already has. The app needs no API key, and
never sees or stores the login. Clerk needs two things, and its pane says which
is missing:

- **The analysis runtime** (`File → Analysis Runtime…`). Clerk's workflow is
  Celldega's own, and runs in Python.
- **Claude Code, signed in.** Install it and run `claude` once in a terminal.

**What a question sends.** Each question goes to Claude under your own Claude
account and counts toward its usage. It carries your question, the
conversation so far, a screenshot of the Landscape, and a summary of the
views: the clusters and genes in view with their counts and levels, and the
Clustergram's row and column names, groups and displayed values. A Clustergram
is sent as that summary, not as a picture. While answering, Clerk may send
gene lists to Enrichr and search terms to PubMed. Nothing about your data is
sent before you ask. Don't ask about data you may not share with those
services.

Not in the app yet, though Clerk in a notebook has them: labelling the
Clustergram with the cell types Clerk proposes (they are recorded in the
conversation), analysis notebooks, reports, region lookups, the Yearbook, and
sending a saved Snapshot with a question. **Stop** ends the answer in progress;
the next question starts a new session with Claude, which is given the
conversation so far as text.

---

## Running from source

Requires [Node.js](https://nodejs.org/) 18 or newer. Only needed for
development — end users should use a [release build](#install).

```sh
git clone https://github.com/broadinstitute/celldega-app
cd celldega-app
npm ci
npm start
```

## Development install

This checkout pins **Celldega.js 0.30.0** and **celldega.py 0.30.0** — the same
release on npm and PyPI.

To try these changes before a release:

```sh
cd /path/to/celldega-app
npm ci
npm test
npm start
```

Source runs use a separate **Celldega Dev** profile. On macOS this lives at
`~/Library/Application Support/Celldega Dev/`, including its own recents,
saved Clustergrams, and analysis runtime. Your installed release can run beside
it. To use another temporary profile, set `CELLDEGA_USER_DATA=/path/to/profile`.

Try **Atera Kidney** (the first example), then the **Tabula Sapiens** examples
at the end. The linked Tabula example opens a UMAP and marker Clustergram in one
window. Click a gene or cell-type column, then use **Separate window** to test
the same selection linking across windows. These examples need no Python.

For your own dataset, attach an AnnData, choose **Clustergram…**, and select
**Linked in this window** (default) or **Clustergram in a separate window**.
If needed, use **File → Analysis Runtime… → Set up/Rebuild** to provision the
matching Python release. Generated results appear under **Saved Clustergrams**
and reopen after quitting without recomputation. Their numeric data and
clustering do not depend on the original AnnData remaining available.

For an installer rehearsal, run `npm run package` or `npm run make`; output goes
to `out/` or `out/make/`. These commands build locally and do not publish.
The release workflow runs when you push a version tag (or invoke it in GitHub
Actions). Keep the app version unchanged until you are ready to release.

`npm start` **runs the app directly from the source tree** — that is the
development install. Nothing is copied or bundled, so any edit to `src/` shows
up on the next launch, and edits to the renderer (`src/renderer/*`) need only a
window reload with `Cmd/Ctrl+R`.

| You changed | To see it |
| --- | --- |
| `src/renderer/*` (HTML, CSS, app.js) | `Cmd/Ctrl+R` in the window |
| anything else in `src/` (main, preload, obs_app, server, workers) or `python/` | Restart `npm start` |

`View → Toggle Developer Tools` opens the usual Chromium inspector. Renderer
console output and load failures are also echoed to the terminal running
`npm start`, so a renderer error is visible without opening DevTools.

The JavaScript suite runs with `npm test`. To exercise the Python Matrix Zarr
round-trip, the exact table export and the Clerk host (against stand-ins for
the model and the views: it makes no Claude calls), use an environment
containing the pinned celldega — the app's own managed runtime is one:

```sh
/path/to/python -m unittest discover -s tests -p 'test_*.py'
```

### Developing against a local Celldega.js

The app *serves* the Celldega bundle rather than compiling it in, so you can
point it at a local Celldega checkout instead of the pinned npm package:

```sh
# in your celldega checkout -- rebuilds src/celldega/static/celldega.js on change
npm run watch

# in celldega-app, in another terminal
CELLDEGA_JS=../celldega/src/celldega/static/celldega.js npm start
```

The file is read per request, so after a rebuild finishes you just reload the
window (`Cmd/Ctrl+R`) to pick up the new Celldega.js. No reinstall, no
repackaging. The app prints `[celldega] using local build: …` on startup so you
can confirm which bundle is being served.

To go back to the pinned release, drop the environment variable.

### Updating the pinned Celldega

Celldega.js and celldega.py share a version and move together: the app serves
one and computes with the other, and `npm test` fails if the two pins differ.

`celldega` is pinned to an exact version (no caret) so the app never changes
underneath you:

```sh
npm install celldega@<version> --save-exact
```

Then pin the same version in [python/requirements.in](python/requirements.in)
and re-resolve the managed runtime's lockfile. Existing pins are kept where
they still satisfy the new release, so only what has to change does:

```sh
uv pip compile --universal --python-version 3.12 \
  python/requirements.in -o python/requirements.lock
```

`--python-version` matches the CPython the app provisions (`MANAGED_PYTHON_VERSION`
in [src/python_worker.js](src/python_worker.js)); without it the lock depends on
whichever Python the machine resolving it happens to have. Then:

- update the expected version in `tests/clustergram_store.test.js`;
- replace the guided demo's files with the new tag's, and the tag and checksums
  recorded in `tests/guided_demo.test.js`
  ([src/renderer/docs_demo/README.md](src/renderer/docs_demo/README.md) has the
  commands) — the demo drives that version's controls, and `npm test` fails
  until it matches the pin;
- check the Celldega changelog for API changes that reach
  [python/worker.py](python/worker.py) or the renderer, and run both test
  suites.

Installed analysis runtimes are reported as stale after the change and offer to
rebuild.

---

## Building and publishing installers

```sh
npm run make
```

Artifacts land in `out/make/`: `.dmg` and `.zip` on macOS, a Squirrel `.exe` on
Windows, `.deb` / `.rpm` / `.zip` on Linux.

**Electron Forge only builds for the platform it runs on.** To produce all of
them, push a tag and let CI fan out across runners —
[`.github/workflows/release.yml`](.github/workflows/release.yml) builds macOS
(arm64 + x64), Windows, and Linux, then attaches everything to a GitHub Release:

```sh
npm version 0.1.0
git push --follow-tags
```

### Distribution

GitHub Releases is the distribution channel. The Mac App Store is not a good
fit: it requires sandboxing, which conflicts with reading arbitrary local
dataset folders and running a loopback HTTP server — both central to how this
app works.

### Code signing

Releases currently ship **unsigned**. On macOS, first launch therefore needs
right-click → Open (or *System Settings → Privacy & Security → Open Anyway*);
Windows will show a SmartScreen warning. To sign, add `osxSign` / `osxNotarize`
to `packagerConfig` in [forge.config.js](forge.config.js) and supply Apple
developer credentials.

---

## Architecture

```
┌─ main process ────────────────────────────────────────────────────┐
│  main.js         windows, menu, IPC, recents, session credentials │
│  local_server.js loopback HTTP: renderer, bundle, mounts, proxy   │
│  obs_app.js      cross-window state: windows + scoped channels    │
│  anndata_reader  .h5ad obs categoricals (h5wasm)                  │
│  python_worker   discover/provision Python, JSON-RPC daemon       │
│  analysis_jobs   one process per long job, progress + cancel      │
│  clerk_sessions  one Clerk host process per window that asks      │
└──────────────┬────────────────────────────────────────────────────┘
               │ preload.js (contextBridge; the renderer's only surface)
┌──────────────┴────────────────────────────────────────────────────┐
│  renderer (one per window)                                        │
│  app.js: resolve a base URL, read the manifest, hand off to       │
│  Celldega.js — landscape_ist / matrix_viz / yearbook              │
└───────────────────────────────────────────────────────────────────┘
```

```
src/
  main.js                   window lifecycle, native menu, IPC handlers, recents,
                            session credential cache, demo dataset list
  preload.js                contextBridge API (contextIsolation on, nodeIntegration off)
  local_server.js           static serving + MIME + Range, local mounts, remote proxy
  obs_app.js                application-level reactive state shared across windows
  anndata_reader.js         reads .h5ad obs categoricals in main; compact result over IPC
  python_worker.js          Python discovery + managed runtime + JSON-RPC daemon
  uv_provision.js           downloads a pinned, checksum-verified uv on first setup
  analysis_jobs.js          long-running jobs (conversion): spawn, progress, cancel
  packaged_path.js          where a packaged file is for Python and uv (outside app.asar)
  clerk_sessions.js         Clerk asked live: one host process per window, its events and stop
  data_sources/
    local_source.js         folder -> validate -> mount -> base URL
    http_source.js          remote URL -> base URL (+ proxy URL for fallback)
    authenticated_source.js S3 credentials -> creds object for Celldega.js
  renderer/
    index.html  app.js  app.css   the UI: views, forms, cross-window linking
    gallery.mjs             what the built-in examples open, each at a fixed revision
    clerk_case.mjs          a saved Clerk conversation wired to its views, in or across windows
    clerk_live.mjs          Clerk asked live: Celldega's panel on a model of the app's own
    guided_demo.mjs         the start screen's demo: a picture until play is pressed
    docs_demo/              the demo's engine and script, copied from Celldega's docs
python/
  worker.py                 JSON-RPC daemon: clustergram signatures, capabilities
  preprocess.py             raw Xenium/MERSCOPE -> DegaFiles conversion job
  clerk_host.py             Clerk's workflow and model calls, for one window
```

### The loopback server

Celldega.js loads a dataset by fetching `landscape_parameters.json`,
`cell_metadata.parquet`, image pyramid tiles, and transcript tiles from a base
URL. Chromium blocks those fetches under `file://` and refuses Range requests,
so the app runs a small HTTP server bound to `127.0.0.1` on a random port and
serves everything through it — the renderer, the Celldega bundle, and any local
dataset folder.

That is the key design choice: once a local folder is mounted at
`/data/<id>/`, it looks exactly like a remote dataset. Both are just a base
URL. The Clustergram cache is served the same way, which is why a Clustergram
window can be reopened later with no Python at all.

### Views and windows

A **Landscape** (spatial or single-cell UMAP view) and **Clustergram** (aggregate
expression per annotation group) can share a window or open in separate windows.
Choose the layout when generating a Clustergram, use **Separate window** from a
linked view, or **Link in this window** from a standalone generated Clustergram.
The **Yearbook** (gallery of individual cells) opens in its own window. The
**dataset card** lists one dataset's components and available views.
A new window is told what to show through its `obs_app` per-window state, set
by main before the page loads; the window then re-resolves the dataset itself,
so it survives an app restart without holding stale mount URLs.

A **Clerk case** adds a third pane, the saved conversation, beside its two
views; **Separate window** moves it to a window of its own and **Clerk in this
window** brings it back. Its Clustergram is drawn at the size the conversation's
views were saved at, because a saved Clustergram view holds its camera in canvas
pixels. A **group Landscape** is one view over several datasets, which Celldega
lays out in a grid.

Each view has a one-row toolbar. Its pills describe the view and take only the
room the title and buttons leave, dropping out whole when there is none, so a
narrow pane never grows a second toolbar row and linked panes stay level.

**Loading a dataset** is: fetch the manifest, read `technology`, and call
`landscape_ist` (or `landscape_h_e` for `h&e`). Camera position is left to
Celldega — passing `ini_x/ini_y/ini_z/ini_zoom` as `0` makes it auto-fit the
whole dataset. Attaching an AnnData swaps in its categorical annotation as the
cell metadata, in the exact positional shape Celldega's own parquet path
produces.

### Cross-window linking (obs_app)

`obs_app` holds application-level state that spans views and windows. The
authoritative copy lives in the **main process**; renderers read and write it
over IPC and receive every change as a broadcast, filtering for what they care
about. Two kinds of state:

- **per-window** — what each window is showing (title, view type, dataset)
- **per-scope channels** — state shared by windows over the same data, such as
  the current `selection`

Channels are **scoped by dataset identity** rather than global: clicking a gene
in a Clustergram publishes `{entity: 'gene', values: [...]}` to its scope's
`selection` channel, and exactly the windows showing the same dataset apply it
(the Landscape via its `update_matrix_gene` controller). Windows over different
data are untouched — linking is correct by construction and needs no linking
UI. A Clerk conversation in a window of its own reaches its views the same way:
its requests ("show this gene", "restore this saved view") go out on the
scope's `view_request` channel and the views' answers come back on
`view_result`. They are small records, never images. `scope_id` is treated as an opaque key so a future cohort (one analysis
unit spanning several datasets) can link its windows the same way. This channel
layer is also the seam a Jupyter bridge would subscribe to; see
[docs/obs_app_and_multi_window.md](docs/obs_app_and_multi_window.md).

### Python: three execution models

- **`python_worker.js`** runs a persistent JSON-RPC daemon (`python/worker.py`)
  for requests of a few seconds — clustergram signatures, capability checks —
  where process start and cold imports would dominate the cost.
- **`analysis_jobs.js`** spawns **one process per long job** —
  `python/preprocess.py` converting raw instrument output for minutes to hours
  — so memory is reclaimed on exit and cancelling means killing the process.
  Each job directory (request, log, output) is a complete record of what was
  asked and what happened.
- **`clerk_sessions.js`** runs **one Clerk host per window** that has Clerk
  open (`python/clerk_host.py`); see [Clerk asked live](#clerk-asked-live).

Clustergrams are stored as clustered **Matrix Zarr** folders in `userData`,
keyed by `(Celldega version, storage schema, file, mtime, size, options)`.
Re-generating with the same settings is instant; changing the input or Celldega
version invalidates the cache. **Saved Clustergrams** lists completed results
across app launches and remounts them using fresh loopback URLs. No credentials
or per-launch URLs are stored with the results.

**Save Matrix…** copies the complete `.zarr` folder for use elsewhere;
**Open Clustergram…** reopens a local Matrix Zarr without Python.
In Python, use `dega.clust.Matrix.read_zarr("result.zarr")`. Storage preserves
matrix values, dot sizes, row/column metadata, colors, axis entities,
dendrograms, and any precomputed views. It does not snapshot transient browser
interactions such as zoom, crop, or unsaved manual edits. **Save signatures…**
exports the saved matrix's exact values (including filtering/normalization) as
CSV or Parquet, using Python.

Celldega's bundled Zarr codecs construct JavaScript wrapper functions as well
as WebAssembly. The renderer's CSP therefore permits `unsafe-eval` for these
bindings; scripts still load from the local app, with Node integration disabled
and context isolation enabled. Re-checked at Celldega 0.30.0: without the
exception DegaFiles still load, but Zarr stores fail to decode their Zstd and
Blosc chunks. Revisit it when upstream provides codecs that do not require
dynamic JavaScript compilation.

### Clerk asked live

In a notebook, Clerk's panel talks to Python through a widget model, and
Python holds the views. Here the same three parts sit in three places:

- **The panel** is Celldega's own (`celldega.render_clerk`), drawn on a model
  that `clerk_live.mjs` provides. Evidence links in a conversation are
  followed in the renderer, on the views' own `view_request`.
- **The workflow** (`celldega.clerk.run_turn`, with its prompts, lookups and
  checks) runs in `python/clerk_host.py`, one process per window, speaking JSON
  lines. Model calls are Celldega's: the `claude` command-line tool, run with
  no tools and none of the user's Claude Code settings or memory.
- **The views** stay in the window. When the host needs one (a screenshot and
  state to send, a change Clerk asked for) it sends a request, which the
  renderer carries out with the view's `snapshot` or `apply_state` and answers.
  Nothing else may be asked of a view; main and the renderer both check.

A host's events go to the window that owns it and to no other: they carry
screenshots, so they never pass through `obs_app`. **Stop** ends the host's
whole process group, which takes the model call with it, and starts another
host. Closing the pane, opening other data or closing the window ends it.

The host looks for `claude` on `PATH` and then in the folders it is usually
installed to, because an app started from the Finder gets a short `PATH`.
`CELLDEGA_CLAUDE_DIR` names a folder to look in first.

**Packaging.** Only Electron can read inside `app.asar`, so the `python/`
folder (the three scripts and the lockfile `uv` installs from) is packaged
outside it, in `app.asar.unpacked`, and `src/packaged_path.js` gives Python and
`uv` the paths there.

### Remote datasets and credentials

**Remote datasets** are fetched directly first. CORS is a browser restriction,
so the renderer is the only place that can tell whether a host is reachable; if
a direct fetch is refused it retries through the local proxy, and the viewer
shows a `proxied` pill. An HTTP error status is reported straight away rather
than retried, since the proxy would get the same answer.

**Credentials** for private S3 datasets are held in main-process memory for the
session only — so a dataset can be reopened from Recents without retyping them
— and are never written to disk; the recents file stores none. Celldega.js
signs its own requests with them (aws4fetch), and the renderer signs only its
two pre-flight fetches (manifest and `.dzi`).

---

## Scope

**Celldega-App renders 2D Landscape datasets**, plus Clustergrams and Yearbooks
over them. Point-cloud / 3D-orbit datasets (`technology: "point-cloud"`,
`"neighborhood-cloud"`, `"cell-cloud"`) are detected and reported rather than
rendered blank.

Not here yet: cohorts (linked windows spanning several datasets — the group
Landscape example is one view, not a cohort), the parts of Clerk listed under
[Asking Clerk](#asking-clerk), a Jupyter bridge, and multi-dataset
comparison. See [future/](future/) for notes on what
comes next and why.

## License

Academic Software License — © 2024 The Broad Institute, Inc. See
[LICENSE.txt](LICENSE.txt), the same license used by
[Celldega](https://github.com/broadinstitute/celldega/blob/main/LICENSE.txt).

Free for academic and nonprofit research use. Commercial entities should contact
<OSAP@broadinstitute.org> for licensing.
