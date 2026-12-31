import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { Compiler } from '../lib/compile.mjs'
import { checkName } from '../lib/files.mjs'
import { readZip, writeZip } from '../lib/zip.mjs'
import { idOf, openProjects, sandbox, startServer } from './helfer.mjs'

const start = async (t, files) => {
  const config = await sandbox(t)
  const { projects, project } = await openProjects(config, files)
  return { config, projects, project, ...(await startServer(t, config, projects)) }
}
const find = (dir, name) => fs.readdir(dir, { recursive: true }).then(all => all.find(f => path.basename(f) === name))

test('Dateibaum: anlegen, umbenennen, verschieben, löschen', async t => {
  const { config, project, call } = await start(t, { 'main.tex': 'x', 'kapitel/eins.tex': 'eins' })
  const root = await idOf(project, '')
  const one = await idOf(project, 'kapitel/eins.tex')
  const url = `/project/${project.id}`
  const doc = await (await call('POST', `${url}/doc`, { parent_folder_id: root, name: 'neu.tex' })).json()
  assert.equal((await call('POST', `${url}/doc`, { parent_folder_id: root, name: 'neu.tex' })).status, 400)
  assert.equal((await call('POST', `${url}/doc`, { parent_folder_id: root, name: '../raus.tex' })).status, 400)
  assert.equal((await call('POST', `${url}/doc/${doc._id}/rename`, { name: 'main.tex' })).status, 400)
  assert.equal((await call('POST', `${url}/doc/${doc._id}/rename`, { name: 'Neu.tex' })).status, 204)
  assert.equal((await call('POST', `${url}/folder/${await idOf(project, 'kapitel')}/rename`, { name: 'Teil' })).status, 204)
  assert.equal(await idOf(project, 'Teil/eins.tex'), one)
  assert.equal((await call('POST', `${url}/doc/${one}/move`, { folder_id: root })).status, 204)
  assert.equal(await fs.readFile(path.join(project.dir, 'eins.tex'), 'utf8'), 'eins')
  assert.equal((await call('DELETE', `${url}/doc/${one}`)).status, 204)
  assert.deepEqual((await fs.readdir(project.dir)).sort(), ['Neu.tex', 'Teil', 'main.tex'])
  assert.ok(await find(config.trash, 'eins.tex'), 'Gelöschtes liegt im Papierkorb')
})

test('Ein geöffnetes Dokument folgt dem Umbenennen des Ordners', async t => {
  const { project } = await start(t, { 'a/x.tex': 'abc' })
  const id = await idOf(project, 'a/x.tex')
  const doc = await project.run(() => project.doc(id))
  await project.run(() => project.rename(project.state.entities.a, 'b'))
  await project.run(() => doc.apply({ v: doc.version, op: [{ i: '1', p: 0 }] }, 'w'))
  assert.equal(await fs.readFile(path.join(project.dir, 'b/x.tex'), 'utf8'), '1abc')
  await assert.rejects(fs.stat(path.join(project.dir, 'a')))
})

test('Hochladen ersetzt eine Datei, die alte Fassung bleibt im Papierkorb', async t => {
  const { config, project, call } = await start(t, { 'main.tex': 'alt' })
  const send = async (name, content, relativePath) => {
    const form = new FormData()
    form.set('name', name)
    if (relativePath) form.set('relativePath', relativePath)
    form.set('qqfile', new Blob([content]), name)
    return (await call('POST', `/project/${project.id}/upload?folder_id=${await idOf(project, '')}`, form)).json()
  }
  assert.equal((await send('main.tex', 'neu')).entity_type, 'doc')
  assert.equal((await send('bild.png', Buffer.from([1, 2, 0, 255]), 'bilder/tief/bild.png')).entity_type, 'file')
  assert.equal(await fs.readFile(path.join(project.dir, 'main.tex'), 'utf8'), 'neu')
  assert.deepEqual([...(await fs.readFile(path.join(project.dir, 'bilder/tief/bild.png')))], [1, 2, 0, 255])
  const old = await find(config.trash, 'main.tex')
  assert.equal(await fs.readFile(path.join(config.trash, old), 'utf8'), 'alt')
})

test('Projekte: neu, umbenennen, kopieren, ZIP hin und zurück, löschen', async t => {
  const { config, projects, project, call } = await start(t, { 'main.tex': 'Umläute', 'bilder/größe.png': Buffer.from([0, 1, 2]), 'main.aux': 'weg' })
  const { project_id: fresh } = await (await call('POST', '/project/new', { projectName: 'Haus & Arbeit' })).json()
  assert.match(await fs.readFile(path.join(config.projects, 'Haus & Arbeit', 'main.tex'), 'utf8'), /\\title\{Haus   Arbeit\}/)
  assert.equal((await call('POST', '/project/new', { projectName: 'Arbeit' })).status, 400)
  assert.equal((await call('POST', `/project/${fresh}/rename`, { newProjectName: 'Arbeit' })).status, 400)
  assert.equal((await call('POST', `/project/${fresh}/rename`, { newProjectName: 'haus & arbeit' })).status, 204)
  assert.equal((await projects.get(fresh)).name, 'haus & arbeit')
  await call('POST', `/project/${project.id}/clone`, { projectName: 'Kopie' })
  assert.deepEqual((await fs.readdir(path.join(config.projects, 'Kopie'))).sort(), ['bilder', 'main.tex'])

  const zip = Buffer.from(await (await call('GET', `/project/${project.id}/download/zip`)).arrayBuffer())
  const form = new FormData()
  form.set('name', 'Arbeit.zip')
  form.set('qqfile', new Blob([zip]), 'Arbeit.zip')
  assert.equal((await (await call('POST', '/project/new/upload', form)).json()).success, true)
  assert.deepEqual([...(await fs.readFile(path.join(config.projects, 'Arbeit (2)', 'bilder', 'größe.png')))], [0, 1, 2])

  for (const view of ['', '/archived', '/trashed']) assert.equal(await (await call('GET', `/project${view}`)).text(), 'Liste')
  assert.equal((await call('DELETE', `/project/${fresh}`)).status, 200)
  assert.ok(await find(config.trash, 'main.tex'))
  assert.equal((await call('GET', `/project/${fresh}`)).status, 404)
})

