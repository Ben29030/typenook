import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import { WebSocket } from '../vendor/ws/wrapper.mjs'
import { browsers, opener } from '../lib/fenster.mjs'
import { Pages } from '../lib/page.mjs'
import { openProjects, sandbox, startServer } from './helfer.mjs'

const start = async t => {
  const config = await sandbox(t)
  const { projects, project } = await openProjects(config, { 'main.tex': 'x', 'seite.html': '<script>1</script>' })
  return { project, ...(await startServer(t, config, projects)) }
}
const status = (server, options) =>
  new Promise((resolve, reject) => http.request({ host: '127.0.0.1', port: server.port, ...options }, res => { res.resume(); resolve(res.statusCode) }).on('error', reject).end())

test('Nur 127.0.0.1, nur der eigene Host, nur mit Sitzung', async t => {
  const { server, cookie, project } = await start(t)
  assert.equal(server.http.address().address, '127.0.0.1')
  assert.equal(await status(server, { path: '/project' }), 403)
  assert.equal(await status(server, { path: '/project', headers: { Cookie: `${server.cookie}=falsch` } }), 403)
  assert.equal(await status(server, { path: '/project', headers: { Cookie: cookie } }), 200)
  assert.equal(await status(server, { path: '/project', headers: { Cookie: cookie, Host: `boese.example:${server.port}` } }), 403)
  const post = headers => status(server, { method: 'POST', path: `/project/${project.id}/trash`, headers: { Cookie: cookie, ...headers } })
  assert.equal(await post({}), 403)
  assert.equal(await post({ Origin: 'https://boese.example' }), 403)
  // Der Ursprung muss zum Host derselben Anfrage passen, auch wenn beide für sich erlaubt sind.
  assert.equal(await post({ Origin: server.nameOrigin }), 403)
  const name = `typenook.localhost:${server.port}`
  assert.equal(await post({ Origin: server.origin, Host: name }), 403)
  assert.equal(await post({ Origin: server.origin }), 200)
  assert.equal(await post({ Origin: server.nameOrigin, Host: name }), 200)
})

test('Erlaubt sind genau zwei Hosts samt Port', async t => {
  const { server, cookie } = await start(t)
  const at = Host => status(server, { path: '/project', headers: { Cookie: cookie, Host } })
  const { port } = server
  for (const host of [`127.0.0.1:${port}`, `typenook.localhost:${port}`]) assert.equal(await at(host), 200, host)
  for (const host of [`localhost:${port}`, `fremd.localhost:${port}`, `x.typenook.localhost:${port}`, `typenook.localhost.boese.example:${port}`, `typenook.localhost.:${port}`, `[::1]:${port}`, 'typenook.localhost', '127.0.0.1', `typenook.localhost:${port + 1}`, `127.0.0.1:${port + 1}`]) {
    assert.equal(await at(host), 403, host)
  }
})

/** Anfrage unter dem Namen. Node löst ihn nicht überall auf, deshalb geht sie an 127.0.0.1 mit passendem Kopf. */
const byName = (server, options) =>
  new Promise((resolve, reject) =>
    http.request({ host: '127.0.0.1', port: server.port, ...options, headers: { Host: `typenook.localhost:${server.port}`, ...options.headers } }, async res => {
      let text = ''
      for await (const part of res.setEncoding('utf8')) text += part
      resolve({ status: res.statusCode, headers: res.headers, text })
    }).on('error', reject).end())

test('Das eigene Fenster startet gleich unter dem Namen, sonst gilt der gewohnte Browser', async () => {
  const url = 'http://127.0.0.1:47999/lokal/start?code=x'
  const [, usual] = await opener(url, 'gibt-es-nicht')
  assert.deepEqual([usual.at(-1), (await opener(url))[1]], [url, usual])
  for (const { id, file } of await browsers()) assert.deepEqual(await opener(url, id), [file, ['--app=http://typenook.localhost:47999/lokal/start?code=x']])
})

