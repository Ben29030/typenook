import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from '../vendor/ws/wrapper.mjs'
import { Compiler } from '../lib/compile.mjs'
import { USER_ID } from '../lib/config.mjs'
import { diff, text } from '../lib/ot.mjs'
import { Projects } from '../lib/projects.mjs'
import { Server } from '../lib/server.mjs'

export const RangesTracker = createRequire(import.meta.url)('../../libraries/ranges-tracker/index.cjs')

/** Eigener Ordner mit Leerzeichen und Umlaut, wie er unter Windows und auf dem Mac vorkommt. */
export async function sandbox(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ultraleaf tést ü ')))
  t.after(() => fs.rm(home, { recursive: true, force: true, maxRetries: 5 }))
  const system = path.join(home, 'System')
  return { home, system, projects: path.join(home, 'Projekte'), templates: path.join(home, 'Vorlagen'), trash: path.join(system, 'Papierkorb'), assets: path.join(home, 'keine'), port: 0, tex: path.join(home, 'tex'), languagetool: path.join(home, 'languagetool') }
}

export async function openProjects(config, files = {}, name = 'Arbeit') {
  await fs.mkdir(path.join(config.projects, name), { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(config.projects, name, rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, content)
  }
  const projects = new Projects(config)
  await projects.start()
  const project = (await projects.list()).find(p => p.name === name)
  return { projects, project }
}

export async function idOf(project, rel) {
  await project.run(() => project.scan())
  return project.state.entities[rel]
}

// Reicht für die Tests, die gebaute Oberfläche ist hier nicht nötig.
const pages = {
  joinPayload: (project, tree, root) => ({ _id: project.id, name: project.name, rootFolder: [tree], rootDoc_id: root?._id }),
  list: () => 'Liste',
  editor: () => 'Editor',
  settings: () => ({}),
}

export async function startServer(t, config, projects, tex = null, watching, more) {
  const server = new Server(config, projects, pages, new Compiler(config, tex), { watching, ...more })
  await server.listen()
  t.after(() => server.close())
  const start = await fetch(server.startUrl(), { redirect: 'manual' })
  const cookie = start.headers.get('set-cookie').split(';')[0]
  const call = (method, url, body, headers = {}) =>
    fetch(server.origin + url, {
      method,
      redirect: 'manual',
      headers: { Cookie: cookie, ...(method !== 'GET' && { Origin: server.origin }), ...(body && !(body instanceof FormData) && { 'Content-Type': 'application/json' }), ...headers },
      body: body instanceof FormData ? body : body && JSON.stringify(body),
    })
  return { server, cookie, call }
}

export async function until(check, what, ms = 15_000) {
  for (const end = Date.now() + ms; ; await new Promise(resolve => setTimeout(resolve, 20))) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) assert.fail(`Nach ${ms / 1000} s nicht eingetreten: ${typeof what === 'function' ? await what() : what}`)
  }
}

/** Spricht dasselbe Protokoll wie client/verbindung.js. */
export async function connect(t, { server, cookie }, projectId) {
  const ws = new WebSocket(`ws://${server.host}/socket.io?projectId=${projectId}`, { headers: { Cookie: cookie, Origin: server.origin } })
  t.after(() => ws.terminate())
  const events = []
  const listeners = []
  const waiting = []
  const replies = new Map()
  let next = 1
  ws.on('message', data => {
    const message = JSON.parse(data)
    if (message.r) return replies.get(message.r)(message.a)
    const event = message.hallo ? { e: 'hallo', a: [message.hallo] } : message
    for (const listen of listeners) listen(event)
    const index = waiting.findIndex(w => w.name === event.e)
    if (index >= 0) waiting.splice(index, 1)[0].resolve(event.a)
    else events.push(event)
  })
  const event = name => {
    const index = events.findIndex(e => e.e === name)
    if (index >= 0) return Promise.resolve(events.splice(index, 1)[0].a)
    return new Promise(resolve => waiting.push({ name, resolve }))
  }
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject))
  const [id] = await event('hallo')
  const [joined] = await event('joinProjectResponse')
  const emit = (name, ...args) =>
    new Promise(resolve => {
      replies.set(next, resolve)
      ws.send(JSON.stringify({ e: name, a: args, i: next++ }))
    })
  return { ws, id, joined, event, events, emit, listen: fn => listeners.push(fn) }
}

/**
 * Editor wie ShareJS im Browser: höchstens eine Änderung unterwegs, weitere warten. Führt Kommentare und nachverfolgte
 * Änderungen wie document-container.ts. `track` schaltet das Nachverfolgen eigener Eingaben ein.
 */
export async function openEditor(window, id, { track = false } = {}) {
  const [error, lines, version, , ranges] = await window.emit('joinDoc', id, { encodeRanges: true })
  assert.equal(error, null)
  const utf8 = value => Buffer.from(value, 'latin1').toString('utf8')
  for (const { op } of [...(ranges.changes ?? []), ...(ranges.comments ?? [])]) for (const key of ['i', 'd', 'c']) if (op[key]) op[key] = utf8(op[key])
  const editor = { text: lines.map(utf8).join('\n'), version, remote: 0, track, ranges: new RangesTracker(ranges.changes, ranges.comments) }
  let inflight = null
  let pending = null
  let queue = []
  let seed = RangesTracker.generateIdSeed()
  editor.ranges.setIdSeed(seed)
  const note = (op, tc, user_id) => {
    editor.ranges.track_changes = !!tc
    for (const part of op) editor.ranges.applyOp(part, { user_id })
  }
  const flush = () => {
    if (inflight || !pending) return
    ;[inflight, pending] = [pending, null]
    window.emit('applyOtUpdate', id, { doc: id, v: editor.version, op: inflight, meta: { ...(editor.track && { tc: seed }) } })
    seed = RangesTracker.generateIdSeed()
    editor.ranges.setIdSeed(seed)
  }
  const against = (op, server) => [text.transform(op, server, 'left'), text.transform(server, op, 'right')]
  const receive = message => {
    assert.equal(message.v, editor.version)
    editor.version++
    if (!message.op) inflight = null
    else {
      let { op } = message
      if (inflight) [inflight, op] = against(inflight, op)
      if (pending) [pending, op] = against(pending, op)
      editor.text = text.apply(editor.text, op)
      if (message.meta.tc) editor.ranges.setIdSeed(message.meta.tc)
      note(op, message.meta.tc, message.meta.user_id)
      editor.ranges.setIdSeed(seed)
      editor.remote++
    }
    flush()
  }
  window.listen(({ e, a: [message] }) => {
    if (e !== 'otUpdateApplied' || message.doc !== id) return
    queue = [...queue, message].sort((a, b) => a.v - b.v)
    while (queue.length && queue[0].v <= editor.version) receive(queue.shift())
  })
  editor.change = op => {
    editor.text = text.apply(editor.text, op)
    note(op, editor.track, USER_ID)
    pending = pending ? text.compose(pending, op) : op
    flush()
  }
  editor.replace = (from, to) => editor.change(diff(editor.text, editor.text.replace(from, to)))
  editor.idle = () => !inflight && !pending && !queue.length
  return editor
}
