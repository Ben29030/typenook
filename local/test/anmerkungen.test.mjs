import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { PROGRAM_ID, USER_ID as ME } from '../lib/config.mjs'
import { newId, retryBusy } from '../lib/files.mjs'
import { connect, idOf, openEditor, openProjects, RangesTracker, sandbox, startServer, until } from './helfer.mjs'

const TEXT = 'Anfang.\n\nHier steht die wichtige Stelle im Text.\n\nEnde mit Ä und 😀.\n'
const SPOT = 'wichtige Stelle'

const setup = async (t, files = { 'main.tex': TEXT }) => {
  const config = await sandbox(t)
  const { projects, project } = await openProjects(config, files, 'Arbeit ü')
  const web = await startServer(t, config, projects)
  return { config, projects, project, ...web, web, file: rel => path.join(project.dir, rel), read: rel => fs.readFile(path.join(project.dir, rel), 'utf8'), ...api(web, project) }
}

/** Dieselben Anfragen wie die Seitenleiste „Review“. */
function api({ call }, project) {
  const base = `/project/${project.id}`
  const ok = async (...args) => {
    const response = await call(...args)
    assert.ok(response.ok, `${args[1]}: ${response.status} ${await response.clone().text()}`)
    return response
  }
  return {
    post: (url, body = {}) => ok('POST', base + url, body),
    remove: url => ok('DELETE', base + url),
    threads: async () => (await ok('GET', `${base}/threads`)).json(),
    // Stelle im Text je Kommentar und Änderung, wie sie die Übersicht der Oberfläche bekommt
    ranges: async () => Object.fromEntries((await (await ok('GET', `${base}/ranges`)).json()).map(({ id, ranges }) => [id, ranges])),
    track: on => ok('POST', `${base}/track_changes`, { on_for: { [ME]: on } }),
  }
}

async function comment({ post }, editor, quote = SPOT, content = 'Bitte belegen') {
  const thread = newId()
  await post(`/thread/${thread}/messages`, { content })
  editor.change([{ c: quote, p: editor.text.indexOf(quote), t: thread }])
  await until(editor.idle, 'Kommentar bestätigt')
  return thread
}

const shape = ({ changes = [], comments = [] }) => ({
  changes: changes.map(({ id, op, metadata }) => ({ id, op: { ...op }, by: metadata.user_id })),
  comments: comments.map(({ id, op }) => ({ id, op: { ...op } })),
})

/** Prüft Dienst, Datei und Browser gemeinsam. */
async function same(project, id, editor, { changes = true } = {}) {
  await until(editor.idle, 'alles bestätigt')
  const doc = await project.run(() => project.doc(id))
  await until(() => editor.text === doc.text && editor.idle(), 'gleicher Text')
  assert.deepEqual(shape(editor.ranges).comments, shape(doc.notes).comments)
  if (changes) assert.deepEqual(shape(editor.ranges).changes, shape(doc.notes).changes)
  return doc
}

const restart = async (t, config) => {
  const { projects, project } = await openProjects(config, {}, 'Arbeit ü')
  const web = await startServer(t, config, projects)
  return { projects, project, ...api(web, project), web }
}

