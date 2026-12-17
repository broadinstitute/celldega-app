# Guided demo, from Celldega's documentation

`viz_demo.js`, `demo_helpers.js` and `atera_kidney_landscape.js` are copied,
byte for byte, from `docs/assets/js/` of
[broadinstitute/celldega](https://github.com/broadinstitute/celldega) at the tag
matching the pinned Celldega.js (`v0.30.0`). They are the guided demo the
documentation's landing page plays: the engine (captions, cursor, progress bar,
Pause, Replay, the input lock) and the Atera kidney script.

They are not part of the `celldega` npm package, which is why they are copied
here. `celldega.js` is the one file written for the app: it stands in for the
documentation site's bundle, so the copies need no edits.

Do not edit the three copies. When the Celldega pin moves, replace them with the
files of the new tag (the demo drives the Landscape's controls and Viz API, so
it belongs to that version):

```bash
TAG=v0.30.0
for f in viz_demo.js demo_helpers.js atera_kidney_landscape.js; do
  curl -fsSL "https://raw.githubusercontent.com/broadinstitute/celldega/$TAG/docs/assets/js/$f" \
    -o "src/renderer/docs_demo/$f"
done
```

`tests/guided_demo.test.js` records the tag and the files' checksums
(`shasum -a 256 src/renderer/docs_demo/*.js`), so an accidental edit, a
half-finished update, or a Celldega pin that has moved on without them fails the
test suite. Update both there.

The start screen shows `../demo_poster.jpg` until the demo is played: a picture
of the Landscape the demo starts from. Take it again after replacing the files,
in case the Landscape's controls or opening view changed:

```bash
npm run demo-poster
```
