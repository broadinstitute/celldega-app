// Clerk sessions: one Clerk host process per window.
//
// Clerk, Celldega's AI tool, answers questions about what a window shows. Its
// workflow and its model calls live in Python (python/clerk_host.py, around
// celldega.clerk); the views live in the window. This module sits between the
// two: it starts a window's host, passes the window's questions to it, and
// carries the host's requests for the views -- a screenshot and state to send
// the model, a change the model asked for -- to that window and back.
//
// What the boundaries are for:
//
//   - A host belongs to one window, and its requests go to that window alone,
//     over a targeted message. They carry screenshots, which is why they never
//     travel over obs_app's channels (those are broadcast to a whole scope).
//   - A window can only answer its own host, and only a request that is still
//     waiting. An answer that comes after the request was given up on, or
//     after the host it was for has gone, is dropped: each host has a
//     generation, and every request and answer names it.
//   - The host can ask a view for two things, `snapshot` and `apply_state`.
//     Anything else is refused here before it reaches the window.
//   - Every request is answered. A window that is slow, reloading or closed
//     gets an error sent to the host in its place, so a question always ends.
//   - Stopping is ending the process. A model call cannot be interrupted from
//     outside, so the host is terminated (it closes its model session on the
//     way out) and a new one is started for the next question.

const { spawn } = require('node:child_process')
const path = require('node:path')
const { unpacked } = require('./packaged_path')

// Python runs it, so it is the copy outside the app's archive
const HOST_SCRIPT = unpacked(path.join(__dirname, '..', 'python', 'clerk_host.py'))
const VIEW_WIDGETS = ['landscape', 'clustergram']
const VIEW_METHODS = ['snapshot', 'apply_state']
// A Landscape's own limit for a change is 30s (genes to fetch, tiles to load)
const REQUEST_TIMEOUT_MS = 60000
// SIGTERM lets the host stop its model call and delete the call's transcript
const KILL_GRACE_MS = 4000

let config = {
  // () => Promise<{ ok, command, error? }>: the Python that has celldega
  discover: null,
  script: HOST_SCRIPT,
  // Unbuffered: the host's lines must arrive as it writes them
  interpreter_args: ['-u'],
  cache_dir: null,
  // (window_id, event) => void: delivers an event to that window alone
  emit: () => {},
  request_timeout_ms: REQUEST_TIMEOUT_MS,
  kill_grace_ms: KILL_GRACE_MS,
  env: null,
}

const configure = (options) => { config = { ...config, ...options } }

// window_id -> session
const sessions = new Map()
let generation = 0

// What a window is told about its session. Nothing here identifies the Claude
// account: the host reports only whether the CLI is there and signed in.
const describe = (session) => ({
  type: 'status',
  session: session.generation,
  // starting | ready | no_runtime | failed | closed
  state: session.state,
  claude: session.claude,
  error: session.error,
  busy: session.turn !== null,
})

const publish = (session) => {
  if (sessions.get(session.window_id) === session) config.emit(session.window_id, describe(session))
}

const write = (session, message) => {
  if (!session.child || !session.child.stdin.writable) return false
  session.child.stdin.write(`${JSON.stringify(message)}\n`)
  return true
}

const answer_request = (session, id, fields) => {
  const waiting = session.requests.get(id)
  if (!waiting) return false
  clearTimeout(waiting.timer)
  session.requests.delete(id)
  write(session, { op: 'reply', id, ...fields })
  return true
}

const title = (widget) => widget.charAt(0).toUpperCase() + widget.slice(1)