test('Kommentare: anlegen, antworten, bearbeiten, erledigen, wieder öffnen, löschen, auch nach einem Neustart', async t => {
  const { config, project, web, post, remove, threads, ranges } = await setup(t)
  const id = await idOf(project, 'main.tex')
  const [window, other] = [await connect(t, web, project.id), await connect(t, web, project.id)]
  const editor = await openEditor(window, id)
  const thread = await comment({ post }, editor)
  const [seen, message] = await other.event('new-comment')
  assert.equal(seen, thread)
  assert.equal(message.content, 'Bitte belegen')
  assert.equal(message.user.id, ME)
  await post(`/thread/${thread}/messages`, { content: 'Antwort' })
  const [, reply] = await other.event('new-comment')
  await post(`/thread/${thread}/messages/${message.id}/edit`, { content: 'Bitte mit Quelle belegen' })
  assert.deepEqual(await other.event('edit-message'), [thread, message.id, 'Bitte mit Quelle belegen'])
  await post(`/doc/${id}/thread/${thread}/resolve`)
  assert.equal((await other.event('resolve-thread'))[0], thread)

  const later = await restart(t, config)
  const saved = (await later.threads())[thread]
  assert.equal(saved.resolved, true)
  assert.equal(saved.resolved_by_user.id, ME)
  assert.deepEqual(saved.messages.map(m => m.content), ['Bitte mit Quelle belegen', 'Antwort'])
  assert.deepEqual((await later.ranges())[id].comments[0].op, { c: SPOT, p: TEXT.indexOf(SPOT), t: thread })
  await later.post(`/doc/${id}/thread/${thread}/reopen`)
  await later.remove(`/thread/${thread}/own-messages/${reply.id}`)
  assert.equal((await later.threads())[thread].resolved, undefined)
  assert.equal((await later.threads())[thread].messages.length, 1)
  await later.remove(`/doc/${id}/thread/${thread}`)
  const last = await restart(t, config)
  assert.deepEqual(await last.threads(), {})
  assert.deepEqual(await last.ranges(), {})
  assert.deepEqual((await fs.readdir(later.project.notesDir)).sort(), ['gespraeche.json'])
})

test('Kommentare: Unbrauchbare Eingaben ändern nichts', async t => {
  const { project, web, threads } = await setup(t)
  const url = `/project/${project.id}/thread/${newId()}/messages`
  assert.equal((await web.call('POST', url, { content: '  ' })).status, 400)
  assert.equal((await web.call('POST', url, { content: 'x'.repeat(10_001) })).status, 400)
  assert.equal((await web.call('POST', `${url}/${newId()}/edit`, { content: 'x' })).status, 404)
  assert.deepEqual(await threads(), {})
})

test('Kommentar und nachverfolgte Änderung wandern mit: Eingabe, anderes Programm, Umbenennen, Verlauf, Neustart, Kopie', async t => {
  const { config, projects, project, web, post, track, file } = await setup(t)
  const id = await idOf(project, 'main.tex')
  await project.history.capture()
  const window = await connect(t, web, project.id)
  await track(true)
  let editor = await openEditor(window, id, { track: true })
  const thread = await comment({ post }, editor)
  editor.replace('Ende mit', 'Ende NEU mit')
  let doc = await same(project, id, editor)
  const sits = notes => {
    const [{ op }] = notes.comments
    assert.equal(op.c, SPOT)
    assert.ok(notes.changes.some(c => c.op.i === 'NEU ' && c.metadata.user_id === ME), JSON.stringify(notes.changes))
  }
  sits(doc.notes)

  editor.change([{ i: 'Vorn 😀 ', p: 0 }])
  sits((await same(project, id, editor)).notes)

  const outside = async change => {
    const target = path.join(project.dir, project.pathOf(id))
    await fs.writeFile(target, change(await fs.readFile(target, 'utf8')))
  }
  await outside(s => `Neue erste Zeile\n${s}`)
  await until(() => editor.text.startsWith('Neue erste Zeile'), 'Änderung von außen im Editor')
  sits((await same(project, id, editor)).notes)

  await fs.rename(file('main.tex'), file('kapitel ä.tex'))
  await until(() => project.pathOf(id) === 'kapitel ä.tex', 'umbenannt')
  await project.run(() => project.rename(id, 'text.tex'))
  sits((await same(project, id, editor)).notes)

  // Kopie des Projekts: eigene Dateien, dieselben Anmerkungen
  const { project_id: copyId } = await (await web.call('POST', `/project/${project.id}/clone`, { projectName: 'Kopie ü' })).json()
  const copy = await projects.get(copyId)
  const copied = await copy.run(() => copy.doc(copy.state.entities['text.tex']))
  sits(copied.notes)
  assert.equal(copy.state.trackChanges, true)
  assert.equal((await copy.threads.all())[thread].messages[0].content, 'Bitte belegen')

  // Bei beendetem Dienst geändert
  window.ws.terminate()
  await web.server.close()
  await outside(s => s.replace('Neue erste Zeile\n', '').replace('Anfang.', 'Ein ganz anderer Anfang.'))
  const later = await restart(t, config)
  doc = await later.project.run(() => later.project.doc(id))
  sits(doc.notes)
  assert.ok(doc.notes.changes.some(c => c.metadata.user_id === PROGRAM_ID))

  // Zurück auf den ersten Stand: Der Kommentar bleibt, das Zurücksetzen ist kein Vorschlag.
  editor = await openEditor(await connect(t, later.web, later.project.id), id, { track: true })
  await later.project.restore(1)
  const [restored] = (await later.project.run(() => later.project.annotatedDocs()))
  assert.equal(restored.text, TEXT)
  assert.equal(restored.notes.comments[0].op.c, SPOT)
  assert.deepEqual(restored.notes.changes.filter(c => c.op.i), [])
})

