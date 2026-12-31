import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Backups, expired, oneDriveKind } from '../lib/backup.mjs'
import { newKey, publicPart } from '../lib/crypt.mjs'
import { Projects } from '../lib/projects.mjs'
import { readZip, writeZip } from '../lib/zip.mjs'
import { idOf, openProjects, sandbox, startServer } from './helfer.mjs'

const FILES = {
  'main.tex': '\\documentclass{article}\r\nÜmläute',
  'kapitel/Einführung ä.tex': 'Text\n',
  'kapitel/leer.tex': '',
  'bilder/größe.png': randomBytes(50_000),
  'Notizen.docx': randomBytes(2000),
  '.latexmkrc': '$pdf_mode = 4;',
  'main.aux': 'Hilfsdatei',
}

/** Rechner mit Projekt und Ziel. `plain` nimmt einen Ordner, der wie das OneDrive einer Firma heißt. */
async function machine(t, { files = FILES, plain = false, name } = {}) {
  const config = await sandbox(t)
  const { projects, project } = await openProjects(config, files, name)
  t.after(() => projects.close())
  await fs.mkdir(path.join(project.dir, 'leerer Ordner'))
  const folder = path.join(config.home, '..', path.basename(config.home) + ' Ziel', plain ? 'OneDrive - Firma GmbH' : 'Stick ö')
  await fs.mkdir(folder, { recursive: true })
  t.after(() => fs.rm(path.dirname(folder), { recursive: true, force: true, maxRetries: 5 }))
  const backups = await new Backups(config, projects).load()
  let key
  if (plain) await backups.setUp({ folder, plain, companyOneDrive: true })
  else await backups.setUp({ folder, key: (key = await backups.offerKey()) })
  return { config, projects, project, backups, folder, target: path.join(folder, 'Ultraleaf-Backup'), key }
}

/** Frischer Rechner ohne alles. */
async function empty(t) {
  const config = await sandbox(t)
  const projects = new Projects(config)
  await projects.start()
  t.after(() => projects.close())
  return { config, projects, backups: await new Backups(config, projects).load() }
}

async function tree(dir) {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true })
  const result = {}
  for (const e of entries) {
    const file = path.join(e.parentPath, e.name)
    result[path.relative(dir, file).split(path.sep).join('/').normalize('NFC')] = e.isFile() ? (await fs.readFile(file)).toString('base64') : 'Ordner'
  }
  return result
}
const made = async target => (await fs.readdir(target)).filter(f => /\.(age|zip)$/.test(f)).sort()
const nothingLeft = async config => {
  assert.deepEqual(await fs.readdir(config.projects), [])
  assert.deepEqual((await fs.readdir(config.system)).filter(f => /wiederherstellen|Zwischen/.test(f)), [])
  assert.deepEqual(await fs.readdir(path.join(config.system, 'projekte')), [])
}

for (const plain of [false, true]) {
  test(`Backup: ${plain ? 'unverschlüsselt' : 'verschlüsselt'} sichern und auf einem leeren Rechner bytegleich mit Verlauf wiederherstellen`, async t => {
    const one = await machine(t, { plain, name: 'Größe der Welt' })
    await one.project.history.capture()
    await one.project.history.addLabel('Abgabe', 1)
    await fs.writeFile(path.join(one.project.dir, 'main.tex'), 'Zweite Fassung')
    one.project.state.compiler = 'lualatex'
    one.project.state.zotero = { [await idOf(one.project, 'main.tex')]: { quelle: 'users/0' } }
    await one.backups.run()
    assert.equal(one.backups.status().error, undefined)
    assert.ok(one.backups.status().lastOk)
    const [name, ...more] = await made(one.target)
    assert.equal(more.length, 0)
    assert.equal(name.includes('Größe'), plain, 'Verschlüsselt steht der Projektname nicht im Dateinamen')
    const file = path.join(one.target, name)
    if (!plain) assert.equal((await fs.readFile(file)).includes('Zweite Fassung'), false)

    const two = await empty(t)
    const [listed] = await two.backups.list(one.folder, one.key)
    assert.equal(listed.name, 'Größe der Welt')
    const { id, name: restored, renamed } = await two.backups.restore(listed.file, one.key)
    assert.deepEqual([restored, renamed], ['Größe der Welt', []])
    const project = await two.projects.get(id)
    assert.deepEqual(await tree(project.dir), await tree(one.project.dir))
    assert.equal(project.state.compiler, 'lualatex')
    assert.deepEqual(project.state.zotero, one.project.state.zotero)
    const { updates } = await project.history.updates(undefined, 10)
    assert.deepEqual(updates.map(u => u.toV), [2, 1])
    assert.equal(updates[1].labels[0].comment, 'Abgabe')
    const { files, read } = await project.history.at(1)
    for (const [rel, info] of files) assert.deepEqual(await read(info), Buffer.from(FILES[rel]), rel)
    await project.history.capture()
    assert.equal((await project.history.updates(undefined, 10)).updates.length, 2, 'Wiederherstellen ist keine Änderung')
    // Noch einmal: Das vorhandene Projekt bleibt, das zweite bekommt eine Nummer.
    assert.equal((await two.backups.restore(listed.file, one.key)).name, 'Größe der Welt (2)')
  })
}

