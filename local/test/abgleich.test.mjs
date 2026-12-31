import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { BUSY } from '../lib/files.mjs'
import { connect, idOf, openEditor, openProjects, sandbox, startServer, until } from './helfer.mjs'

const setup = async (t, files, watching) => {
  const config = await sandbox(t)
  const { projects, project } = await openProjects(config, files, 'Arbeit ü')
  const web = await startServer(t, config, projects, null, watching)
  const window = await connect(t, web, project.id)
  const file = rel => path.join(project.dir, rel)
  return { config, projects, project, web, window, file, read: rel => fs.readFile(file(rel), 'utf8'), tree: browserTree(window) }
}
/** Überwachung, die nie ein Ereignis liefert, wie auf manchen Netzlaufwerken. */
const deaf = { every: 200, start: () => Object.assign(new EventEmitter(), { close() {} }) }
/** Speichert wie Claude Code und viele Editoren. */
const saveAtomic = async (file, content) => {
  await fs.writeFile(`${file}.tmp.4711`, content)
  await rename(`${file}.tmp.4711`, file)
}
/** Unter Windows scheitert Schreiben kurz, wenn der Dienst die Datei gerade benutzt. Werkzeuge versuchen es erneut. */
const patient = async action => {
  for (let n = 1; ; n++) {
    try {
      return await action()
    } catch (error) {
      if (!BUSY.has(error.code) || n > 200) throw error
      await sleep(20)
    }
  }
}

const rename = (from, to) => patient(() => fs.rename(from, to))

/** Führt Baum-Ereignisse so aus wie mutate-in-tree.js in der Oberfläche. */
function browserTree(window) {
  const root = structuredClone(window.joined.project.rootFolder[0])
  const log = []
  const locate = (id, folder = root) => {
    for (const list of ['docs', 'fileRefs', 'folders']) {
      const index = folder[list].findIndex(e => e._id === id)
      if (index >= 0) return { list, index, folder, entity: folder[list][index] }
    }
    for (const child of folder.folders) {
      const found = locate(id, child)
      if (found) return found
    }
  }
  const folderOf = id => (id === root._id ? root : locate(id)?.entity)
  const add = (list, parent, entity) => {
    assert.ok(folderOf(parent), 'Eintrag in unbekanntem Ordner')
    assert.ok(!locate(entity._id), `doppelt: ${entity.name}`)
    folderOf(parent)[list].push(entity)
  }
  const actions = {
    reciveNewDoc: (parent, doc) => add('docs', parent, doc),
    reciveNewFile: (parent, file) => add('fileRefs', parent, file),
    reciveNewFolder: (parent, folder) => add('folders', parent, structuredClone(folder)),
    reciveEntityRename: (id, name) => (locate(id).entity.name = name),
    reciveEntityMove: (id, target) => {
      const { list, index, folder, entity } = locate(id)
      folder[list].splice(index, 1)
      assert.ok(folderOf(target), 'verschoben in unbekannten Ordner')
      folderOf(target)[list].push(entity)
    },
    removeEntity: id => {
      const found = locate(id)
      found?.folder[found.list].splice(found.index, 1)
    },
  }
  window.listen(({ e, a }) => {
    if (!actions[e]) return
    log.push([e, ...a])
    actions[e](...a)
  })
  const paths = (folder = root, prefix = '') => [
    ...[...folder.docs, ...folder.fileRefs].map(e => prefix + e.name),
    ...folder.folders.flatMap(f => [`${prefix}${f.name}/`, ...paths(f, `${prefix}${f.name}/`)]),
  ]
  return { log, paths: () => paths().sort(), id: rel => rel.split('/').reduce((f, name) => f?.folders && [...f.folders, ...f.docs, ...f.fileRefs].find(e => e.name === name), root)?._id }
}

const conflicts = async config => {
  const dir = path.join(config.system, 'Konflikte')
  const names = await fs.readdir(dir, { recursive: true }).catch(() => [])
  const find = part => names.find(n => n.includes(part))
  const content = part => find(part) && fs.readFile(path.join(dir, find(part)), 'utf8')
  return { editor: await content('(Editor)'), other: await content('(anderes Programm)') }
}