test('Verschwindet die Textstelle, bleibt der Kommentar und sitzt später wieder richtig', async t => {
  const { project, web, post, file, read, ranges } = await setup(t, { 'main.tex': TEXT, 'weg.tex': TEXT })
  const id = await idOf(project, 'main.tex')
  const editor = await openEditor(await connect(t, web, project.id), id)
  const thread = await comment({ post }, editor)
  const at = TEXT.indexOf(SPOT)
  await fs.writeFile(file('main.tex'), TEXT.replace(SPOT, ''))
  await until(() => !editor.text.includes(SPOT), 'Stelle weg')
  assert.deepEqual((await same(project, id, editor)).notes.comments[0].op, { c: '', p: at, t: thread })
  await fs.writeFile(file('main.tex'), `Davor.\n${TEXT}`)
  await until(() => editor.text.startsWith('Davor.') && editor.ranges.comments[0].op.c, 'Stelle zurück')
  assert.deepEqual((await same(project, id, editor)).notes.comments[0].op, { c: SPOT, p: at + 7, t: thread })

  // Zeichen für Zeichen gelöscht und mit Rückgängig zurückgeholt
  for (let n = SPOT.length; n; n--) editor.change([{ d: SPOT[n - 1], p: at + 7 + n - 1 }])
  await until(editor.idle, 'gelöscht')
  editor.change([{ i: SPOT, p: at + 7, u: true }])
  await until(() => editor.ranges.comments[0].op.c === SPOT, 'Kommentar sitzt wieder')
  await same(project, id, editor)

  // Gelöschte Datei: Kommentar bleibt gespeichert und kommt mit der Datei zurück, auch wenn ein Programm sie neu anlegt.
  const gone = await idOf(project, 'weg.tex')
  const second = await openEditor(await connect(t, web, project.id), gone)
  await comment({ post }, second, SPOT, 'Zweiter')
  await fs.rm(file('weg.tex'))
  await until(async () => !(await ranges())[gone], 'Datei verschwunden')
  await fs.writeFile(file('weg.tex'), `Neu.\n${TEXT}`)
  assert.equal(await idOf(project, 'weg.tex'), gone)
  assert.equal((await ranges())[gone].comments[0].op.p, at + 5)
  assert.equal(await read('weg.tex'), `Neu.\n${TEXT}`)

  // Über die Oberfläche gelöscht
  await project.run(() => project.remove(gone))
  await fs.writeFile(file('weg.tex'), TEXT)
  assert.equal(await idOf(project, 'weg.tex'), gone)
  assert.equal((await ranges())[gone].comments[0].op.p, at)
})

