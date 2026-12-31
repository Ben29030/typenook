import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { History, sha256 } from '../lib/history.mjs'
import { Projects } from '../lib/projects.mjs'
import { readZip } from '../lib/zip.mjs'
import { connect, idOf, openProjects, sandbox, startServer, until } from './helfer.mjs'

const start = async (t, files) => {
  const config = await sandbox(t)
  const { projects, project } = await openProjects(config, files)
  const http = await startServer(t, config, projects)
  t.after(() => projects.close())
  const url = `/project/${project.id}`
  const get = async rest => (await http.call('GET', url + rest)).json()
  const post = async (rest, body) => {
    const answer = await http.call('POST', url + rest, body)
    return { status: answer.status, ...(await answer.json()) }
  }
  const at = rel => path.join(project.dir, rel)
  const type = async (rel, text, p = 0) => {
    const id = await idOf(project, rel)
    return project.run(async () => {
      const doc = await project.doc(id)
      await doc.apply({ v: doc.version, op: [{ i: text, p }] }, 'editor')
    })
  }
  const content = async (v, rel) => {
    const { files, read } = await project.history.at(v)
    return files.has(rel) ? (await read(files.get(rel))).toString() : null
  }
  return { config, projects, project, http, url, get, post, at, type, content }
}
const who = update => update.meta.users.map(u => u.first_name)

test('Verlauf: Ein Programm schreibt eine nie geöffnete Datei um, die alte Fassung bleibt vergleichbar und kommt zurück', async t => {
  const { projects, get, post, at, content } = await start(t, { 'main.tex': 'x', 'kapitel/Einführung ä.tex': 'Alter Absatz.\nBleibt.\n' })
  const rel = 'kapitel/Einführung ä.tex'
  await projects.captureAll()
  await fs.writeFile(at(rel), 'Neuer Absatz.\nBleibt.\n')
  const { updates } = await get('/updates?min_count=10')
  assert.deepEqual(updates.map(u => [u.fromV, u.toV, u.pathnames, who(u)]), [[1, 2, [rel], ['Anderes Programm']], [0, 1, [], ['Lokal']]])
  assert.deepEqual(updates[1].project_ops.map(op => op.add.pathname).sort(), [rel, 'main.tex'].sort())
  const { diff } = await get(`/diff?from=1&to=2&pathname=${encodeURIComponent(rel)}`)
  assert.equal(diff.map(p => p.u ?? p.d ?? '').join(''), 'Alter Absatz.\nBleibt.\n')
  assert.equal(diff.map(p => p.u ?? p.i ?? '').join(''), 'Neuer Absatz.\nBleibt.\n')
  assert.equal(diff.find(p => p.i).meta.users[0].first_name, 'Anderes Programm')
  assert.deepEqual((await get('/filetree/diff?from=1&to=2')).diff.find(f => f.pathname === rel).operation, 'edited')

  const restored = await post('/revert_file', { version: 1, pathname: rel })
  assert.equal(restored.type, 'doc')
  assert.equal(await fs.readFile(at(rel), 'utf8'), 'Alter Absatz.\nBleibt.\n')
  const after = (await get('/updates')).updates
  assert.equal(after[0].meta.origin.kind, 'file-restore')
  assert.equal(await content(2, rel), 'Neuer Absatz.\nBleibt.\n', 'Der Stand vor der Wiederherstellung bleibt')
})

test('Verlauf: Eingaben kurz vor einer Änderung von außen werden eine eigene Version', async t => {
  const { project, get, at, type, content } = await start(t, { 'main.tex': 'Anfang\n' })
  await project.history.capture()
  await type('main.tex', 'Getippt. ')
  await fs.writeFile(at('main.tex'), 'Ganz neu vom Programm\n')
  await project.sync()
  await type('main.tex', 'Danach. ')
  const { updates } = await get('/updates')
  assert.deepEqual(updates.map(who), [['Lokal'], ['Anderes Programm'], ['Lokal'], ['Lokal']])
  assert.deepEqual(await Promise.all([1, 2, 3].map(v => content(v, 'main.tex'))), ['Anfang\n', 'Getippt. Anfang\n', 'Ganz neu vom Programm\n'])
  // Das Programm kannte die Eingabe nicht, deshalb hat der Dienst sie wieder eingefügt (ADR 0003).
  assert.equal(await content(4, 'main.tex'), 'Danach. Getippt. Ganz neu vom Programm\n')
})