test('Backup: falscher Schlüssel, beschädigte und abgeschnittene Datei ergeben eine klare Meldung und kein Projekt', async t => {
  const one = await machine(t)
  await one.backups.run()
  const file = path.join(one.target, (await made(one.target))[0])
  const bytes = await fs.readFile(file)
  const two = await empty(t)
  const bad = path.join(two.config.home, 'Ultraleaf kaputt.age')
  const attempt = async (content, key, message) => {
    await fs.writeFile(bad, content)
    await assert.rejects(two.backups.restore(bad, key), error => {
      assert.match(error.message, message)
      assert.equal(key ? error.message.includes(key) : false, false)
      return true
    })
    await nothingLeft(two.config)
  }
  await attempt(bytes, await newKey(), /Schlüssel passt nicht/)
  await attempt(bytes, one.key.slice(0, -3), /kein gültiger Wiederherstellungsschlüssel/)
  await attempt(bytes, undefined, /verschlüsselt/)
  const damaged = /beschädigt oder unvollständig/
  for (const at of [bytes.length - 20, bytes.length >> 1]) {
    const changed = Buffer.from(bytes)
    changed[at] ^= 1
    await attempt(changed, one.key, damaged)
  }
  for (const length of [bytes.length - 1, bytes.length >> 1, 100, 0]) await attempt(bytes.subarray(0, length), one.key, damaged)
  const [wrong] = await two.backups.list(one.folder, await newKey())
  assert.match(wrong.error, /Schlüssel passt nicht/)
})

test('Backup: veränderte und fremde ZIPs werden abgelehnt', async t => {
  const one = await machine(t, { plain: true })
  await one.backups.run()
  const zip = await readZip(await fs.readFile(path.join(one.target, (await made(one.target))[0])))
  const two = await empty(t)
  const attempt = async (entries, message) => {
    const file = path.join(two.config.home, 'x.zip')
    await fs.writeFile(file, Buffer.isBuffer(entries) ? entries : await writeZip(entries))
    await assert.rejects(two.backups.restore(file), message)
    await nothingLeft(two.config)
  }
  const with_ = (name, bytes) => zip.map(e => (e.path === name ? { ...e, bytes: Buffer.from(bytes) } : e))
  await attempt(with_('Projekt/main.tex', 'anders'), /beschädigt/)
  await attempt(zip.filter(e => e.path !== 'Projekt/main.tex'), /beschädigt/)
  await attempt(zip.filter(e => e.path !== 'pruefsummen.json'), /beschädigt/)
  await attempt([...zip, { path: 'Projekt/../../../raus.tex', bytes: Buffer.from('x') }], /beschädigt/)
  await attempt([{ path: 'main.tex', bytes: Buffer.from('x') }], /kein Backup von Typenook/)
  await attempt(with_('ultraleaf-backup.json', JSON.stringify({ format: 'ultraleaf-backup', version: 2, name: 'x' })), /neueren Fassung/)
  await attempt(Buffer.from('kein zip'), /ZIP/)
})

