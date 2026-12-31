import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { decode, encode } from '../lib/doc.mjs'
import { editorHash, merge, text } from '../lib/ot.mjs'
import { connect, idOf, openProjects, sandbox, startServer } from './helfer.mjs'

const setup = async (t, files) => {
  const config = await sandbox(t)
  const opened = await openProjects(config, files)
  const file = rel => path.join(opened.project.dir, rel)
  return { config, ...opened, file, read: rel => fs.readFile(file(rel), 'utf8') }
}

test('Eine Änderung steht in der Datei, bevor sie bestätigt wird', async t => {
  const { projects, project, read } = await setup(t, { 'main.tex': 'Hallo Welt\n' })
  const web = await startServer(t, project.projects.config, projects)
  const id = await idOf(project, 'main.tex')
  const editor = await connect(t, web, project.id)
  const [error, lines, version] = await editor.emit('joinDoc', id, { encodeRanges: true })
  assert.equal(error, null)
  assert.deepEqual(lines, ['Hallo Welt', ''])
  await editor.emit('applyOtUpdate', id, { doc: id, v: version, op: [{ i: 'schöne ', p: 6 }], hash: editorHash('Hallo schöne Welt\n') })
  const [ack] = await editor.event('otUpdateApplied')
  assert.deepEqual(ack, { v: version, doc: id })
  assert.equal(await read('main.tex'), 'Hallo schöne Welt\n')
})

test('Zeilenenden, BOM und Umlaute bleiben erhalten', async t => {
  const { project, file } = await setup(t, { 'win.tex': '\ufeffÄrger\r\nzwei\r\n' })
  const id = await idOf(project, 'win.tex')
  const doc = await project.run(() => project.doc(id))
  assert.equal(doc.text, 'Ärger\nzwei\n')
  await project.run(() => doc.apply({ v: doc.version, op: [{ i: 'x\n', p: 0 }] }, 'a'))
  assert.equal(await fs.readFile(file('win.tex'), 'utf8'), '\ufeffx\r\nÄrger\r\nzwei\r\n')
  const latin1 = Buffer.from('caf\xe9', 'latin1')
  assert.equal(decode(latin1), null)
  const both = decode(encode('a\nb', { bom: true, eol: '\r\n' }))
  assert.deepEqual(both, { text: 'a\nb', format: { bom: true, eol: '\r\n' } })
})

test('Eine Änderung von außen wird beim Speichern nicht überschrieben', async t => {
  const { projects, project, file, read } = await setup(t, { 'main.tex': 'eins\nzwei\ndrei\n' })
  const web = await startServer(t, project.projects.config, projects)
  const id = await idOf(project, 'main.tex')
  const editor = await connect(t, web, project.id)
  const [, , version] = await editor.emit('joinDoc', id, {})
  await fs.writeFile(file('main.tex'), 'eins\nzwei\ndrei von außen\n')
  await editor.emit('applyOtUpdate', id, { doc: id, v: version, op: [{ i: 'mein ', p: 0 }] })
  const [outside] = await editor.event('otUpdateApplied')
  assert.equal(outside.meta.source, 'datei')
  const [ack] = await editor.event('otUpdateApplied')
  assert.equal(ack.v, version + 1)
  assert.equal(await read('main.tex'), 'mein eins\nzwei\ndrei von außen\n')
})

test('Zwei Fenster bleiben gleich', async t => {
  const { projects, project, read } = await setup(t, { 'main.tex': 'abc' })
  const web = await startServer(t, project.projects.config, projects)
  const id = await idOf(project, 'main.tex')
  const [a, b] = [await connect(t, web, project.id), await connect(t, web, project.id)]
  const [, , v] = await a.emit('joinDoc', id, {})
  await b.emit('joinDoc', id, {})
  await Promise.all([a.emit('applyOtUpdate', id, { doc: id, v, op: [{ i: 'A', p: 0 }] }), b.emit('applyOtUpdate', id, { doc: id, v, op: [{ d: 'c', p: 2 }] })])
  assert.equal(await read('main.tex'), 'Aab')
})

test('Eine erneut gesendete Änderung wird nur einmal übernommen', async t => {
  const { project, read } = await setup(t, { 'main.tex': 'abc' })
  const id = await idOf(project, 'main.tex')
  const doc = await project.run(() => project.doc(id))
  const update = { v: doc.version, op: [{ i: 'X', p: 0 }] }
  const first = await project.run(() => doc.apply(update, 'fenster-1'))
  const again = await project.run(() => doc.apply({ ...update, dupIfSource: ['fenster-1'] }, 'fenster-2'))
  assert.deepEqual(again, first)
  assert.equal(await read('main.tex'), 'Xabc')
})