test('Verlauf: Eingaben desselben Verfassers werden zusammengefasst, der erste Stand bleibt', async t => {
  const { project, get, type, content } = await start(t, { 'main.tex': 'Import' })
  await project.history.capture()
  for (const text of ['a', 'b', 'c']) {
    await type('main.tex', text)
    await project.history.flush()
  }
  const { updates } = await get('/updates')
  assert.deepEqual(updates.map(u => [u.fromV, u.toV]), [[1, 4], [0, 1]])
  assert.equal(await content(1, 'main.tex'), 'Import')
  assert.equal(await content(4, 'main.tex'), 'cbaImport')
  // Auch nach einem Neustart.
  const again = new History({ dir: project.history.dir, folder: () => project.dir, scan: () => project.run(() => project.scan()), report: assert.fail })
  assert.deepEqual((await again.updates(undefined, 10)).updates.map(u => u.toV), [4, 1])
})

test('Verlauf: Versionen entstehen von selbst, auch für Dateien, die nicht offen sind', async t => {
  const { projects, project, http, at } = await start(t, { 'main.tex': 'x', 'zwei.tex': 'alt' })
  await projects.captureAll()
  await connect(t, http, project.id)
  await sleep(200)
  await fs.writeFile(at('zwei.tex'), 'neu')
  const { updates } = await until(async () => {
    const list = await project.history.updates(undefined, 10)
    return list.updates.length === 2 && list
  }, 'eine Version ohne Zutun', 20_000)
  assert.deepEqual(updates[0].pathnames, ['zwei.tex'])
})

test('Verlauf: anlegen, umbenennen, löschen und zurückholen, auch Binärdateien', async t => {
  const { project, http, url, get, post, at } = await start(t, { 'main.tex': 'x', 'bilder/größe.png': Buffer.from([0, 1, 2, 255]) })
  await project.history.capture()
  const image = await idOf(project, 'bilder/größe.png')
  await http.call('POST', `${url}/file/${image}/rename`, { name: 'neu.png' })
  await project.history.capture()
  const { diff } = await get('/filetree/diff?from=1&to=2')
  assert.deepEqual(diff.find(f => f.operation), { pathname: 'bilder/größe.png', newPathname: 'bilder/neu.png', editable: false, operation: 'renamed' })
  assert.deepEqual(await get('/diff?from=1&to=2&pathname=bilder/neu.png'), { diff: { binary: true } })
  await fs.rm(at('bilder'), { recursive: true })
  await sleep(1100)
  await project.run(() => project.scan())
  await sleep(1100)
  const { updates } = await get('/updates')
  assert.deepEqual(updates[0].project_ops, [{ remove: { pathname: 'bilder/neu.png' }, atV: 2 }])
  const removed = (await get('/filetree/diff?from=2&to=3')).diff.find(f => f.operation === 'removed')
  assert.equal(removed.deletedAtV, 2)
  assert.deepEqual(await post('/restore_file', { version: removed.deletedAtV, pathname: removed.pathname }), { status: 200, id: image, type: 'file', path: 'bilder/neu.png' })
  assert.deepEqual([...(await fs.readFile(at('bilder/neu.png')))], [0, 1, 2, 255])
})

