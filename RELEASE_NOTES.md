Desktop viewer for DegaFiles, single-cell Landscapes, and Clustergrams, powered
by Celldega.js.

## What's new in 0.8.0

- **Ask Clerk.** **Ask Clerk**, in a Landscape's or a Clustergram's toolbar,
  opens Clerk (Celldega's AI tool for interpreting its visualizations) in a
  pane beside the views. Ask about what they show. Clerk answers from the
  views, can look up a cluster's markers, Enrichr and PubMed, and can change
  the views to show what it means. The genes, clusters and views it cites are
  links; **Return** puts your own view back, and **Save** keeps the
  conversation as a file that reopens here or in a Celldega notebook.
- **Guided demo on the start screen.** Press play and the tour of an Atera
  kidney Landscape from Celldega's documentation runs in place, from the whole
  section down to single transcripts. Nothing is fetched until play is pressed.
- **Two new examples.** *Atera Kidney — Clerk case* is a saved Clerk
  conversation beside the Landscape and Clustergram it is about, in one window
  or with the conversation in its own. *Colon Cancer — group Landscape* shows
  three sections side by side under one camera.
- **Celldega 0.30.0.** JavaScript and Python are both pinned to `0.30.0`, up
  from the 0.28 alpha. An analysis runtime set up by an earlier version is
  reported as out of date and offers to rebuild
  (**File → Analysis Runtime…**).
- **Tidier views.** Toolbars stay one row, so linked panes sit level, and the
  loading mark is the Celldega logo.

Fixed in this release:

- **Python in installed builds.** The app's Python scripts and package
  lockfile were packed inside the app's archive, where Python and `uv` cannot
  read them. They now ship beside it, so setting up the analysis runtime,
  generating a Clustergram and **Make DegaFiles** can run from an installed
  build.
- Setting up the analysis runtime no longer fails on a Mac that has Homebrew's
  `vips`.
- Generating a Clustergram works with celldega 0.30.

### Before you ask Clerk

Clerk reaches Claude through [Claude Code](https://claude.com/claude-code)'s
command-line tool and the login it already has. The app needs no API key and
never sees or stores the login. Clerk needs the analysis runtime and Claude
Code signed in (run `claude` once in a terminal); its pane says which is
missing.

Each question goes to Claude under your own Claude account and counts toward
its usage. It carries your question, the conversation so far, a screenshot of
the Landscape, and a summary of the views (cluster and gene names with their
counts and levels, and the Clustergram's names, groups and displayed values).
While answering, Clerk may send gene lists to Enrichr and search terms to
PubMed. Nothing about your data is sent before you ask.

Not in the app yet, though Clerk in a notebook has them: labelling the
Clustergram from Clerk, analysis notebooks, reports, region lookups, the
Yearbook, and sending Snapshots.

### Compatibility notes

Matrix Zarr saves the computed matrix and clustering, rather than transient
browser zoom, crops, or unsaved manual edits. The bundled Zarr codecs require
a renderer CSP `unsafe-eval` exception; Node integration remains disabled and
context isolation enabled.

## Install on macOS

Download **`Celldega-App-0.8.0-universal.dmg`** below. It runs natively on
Apple Silicon and Intel Macs.

1. Double-click the `.dmg`.
2. Drag **Celldega** onto **Applications**.
3. Open **Celldega** from Applications.

The app is unsigned. On **macOS 15 and newer**, dismiss the first-launch
warning, then go to **System Settings → Privacy & Security → Open Anyway**,
authenticate, and confirm **Open**. On **macOS 14 and older**, right-click
Celldega and choose **Open → Open**.

Terminal alternative:

```sh
xattr -dr com.apple.quarantine /Applications/Celldega.app
```

## Install on Windows

Run **`Celldega-Setup.exe`**. If SmartScreen warns about an unrecognized
publisher, choose **More info → Run anyway**.

## Linux

Linux packaging is best-effort. Any successfully built `.deb`, `.rpm`, and
`.zip` files are attached below.

Full installation and analysis-runtime instructions are in the
[README](https://github.com/broadinstitute/celldega-app#install).