const on_host_event = (session, event) => {
  const kind = event.event
  if (kind === 'status') {
    session.state = 'ready'
    session.claude = {
      available: Boolean(event.claude?.available),
      logged_in: Boolean(event.claude?.logged_in),
      ...(event.claude?.error ? { error: String(event.claude.error) } : {}),
    }
    publish(session)
  } else if (kind === 'fatal') {
    session.state = 'failed'
    session.error = String(event.error || 'The Clerk host could not start')
    publish(session)
  } else if (kind === 'request') {
    const { id, widget, method } = event
    if (!VIEW_WIDGETS.includes(widget) || !VIEW_METHODS.includes(method)) {
      write(session, { op: 'reply', id, error: `${method} on ${widget} is not something Clerk may ask for` })
      return
    }
    const timer = setTimeout(
      () => answer_request(session, id, { error: `The ${title(widget)} did not answer in time` }),
      config.request_timeout_ms
    )
    session.requests.set(id, { timer })
    config.emit(session.window_id, {
      type: 'request',
      session: session.generation,
      id,
      turn: event.turn,
      widget,
      method,
      args: event.args || {},
    })
  } else if (kind === 'done') {
    if (session.turn === event.turn) session.turn = null
    config.emit(session.window_id, {
      type: 'done',
      session: session.generation,
      turn: event.turn,
      paused: Boolean(event.paused),
      failed: Boolean(event.failed),
      login: Boolean(event.login),
      usage: event.usage || {},
    })
  } else if (kind === 'message' || kind === 'question' || kind === 'labels' || kind === 'busy') {
    const { event: _kind, ...rest } = event
    config.emit(session.window_id, { type: kind, session: session.generation, ...rest })
  }
}

const read_lines = (session, chunk) => {
  session.buffer += chunk
  let index
  while ((index = session.buffer.indexOf('\n')) >= 0) {
    const line = session.buffer.slice(0, index).trim()
    session.buffer = session.buffer.slice(index + 1)
    if (!line) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      console.log(`[clerk] unreadable line: ${line.slice(0, 200)}`)
      continue
    }
    if (event && typeof event === 'object') on_host_event(session, event)
  }
}

// Start a window's host, or report the one it has.
const start = async (window_id) => {
  const existing = sessions.get(window_id)
  if (existing) return describe(existing)

  const session = {
    window_id,
    generation: ++generation,
    state: 'starting',
    claude: null,
    error: null,
    child: null,
    // The question being answered, if any
    turn: null,
    // Host requests the window has yet to answer: id -> { timer }
    requests: new Map(),
    buffer: '',
    ended: false,
  }
  sessions.set(window_id, session)
  publish(session)

  const fail = (state, error) => {
    session.state = state
    session.error = error
    publish(session)
    return describe(session)
  }

  let found
  try {
    found = await config.discover()
  } catch (err) {
    found = { ok: false, error: err.message }
  }
  // Closed, or closed and started again, while Python was being looked for
  if (sessions.get(window_id) !== session) return describe(session)
  if (!found || !found.ok) return fail('no_runtime', (found && found.error) || 'No analysis runtime')

  const args = [...config.interpreter_args, config.script, ...(config.cache_dir ? ['--cache-dir', config.cache_dir] : [])]
  let child
  try {
    // The command that was probed, as the worker is started: what it reports
    // as its executable can be another interpreter, without its packages
    child = spawn(found.command || found.executable, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group, so that the model call it runs ends with it
      detached: process.platform !== 'win32',
      ...(config.env ? { env: config.env } : {}),
    })
  } catch (err) {
    return fail('failed', err.message)
  }
  session.child = child
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => read_lines(session, chunk))
  child.stderr.on('data', (chunk) => console.log(String(chunk).trimEnd()))
  // A host that has gone cannot be written to; its exit is what is reported
  child.stdin.on('error', () => {})
  child.on('error', (err) => {
    session.state = 'failed'
    session.error = err.message
    publish(session)
  })
  child.on('close', (code) => {
    for (const waiting of session.requests.values()) clearTimeout(waiting.timer)
    session.requests.clear()
    session.child = null
    if (sessions.get(window_id) !== session) return
    // It ended on its own, not because it was closed or stopped
    sessions.delete(window_id)
    config.emit(window_id, {
      type: 'exit',
      session: session.generation,
      turn: session.turn,
      code,
      error: session.error,
    })
  })
  return describe(session)
}