test('Backup: nur geänderte Projekte, höchstens einmal je Stunde, gelöschte Backups entstehen neu', async t => {
  const { project, backups, target } = await machine(t, { plain: true })
  await backups.run()
  await backups.run({ now: true })
  assert.equal((await made(target)).length, 1, 'ohne Änderung kein zweites')
  await fs.writeFile(path.join(project.dir, 'main.tex'), 'neu')
  await backups.run()
  assert.equal((await made(target)).length, 1, 'innerhalb der Stunde kein zweites')
  await sleep(1000)
  await backups.run({ now: true })
  assert.equal((await made(target)).length, 2)
  for (const name of await made(target)) await fs.rm(path.join(target, name))
  await sleep(1000)
  await backups.run()
  assert.equal((await made(target)).length, 1)
})

test('Backup: Ein nicht erreichbares Ziel wird gemeldet, nichts landet daneben, danach geht es weiter', async t => {
  const { project, backups, folder, target } = await machine(t, { plain: true })
  await backups.run()
  const { lastOk } = backups.status()
  const away = `${folder} weg`
  await fs.rename(folder, away)
  await backups.run()
  assert.match(backups.status().error, /nicht erreichbar/)
  await fs.mkdir(target, { recursive: true }) // leerer Einhängepunkt
  await fs.writeFile(path.join(project.dir, 'main.tex'), 'neu')
  await backups.run({ now: true })
  assert.match(backups.status().error, /nicht erreichbar/)
  assert.equal(backups.status().lastOk, lastOk)
  assert.deepEqual(await fs.readdir(target), [])
  // Der Fehler übersteht einen Neustart.
  assert.match((await new Backups(backups.config, backups.projects).load()).status().error, /nicht erreichbar/)
  await fs.rm(folder, { recursive: true })
  await fs.rename(away, folder)
  await sleep(1000)
  await backups.run({ now: true })
  assert.equal(backups.status().error, undefined)
  assert.equal((await made(target)).length, 2)
})

test('Backup: voller Datenträger und fehlerhafte Übertragung hinterlassen keine halbe Datei und löschen nichts', async t => {
  const { project, backups, target } = await machine(t, { plain: true })
  await backups.run()
  const before = await made(target)
  await fs.writeFile(path.join(project.dir, 'main.tex'), 'neu')
  const original = fs.copyFile
  t.after(() => (fs.copyFile = original))
  fs.copyFile = async (from, to) => {
    await fs.writeFile(to, 'halb')
    throw Object.assign(new Error('voll'), { code: 'ENOSPC' })
  }
  await backups.run({ now: true })
  assert.match(backups.status().error, /Datenträger ist voll/)
  fs.copyFile = async (from, to) => fs.writeFile(to, (await fs.readFile(from)).subarray(0, 100))
  await backups.run({ now: true })
  assert.match(backups.status().error, /nicht unversehrt/)
  assert.match(backups.status().projects[0].error, /nicht unversehrt/)
  fs.copyFile = original
  assert.deepEqual(await fs.readdir(target).then(all => all.filter(f => f !== 'LIESMICH-Backup.txt')), before)
})