test('Annehmen und Ablehnen, eigene Eingaben und Vorschläge anderer Programme', async t => {
  const { config, project, web, post, track, file, read } = await setup(t, { 'main.tex': TEXT, 'nie offen.tex': TEXT })
  const id = await idOf(project, 'main.tex')
  const window = await connect(t, web, project.id)
  await track(true)
  assert.deepEqual(await window.event('toggle-track-changes'), [{ [ME]: true }])
  const editor = await openEditor(window, id, { track: true })
  const find = (key, value) => editor.ranges.changes.find(c => c.op[key] === value)
  const accept = async ids => {
    await post(`/doc/${id}/changes/accept`, { change_ids: ids })
    assert.deepEqual(await window.event('accept-changes'), [id, ids])
    editor.ranges.removeChangeIds(ids)
  }
  // Wie use-tracked-changes-actions.ts: Ablehnen macht die Änderung als „undo“ rückgängig.
  const reject = change => editor.change([change.op.i ? { d: change.op.i, p: change.op.p, u: true } : { i: change.op.d, p: change.op.p, u: true }])

  editor.change([{ i: 'eins ', p: 0 }])
  editor.change([{ d: 'Hier ', p: editor.text.indexOf('Hier ') }])
  await same(project, id, editor)
  await fs.writeFile(file('main.tex'), (await read('main.tex')).replace('Ende', 'SCHLUSS'))
  await until(() => editor.text.includes('SCHLUSS'), 'Vorschlag im Editor')
  await same(project, id, editor)
  assert.equal(find('i', 'SCHLUSS').metadata.user_id, PROGRAM_ID)

  await accept([find('i', 'eins ').id])
  reject(find('d', 'Hier '))
  await same(project, id, editor)
  reject(find('i', 'SCHLUSS'))
  reject(find('d', 'Ende'))
  await same(project, id, editor)
  assert.equal(await read('main.tex'), `eins ${TEXT}`)
  assert.deepEqual(editor.ranges.changes, [])

  // Auch in einer Datei, die nie offen war, und bei beendetem Dienst
  const closed = await idOf(project, 'nie offen.tex')
  await fs.writeFile(file('nie offen.tex'), TEXT.replace('Anfang', 'Beginn'))
  await until(async () => (await project.run(() => project.annotatedDocs())).find(d => d.id === closed)?.notes.changes.length, 'Vorschlag in geschlossener Datei')
  // Neue Dateien sind kein Vorschlag.
  await fs.writeFile(file('neu.tex'), 'ganz neu\n')
  const fresh = await idOf(project, 'neu.tex')
  await until(async () => (await project.run(() => project.annotatedDocs())).some(d => d.id === fresh), 'neue Datei bekannt')
  window.ws.terminate()
  await web.server.close()
  await fs.writeFile(file('nie offen.tex'), TEXT.replace('Anfang', 'Beginn').replace('Ende', 'Schluss'))
  const later = await restart(t, config)
  const notes = Object.fromEntries((await later.project.run(() => later.project.annotatedDocs())).map(d => [d.id, d.notes]))
  assert.deepEqual(notes[closed].changes.flatMap(c => c.op.i ?? []), ['Beginn', 'Schluss'])
  assert.deepEqual(notes[fresh].changes, [])

  // Ausgeschaltet gilt eine Änderung von außen sofort, offene Vorschläge bleiben.
  await later.track(false)
  await fs.appendFile(file('nie offen.tex'), 'Nachtrag\n')
  const doc = await later.project.run(() => later.project.doc(closed))
  assert.ok(doc.text.endsWith('Nachtrag\n'))
  assert.equal(doc.notes.changes.flatMap(c => c.op.i ?? []).length, 2)
})

