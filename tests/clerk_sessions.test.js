// The session manager between a window and its Clerk host, with a stand-in
// host process: no Python, no Claude.

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const clerk_sessions = require('../src/clerk_sessions')

// Speaks the host's protocol (see python/clerk_host.py). What it does with a
// question depends on the question's text.
const FAKE_HOST = `
const lines = require('node:readline').createInterface({ input: process.stdin })
const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n')
const waiting = new Map()
let next = 0
const request = (turn, widget, method, args = {}) => new Promise((resolve) => {
  const id = ++next
  waiting.set(id, resolve)
  send({ event: 'request', id, turn, widget, method, args })
})
send({ event: 'status', claude: { available: true, logged_in: true, email: 'someone@example.org' } })
lines.on('line', async (line) => {
  const message = JSON.parse(line)
  if (message.op === 'reply') {
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  } else if (message.op === 'status') {
    send({ event: 'status', claude: { available: true, logged_in: false } })
  } else if (message.op === 'ask') {
    const turn = message.id
    if (message.question === 'crash') process.exit(3)
    if (message.question === 'where') {
      send({ event: 'message', turn, message: { role: 'assistant', content: __filename } })
    } else {
      const method = message.question === 'bad' ? 'restore_snapshot' : 'snapshot'
      const reply = await request(turn, 'landscape', method, { state: { available: true } })
      send({ event: 'message', turn, message: {
        role: 'assistant', content: reply.error ? 'error: ' + reply.error : 'saw ' + reply.result.kind } })
    }
    send({ event: 'done', turn, paused: false, failed: false, usage: { calls: 1 } })
  } else if (message.op === 'continue') {
    send({ event: 'done', turn: message.id, paused: false, failed: false })
  }
})
lines.on('close', () => process.exit(0))
`

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'clerk-sessions-'))
const script = path.join(folder, 'fake_host.js')
fs.writeFileSync(script, FAKE_HOST)
test.after(() => {
  clerk_sessions.stop_all()
  fs.rmSync(folder, { recursive: true, force: true })
})

// Each test gets its own window ids, and sees only its own events
let events = []
let listeners = []
const setup = (options = {}) => {
  events = []
  listeners = []
  clerk_sessions.configure({
    discover: async () => ({ ok: true, command: process.execPath }),
    script,
    interpreter_args: [],
    cache_dir: null,
    request_timeout_ms: 60000,
    kill_grace_ms: 500,
    emit: (window_id, event) => {
      events.push({ window_id, ...event })
      for (const listener of [...listeners]) listener()
    },
    ...options,
  })
}

const until = (find, what = 'an event') => new Promise((resolve, reject) => {
  const check = () => {
    const found = events.find(find)
    if (!found) return false
    clearTimeout(timer)
    listeners = listeners.filter((listener) => listener !== check)
    resolve(found)
    return true
  }
  const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 10000)
  if (!check()) listeners.push(check)
})

const of = (window_id, type) => events.filter((e) => e.window_id === window_id && e.type === type)
const ready = (window_id) =>
  until((e) => e.window_id === window_id && e.type === 'status' && e.state === 'ready', 'a ready host')
const done = (window_id, turn) =>
  until((e) => e.window_id === window_id && e.type === 'done' && e.turn === turn, 'the end of a question')
const alive = (pid) => {
  try { process.kill(pid, 0); return true } catch { return false }
}
const gone = async (pid) => {
  for (let i = 0; i < 100 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 50))
  return !alive(pid)
}

let counter = 0
const new_window = () => `test_window_${++counter}`

test('a host starts for a window and says whether Claude is ready, and no more', async () => {
  setup()
  const id = new_window()
  const first = await clerk_sessions.start(id)
  assert.equal(first.state, 'starting')
  const status = await ready(id)
  assert.deepEqual(status.claude, { available: true, logged_in: true })
  assert.ok(!JSON.stringify(events).includes('example.org'))
  // Starting again reports the host the window already has
  assert.equal((await clerk_sessions.start(id)).session, status.session)
  clerk_sessions.close(id)
})