test('Backup: Hartes Beenden hinterlässt nur vollständige Backup-Dateien', async t => {
  const one = await machine(t, { plain: true, files: { 'main.tex': 'x', 'bild.bin': randomBytes(8_000_000) } })
  const script = `
    import fs from 'node:fs/promises'
    import path from 'node:path'
    const { Projects } = await import(${JSON.stringify(new URL('../lib/projects.mjs', import.meta.url).href)})
    const { Backups } = await import(${JSON.stringify(new URL('../lib/backup.mjs', import.meta.url).href)})
    const config = ${JSON.stringify(one.config)}
    const projects = new Projects(config)
    await projects.start()
    const [project] = await projects.list()
    const backups = await new Backups(config, projects).load()
    for (let n = 0; ; n++) {
      await fs.writeFile(path.join(project.dir, 'main.tex'), 'Fassung ' + process.pid + n)
      const start = performance.now()
      await backups.run({ now: true })
      console.log(JSON.stringify({ ms: performance.now() - start, error: backups.status().error }))
    }`
  // Wie lange ein Backup dauert, hängt vom Rechner ab. Der Abbruch trifft deshalb Bruchteile der gemessenen Dauer.
  const rounds = 6
  for (let round = 0; round < rounds; round++) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
    const exited = new Promise(resolve => child.once('exit', resolve))
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    await lines.next()
    const { value } = await lines.next()
    assert.ok(value, 'Der Dienst endete von selbst')
    const { ms, error } = JSON.parse(value)
    assert.equal(error, undefined)
    await sleep((ms * (round + 0.5)) / rounds)
    child.kill('SIGKILL')
    await exited
  }
  // Und sicher einmal mitten in der Übertragung ins Ziel.
  const half = `
    import fsHalf from 'node:fs/promises'
    fsHalf.copyFile = async (from, to) => {
      await fsHalf.writeFile(to, (await fsHalf.readFile(from)).subarray(0, 1_000_000))
      console.log('halb')
      await new Promise(resolve => setTimeout(resolve, 60_000))
    }`
  const child = spawn(process.execPath, ['--input-type=module', '-e', half + script], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = new Promise(resolve => child.once('exit', resolve))
  assert.match(String(await new Promise(resolve => child.stdout.once('data', resolve))), /halb/)
  child.kill('SIGKILL')
  await exited
  assert.equal((await fs.readdir(one.target)).filter(f => f.endsWith('.tmp')).length, 1)
  const names = await made(one.target)
  assert.ok(names.length > 0)
  const two = await empty(t)
  for (const name of names) await two.backups.restore(path.join(one.target, name))
  const again = await new Backups(one.config, one.projects).load()
  await again.run({ now: true })
  assert.equal(again.status().error, undefined)
  assert.deepEqual((await fs.readdir(one.target)).filter(f => f.endsWith('.tmp')), [], 'Reste sind weggeräumt')
  assert.equal((await fs.readdir(one.config.system)).includes('Zwischenablage-Backup'), false)
})

test('Backup: Änderungen während des Sicherns stehen im nächsten', async t => {
  const { project, backups, target, config } = await machine(t, { plain: true, files: { 'main.tex': 'x', 'bild.bin': randomBytes(3_000_000) } })
  const running = backups.run({ now: true })
  for (let n = 0; n < 40; n++) {
    await fs.writeFile(path.join(project.dir, 'main.tex'), `Fassung ${n}`)
    await sleep(3)
  }
  await running
  assert.equal(backups.status().error, undefined)
  await sleep(1000)
  await backups.run({ now: true })
  const two = await empty(t)
  const [newest] = await two.backups.list(target)
  const { id } = await two.backups.restore(newest.file)
  assert.deepEqual(await tree((await two.projects.get(id)).dir), await tree(path.join(config.projects, 'Arbeit')))
})

test('Backup: ohne Verschlüsselung nur im bestätigten Firmen-OneDrive, nie im eigenen Ordner', async t => {
  const { backups, config, folder, projects } = await machine(t, { plain: true })
  const elsewhere = path.join(path.dirname(folder), 'Stick')
  const personal = path.join(path.dirname(folder), 'OneDrive-Personal')
  for (const dir of [elsewhere, personal]) await fs.mkdir(dir)
  await assert.rejects(backups.setUp({ folder, plain: true }), /bestätigen/)
  await assert.rejects(backups.setUp({ folder: elsewhere, plain: true, companyOneDrive: true }), /in keinem OneDrive/)
  await assert.rejects(backups.setUp({ folder: personal, plain: true, companyOneDrive: true }), /privaten OneDrive/)
  await assert.rejects(backups.setUp({ folder }), /Wiederherstellungsschlüssel/)
  await assert.rejects(backups.setUp({ folder: 'relativ', plain: true }), /vollständigen/)
  const key = await backups.offerKey()
  await assert.rejects(backups.setUp({ folder: config.projects, key }), /nicht im Ultraleaf-Ordner/)
  await assert.rejects(backups.setUp({ folder, key: await newKey() }), /nicht der eben angezeigte/)
  await backups.setUp({ folder: elsewhere, key })
  assert.equal(backups.status().encrypted, true)
  await backups.setUp({ folder }) // Zielwechsel ohne weitere Angabe bleibt verschlüsselt, der Schlüssel gilt weiter
  assert.equal(backups.status().encrypted, true)
  await backups.turnOff()
  await backups.run({ now: true })
  assert.equal(backups.status().configured, false)
  assert.ok(projects)

  const env = { OneDrive: '/n/OneDrive - Hochschule', OneDriveCommercial: '/n/OneDrive - Hochschule', OneDriveConsumer: '/n/OneDrive' }
  const kinds = { '/n/OneDrive - Hochschule/x': 'firma', '/n/OneDrive/x': 'privat', '/n/Library/CloudStorage/OneDrive-Persönlich/x': 'privat', '/n/Library/CloudStorage/OneDrive-FirmaGmbH': 'firma', '/n/Library/CloudStorage/OneDrive2-FirmaGmbH/x': 'firma', '/n/Dokumente': null, '/n/OneDriver/x': null }
  for (const [dir, kind] of Object.entries(kinds)) assert.equal(oneDriveKind(dir, process.platform === 'win32' ? {} : env) ?? null, process.platform === 'win32' && dir === '/n/OneDrive/x' ? 'unklar' : kind, dir)
})