// End a host: politely, then not.
const terminate = (session) => {
  const child = session.child
  for (const waiting of session.requests.values()) clearTimeout(waiting.timer)
  session.requests.clear()
  if (!child || session.ended) return
  session.ended = true
  const signal = (name) => {
    try {
      // The whole group: the host, and the model call it may be waiting for
      if (process.platform === 'win32') child.kill(name)
      else process.kill(-child.pid, name)
    } catch {
      // Already gone
    }
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/f', '/t']).on('error', () => {})
    return
  }
  signal('SIGTERM')
  const timer = setTimeout(() => signal('SIGKILL'), config.kill_grace_ms)
  timer.unref?.()
  child.once('close', () => clearTimeout(timer))
}

// Close a window's session for good (its Clerk pane or the window closed, or
// it opened other data).
const close = (window_id) => {
  const session = sessions.get(window_id)
  if (!session) return { ok: true }
  sessions.delete(window_id)
  session.state = 'closed'
  terminate(session)
  return { ok: true }
}

// Stop the question being answered. The host goes with it, and another starts
// so that the next question does not wait for Python to load.
const stop = async (window_id) => {
  const session = sessions.get(window_id)
  if (!session) return { ok: true, stopped: false }
  const turn = session.turn
  close(window_id)
  config.emit(window_id, { type: 'stopped', session: session.generation, turn })
  await start(window_id)
  return { ok: true, stopped: turn !== null }
}

const ready = (window_id) => {
  const session = sessions.get(window_id)
  if (!session || session.state !== 'ready') return { error: 'Clerk is not running' }
  return { session }
}

const ask = (window_id, payload) => {
  const { session, error } = ready(window_id)
  if (error) return { ok: false, error }
  if (session.turn !== null) return { ok: false, error: 'Clerk is still answering the previous question' }
  if (!payload || typeof payload.question !== 'string' || !payload.question.trim()) {
    return { ok: false, error: 'No question' }
  }
  session.turn = payload.id
  write(session, { ...payload, op: 'ask' })
  return { ok: true, session: session.generation }
}

const resume = (window_id, payload) => {
  const { session, error } = ready(window_id)
  if (error) return { ok: false, error }
  if (session.turn !== null) return { ok: false, error: 'Clerk is still answering' }
  session.turn = payload.id
  write(session, { op: 'continue', id: payload.id })
  return { ok: true, session: session.generation }
}

// A window's answer to one of its host's requests.
const reply = (window_id, { session: named, id, result, error } = {}) => {
  const session = sessions.get(window_id)
  // For a host that has gone, or one this window never had
  if (!session || session.generation !== named) return { ok: false, error: 'No such request' }
  const fields = error ? { error: String(error) } : { result: result === undefined ? null : result }
  return answer_request(session, id, fields) ? { ok: true } : { ok: false, error: 'No such request' }
}

// Forget the conversation's model session (a new or reopened conversation).
const reset = (window_id) => {
  const { session, error } = ready(window_id)
  if (error) return { ok: false, error }
  if (session.turn !== null) return { ok: false, error: 'Clerk is still answering' }
  write(session, { op: 'reset' })
  return { ok: true }
}

// Ask the host again whether the CLI is there and signed in (after the
// scientist installed it or signed in, say).
const refresh = (window_id) => {
  const { session, error } = ready(window_id)
  if (error) return { ok: false, error }
  write(session, { op: 'status' })
  return { ok: true }
}

const status = (window_id) => {
  const session = sessions.get(window_id)
  return session ? describe(session) : { type: 'status', state: 'closed', claude: null, error: null, busy: false }
}

const stop_all = () => {
  for (const window_id of [...sessions.keys()]) close(window_id)
}

module.exports = {
  configure,
  start,
  stop,
  close,
  ask,
  resume,
  reply,
  reset,
  refresh,
  status,
  stop_all,
  VIEW_WIDGETS,
  VIEW_METHODS,
}