test('Änderungen von außen erscheinen ohne Zutun im offenen Editor', async t => {
  const { project, window, file } = await setup(t, { 'kapitel/größe.tex': 'eins\nzwei\ndrei\n' })
  const editor = await openEditor(window, await idOf(project, 'kapitel/größe.tex'))
  for (const [save, content] of [[fs.writeFile, 'eins\nzwei neu\ndrei\n'], [saveAtomic, 'eins\nzwei neu\ndrei Ä\n'], [saveAtomic, 'eins\nzwei neu\ndrei Ö\n']]) {
    const begin = Date.now()
    await save(file('kapitel/größe.tex'), content)
    await until(() => editor.text === content, () => `Editor zeigt ${JSON.stringify(editor.text)}`)
    // Der regelmäßige Abgleich käme erst nach 10 s, hier muss die Überwachung wirken.
    assert.ok(Date.now() - begin < 5000, `dauerte ${Date.now() - begin} ms`)
  }
  assert.equal(editor.remote, 3)
})

test('Der Dateibaum folgt anderen Programmen, umbenannte Einträge behalten ihre Kennung', async t => {
  const { project, window, file, read, tree } = await setup(t, { 'main.tex': 'x', 'a/eins.tex': 'eins', 'a/tief/bild.png': Buffer.from([0, 1]), 'weg/x.tex': 'x' })
  const [one, folder, image] = ['a/eins.tex', 'a', 'a/tief/bild.png'].map(tree.id)
  const shows = (...paths) => until(() => tree.paths().join() === paths.sort().join(), () => `Baum: ${tree.paths()}`)
  const editor = await openEditor(window, one)

  await fs.mkdir(file('neu/ordner'), { recursive: true })
  await fs.writeFile(file('neu/ordner/über.tex'), 'ü')
  await fs.writeFile(file('neu/foto.png'), Buffer.from([1, 2, 0]))
  await shows('a/', 'a/eins.tex', 'a/tief/', 'a/tief/bild.png', 'main.tex', 'neu/', 'neu/foto.png', 'neu/ordner/', 'neu/ordner/über.tex', 'weg/', 'weg/x.tex')

  await rename(file('a'), file('Teil ä'))
  await rename(file('Teil ä/eins.tex'), file('neu/zwei.tex'))
  await fs.rm(file('weg'), { recursive: true })
  await shows('Teil ä/', 'Teil ä/tief/', 'Teil ä/tief/bild.png', 'main.tex', 'neu/', 'neu/foto.png', 'neu/ordner/', 'neu/ordner/über.tex', 'neu/zwei.tex')
  assert.deepEqual(['neu/zwei.tex', 'Teil ä', 'Teil ä/tief/bild.png'].map(tree.id), [one, folder, image])
  editor.change([{ i: 'Kapitel ', p: 0 }])
  await until(editor.idle, 'gespeichert')
  assert.equal(await read('neu/zwei.tex'), 'Kapitel eins')
  await assert.rejects(fs.stat(file('Teil ä/eins.tex')))

  const before = tree.log.length
  await fs.writeFile(file('neu/foto.png'), Buffer.from([1, 2, 0, 4]))
  await until(() => tree.log.length === before + 2, 'neue Fassung des Bilds')
  assert.deepEqual(tree.log.slice(before).map(([e]) => e), ['removeEntity', 'reciveNewFile'])
})

test('Tippen direkt nach dem Umbenennen landet am neuen Ort', async t => {
  const { window, file, read, tree } = await setup(t, { 'alt.tex': 'abc' }, { ...deaf, every: 60_000 })
  const editor = await openEditor(window, tree.id('alt.tex'))
  await rename(file('alt.tex'), file('neu.tex'))
  editor.change([{ i: 'X', p: 0 }])
  await until(editor.idle, 'gespeichert')
  assert.equal(await read('neu.tex'), 'Xabc')
  assert.deepEqual(tree.paths(), ['neu.tex'])
})