test('a question reaches the host, whose request goes to that window alone', async () => {
  setup()
  const id = new_window()
  const other = new_window()
  await clerk_sessions.start(id)
  await clerk_sessions.start(other)
  const status = await ready(id)
  await ready(other)

  assert.deepEqual(clerk_sessions.ask(id, { id: 1, question: 'What is this?' }),
    { ok: true, session: status.session })
  // While it is answered, the window cannot ask another
  assert.equal(clerk_sessions.ask(id, { id: 2, question: 'And this?' }).ok, false)

  const request = await until((e) => e.type === 'request', 'a request for a view')
  assert.equal(request.window_id, id)
  assert.deepEqual([request.widget, request.method, request.turn], ['landscape', 'snapshot', 1])
  assert.deepEqual(request.args, { state: { available: true } })
  assert.equal(of(other, 'request').length, 0)

  // Another window cannot answer it, nor can an answer naming another host
  assert.equal(clerk_sessions.reply(other, { session: request.session, id: request.id, result: {} }).ok, false)
  assert.equal(clerk_sessions.reply(id, { session: request.session + 99, id: request.id, result: {} }).ok, false)
  assert.equal(clerk_sessions.reply(id, { session: request.session, id: request.id, result: { kind: 'landscape' } }).ok, true)
  // Once answered, it cannot be answered again
  assert.equal(clerk_sessions.reply(id, { session: request.session, id: request.id, result: {} }).ok, false)

  const finished = await done(id, 1)
  assert.deepEqual(finished.usage, { calls: 1 })
  assert.equal(of(id, 'message')[0].message.content, 'saw landscape')
  assert.equal(clerk_sessions.status(id).busy, false)
  assert.equal(clerk_sessions.ask(id, { id: 3, question: '' }).ok, false)
  clerk_sessions.close(id)
  clerk_sessions.close(other)
})

test('the host may ask a view only for a snapshot or a change', async () => {
  setup()
  const id = new_window()
  await clerk_sessions.start(id)
  await ready(id)
  clerk_sessions.ask(id, { id: 1, question: 'bad' })
  await done(id, 1)
  assert.equal(of(id, 'request').length, 0)
  assert.equal(of(id, 'message')[0].message.content,
    'error: restore_snapshot on landscape is not something Clerk may ask for')
  clerk_sessions.close(id)
})

test('a window that does not answer in time is answered for, and its late answer dropped', async () => {
  setup({ request_timeout_ms: 80 })
  const id = new_window()
  await clerk_sessions.start(id)
  await ready(id)
  clerk_sessions.ask(id, { id: 1, question: 'What is this?' })
  const request = await until((e) => e.type === 'request')
  await done(id, 1)
  assert.equal(of(id, 'message')[0].message.content, 'error: The Landscape did not answer in time')
  assert.equal(clerk_sessions.reply(id, { session: request.session, id: request.id, result: {} }).ok, false)
  clerk_sessions.close(id)
})

test('stopping a question ends its host and starts another', async () => {
  setup()
  const id = new_window()
  await clerk_sessions.start(id)
  const before = await ready(id)
  clerk_sessions.ask(id, { id: 1, question: 'What is this?' })
  const request = await until((e) => e.type === 'request')

  const stopped = await clerk_sessions.stop(id)
  assert.deepEqual(stopped, { ok: true, stopped: true })
  assert.deepEqual(of(id, 'stopped').map((e) => e.turn), [1])
  const after = await until(
    (e) => e.window_id === id && e.type === 'status' && e.state === 'ready' && e.session !== before.session,
    'the next host')
  assert.notEqual(after.session, before.session)
  // The answer to the stopped question's request has nowhere to go
  assert.equal(clerk_sessions.reply(id, { session: request.session, id: request.id, result: {} }).ok, false)
  // A host that was stopped is not reported as one that failed
  assert.equal(of(id, 'exit').length, 0)
  assert.equal(of(id, 'done').length, 0)

  clerk_sessions.ask(id, { id: 2, question: 'What is this?' })
  const next = await until((e) => e.type === 'request' && e.session === after.session)
  clerk_sessions.reply(id, { session: next.session, id: next.id, result: { kind: 'landscape' } })
  await done(id, 2)
  clerk_sessions.close(id)
})