test('Verlauf: ganzes Projekt zurücksetzen und einen Stand als ZIP laden', async t => {
  const { config, project, http, url, get, post, at, content } = await start(t, { 'main.tex': 'eins\r\n', 'weg.tex': 'weg', 'gleich.tex': 'gleich' })
  await project.history.capture()
  const id = await idOf(project, 'main.tex')
  const { event, events } = await connect(t, http, project.id)
  await project.run(() => project.doc(id))
  await fs.writeFile(at('main.tex'), 'zwei\r\n')
  await fs.rm(at('weg.tex'))
  await fs.writeFile(at('dazu.tex'), 'dazu')
  await project.sync()
  await sleep(1100)
  await project.sync()
  await project.history.capture()
  await event('otUpdateApplied')
  events.length = 0
  const restored = await http.call('POST', `${url}/revert-project`, { version: 1 })
  assert.deepEqual((await restored.json()).map(f => f.path).sort(), ['gleich.tex', 'main.tex', 'weg.tex'])
  assert.deepEqual((await fs.readdir(project.dir)).sort(), ['gleich.tex', 'main.tex', 'weg.tex'])
  assert.equal(await fs.readFile(at('main.tex'), 'utf8'), 'eins\r\n')
  await until(() => events.some(e => e.e === 'otUpdateApplied'), 'Der offene Editor bekommt den alten Text')
  assert.equal((await fs.readdir(config.trash, { recursive: true })).some(f => f.endsWith('dazu.tex')), true)
  const { updates } = await get('/updates')
  assert.equal(updates[0].meta.origin.kind, 'project-restore')
  assert.equal(await content(updates[0].fromV, 'dazu.tex'), 'dazu')
  const zip = await readZip(Buffer.from(await (await http.call('GET', `${url}/version/1/zip`)).arrayBuffer()))
  assert.deepEqual(Object.fromEntries(zip.map(f => [f.path, f.bytes.toString()])), { 'main.tex': 'eins\r\n', 'weg.tex': 'weg', 'gleich.tex': 'gleich' })
})

test('Verlauf: Beim Wiederherstellen gelten auch Eingaben, die gerade erst kamen, als gesichert', async t => {
  const { project, post, type, get, content, at } = await start(t, { 'main.tex': 'alt' })
  await project.history.capture()
  await type('main.tex', 'eben getippt ')
  assert.equal((await post('/revert_file', { version: 1, pathname: 'main.tex' })).status, 200)
  assert.equal(await fs.readFile(at('main.tex'), 'utf8'), 'alt')
  const [latest] = (await get('/updates')).updates
  assert.equal(await content(latest.fromV, 'main.tex'), 'eben getippt alt')
  await type('main.tex', 'weiter ')
  assert.equal(await fs.readFile(at('main.tex'), 'utf8'), 'weiter alt')
})

test('Verlauf: benannte Stände anlegen, wiederfinden, löschen und beim Aufräumen behalten', async t => {
  const { project, http, url, get, post, at, content } = await start(t, { 'main.tex': '0' })
  await project.history.capture()
  for (let n = 1; n <= 6; n++) {
    await fs.writeFile(at('main.tex'), `Stand ${n}`)
    await project.history.capture({ origin: { kind: 'upload' } }) // hält die Versionen auseinander
  }
  const label = await post('/labels', { comment: 'Abgabe für Prüfer', version: 3 })
  assert.equal((await post('/labels', { comment: ' ', version: 3 })).status, 400)
  assert.deepEqual((await get('/labels')).map(l => [l.comment, l.version]), [['Abgabe für Prüfer', 3]])
  assert.equal((await get('/updates')).updates.find(u => u.toV === 3).labels[0].id, label.id)
  await project.history.tidy(Date.now() + 40 * 24 * 3600_000)
  // Alles liegt am selben Tag: Es bleiben der benannte und der letzte Stand.
  const kept = (await get('/updates')).updates.map(u => u.toV)
  assert.ok(kept.length <= 3 && kept.includes(3) && kept.includes(7), String(kept))
  assert.equal(await content(3, 'main.tex'), 'Stand 2')
  assert.equal(await content(7, 'main.tex'), 'Stand 6')
  const objects = (await fs.readdir(project.history.objects, { recursive: true, withFileTypes: true })).filter(e => e.isFile())
  assert.equal(objects.length, kept.length, 'nicht mehr gebrauchte Inhalte sind weg')
  assert.equal((await http.call('DELETE', `${url}/labels/${label.id}`)).status, 204)
  assert.deepEqual(await get('/labels'), [])
})