test('Zufällige Umbauten: Der Baum im Browser gleicht immer dem Ordner', async t => {
  const { project, file, tree } = await setup(t, { 'a/b/x.tex': 'x', 'a/y.tex': 'y', 'c/z.png': Buffer.from([0]) }, { ...deaf, every: 60_000 })
  let seed = 11
  const random = n => (seed = (seed * 48271) % 2147483647) % n
  const disk = async (rel = '') => {
    const all = []
    for (const e of await fs.readdir(file(rel), { withFileTypes: true })) {
      all.push(rel + e.name + (e.isDirectory() ? '/' : ''))
      if (e.isDirectory()) all.push(...(await disk(`${rel}${e.name}/`)))
    }
    return all.sort()
  }
  for (let round = 0; round < 40; round++) {
    for (let k = 0; k < 4; k++) {
      const all = await disk()
      const folders = ['', ...all.filter(p => p.endsWith('/'))]
      const pick = list => list[random(list.length)]
      const target = `${pick(folders)}n${round}-${k}`
      const source = pick(all)
      const kind = random(4)
      if (kind === 0 || !source) await fs.mkdir(file(target))
      else if (kind === 1) await patient(() => fs.writeFile(file(`${target}${pick(['.tex', '.png'])}`), String(round)))
      else if (!target.startsWith(source)) await rename(file(source.replace(/\/$/, '')), file(target + path.extname(source)))
    }
    // Ein zweiter Abgleich ist nötig, wenn der erste mitten im Umbau lief.
    await until(async () => {
      await project.sync()
      return tree.paths().join() === (await disk()).join()
    }, async () => `Runde ${round}\nBaum:   ${tree.paths()}\nOrdner: ${await disk()}`)
  }
  // Ein Ordner wandert in seinen früheren Unterordner.
  await fs.mkdir(file('außen/innen'), { recursive: true })
  await project.sync()
  await until(() => tree.paths().includes('außen/innen/'), 'neue Ordner')
  const [outer, inner] = [tree.id('außen'), tree.id('außen/innen')]
  await rename(file('außen/innen'), file('innen'))
  await rename(file('außen'), file('innen/außen'))
  await project.sync()
  await until(() => tree.id('innen') === inner && tree.id('innen/außen') === outer, () => `Baum: ${tree.paths()}`)
})

test('Eigenes Speichern, kurzes Verschwinden und halb geschriebene Dateien stören den Editor nicht', async t => {
  const { project, window, file, read, tree } = await setup(t, { 'main.tex': 'Größe\n'.repeat(500), 'b.tex': 'b' })
  const id = tree.id('main.tex')
  const editor = await openEditor(window, id)
  editor.change([{ i: 'Anfang ', p: 0 }])
  await until(editor.idle, 'gespeichert')
  await sleep(600)
  assert.deepEqual([editor.remote, tree.log], [0, []])

  const content = await read('main.tex')
  await rename(file('main.tex'), file('main.tex~'))
  await project.sync()
  await sleep(300)
  await fs.writeFile(file('main.tex'), content)
  await fs.rm(file('main.tex~'))
  await project.sync()

  const next = Buffer.from(content.replace(/Größe\n$/, 'Schluss\n'))
  const handle = await fs.open(file('main.tex'), 'w')
  await sleep(300) // leer, ein Abgleich läuft in dieser Zeit
  await handle.write(next.subarray(0, 10)) // endet mitten im ö
  await sleep(50)
  await handle.write(next.subarray(10))
  await handle.close()
  const seen = []
  window.listen(({ e }) => e === 'otUpdateApplied' && seen.push(editor.text.length))
  await until(() => editor.text === next.toString(), () => `Länge ${editor.text.length} statt ${next.toString().length}`)
  assert.equal(editor.remote, 1)
  await sleep(1300)
  assert.ok(!tree.log.some(([e, entity]) => e === 'removeEntity' && entity === id), JSON.stringify(tree.log))
  assert.equal(tree.id('main.tex'), id)
})