test('Backup: Der geheime Schlüssel steht in keiner Datei, Adresse oder Ausgabe', async t => {
  const config = await sandbox(t)
  const { projects, project } = await openProjects(config, FILES)
  t.after(() => projects.close())
  const { call } = await startServer(t, config, projects)
  const folder = path.join(config.home, '..', path.basename(config.home) + ' Ziel')
  await fs.mkdir(folder)
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const output = []
  const methods = ['log', 'error', 'warn'].map(name => [name, console[name]])
  for (const [name] of methods) console[name] = (...args) => output.push(args.map(a => a?.stack ?? String(a)).join(' '))
  t.after(() => methods.forEach(([name, fn]) => (console[name] = fn)))
  const post = async (what, body) => (await call('POST', `/lokal/backup/${what}`, body)).json()
  const { key } = await post('schluessel', {})
  assert.match(key, /^AGE-SECRET-KEY-PQ-1/)
  assert.equal((await post('einrichten', { folder, key })).configured, true)
  const status = await post('jetzt', {})
  assert.equal(status.error, undefined)
  const [backup] = await post('liste', { folder, key })
  const restored = await post('wiederherstellen', { file: backup.file, key })
  assert.equal(restored.name, 'Arbeit (2)')
  assert.match((await post('wiederherstellen', { file: backup.file, key: `${key}X` })).message, /kein gültiger/)
  assert.match((await post('liste', { folder, key: key.slice(0, 40) })).message, /kein gültiger/)
  const secret = key.slice(20, 60)
  for (const dir of [config.home, folder]) {
    for (const [name, content] of Object.entries(await tree(dir))) assert.equal(Buffer.from(content, 'base64').toString('latin1').includes(secret), false, name)
  }
  assert.equal(output.join('\n').includes(secret), false)
  assert.ok((await fs.readFile(path.join(config.system, 'backup.json'), 'utf8')).includes(await publicPart(key)))
  assert.equal(JSON.stringify(await (await call('GET', '/lokal/backup/status')).json()).includes(secret), false)
  // Ohne Sitzung gibt es weder Stand noch Schlüssel.
  assert.equal((await call('GET', '/lokal/backup/status', undefined, { Cookie: '' })).status, 403)
  assert.equal((await call('POST', '/lokal/backup/schluessel', {}, { Cookie: '' })).status, 403)
  assert.ok(project)
})

test('Backup: Aufbewahrung', () => {
  const now = new Date(2026, 11, 30, 12).getTime()
  const HOUR = 3600_000
  const backups = Array.from({ length: 24 * 300 }, (_, n) => ({ time: now - n * HOUR }))
  const gone = new Set(expired(backups, now))
  const kept = backups.filter(b => !gone.has(b))
  const age = b => (now - b.time) / HOUR / 24
  assert.equal(kept.filter(b => age(b) < 1).length, 24)
  assert.equal(kept.filter(b => age(b) >= 1 && age(b) < 14).length, 14)
  const weeks = kept.filter(b => age(b) >= 14).length
  assert.ok(weeks >= 24 && weeks <= 26, String(weeks))
  assert.ok(Math.max(...kept.map(age)) < 26 * 7)
  const old = [1, 2, 3, 4, 5].map(n => ({ time: now - (300 + n) * 24 * HOUR }))
  assert.equal(expired(old, now).length, 2, 'Die letzten drei bleiben immer')
})