// Bei `apart` schreibt der Nutzer in der ersten Hälfte und das Programm in der zweiten. Sonst kann beides an derselben Stelle
// passieren: Dann stimmen Text und Kommentare, die Aufteilung der Vorschläge im Browser erst nach dem nächsten Laden.
for (const apart of [true, false]) test(`Zufällige gleichzeitige Änderungen ${apart ? 'an verschiedenen Stellen' : 'überall'}: Dienst und Browser kennen dieselben Stellen`, async t => {
  let seed = 11
  const random = n => (seed = (seed * 48271) % 2147483647) % n
  const lines = Array.from({ length: 40 }, (_, n) => `Zeile ${n} mit etwas Text ü.`)
  const { config, project, web, post, track, file } = await setup(t, { 'main.tex': lines.join('\n') })
  const id = await idOf(project, 'main.tex')
  const window = await connect(t, web, project.id)
  await track(true)
  let editor = await openEditor(window, id, { track: true })
  for (const n of [3, 17, 30]) await comment({ post }, editor, `Zeile ${n} mit`)
  const middle = s => s.lastIndexOf('\n', s.length / 2)
  const type = () => {
    const p = random(apart ? middle(editor.text) - 200 : editor.text.length)
    if (random(3)) return editor.change([{ i: `<${random(1000)}>`, p }])
    const d = editor.text.slice(p, p + 1 + random(8))
    if (d) editor.change([{ d, p, ...(!random(4) && { u: true }) }])
  }
  for (let round = 0; round < 25; round++) {
    for (let k = random(5); k >= 0; k--) type()
    if (random(2)) {
      // Schreibt wie ein Programm, das die Datei gerade gelesen hat.
      const content = await fs.readFile(file('main.tex'), 'utf8')
      const start = apart ? middle(content) + 200 : 0
      const rows = content.slice(start).split('\n')
      const row = random(rows.length)
      if (random(4)) rows[row] = `${rows[row]} P${round}`
      else rows.splice(row, 1)
      await retryBusy(() => fs.writeFile(file('main.tex'), content.slice(0, start) + rows.join('\n')))
      for (let k = random(3); k >= 0; k--) type()
    }
    await project.sync()
    const doc = await same(project, id, editor, { changes: apart })
    new RangesTracker(doc.notes.changes, doc.notes.comments).validate(doc.text)
    new RangesTracker(editor.ranges.changes, editor.ranges.comments).validate(editor.text)
  }
  editor = await openEditor(await connect(t, web, project.id), id)
  const before = shape((await same(project, id, editor)).notes)
  assert.equal(before.comments.length, 3)
  const later = await openProjects(config, {}, 'Arbeit ü')
  assert.deepEqual(shape((await later.project.run(() => later.project.doc(id))).notes), before)
})

test('Hartes Beenden verliert keinen bestätigten Kommentar und keine bestätigte nachverfolgte Änderung', async t => {
  const config = await sandbox(t)
  const { project } = await openProjects(config, { 'main.tex': '\n' }, 'Arbeit ü')
  const script = `
    import { openProjects, idOf } from ${JSON.stringify(new URL('./helfer.mjs', import.meta.url).href)}
    const { project } = await openProjects(${JSON.stringify(config)}, {}, 'Arbeit ü')
    const id = await idOf(project, 'main.tex')
    await project.run(() => project.track(true))
    const doc = await project.run(() => project.doc(id))
    const base = doc.notes.comments.length
    for (let n = base; ; n++) {
      const [thread, word] = [n.toString(16).padStart(24, '0'), 'Wort' + n + ';']
      await project.run(() => project.threads.add(thread, 'Kommentar ' + n))
      await project.run(() => doc.apply({ v: doc.version, op: [{ i: word, p: 0 }], meta: { tc: n.toString(16).padStart(18, 'a') } }, 'a'))
      await project.run(() => doc.apply({ v: doc.version, op: [{ c: word, p: 0, t: thread }] }, 'a'))
      // Annehmen schreibt die Anmerkungen neu, auch dabei darf nichts verloren gehen.
      if (n % 3 === 0) await project.run(() => (doc.notes.accept([]), doc.saveNotes()))
      console.log(n)
    }`
  for (const rounds of [5, 9, 14]) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    await new Promise(resolve => child.stdout.on('data', data => {
      out += data
      if (out.split('\n').length > rounds) child.kill('SIGKILL')
    }).on('close', resolve))
    const last = Number(out.trim().split('\n').at(-1))
    const later = (await openProjects(config, {}, 'Arbeit ü')).project
    const doc = await later.run(async () => later.doc(later.state.entities['main.tex']))
    const threads = await later.threads.all()
    const tracked = doc.notes.changes.map(c => c.op.i ?? '').join('')
    for (let n = 0; n <= last; n++) {
      const thread = n.toString(16).padStart(24, '0')
      assert.equal(threads[thread]?.messages[0].content, `Kommentar ${n}`)
      assert.equal(doc.notes.comments.find(c => c.id === thread)?.op.c, `Wort${n};`)
      assert.ok(tracked.includes(`Wort${n};`), `Wort${n} nicht mehr nachverfolgt`)
    }
  }
})

