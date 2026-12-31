import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { newId } from '../lib/files.mjs'
import { openProjects, sandbox, startServer } from './helfer.mjs'

const FILES = { 'arbeit ü.tex': '\\documentclass{article}\r\nÄnderbar', 'anhang.tex': '\\documentclass{article}', 'kapitel/eins.tex': 'Text', 'bild.png': 'keins', 'arbeit ü.aux': 'Hilfsdatei' }

const setup = async t => {
  const config = await sandbox(t)
  const { projects, project } = await openProjects(config, FILES, 'Hausarbeit ä')
  const web = await startServer(t, config, projects)
  const post = async (what, body, status = 200) => {
    const answer = await web.call('POST', `/lokal/vorlagen/${what}`, body)
    assert.equal(answer.status, status, await answer.clone().text())
    return answer.json()
  }
  const names = async () => (await (await web.call('GET', '/lokal/vorlagen')).json()).templates
  return { config, projects, project, post, names }
}
const files = async dir => (await fs.readdir(dir, { recursive: true, withFileTypes: true })).filter(e => e.isFile()).map(e => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/').normalize('NFC')).sort()

test('Vorlagen: speichern, Projekt daraus anlegen, ersetzen, löschen', async t => {
  const { config, projects, project, post, names } = await setup(t)
  await project.run(() => project.scan())
  Object.assign(project.state, { compiler: 'lualatex', spellCheckLanguage: 'en_GB', rootDocId: project.state.entities['arbeit ü.tex'] })
  await project.run(() => project.threads.add(newId(), 'Kommentar bleibt beim Projekt'))
  await post('speichern', { project: project.id, name: 'Muster ö' })
  assert.deepEqual(await names(), ['Muster ö'])

  const { project_id: id } = await post('anlegen', { template: 'Muster ö', name: 'Neue Arbeit' })
  const made = await projects.get(id)
  assert.deepEqual(await files(made.dir), ['anhang.tex', 'arbeit ü.tex', 'bild.png', 'kapitel/eins.tex'])
  assert.equal(await fs.readFile(path.join(made.dir, 'arbeit ü.tex'), 'utf8'), FILES['arbeit ü.tex'])
  const { files: scanned } = await made.run(() => made.scan())
  assert.equal((await made.rootDoc(scanned)).path, 'arbeit ü.tex')
  assert.deepEqual([made.state.compiler, made.state.spellCheckLanguage], ['lualatex', 'en_GB'])
  assert.deepEqual(await made.threads.all(), {})
  await post('anlegen', { template: 'Muster ö', name: 'Neue Arbeit' }, 400) // Name vergeben

  // Ersetzen nur auf ausdrücklichen Wunsch, die alte Fassung kommt in den Papierkorb.
  await fs.writeFile(path.join(project.dir, 'anhang.tex'), 'zweite Fassung')
  await post('speichern', { project: project.id, name: 'Muster ö' }, 409)
  await post('speichern', { project: project.id, name: 'Muster ö', replace: true })
  assert.equal(await fs.readFile(path.join(config.templates, 'Muster ö', 'anhang.tex'), 'utf8'), 'zweite Fassung')
  await post('loeschen', { template: 'Muster ö' })
  assert.deepEqual(await names(), [])
  const trash = await fs.readdir(config.trash)
  assert.equal(trash.filter(n => n.endsWith('Vorlage Muster ö')).length, 2)
  assert.equal((await files(made.dir)).length, 4)
})

test('Vorlagen: Ein selbst abgelegter Ordner gilt auch, unerlaubte Namen und Reste nicht', async t => {
  const { config, projects, project, post, names } = await setup(t)
  const own = path.join(config.templates, 'Selbst kopiert ü')
  await fs.mkdir(path.join(own, 'node_modules'), { recursive: true })
  await fs.writeFile(path.join(own, 'main.tex'), '\\documentclass{article}')
  await fs.writeFile(path.join(own, 'node_modules', 'x.js'), '')
  await fs.writeFile(path.join(own, '.ultraleaf-vorlage.json'), '{"compiler": "rm", "hauptdatei": "../../fremd.tex"')
  await fs.mkdir(path.join(config.templates, `.neu-${newId()}`))
  assert.deepEqual(await names(), ['Selbst kopiert ü'])
  const { project_id: id } = await post('anlegen', { template: 'Selbst kopiert ü', name: 'Daraus' })
  assert.deepEqual(await files((await projects.get(id)).dir), ['main.tex'])
  assert.equal((await projects.get(id)).state.compiler, undefined)
  await post('anlegen', { template: '../Projekte/Hausarbeit ä', name: 'Raus' }, 404)
  await post('loeschen', { template: '..' }, 404)
  await post('speichern', { project: project.id, name: '../raus' }, 400)
  await post('speichern', { project: project.id, name: '.versteckt' }, 400)
  await openProjects(config, {}, 'Hausarbeit ä') // räumt beim Start Reste weg
  assert.deepEqual(await fs.readdir(config.templates), ['Selbst kopiert ü'])
})
