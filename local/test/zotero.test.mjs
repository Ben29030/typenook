import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { correct } from '../lib/texte.mjs'
import { connect, idOf, openProjects, sandbox, startServer, until } from './helfer.mjs'

const book = (key, title) => `@book{${key},\n\ttitle = {${title}},\n\tauthor = {Müller, Änne},\n}\n`

/** Nachgestelltes Zotero mit den Regeln aus dessen server.js und server_localAPI.js. */
async function zotero(t) {
  const state = { allowed: true, own: book('mueller_statik_2024', 'Statik'), requests: [] }
  const collections = {
    'users/0': [
      { key: 'AAAA2222', data: { name: 'Studium', parentCollection: false } },
      { key: 'BBBB3333', data: { name: 'Hausarbeit ü', parentCollection: 'AAAA2222' } },
      { key: 'EEEE5555', data: { name: 'Leer', parentCollection: false } },
    ],
    'groups/99': [{ key: 'CCCC4444', data: { name: 'Kapitel 1', parentCollection: false } }],
  }
  const server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://x')
    state.requests.push(`${req.method} ${req.url}`)
    const send = (status, body) => res.writeHead(status).end(typeof body === 'string' ? body : JSON.stringify(body))
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host)) return send(400, 'Invalid Host header')
    if (req.headers['user-agent']?.startsWith('Mozilla/') || 'origin' in req.headers) return send(403, 'Browser')
    if (!state.allowed) return send(403, 'Local API is not enabled')
    const rel = pathname.replace(/^\/api\//, '')
    if (rel === 'users/0/groups') return send(200, [{ id: 99, data: { id: 99, name: 'Lerngruppe' } }])
    const library = rel.match(/^(.+)\/collections$/)?.[1]
    if (library) return collections[library] ? send(200, collections[library]) : send(404, 'Not found')
    if (searchParams.get('format') !== 'biblatex') return send(400, 'Format')
    const items = { 'users/0/items': state.own, 'users/0/collections/BBBB3333/items': book('nur_hausarbeit', 'Eins'), 'users/0/collections/EEEE5555/items': '\n', 'groups/99/items': book('gruppe', 'Zwei') }
    return rel in items ? send(200, items[rel]) : send(404, 'Not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return { state, port: server.address().port, stop: () => new Promise(resolve => server.close(resolve).closeAllConnections()) }
}

async function setup(t, files = { 'main.tex': 'x' }) {
  const fake = await zotero(t)
  const config = { ...(await sandbox(t)), zotero: fake.port }
  const { projects, project } = await openProjects(config, files)
  const web = await startServer(t, config, projects)
  const add = async (name, group, parent) => {
    const answer = await web.call('POST', `/project/${project.id}/linked_file`, { parent_folder_id: parent, name, provider: 'zotero', data: group ? { group_id: group } : {} })
    return { status: answer.status, ...(await answer.json()) }
  }
  const renew = async (id, ersetzen) => {
    const answer = await web.call('POST', `/project/${project.id}/lokal/zotero/${id}`, { ersetzen })
    return { status: answer.status, ...(await answer.json()) }
  }
  const linked = async (of = project) => (await (await web.call('GET', `/project/${of.id}/lokal/struktur`)).json()).zotero
  return { ...fake, config, projects, project, web, add, renew, linked, file: rel => path.join(project.dir, rel) }
}

test('Zotero: Der Dialog nennt Sammlungen mit Pfad und Gruppen, und Typenook fragt vorher nichts', async t => {
  const { web, state } = await setup(t)
  assert.equal((await (await web.call('GET', '/system/features')).json()).zotero, true)
  assert.deepEqual(state.requests, [])
  assert.deepEqual((await (await web.call('GET', '/zotero/groups')).json()).groups, [
    { id: 'users/0/collections/EEEE5555', name: 'Leer' },
    { id: 'users/0/collections/AAAA2222', name: 'Studium' },
    { id: 'users/0/collections/BBBB3333', name: 'Studium / Hausarbeit ü' },
    { id: 'groups/99', name: 'Gruppe Lerngruppe' },
    { id: 'groups/99/collections/CCCC4444', name: 'Gruppe Lerngruppe / Kapitel 1' },
  ])
})

test('Zotero: Bibliothek, Sammlung und Gruppe landen als .bib im Projekt und im Editor', async t => {
  const { web, project, add, linked, state, file } = await setup(t, { 'main.tex': 'x', 'teile/a.tex': 'x' })
  const window = await connect(t, web, project.id)
  const own = await add('literatur.bib')
  assert.equal(own.status, 200)
  assert.equal(await fs.readFile(file('literatur.bib'), 'utf8'), state.own)
  assert.equal(own.new_file_id, await idOf(project, 'literatur.bib'))
  await until(() => window.events.some(e => e.e === 'reciveNewDoc'), 'neue Datei im Editor')
  await add('teil.bib', 'users/0/collections/BBBB3333', await idOf(project, 'teile'))
  assert.match(await fs.readFile(file('teile/teil.bib'), 'utf8'), /nur_hausarbeit/)
  await add('gruppe.bib', 'groups/99')
  assert.deepEqual((await linked()).map(l => [l.path, l.name]).sort(), [['gruppe.bib', 'Gruppe Lerngruppe'], ['literatur.bib', 'Meine Bibliothek'], ['teile/teil.bib', 'Studium / Hausarbeit ü']])
})

test('Zotero: Aktualisieren ersetzt nur nach Rückfrage, was jemand geändert hat', async t => {
  const { project, add, renew, linked, state, file, config } = await setup(t)
  const { new_file_id: id } = await add('literatur.bib')
  assert.deepEqual(await renew(id), { status: 200, anzahl: 1, neu: false })
  state.own += book('neu_2025', 'Neu')
  assert.deepEqual(await renew(id), { status: 200, anzahl: 2, neu: true })
  assert.equal(await fs.readFile(file('literatur.bib'), 'utf8'), state.own)

  const mine = state.own + '% von Hand\n'
  await fs.writeFile(file('literatur.bib'), mine)
  assert.deepEqual(await renew(id), { status: 200, geaendert: true })
  assert.equal(await fs.readFile(file('literatur.bib'), 'utf8'), mine)
  assert.deepEqual(await renew(id, true), { status: 200, anzahl: 2, neu: true })
  const trash = await fs.readdir(config.trash, { recursive: true })
  const copies = await Promise.all(trash.filter(f => f.endsWith('.bib')).map(f => fs.readFile(path.join(config.trash, f), 'utf8')))
  assert.ok(copies.includes(mine), 'die eigene Fassung liegt im Papierkorb')

  await project.run(() => project.rename(id, 'quellen.bib'))
  assert.deepEqual((await linked()).map(l => l.path), ['quellen.bib'])
  assert.equal((await renew(id)).neu, false)
  await project.run(() => project.remove(id))
  assert.deepEqual(await linked(), [])
})

test('Zotero: Fehler sind verständlich und ändern keine Datei', async t => {
  const { web, project, add, renew, state, stop, file } = await setup(t, { 'main.tex': 'x', 'da.bib': 'eigene' })
  const { new_file_id: id } = await add('literatur.bib')
  const before = await fs.readFile(file('literatur.bib'), 'utf8')
  const refused = async (answer, pattern) => {
    const { status, message } = await answer
    assert.equal(status, 400)
    assert.match(message, pattern)
  }
  await refused(add('da.bib'), /./)
  assert.equal(await fs.readFile(file('da.bib'), 'utf8'), 'eigene')
  await refused(add('x.tex'), /\.bib/)
  await refused(add('leer.bib', 'users/0/collections/EEEE5555'), /keine Quellen/)
  await refused(add('weg.bib', 'users/0/collections/ZZZZ9999'), /nicht mehr/)
  await refused(renew(await idOf(project, 'da.bib')), /nicht aus Zotero/)
  const asked = state.requests.length
  for (const bad of ['../../connector/ping', 'users/1', 'users/0/items', 'groups/99?x', 'http://example.com']) await refused(add('x.bib', bad), /Unbekannt/)
  assert.equal(state.requests.length, asked, 'ungültige Kennungen erreichen Zotero nicht')

  state.allowed = false
  assert.equal((await web.call('GET', '/zotero/groups')).status, 403)
  await refused(renew(id), /erlaubt den Zugriff/)
  await stop()
  assert.equal((await web.call('GET', '/zotero/groups')).status, 400)
  await refused(renew(id), /antwortet nicht/)
  assert.equal(await fs.readFile(file('literatur.bib'), 'utf8'), before)
  assert.deepEqual((await fs.readdir(project.dir)).sort(), ['da.bib', 'literatur.bib', 'main.tex'])
})

test('Zotero: Die Herkunft bleibt nach Neustart und in einer Kopie, die Texte im Dialog nennen den Grund', async t => {
  const { config, web, projects, project, add, linked } = await setup(t)
  const { new_file_id: id } = await add('literatur.bib')
  const { project_id: copy } = await (await web.call('POST', `/project/${project.id}/clone`, { projectName: 'Kopie' })).json()
  assert.deepEqual((await linked(await projects.get(copy))).map(l => l.path), ['literatur.bib'])
  const again = (await openProjects(config)).project
  assert.equal(again.state.zotero[id].quelle, 'users/0')
  const texts = correct('{"zotero_groups_loading_error":"Beim Laden","zotero_groups_relink":"Verknüpfe dein Konto neu"}')
  assert.match(texts, /starten/)
  assert.doesNotMatch(texts, /Konto/)
})