test('Scheitert das Schreiben, kommt keine Bestätigung, und der zweite Versuch speichert', async t => {
  if (process.platform === 'win32' || process.getuid() === 0) return t.skip('braucht Dateirechte')
  const { projects, project, file, read } = await setup(t, { 'sub/a.tex': 'abc' })
  const web = await startServer(t, project.projects.config, projects)
  const id = await idOf(project, 'sub/a.tex')
  const editor = await connect(t, web, project.id)
  const [, , v] = await editor.emit('joinDoc', id, {})
  await fs.chmod(file('sub'), 0o500)
  t.after(() => fs.chmod(file('sub'), 0o700).catch(() => {}))
  t.mock.method(console, 'error', () => {})
  const update = { doc: id, v, op: [{ i: 'X', p: 0 }] }
  const silent = await Promise.race([editor.emit('applyOtUpdate', id, update).then(() => 'bestätigt'), new Promise(r => setTimeout(r, 2500, 'still'))])
  assert.equal(silent, 'still')
  await fs.chmod(file('sub'), 0o700)
  await editor.emit('applyOtUpdate', id, { ...update, dupIfSource: [editor.id] })
  assert.equal(await read('sub/a.tex'), 'Xabc')
})

test('Nach einem Neustart geht es mit derselben Version weiter', async t => {
  const { config, project, read } = await setup(t, { 'main.tex': 'abc' })
  const id = await idOf(project, 'main.tex')
  const doc = await project.run(() => project.doc(id))
  const start = doc.version
  await project.run(() => doc.apply({ v: start, op: [{ i: 'X', p: 0 }] }, 'a'))
  const later = (await openProjects(config)).project
  assert.equal(await idOf(later, 'main.tex'), id)
  const reopened = await later.run(() => later.doc(id))
  assert.equal(reopened.version, start + 1)
  await later.run(() => reopened.apply({ v: start, op: [{ i: 'Y', p: 3 }] }, 'b'))
  assert.equal(await read('main.tex'), 'XabcY')
  // Änderung bei beendetem Dienst: Ein altes Fenster muss das merken, statt falsch weiterzuschreiben.
  await fs.writeFile(path.join(later.dir, 'main.tex'), 'ganz anders')
  const third = (await openProjects(config)).project
  const fresh = await third.run(() => third.doc(id))
  assert.equal(fresh.text, 'ganz anders')
  assert.throws(() => fresh.since(start + 1), /not loaded/)
})

test('Ein hart beendeter Dienst verliert keine bestätigte Änderung', async t => {
  const { config, project, read } = await setup(t, { 'main.tex': '' })
  const script = `
    import { openProjects, idOf } from ${JSON.stringify(new URL('./helfer.mjs', import.meta.url).href)}
    const { project } = await openProjects(${JSON.stringify(config)})
    const id = await idOf(project, 'main.tex')
    const doc = await project.run(() => project.doc(id))
    for (let n = 0; ; n++) {
      await project.run(() => doc.apply({ v: doc.version, op: [{ i: n + ';', p: doc.text.length }] }, 'a'))
      console.log(n)
    }`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
  let out = ''
  await new Promise(resolve => child.stdout.on('data', data => {
    out += data
    if (out.split('\n').length > 40) child.kill('SIGKILL')
  }).on('close', resolve))
  const last = Number(out.trim().split('\n').at(-1))
  const saved = (await read('main.tex')).split(';').slice(0, -1).map(Number)
  assert.ok(saved.length >= last + 1, `bestätigt ${last}, gespeichert ${saved.length}`)
  assert.deepEqual(saved, saved.map((_, i) => i))
  const left = (await fs.readdir(project.dir)).filter(f => !f.endsWith('.ultraleaf-tmp'))
  assert.deepEqual(left, ['main.tex'])
})

test('Zufällige gleichzeitige Änderungen laufen nie auseinander', () => {
  let seed = 7
  const random = n => (seed = (seed * 48271) % 2147483647) % n
  const mutate = s => {
    for (let k = 0; k < 4; k++) {
      const p = random(s.length + 1)
      s = random(2) ? s.slice(0, p) + `<${random(1000)}>` + s.slice(p) : s.slice(0, p) + s.slice(p + random(6))
    }
    return s
  }
  for (let round = 0; round < 400; round++) {
    const base = 'Absatz eins.\nAbsatz zwei mit Wörtern.\nAbsatz drei.\n'
    const mine = mutate(base)
    const theirs = mutate(base)
    const result = merge(base, mine, theirs)
    assert.equal(text.apply(mine, result.op), result.text)
    // Alles, was eine Seite eingefügt hat, ist noch da.
    for (const token of [...mine.matchAll(/<\d+>/g), ...theirs.matchAll(/<\d+>/g)]) {
      const intact = result.text.replace(/[^<>\d]/g, '')
      for (const digit of token[0].replace(/[<>]/g, '')) assert.ok(intact.includes(digit))
    }
  }
})