test('Eine eben geleerte Datei gilt nicht als fertig, auch wenn ihre Zeit einen Moment voraus ist', async t => {
  const { project, window, file, tree } = await setup(t, { 'main.tex': 'Inhalt\n' }, { ...deaf, every: 60_000 })
  const editor = await openEditor(window, tree.id('main.tex'))
  await fs.writeFile(file('main.tex'), '')
  await fs.utimes(file('main.tex'), new Date(), new Date(Date.now() + 40))
  const syncing = project.sync()
  await sleep(200)
  assert.equal(editor.text, 'Inhalt\n')
  await fs.writeFile(file('main.tex'), 'Neuer Inhalt\n')
  await syncing
  await until(() => editor.text === 'Neuer Inhalt\n', () => editor.text)
  assert.equal(editor.remote, 1)
})

test('Hunderte Änderungen auf einmal kommen an, auch ganz ohne Ereignisse der Überwachung', async t => {
  const files = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`k${i % 10}/datei${i}.tex`, `alt ${i}\n`]))
  for (const watching of [undefined, deaf]) {
    const { window, file, tree } = await setup(t, files, watching)
    const editors = await Promise.all([0, 150, 299].map(i => openEditor(window, tree.id(`k${i % 10}/datei${i}.tex`))))
    // Wie ein Wechsel des Branches: ändern, löschen, anlegen.
    await Promise.all(Array.from({ length: 300 }, (_, i) => (i % 3 === 1 ? fs.rm(file(`k${i % 10}/datei${i}.tex`)) : saveAtomic(file(`k${i % 10}/datei${i}.tex`), `neu ${i}\n`))))
    await fs.mkdir(file('zusatz'))
    await Promise.all(Array.from({ length: 200 }, (_, i) => fs.writeFile(file(`zusatz/${i}.tex`), 'z')))
    await until(() => tree.paths().length === 200 + 200 + 11, () => `${tree.paths().length} Einträge`)
    assert.ok(!tree.paths().some(p => p.includes('.tmp')))
    await until(() => editors.every(e => e.text.startsWith('neu')), () => editors.map(e => e.text).join())
  }
})

test('Nutzer und Programm schreiben gleichzeitig: Alles ist danach in Datei und Editor', async t => {
  const start = Array.from({ length: 40 }, (_, i) => `Absatz ${i} mit etwas Text.`).join('\n') + '\n'
  const { config, window, file, read, tree } = await setup(t, { 'main.tex': start })
  const editor = await openEditor(window, tree.id('main.tex'))
  const user = (async () => {
    for (let n = 0; n < 60; n++) {
      editor.change([{ i: `<n${n}>`, p: editor.text.indexOf('\n', editor.text.indexOf('Absatz 10 ')) }])
      await sleep(25)
    }
  })()
  const written = []
  const program = (async () => {
    for (let n = 0; n < 25; n++) {
      // Liest, denkt nach und schreibt dann die ganze Datei. Dazwischen hat der Nutzer schon wieder gespeichert.
      const old = await read('main.tex').catch(() => null)
      await sleep(n % 3 ? 5 : 60)
      if (!old) continue
      const next = old.replace(/(Absatz 30 .*)/, `$1<p${n}>`)
      await patient(() => (n % 2 ? saveAtomic : fs.writeFile)(file('main.tex'), next))
      written.push(`<p${n}>`)
      await sleep(40)
    }
  })()
  await Promise.all([user, program])
  await until(async () => editor.idle() && editor.text === (await read('main.tex')), 'Datei und Editor sind gleich')
  await sleep(500)
  assert.equal(editor.text, await read('main.tex'))
  const expected = [...Array.from({ length: 60 }, (_, n) => `<n${n}>`), ...written]
  assert.deepEqual(expected.filter(x => editor.text.split(x).length !== 2), [], 'fehlt oder ist doppelt')
  assert.ok(written.length > 20)
  assert.equal((await conflicts(config)).editor, undefined)
})