test('Verlauf: Beim Aufräumen bleibt 30 Tage lang der Stand vor einer Änderung durch ein Programm', async t => {
  const { project, at, type, get } = await start(t, { 'main.tex': 'x' })
  await project.history.capture()
  await type('main.tex', 'Nutzer ')
  await fs.writeFile(at('main.tex'), 'Programm')
  await project.sync()
  await type('main.tex', 'Nutzer danach ')
  await project.history.capture()
  await project.history.tidy(Date.now() + 2 * 24 * 3600_000)
  assert.ok((await get('/updates')).updates.map(u => u.toV).includes(2))
})

test('Verlauf: Die Platzgrenze entfernt die ältesten Stände, nie den benannten oder den neuesten', async t => {
  const { project, at } = await start(t, { 'bild.png': randomBytes(1000) })
  const { history } = project
  history.limit = 25_000
  const wanted = []
  for (let n = 0; n < 8; n++) {
    wanted.push(randomBytes(10_000))
    await fs.writeFile(at('bild.png'), wanted[n])
    await history.capture({ origin: { kind: 'upload' } })
  }
  await history.addLabel('wichtig', 2)
  await history.tidy()
  const versions = (await history.updates(undefined, 20)).updates.map(u => u.toV)
  assert.ok(versions.includes(2) && versions.includes(8) && !versions.includes(3), String(versions))
  for (const v of versions) {
    const { files, read } = await history.at(v)
    assert.deepEqual(await read(files.get('bild.png')), wanted[v - 1])
  }
  const size = (await Promise.all((await fs.readdir(history.objects, { recursive: true, withFileTypes: true })).filter(e => e.isFile()).map(e => fs.stat(path.join(e.parentPath, e.name))))).reduce((sum, s) => sum + s.size, 0)
  assert.ok(size < 25_000 + 11_000, `${size} Bytes`)
})

test('Verlauf: Eine halbe letzte Zeile und ein beschädigter Inhalt schaden den übrigen Versionen nicht', async t => {
  const { project, post, at } = await start(t, { 'main.tex': 'eins', 'b.tex': 'b' })
  await project.history.capture()
  await fs.writeFile(at('main.tex'), 'zwei')
  await project.history.capture()
  await fs.appendFile(project.history.logFile, '{"v":3,"start":17')
  const messages = []
  const open = () => new History({ dir: project.history.dir, folder: () => project.dir, scan: () => project.run(() => project.scan()), report: text => messages.push(text) })
  assert.deepEqual((await open().updates(undefined, 10)).updates.map(u => u.toV), [2, 1])
  assert.deepEqual(messages, [])
  assert.match(await fs.readFile(project.history.logFile, 'utf8'), /\}\n$/)

  const h = sha256('eins')
  await fs.writeFile(path.join(project.history.objects, h.slice(0, 2), h.slice(2)), 'kaputt')
  const answer = await post('/revert-project', { version: 1 })
  assert.equal(answer.status, 400)
  assert.match(answer.message, /beschädigt/)
  assert.equal(await fs.readFile(at('main.tex'), 'utf8'), 'zwei')

  const lines = (await fs.readFile(project.history.logFile, 'utf8')).split('\n')
  await fs.writeFile(project.history.logFile, [lines[0], '{"v":2,', '{"v":3,"files":{}}', ''].join('\n'))
  assert.deepEqual((await open().updates(undefined, 10)).updates.map(u => u.toV), [1])
  assert.equal(messages.length, 1)
})

test('Verlauf: Hartes Beenden beschädigt keine fertige Version', async t => {
  const config = await sandbox(t)
  const { project } = await openProjects(config, { 'main.tex': 'Start', 'bild.bin': Buffer.alloc(3) })
  const script = `
    import fs from 'node:fs/promises'
    import path from 'node:path'
    const { Projects } = await import(${JSON.stringify(new URL('../lib/projects.mjs', import.meta.url).href)})
    const projects = new Projects(${JSON.stringify(config)})
    await projects.start()
    const [project] = await projects.list()
    for (let n = 0; ; n++) {
      await fs.writeFile(path.join(project.dir, 'main.tex'), 'Fassung ' + n + ' ' + 'x'.repeat(20000))
      await fs.writeFile(path.join(project.dir, 'bild.bin'), Buffer.alloc(200000, n))
      await project.history.capture({ origin: { kind: 'upload' } })
      process.stdout.write('.')
    }`
  let before = 0
  for (let round = 0; round < 5; round++) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
    let done = 0
    await new Promise(resolve => child.stdout.on('data', data => (done += data.length) >= 3 && resolve()))
    await sleep(Math.random() * 40)
    child.kill('SIGKILL')
    await new Promise(resolve => child.once('exit', resolve))
    const projects = new Projects(config)
    await projects.start()
    const { history } = await projects.get(project.id)
    const { updates } = await history.updates(undefined, 1000)
    assert.ok(updates[0].toV >= before + done, 'Jede gemeldete Version ist da')
    for (const { toV } of updates) {
      const { files, read } = await history.at(toV)
      for (const file of files.values()) await read(file)
    }
    before = updates[0].toV
  }
})