test('closing a session ends its process, and the model call it was waiting for', async () => {
  // The host starts a process of its own, as it does for a model call
  const parent = path.join(folder, 'parent_host.js')
  fs.writeFileSync(parent, `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    process.stdout.write(JSON.stringify({ event: 'status', claude: { available: true, logged_in: true } }) + '\\n')
    process.stdout.write(JSON.stringify({ event: 'message', turn: 0, message: { pids: [process.pid, child.pid] } }) + '\\n')
    setInterval(() => {}, 1000)
  `)
  setup({ script: parent })
  const id = new_window()
  await clerk_sessions.start(id)
  const { message } = await until((e) => e.window_id === id && e.type === 'message')
  assert.ok(message.pids.every(alive))
  clerk_sessions.close(id)
  if (process.platform !== 'win32') {
    for (const pid of message.pids) assert.ok(await gone(pid), `process ${pid} ended`)
  }
  assert.equal(of(id, 'exit').length, 0)
  assert.equal(clerk_sessions.status(id).state, 'closed')
})

test('a host that ends on its own is reported, with the question it was answering', async () => {
  setup()
  const id = new_window()
  await clerk_sessions.start(id)
  await ready(id)
  clerk_sessions.ask(id, { id: 7, question: 'crash' })
  const exit = await until((e) => e.window_id === id && e.type === 'exit', 'the host ending')
  assert.deepEqual([exit.turn, exit.code], [7, 3])
  assert.equal(clerk_sessions.status(id).state, 'closed')
  // The window can start again
  await clerk_sessions.start(id)
  await until((e) => e.window_id === id && e.type === 'status' && e.state === 'ready' && e.session !== exit.session)
  clerk_sessions.close(id)
})

test('without an analysis runtime nothing is started', async () => {
  setup({ discover: async () => ({ ok: false, error: 'No Python interpreter found' }) })
  const id = new_window()
  const status = await clerk_sessions.start(id)
  assert.equal(status.state, 'no_runtime')
  assert.equal(status.error, 'No Python interpreter found')
  assert.equal(clerk_sessions.ask(id, { id: 1, question: 'Anything?' }).ok, false)
  clerk_sessions.close(id)
})

test('what Python and uv are handed is outside the app archive', () => {
  const { unpacked } = require('../src/packaged_path')
  // Packaged: the python folder is beside the archive, not in it
  assert.equal(unpacked('/Applications/Celldega.app/Contents/Resources/app.asar/python/clerk_host.py'),
    '/Applications/Celldega.app/Contents/Resources/app.asar.unpacked/python/clerk_host.py')
  assert.equal(unpacked('C:\\Celldega\\resources\\app.asar\\python\\worker.py'),
    'C:\\Celldega\\resources\\app.asar.unpacked\\python\\worker.py')
  // A universal build may keep an archive per architecture
  assert.equal(unpacked('/A/Resources/app-arm64.asar/python/worker.py'),
    '/A/Resources/app-arm64.asar.unpacked/python/worker.py')
  // From source, and for a path that only resembles one: unchanged
  assert.equal(unpacked('/repo/celldega-app/python/worker.py'), '/repo/celldega-app/python/worker.py')
  assert.equal(unpacked('/data/my.app.asar.backup/python/x.py'), '/data/my.app.asar.backup/python/x.py')
  // The scripts the app runs are named through it
  const source = (name) => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8')
  assert.match(source('clerk_sessions.js'), /unpacked\(path\.join\(__dirname, '\.\.', 'python', 'clerk_host\.py'\)\)/)
  assert.match(source('python_worker.js'), /unpacked\(path\.join\(__dirname, '\.\.', 'python', 'worker\.py'\)\)/)
  assert.match(source('python_worker.js'), /unpacked\(path\.join\(__dirname, '\.\.', 'python', 'requirements\.lock'\)\)/)
  assert.match(source('main.js'), /unpacked\(path\.join\(__dirname, '\.\.', 'python', 'preprocess\.py'\)\)/)
  // ...and the packaging leaves that folder out of the archive
  const forge = require('../forge.config.js')
  assert.deepEqual(forge.packagerConfig.asar, { unpackDir: 'python' })
})

test('the host is asked again whether Claude is ready', async () => {
  setup()
  const id = new_window()
  await clerk_sessions.start(id)
  await ready(id)
  assert.equal(clerk_sessions.refresh(id).ok, true)
  const status = await until((e) => e.window_id === id && e.type === 'status' && e.claude && !e.claude.logged_in)
  assert.deepEqual(status.claude, { available: true, logged_in: false })
  clerk_sessions.close(id)
})