test('Dieselbe Stelle: Beide Fassungen bleiben, der Editor bekommt einen Hinweis', async t => {
  t.mock.method(console, 'log', () => {})
  const { config, window, file, read, tree } = await setup(t, { 'teil/a.tex': 'Vorher.\r\nDie Katze schläft.\r\nNachher.\r\n' }, { ...deaf, every: 60_000 })
  const editor = await openEditor(window, tree.id('teil/a.tex'))
  await fs.writeFile(file('teil/a.tex'), 'Vorher.\r\nDer Hund bellt laut.\r\nNachher.\r\n')
  editor.replace('Die Katze schläft', 'Die Katze jagt Mäuse')
  await until(editor.idle, 'gespeichert')
  const [notice] = await window.event('hinweis')
  assert.match(notice, /^teil\/a\.tex: .*dieselbe Stelle/)
  assert.deepEqual(await conflicts(config), {
    editor: 'Vorher.\r\nDie Katze jagt Mäuse.\r\nNachher.\r\n',
    other: 'Vorher.\r\nDer Hund bellt laut.\r\nNachher.\r\n',
  })
  assert.equal((await read('teil/a.tex')).replaceAll('\r\n', '\n'), editor.text)
  // Verschiedene Stellen brauchen keinen Hinweis.
  await fs.writeFile(file('teil/a.tex'), (await read('teil/a.tex')).replace('Nachher', 'Danach'))
  editor.replace('Vorher', 'Zuvor')
  await until(editor.idle, 'gespeichert')
  assert.match(editor.text, /^Zuvor[^]*Danach\.\n$/)
  assert.ok(!window.events.some(e => e.e === 'hinweis'))
})

test('Ein Programm mit veraltetem Stand löscht nichts still', async t => {
  t.mock.method(console, 'log', () => {})
  const { config, project, window, file, read, tree } = await setup(t, { 'main.tex': 'eins\nzwei\ndrei\n' }, { ...deaf, every: 60_000 })
  const editor = await openEditor(window, tree.id('main.tex'))
  const old = await read('main.tex')
  editor.replace('eins', 'eins vom Nutzer')
  await until(editor.idle, 'gespeichert')
  await fs.writeFile(file('main.tex'), old.replace('drei', 'drei vom Programm'))
  await project.sync()
  assert.equal(await read('main.tex'), 'eins vom Nutzer\nzwei\ndrei vom Programm\n')
  assert.equal((await conflicts(config)).editor, undefined)

  // An derselben Stelle ist nicht zu erkennen, ob das Programm die Eingabe kannte: Beides bleibt, mit Hinweis.
  await sleep(20)
  editor.change([{ i: 'Titel ', p: 0 }])
  await until(editor.idle, 'gespeichert')
  await fs.writeFile(file('main.tex'), editor.text.replace('Titel', 'Überschrift'))
  await project.sync()
  assert.match((await window.event('hinweis'))[0], /dieselbe Stelle/)
  await until(() => /Titel /.test(editor.text) && /Überschrift /.test(editor.text), () => editor.text)
  await fs.rm(path.join(config.system, 'Konflikte'), { recursive: true })

  // Genau der alte Stand ist Absicht, etwa ein Zurücksetzen mit Git. Die Fassung des Nutzers bleibt als Kopie.
  await sleep(20)
  editor.replace('zwei', 'zwei neu')
  await until(editor.idle, 'gespeichert')
  const mine = editor.text
  await fs.writeFile(file('main.tex'), mine.replace('zwei neu', 'zwei'))
  await project.sync()
  await until(() => editor.text === mine.replace('zwei neu', 'zwei'), () => editor.text)
  assert.match((await window.event('hinweis'))[0], /entfernt/)
  assert.equal((await conflicts(config)).editor, mine)
})

test('Gelöscht, während der Nutzer tippt: Sein Text bleibt', async t => {
  const { window, file, read, tree } = await setup(t, { 'main.tex': 'x', 'b.tex': 'abc' })
  const editor = await openEditor(window, tree.id('b.tex'))
  await fs.rm(file('b.tex'))
  await until(() => !tree.id('b.tex'), 'aus dem Baum verschwunden')
  editor.change([{ i: 'mehr ', p: 0 }])
  await until(editor.idle, 'gespeichert')
  assert.equal(await read('b.tex'), 'mehr abc')
  await until(() => tree.id('b.tex'), 'wieder im Baum')
})