test('Viele Änderungen kürzen das Protokoll, ohne eine Stelle zu verlieren', async t => {
  const { config, project, web, post } = await setup(t)
  const id = await idOf(project, 'main.tex')
  const editor = await openEditor(await connect(t, web, project.id), id)
  await comment({ post }, editor)
  const doc = await project.run(() => project.doc(id))
  doc.logLines = 1995
  for (let n = 0; n < 12; n++) await project.run(() => doc.apply({ v: doc.version, op: [{ i: `${n} `, p: 0 }] }, 'a'))
  const later = (await openProjects(config, {}, 'Arbeit ü')).project
  const [{ op }] = (await later.run(() => later.doc(id))).notes.comments
  assert.equal(op.p, doc.text.indexOf(SPOT))
  assert.equal(op.c, SPOT)
})

test('KOMMENTARE nennt Datei, Zeile und Text und verlangt Schlüssel und Projekt', async t => {
  const { config, project, web, post, track, file } = await setup(t, { 'main.tex': TEXT, 'weg.tex': TEXT })
  const id = await idOf(project, 'main.tex')
  const editor = await openEditor(await connect(t, web, project.id), id)
  const [thread, done] = [await comment({ post }, editor), await comment({ post }, editor, 'Anfang', 'Längst erledigt')]
  await post(`/thread/${thread}/messages`, { content: 'Quelle: Müller\nSeite 3' })
  await post(`/doc/${id}/thread/${done}/resolve`)
  const gone = await openEditor(await connect(t, web, project.id), await idOf(project, 'weg.tex'))
  await comment({ post }, gone, SPOT, 'In gelöschter Datei')
  await project.run(() => project.remove(project.state.entities['weg.tex']))
  await track(true)
  await fs.writeFile(file('main.tex'), `Neue Zeile\n${TEXT}`)

  const ask = (ordner, headers) => fetch(`${web.server.origin}/lokal/kommentare`, { method: 'POST', headers, body: JSON.stringify({ ordner }) })
  assert.equal((await ask(project.dir)).status, 403)
  assert.equal((await ask(project.dir, { Authorization: 'Bearer falsch' })).status, 403)
  const key = { Authorization: `Bearer ${web.server.token}` }
  assert.equal((await ask(config.home, key)).status, 404)

  // Über das Skript, das KI-Werkzeuge aufrufen, im Projektordner und mit dem Node des Tests
  const windows = process.platform === 'win32'
  const local = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
  const env = { ...process.env, ULTRALEAF_HOME: config.home, ULTRALEAF_PORT: String(web.server.port) }
  const pathKey = Object.keys(env).find(name => /^path$/i.test(name)) ?? 'PATH'
  env[pathKey] = [path.dirname(process.execPath), env[pathKey]].join(path.delimiter)
  const [command, args] = windows ? [process.env.ComSpec, ['/d', '/s', '/c', `""${path.join(local, '..', '..', 'KOMMENTARE.cmd')}""`]] : [path.join(process.env.TYPENOOK_BEFEHLE || local, 'KOMMENTARE.command'), []]
  const child = spawn(command, args, { cwd: project.dir, env, windowsVerbatimArguments: windows })
  let out = ''
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', data => (out += data))
  assert.equal(await new Promise(resolve => child.on('close', resolve)), 0, out)
  assert.equal(out, `Arbeit ü: 2 offene Kommentare

- main.tex:4
    Stelle: ${SPOT}
    Kommentar: Bitte belegen
    Antwort: Quelle: Müller
      Seite 3

- ohne Datei
    Kommentar: In gelöschter Datei

Noch nicht angenommene Änderungen:
- main.tex: 1
`)
})