test('ZIP: gefährliche Pfade und kaputte Dateien werden abgelehnt', async t => {
  const { config, call } = await start(t, { 'main.tex': 'x' })
  const upload = async bytes => {
    const form = new FormData()
    form.set('name', 'boese.zip')
    form.set('qqfile', new Blob([bytes]), 'boese.zip')
    return (await call('POST', '/project/new/upload', form)).status
  }
  assert.equal(await upload(await writeZip([{ path: 'x/../../../raus.tex', bytes: Buffer.from('x') }, { path: 'b.tex', bytes: Buffer.from('b') }])), 400)
  assert.equal(await upload(Buffer.from('kein zip')), 422)
  assert.deepEqual(await fs.readdir(config.projects), ['Arbeit'])
  const good = await writeZip([{ path: 'a.tex', bytes: Buffer.alloc(5000, 'a') }])
  good[40] ^= 0xff
  await assert.rejects(readZip(good))
})

test('Namen, die Windows nicht kennt, sind nicht erlaubt', () => {
  for (const bad of ['', ' ', 'a/b', 'a\\b', 'con', 'NUL.tex', 'a.', 'a ', '..', 'a:b', 'x'.repeat(151)]) assert.throws(() => checkName(bad), undefined, bad)
  for (const good of ['main.tex', 'Einführung (2).tex', 'console.tex', '.latexmkrc']) assert.equal(checkName(good), good)
})

test('Verknüpfungen aus dem Projekt heraus werden nicht gezeigt', async t => {
  if (process.platform === 'win32') return t.skip('Verknüpfungen brauchen dort Rechte')
  const { config, project } = await start(t, { 'main.tex': 'x' })
  await fs.writeFile(path.join(config.home, 'geheim.tex'), 'geheim')
  await fs.symlink(path.join(config.home, 'geheim.tex'), path.join(project.dir, 'link.tex'))
  const { files } = await project.run(() => project.scan())
  assert.deepEqual(files.map(f => f.path), ['main.tex'])
})

test('Suche und Literaturangaben bekommen Änderungen als Unterschied', async t => {
  const { project, call } = await start(t, { 'main.tex': 'eins', 'alt.tex': 'x' })
  const url = `/project/${project.id}`
  const { chunk } = await (await call('GET', `${url}/latest/history`)).json()
  const hash = chunk.history.snapshot.files['main.tex'].hash
  assert.equal(await (await call('GET', `${url}/blob/${hash}`)).text(), 'eins')
  await fs.writeFile(path.join(project.dir, 'main.tex'), 'zwei!')
  await fs.rm(path.join(project.dir, 'alt.tex'))
  const { changes } = await (await call('GET', `${url}/changes?since=${chunk.startVersion}`)).json()
  assert.equal(changes.length, 1)
  assert.deepEqual(changes[0].operations.map(o => [o.pathname, o.newPathname ?? o.file.stringLength]), [['main.tex', 5], ['alt.tex', '']])
  assert.deepEqual((await (await call('GET', `${url}/changes?since=${chunk.startVersion + 1}`)).json()).changes, [])
})

test('Der Compiler folgt der Angabe im Dokument, sonst den Paketen', async t => {
  const config = await sandbox(t)
  const wanted = { a: ['% !TeX program = xelatex\n\\usepackage{fontspec}', 'xelatex'], b: ['\\usepackage{fontspec}', 'lualatex'], c: ['% \\usepackage{fontspec}', 'pdflatex'] }
  for (const [name, [content, compiler]] of Object.entries(wanted)) {
    const { project } = await openProjects(config, { 'main.tex': content }, name)
    assert.equal(await project.compiler((await project.run(() => project.scan())).files), compiler)
  }
})

test('Kompilieren übersteht Dateien, die unter Windows kurz gesperrt sind', async t => {
  const config = await sandbox(t)
  const { project } = await openProjects(config, { 'main.tex': '\\documentclass{article}' })
  const tex = { prepare() {}, which: async () => true, run: async () => ({ out: '' }) }
  const compiler = new Compiler(config, tex)
  await compiler.compile(project)
  await fs.writeFile(path.join(project.dir, 'main.tex'), '\\documentclass{article} neu')
  // Der Virenscanner hat die Arbeitskopie eingeblendet. Windows meldet dafür einen Code, den Node nicht kennt.
  const locked = new Set()
  for (const [name, targetOf] of [['copyFile', args => args[1]], ['writeFile', args => args[0]]]) {
    const original = fs[name]
    t.mock.method(fs, name, async (...args) => {
      const target = targetOf(args)
      if (String(target).startsWith(compiler.dirOf(project)) && !locked.has(name + target)) {
        locked.add(name + target)
        throw Object.assign(new Error('UNKNOWN: unknown error, open'), { code: 'UNKNOWN', errno: -4094 })
      }
      return original(...args)
    })
  }
  await compiler.compile(project, { draft: true })
  assert.match(await fs.readFile(path.join(compiler.dirOf(project), 'main.tex'), 'utf8'), /draft.* neu$/)
  assert.ok(locked.size >= 3)
})