test('Wird eine Datei zu Binärdaten, verlässt sie den Editor und wird nie überschrieben', async t => {
  const { window, file, tree } = await setup(t, { 'main.tex': 'x', 'b.tex': 'abc' })
  const id = tree.id('b.tex')
  await openEditor(window, id)
  await fs.writeFile(file('b.tex'), Buffer.from('caf\xe9', 'latin1'))
  await until(() => tree.id('b.tex') && tree.id('b.tex') !== id, 'neue Kennung')
  assert.deepEqual(tree.log.map(([e]) => e), ['removeEntity', 'reciveNewFile'])
  assert.deepEqual(await fs.readFile(file('b.tex')), Buffer.from('caf\xe9', 'latin1'))
})

test('Querverweise und Literatur lernen aus Änderungen anderer Programme', async t => {
  const { project, window, file, tree } = await setup(t, { 'main.tex': 'x', 'lit.bib': '' }, { ...deaf, every: 60_000 })
  await project.sync()
  await fs.writeFile(file('main.tex'), '\\label{sec:neu}')
  await fs.writeFile(file('lit.bib'), '@book{a}')
  await project.sync()
  await window.event('references:keys:updated')
  const metas = window.events.filter(e => e.e === 'broadcastDocMeta').map(e => e.a[0])
  assert.deepEqual(metas.find(m => m.docId === tree.id('main.tex')).meta.labels, ['sec:neu'])
})

test('Fällt die Überwachung aus, meldet der Dienst das und gleicht trotzdem ab', async t => {
  const errors = t.mock.method(console, 'error', () => {})
  const start = () => { throw Object.assign(new Error('x'), { code: 'EMFILE' }) }
  const { file, tree } = await setup(t, { 'main.tex': 'x' }, { every: 100, start })
  await fs.writeFile(file('neu.tex'), 'x')
  await until(() => tree.id('neu.tex'), 'neue Datei')
  assert.deepEqual(errors.mock.calls.map(c => c.arguments[0]), ['Änderungen von außen erscheinen verzögert (EMFILE).'])
})

test('Kompilieren für KI-Werkzeuge verlangt den Schlüssel und ein Projekt', async t => {
  const { config, project, web } = await setup(t, { 'main.tex': 'x' })
  const { token } = web.server
  const ask = (ordner, headers) => fetch(`${web.server.origin}/lokal/kompilieren`, { method: 'POST', headers, body: JSON.stringify({ ordner }) })
  assert.equal((await ask(project.dir, {})).status, 403)
  assert.equal((await ask(project.dir, { Authorization: 'Bearer falsch' })).status, 403)
  assert.equal((await ask(project.dir, { Cookie: web.cookie })).status, 403)
  const outside = path.join(config.projects, project.name, '..', '..', 'System')
  for (const dir of [config.home, config.projects, outside, path.join(project.dir, 'fehlt')]) assert.equal((await ask(dir, { Authorization: `Bearer ${token}` })).status, 404, dir)

  const run = (env, ...args) =>
    new Promise(resolve => {
      const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'kompilieren.mjs')
      const child = execFile(process.execPath, [script, ...args], { cwd: project.dir, env: { ...process.env, ULTRALEAF_HOME: config.home, ...env } }, (_, stdout, stderr) => resolve({ code: child.exitCode, out: stdout + stderr }))
    })
  const missing = await run({ ULTRALEAF_PORT: String(web.server.port) })
  assert.deepEqual([missing.code, missing.out.trim()], [2, 'TeX wurde nicht gefunden.'])
  assert.ok(!missing.out.includes(token))
  assert.match((await run({ ULTRALEAF_PORT: String(web.server.port) }, config.home)).out, /gehört zu keinem Projekt/)
  web.server.close()
  const stopped = await run({ ULTRALEAF_PORT: String(web.server.port) })
  assert.deepEqual([stopped.code, stopped.out.trim()], [2, 'Typenook läuft nicht. Bitte zuerst starten.'])
})