test('Der Start wechselt auf den Namen und nimmt gespeicherte Angaben genau einmal mit', async t => {
  const { server, call } = await start(t)
  // Nur die eigene Startseite unter 127.0.0.1 erfährt, dass der Name erreichbar ist.
  const probe = headers => byName(server, { path: '/lokal/da', headers })
  const found = await probe({ Origin: server.origin })
  assert.deepEqual([found.status, found.headers['access-control-allow-origin']], [204, server.origin])
  assert.equal((await probe({})).status, 403)
  assert.equal((await probe({ Origin: 'https://boese.example' })).status, 403)

  const first = await fetch(server.startUrl())
  assert.match(await first.text(), new RegExp(`name="ziel" content="${server.nameOrigin}"`))
  assert.ok(first.headers.get('content-security-policy').includes(`ws://${server.host} ${server.nameOrigin};`))

  assert.equal((await fetch(`${server.origin}/lokal/umzug`, { method: 'POST', body: '{}' })).status, 403)
  const eintraege = { lesezeichen: '{"a":"<b>\\"&"}', falsch: 5 }
  const { url } = await (await call('POST', '/lokal/umzug', { eintraege })).json()
  assert.ok(url.startsWith(`${server.nameOrigin}/lokal/start?code=`))
  const path = url.slice(server.nameOrigin.length)
  const second = await byName(server, { path })
  assert.equal(second.status, 200)
  assert.match(second.headers['set-cookie'][0], /HttpOnly; SameSite=Strict/)
  const content = /name="umzug" content="([^"]*)"/.exec(second.text)[1].replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code))
  assert.deepEqual(JSON.parse(content), { lesezeichen: eintraege.lesezeichen })
  assert.equal((await byName(server, { path })).status, 403)
})

test('Startadresse gilt einmal', async t => {
  const { server } = await start(t)
  const url = server.startUrl()
  const first = await fetch(url, { redirect: 'manual' })
  assert.equal(first.status, 200)
  assert.match(first.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/)
  assert.equal((await fetch(url, { redirect: 'manual' })).status, 403)
  assert.equal((await fetch(`${server.origin}/lokal/code`, { method: 'POST' })).status, 403)
})

test('Die Verbindung zum Editor verlangt Sitzung und Herkunft', async t => {
  const { server, cookie, project } = await start(t)
  const open = headers =>
    new Promise(resolve => {
      const ws = new WebSocket(`ws://${server.host}/socket.io?projectId=${project.id}`, { headers })
      ws.on('message', data => JSON.parse(data).e === 'joinProjectResponse' && (ws.terminate(), resolve(true))).on('error', () => resolve(false))
    })
  assert.equal(await open({ Origin: server.origin }), false)
  assert.equal(await open({ Cookie: cookie, Origin: 'https://boese.example' }), false)
  assert.equal(await open({ Cookie: cookie, Origin: server.origin }), true)
  const Host = `typenook.localhost:${server.port}`
  assert.equal(await open({ Cookie: cookie, Origin: server.nameOrigin, Host }), true)
  assert.equal(await open({ Cookie: cookie, Origin: server.origin, Host }), false)
  assert.equal(await open({ Cookie: cookie, Origin: server.nameOrigin }), false)
  for (const foreign of [`localhost:${server.port}`, `fremd.localhost:${server.port}`, 'typenook.localhost', `typenook.localhost:${server.port + 1}`]) {
    assert.equal(await open({ Cookie: cookie, Origin: `http://${foreign}`, Host: foreign }), false, foreign)
  }
})

test('Seiten dürfen nur mit dem eigenen Dienst sprechen, Projektdateien laufen nicht als Programm', async t => {
  const { server, call, project } = await start(t)
  const page = await call('GET', '/project')
  const connectSrc = page.headers.get('content-security-policy').split('; ').find(rule => rule.startsWith('connect-src'))
  assert.equal(connectSrc, `connect-src 'self' blob: ws://${server.host}`)
  await project.run(() => project.scan())
  const file = await call('GET', `/project/${project.id}/file/${project.state.entities['seite.html']}`)
  assert.match(file.headers.get('content-type'), /^text\/plain/)
  assert.match(file.headers.get('content-security-policy'), /sandbox/)
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff')
  for (const bad of ['/..%2f..%2fetc/passwd', `/project/${project.id}/build/1-1/output/..%2f..%2f..%2fsitzung.json`]) assert.equal((await call('GET', bad)).status, 404, bad)
})

test('Die Seite maskiert Projektnamen und hält sich nicht für eine IEEE-Seite', async t => {
  const config = await sandbox(t)
  const { projects, project } = await openProjects(config, { 'main.tex': 'x' }, process.platform === 'win32' ? "a'&b" : `a"'<&b`)
  await fs.mkdir(config.assets)
  await fs.writeFile(path.join(config.assets, 'manifest.json'), JSON.stringify({ 'main-style.css': 'm.css', entrypoints: { 'pages/ide': { assets: {} }, 'pages/project-list': { assets: {} } } }))
  const pages = new Pages(config, projects, { versions: {}, languages: [] })
  const html = pages.editor(project, 'http://127.0.0.1:1')
  assert.ok(!html.includes(project.name))
  // Fehlt der Wert, erzwingt die Oberfläche das dunkle Design.
  assert.match(html, /ieeeBrandId/)
})