test('Verlauf: Gleichzeitige Änderungen von Editor und Programm gehen nicht verloren', async t => {
  const { project, at, type, get } = await start(t, { 'main.tex': 'Mitte\n', 'neben.tex': '' })
  await project.history.capture()
  const program = (async () => {
    for (let n = 0; n < 15; n++) {
      await fs.writeFile(at('neben.tex'), `Programm ${n}`)
      await project.sync()
      await sleep(5)
    }
  })()
  for (let n = 0; n < 30; n++) {
    await type('main.tex', `[${n}]`)
    if (n % 7 === 0) project.history.captureQuietly()
  }
  await program
  const { updates } = await get('/updates?min_count=100')
  const { files, read } = await project.history.at(updates[0].toV)
  assert.equal((await read(files.get('main.tex'))).toString(), await fs.readFile(at('main.tex'), 'utf8'))
  assert.equal((await read(files.get('neben.tex'))).toString(), 'Programm 14')
  for (const u of updates) {
    if (u.pathnames.includes('neben.tex')) assert.deepEqual(who(u), ['Anderes Programm'])
    if (u.pathnames.includes('main.tex')) assert.deepEqual(who(u), ['Lokal'])
  }
})

test('Verlauf: Lässt er sich nicht schreiben, wird trotzdem gespeichert und einmal gewarnt', async t => {
  const { project, http, type, at } = await start(t, { 'main.tex': 'x' })
  await project.history.capture()
  const { event, events } = await connect(t, http, project.id)
  await fs.rm(project.history.objects, { recursive: true })
  await fs.writeFile(project.history.objects, 'im Weg')
  await type('main.tex', 'neu ')
  await project.history.captureQuietly()
  await project.history.captureQuietly()
  assert.match((await event('hinweis'))[0], /Versionsverlauf lässt sich gerade nicht schreiben/)
  assert.equal(events.some(e => e.e === 'hinweis'), false)
  assert.equal(await fs.readFile(at('main.tex'), 'utf8'), 'neu x')
  await fs.rm(project.history.objects)
  await project.history.captureQuietly()
  const { updates } = await project.history.updates(undefined, 5)
  assert.deepEqual(updates[0].pathnames, ['main.tex'])
  assert.deepEqual(updates[0].meta.by, ['ich'])
})

test('Verlauf: Ein Projektordner behält ihn beim Umbenennen und im Papierkorb', async t => {
  const { config, projects, project, http, url } = await start(t, { 'main.tex': 'x' })
  await project.history.capture()
  await fs.rename(project.dir, path.join(config.projects, 'Anders'))
  const [renamed] = await projects.list()
  assert.deepEqual([renamed.id, renamed.name], [project.id, 'Anders'])
  assert.equal((await http.call('DELETE', url)).status, 200)
  assert.deepEqual(await projects.list(), [])
  assert.equal((await http.call('GET', url)).status, 404)
  const [deleted] = await fs.readdir(config.trash)
  await fs.rename(path.join(config.trash, deleted), path.join(config.projects, 'Zurück'))
  const [back] = await projects.list()
  assert.deepEqual([back.id, back.name, (await back.history.updates(undefined, 5)).updates.length], [project.id, 'Zurück', 1])
  await projects.remove(back)
  await fs.rm(config.trash, { recursive: true })
  await new Projects(config).start()
  await assert.rejects(fs.stat(project.stateDir), { code: 'ENOENT' })
})
