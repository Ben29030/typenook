import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { projectName } from '../lib/einlesen.mjs'
import { writeZip } from '../lib/zip.mjs'
import { openProjects, sandbox, startServer } from './helfer.mjs'

const zip = files => writeZip(Object.entries(files).map(([name, content]) => ({ path: name, bytes: Buffer.from(content) })))
const setup = async t => {
  const config = await sandbox(t)
  const { projects } = await openProjects(config, { 'main.tex': 'alt' }, 'Projekt 3')
  const web = await startServer(t, config, projects)
  const send = async (name, bytes, headers = {}) => {
    const answer = await fetch(`${web.server.origin}/lokal/import`, { method: 'POST', body: bytes, headers: { Cookie: web.cookie, Origin: web.server.origin, 'X-Dateiname': encodeURIComponent(name), ...headers } })
    return { status: answer.status, ...(answer.headers.get('content-type').includes('json') && (await answer.json())) }
  }
  const read = (...parts) => fs.readFile(path.join(config.projects, ...parts), 'utf8')
  return { config, projects, send, read }
}

test('Import: Ein Sammel-ZIP des Servers ergibt einzelne Projekte, ein beschädigtes hält die anderen nicht auf', async t => {
  const { config, projects, send, read } = await setup(t)
  const inner = []
  for (let n = 1; n <= 9; n++) inner.push({ path: `Projekt ${n}.zip`, bytes: await zip({ 'main.tex': `Inhalt ${n}`, 'bilder/ä ö.txt': 'x' }) })
  // Auf dem Server dürfen zwei Projekte gleich heißen.
  inner.push({ path: 'Projekt 1.zip', bytes: await zip({ 'main.tex': 'zweites' }) })
  inner.push({ path: 'Übung: Größe?.zip', bytes: await zip({ 'main.tex': 'Umlaute' }) })
  const damaged = await zip({ 'main.tex': 'kaputt, aber lang genug zum Verfälschen' })
  damaged[45] ^= 0xff
  inner.push({ path: 'Kaputt.zip', bytes: damaged })

  const { status, projekte } = await send('Overleaf Projects.zip', await writeZip(inner))
  assert.equal(status, 200)
  assert.equal(projekte.length, 12)
  assert.deepEqual(projekte.filter(p => p.fehler), [{ name: 'Kaputt', fehler: 'Das ZIP lässt sich nicht lesen.' }])
  const names = projekte.filter(p => p.id).map(p => p.name)
  assert.equal(new Set(names).size, 11)
  assert.ok(names.includes('Übung_ Größe_'))
  for (let n = 1; n <= 9; n++) assert.equal(await read(projekte[n - 1].name, 'main.tex'), `Inhalt ${n}`)
  assert.equal(await read(projekte[9].name, 'main.tex'), 'zweites')
  assert.equal(await read(projekte[0].name, 'bilder', 'ä ö.txt'), 'x')
  // Das vorhandene Projekt mit demselben Namen bleibt unberührt.
  assert.equal(await read('Projekt 3', 'main.tex'), 'alt')
  assert.notEqual(projekte[2].name, 'Projekt 3')
  assert.equal((await projects.list()).length, 12)
  assert.deepEqual((await fs.readdir(config.system)).filter(n => n.startsWith('eingang-')), [])
})

test('Import: Verfälschter Eintrag im Sammel-ZIP selbst', async t => {
  const { send } = await setup(t)
  const good = await zip({ 'main.tex': 'gut' })
  const bytes = await writeZip([{ path: 'A.zip', bytes: good, packed: true }, { path: 'B.zip', bytes: good, packed: true }])
  bytes[30 + 'A.zip'.length + 5] ^= 0xff
  const { projekte } = await send('x.zip', bytes)
  assert.deepEqual(projekte.map(p => [p.name, !!p.id]), [['A', false], ['B', true]])
})

test('Import: Ein einzelnes Projekt, auch mit einem ZIP darin, bleibt eines', async t => {
  const { send, read } = await setup(t)
  const { projekte } = await send('Meine Arbeit.zip', await zip({ 'Ordner/main.tex': 'x', 'Ordner/daten.zip': 'kein echtes ZIP' }))
  assert.deepEqual(projekte.map(p => p.name), ['Meine Arbeit'])
  assert.equal(await read('Meine Arbeit', 'daten.zip'), 'kein echtes ZIP')
})

test('Import: Falsche Dateien werden abgelehnt und hinterlassen nichts', async t => {
  const { config, send } = await setup(t)
  assert.equal((await send('text.zip', Buffer.from('kein ZIP'))).status, 422)
  assert.match((await send('leer.zip', await zip({}))).projekte[0].fehler, /keine passenden/)
  assert.match((await send('weg.zip', await zip({ '../weg.tex': 'x' }))).projekte[0].fehler, /ungültige Pfade/)
  assert.match((await send('name.zip', await zip({ 'main.tex': 'x', 'a:b.tex': 'x' }))).projekte[0].fehler, /„a:b.tex“/)
  assert.equal((await send('fremd.zip', await zip({ 'main.tex': 'x' }), { Origin: 'https://boese.example' })).status, 403)
  assert.deepEqual(await fs.readdir(config.projects), ['Projekt 3'])
  assert.deepEqual((await fs.readdir(config.system)).filter(n => n.startsWith('eingang-')), [])
})

test('Import: Namen vom Server werden unter Windows gültig', () => {
  assert.deepEqual(['a/b.zip', 'Teil 1. .zip', '...zip', 'con.zip', 'A|B*.zip', 'ohne'].map(projectName), ['b', 'Teil 1', 'Projekt', 'Projekt con', 'A_B_', 'ohne'])
})