test('Backup: Kommentare, nachverfolgte Änderungen und Vorlagen kommen mit und lösen allein ein neues Backup aus', async t => {
  const one = await machine(t, { files: { 'main.tex': 'Eine wichtige Stelle.\n', 'weg.tex': 'Gelöschte wichtige Stelle.\n' }, name: 'Arbeit ü' })
  const { project } = one
  const thread = '0123456789abcdef01234567'
  await project.run(async () => {
    await project.track(true)
    const doc = await project.doc(project.state.entities['main.tex'])
    await project.threads.add(thread, 'Bitte belegen')
    await doc.apply({ v: doc.version, op: [{ c: 'wichtige Stelle', p: 5, t: thread }] }, 'a')
    await doc.apply({ v: doc.version, op: [{ i: 'NEU ', p: 0 }], meta: { tc: 'a'.repeat(18) } }, 'a')
    const gone = await project.doc(project.state.entities['weg.tex'])
    await gone.apply({ v: gone.version, op: [{ c: 'wichtige', p: 10, t: 'f'.repeat(24) }] }, 'a')
    await project.remove(project.state.entities['weg.tex'])
  })
  await one.projects.templates.save(project, 'Vorlage ä')
  await one.backups.run({ now: true })
  assert.deepEqual([one.backups.status().error, (await made(one.target)).length], [undefined, 2])
  await one.backups.run({ now: true })
  assert.equal((await made(one.target)).length, 2, 'ohne Änderung kein neues Backup')
  await sleep(1100) // Dateinamen haben Sekunden
  await project.run(() => project.threads.add(thread, 'Antwort'))
  await one.backups.run({ now: true })
  assert.equal((await made(one.target)).length, 3)
  assert.deepEqual(one.backups.status().projects.map(p => p.name).sort(), ['Arbeit ü', 'Vorlage Vorlage ä'])

  const two = await empty(t)
  const listed = await two.backups.list(one.folder, one.key)
  const { id } = await two.backups.restore(listed.find(b => b.name === 'Arbeit ü').file, one.key)
  const restored = await two.projects.get(id)
  assert.equal(restored.state.trackChanges, true)
  assert.deepEqual((await restored.threads.all())[thread].messages.map(m => m.content), ['Bitte belegen', 'Antwort'])
  const doc = await restored.run(async () => (await restored.annotatedDocs())[0])
  assert.deepEqual(doc.notes.comments.map(c => c.op), [{ c: 'wichtige Stelle', p: 9, t: thread }])
  assert.deepEqual(doc.notes.changes.map(c => c.op), [{ i: 'NEU ', p: 0 }])
  // Auch Kommentare einer gelöschten Datei sind noch da, falls sie wieder entsteht.
  await fs.writeFile(path.join(restored.dir, 'weg.tex'), 'Gelöschte wichtige Stelle.\n')
  await restored.run(() => restored.scan())
  assert.equal((await restored.run(() => restored.annotatedDocs())).flatMap(d => d.notes.comments).length, 2)

  const template = listed.find(b => b.name === 'Vorlage Vorlage ä').file
  assert.equal((await two.backups.restore(template, one.key)).template, 'Vorlage ä')
  assert.equal((await two.backups.restore(template, one.key)).template, 'Vorlage ä (2)')
  assert.deepEqual(await two.projects.templates.list(), ['Vorlage ä', 'Vorlage ä (2)'])
  const again = await two.projects.templates.use('Vorlage ä', 'Daraus')
  assert.equal(await fs.readFile(path.join(again.dir, 'main.tex'), 'utf8'), 'NEU Eine wichtige Stelle.\n')
})

test('Backup: Eine Datei aus Phase 3 lässt sich weiter wiederherstellen', async t => {
  const { projects, backups } = await empty(t)
  const { id, name } = await backups.restore(fileURLToPath(new URL('./daten/backup-phase-3.zip', import.meta.url)))
  assert.equal(name, 'Aus Phase 3 ü')
  const project = await projects.get(id)
  assert.equal(await fs.readFile(path.join(project.dir, 'main.tex'), 'utf8'), 'Zweite Fassung ü\n')
  const { updates } = await project.history.updates(undefined, 10)
  assert.deepEqual([updates.length, updates.at(-1).labels[0].comment], [2, 'Abgabe'])
  assert.deepEqual(await project.run(() => project.annotatedDocs()), [])
})
