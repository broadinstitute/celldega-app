// Where a packaged file is for programs other than Electron.
//
// A packaged app keeps its files in one archive, app.asar. Electron makes the
// archive look like a folder to Node, and to nothing else: Python cannot open
// a script in it, nor uv a lockfile. So the packaging leaves the python/
// folder outside the archive, in app.asar.unpacked beside it (see
// forge.config.js), and a path handed to another program is given as the one
// there. Run from source there is no archive, and the path is unchanged.

// Any archive name: a universal macOS build can hold one per architecture
// (app-arm64.asar, app-x64.asar), each with its own .unpacked folder.
const unpacked = (file) => file.replace(/([\\/][^\\/]+\.asar)(?=[\\/])/, '$1.unpacked')

module.exports = { unpacked }
