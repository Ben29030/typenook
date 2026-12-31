import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from '../vendor/ws/wrapper.mjs'
import { Backups } from './backup.mjs'
import { NAME } from './config.mjs'
import { newId, readJson, UserError, writeAtomic } from './files.mjs'
import { LanguageTool } from './languagetool.mjs'
import { escape } from './page.mjs'
import { compileReport, notesReport } from './report.mjs'
import { routes } from './routes.mjs'
import { correct } from './texte.mjs'
import { Updates } from './updates.mjs'
import { Watcher } from './watch.mjs'
import { Zotero } from './zotero.mjs'

const CLIENT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client')
const MAX_JSON = 16 * 1024 * 1024
const MAX_UPLOAD = 200 * 1024 * 1024
const MAX_FILE = 4 * 1024 ** 3 // mehr kann unser ZIP-Leser nicht
const CODE_LIFETIME = 5 * 60_000
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.bcmap': 'application/octet-stream',
}
// Projektdateien stammen von Dritten. Nur diese Arten darf der Browser anzeigen, alles andere kommt als Text oder Download.
const SAFE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf'])

// Die Seite darf nur mit diesem Dienst sprechen. So kann auch ein Fehler in der Oberfläche nichts nach außen senden.
const csp = (host, probe = '') =>
  [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' blob: ws://${host}${probe && ` ${probe}`}`,
    "worker-src 'self' blob:",
    "frame-src 'self'",
    "manifest-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ')

/** Ursprung, unter dem diese Anfrage kam. Gilt erst nach #trusted(). */
const originOf = req => `http://${req.headers.host}`

export class Server {
  #codes = new Map()
  #clients = new Set()

  constructor(config, projects, pages, compiler, { watching, backups = new Backups(config, projects), languagetool = new LanguageTool(config), updates = new Updates(config), zotero = new Zotero(config), restart } = {}) {
    Object.assign(this, { config, projects, pages, compiler, backups, languagetool, updates, zotero, restart })
    this.watcher = new Watcher(config.projects, watching)
    projects.on('broadcast', (projectId, event, args) => this.#broadcast(projectId, event, args))
  }

  async listen() {
    const file = path.join(this.config.system, 'sitzung.json')
    const saved = await readJson(file, {})
    this.token = saved.token ?? randomBytes(32).toString('base64url')
    if (!saved.token) {
      await writeAtomic(file, JSON.stringify({ token: this.token }))
      await fs.chmod(file, 0o600)
    }
    this.http = http.createServer((req, res) => {
      this.#handle(req, res).catch(error => this.#fail(res, error))
    })
    // Nur 127.0.0.1: Andere Rechner im Netz erreichen den Dienst nicht, die Firewall fragt nicht nach.
    await new Promise((resolve, reject) => this.http.once('error', reject).listen(this.config.port, '127.0.0.1', resolve))
    this.port = this.http.address().port
    this.host = `127.0.0.1:${this.port}`
    this.origin = `http://${this.host}`
    this.nameOrigin = `http://${NAME}:${this.port}`
    this.hosts = new Set([this.host, `${NAME}:${this.port}`])
    this.cookie = `ultraleaf_${this.port}`
    this.sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_JSON, perMessageDeflate: false })
    this.http.on('upgrade', (req, socket, head) => {
      const url = this.#trusted(req) && req.headers.origin === originOf(req) && this.#signedIn(req) && new URL(req.url, this.origin)
      if (!url || url.pathname !== '/socket.io') return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      this.sockets.handleUpgrade(req, socket, head, ws => this.#connect(ws, url.searchParams.get('projectId')))
    })
  }

  close() {
    for (const { ws } of this.#clients) ws.terminate()
    this.watcher.close()
    this.http.close()
    this.http.closeAllConnections()
    return this.languagetool.stop()
  }

  // --- Zugang ----------------------------------------------------------------

  /** Einmalige Adresse zum Öffnen im Browser. Der dauerhafte Schlüssel steht nie in einer Adresse. */
  startUrl(origin = this.origin, entries) {
    const code = randomBytes(24).toString('base64url')
    this.#codes.set(code, { until: Date.now() + CODE_LIFETIME, entries })
    return `${origin}/lokal/start?code=${code}`
  }

  /** Adresse unter dem Namen. `entries` ist, was der Browser unter 127.0.0.1 gespeichert hat, siehe client/start.js. */
  moveUrl(entries) {
    return this.startUrl(this.nameOrigin, entries)
  }

  /** Fremde Webseiten können über einen eigenen Namen auf 127.0.0.1 zeigen, deshalb zählen genau zwei Hosts samt Port. */
  #trusted(req) {
    return this.hosts.has(req.headers.host)
  }

  #matches(value) {
    const given = Buffer.from(value ?? '')
    const wanted = Buffer.from(this.token)
    return given.length === wanted.length && timingSafeEqual(given, wanted)
  }

  #signedIn(req) {
    const cookies = (req.headers.cookie ?? '').split(/; */)
    return cookies.some(c => c.startsWith(`${this.cookie}=`) && this.#matches(c.slice(this.cookie.length + 1)))
  }

  // --- HTTP ------------------------------------------------------------------

  async #handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    if (!this.#trusted(req)) return this.#text(res, 403, 'Verboten')
    const url = new URL(req.url, this.origin)
    if (url.pathname === '/lokal/code' && req.method === 'POST') {
      // Ein zweiter Start derselben Instanz holt sich hier eine Adresse zum Öffnen.
      if (!this.#matches(req.headers.authorization?.replace(/^Bearer /, ''))) return this.#text(res, 403, 'Verboten')
      return this.#json(res, { url: this.startUrl() })
    }
    if (url.pathname === '/lokal/kompilieren' && req.method === 'POST') {
      // Für KI-Werkzeuge über local/kompilieren.mjs. Bricht der Aufrufer ab, endet auch TeX.
      if (!this.#matches(req.headers.authorization?.replace(/^Bearer /, ''))) return this.#text(res, 403, 'Verboten')
      const project = await this.projects.at((await this.#body(req)).ordner)
      const abort = new AbortController()
      res.on('close', () => abort.abort())
      return this.#json(res, await compileReport(this.compiler, project, abort.signal))
    }
    if (url.pathname === '/lokal/kommentare' && req.method === 'POST') {
      if (!this.#matches(req.headers.authorization?.replace(/^Bearer /, ''))) return this.#text(res, 403, 'Verboten')
      const project = await this.projects.at((await this.#body(req)).ordner)
      return this.#json(res, await project.run(() => notesReport(project)))
    }
    if (url.pathname === '/lokal/da') return this.#present(req, res)
    if (url.pathname === '/lokal/start') return this.#start(req, res, url)
    if (req.method === 'GET' && (await this.#asset(req, res, url.pathname))) return
    if (!this.#signedIn(req)) return this.#text(res, 403, 'Bitte Typenook über das Startskript öffnen.')
    if (req.method !== 'GET' && req.headers.origin !== originOf(req)) return this.#text(res, 403, 'Verboten')

    for (const [method, pattern, handler] of routes) {
      const match = method === req.method && pattern.exec(url.pathname)
      if (!match) continue
      const params = match.slice(1).map(decodeURIComponent)
      const result = await handler({ server: this, req, res, url, query: url.searchParams, params, ...this, origin: originOf(req), body: () => this.#body(req) })
      if (res.headersSent || res.writableEnded) return
      if (result === undefined) return res.writeHead(204).end()
      return this.#json(res, result)
    }
    this.#text(res, 404, 'Nicht gefunden')
  }

  /** Beantwortet nur der eigenen Startseite, ob der Browser den Namen kennt. */
  #present(req, res) {
    if (req.headers.host === this.host || req.headers.origin !== this.origin) return this.#text(res, 403, 'Verboten')
    res.writeHead(204, { 'Access-Control-Allow-Origin': this.origin, 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'no-store' }).end()
  }

  /** Meldet den Browser an. client/start.js wechselt danach auf den Namen oder öffnet die Projektliste. */
  #start(req, res, url) {
    const code = url.searchParams.get('code')
    const found = this.#codes.get(code)
    const valid = found?.until > Date.now()
    this.#codes.delete(code)
    if (!valid) return this.#text(res, 403, 'Diese Startadresse ist abgelaufen. Bitte Typenook erneut starten.')
    const first = req.headers.host === this.host
    const meta = first ? ['ziel', this.nameOrigin] : ['umzug', found.entries ? JSON.stringify(found.entries) : '']
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': `${this.cookie}=${this.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': csp(req.headers.host, first ? this.nameOrigin : ''),
    })
    res.end(`<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><title>Typenook</title><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<meta name="${meta[0]}" content="${escape(meta[1])}"><script src="/lokal/start.js" defer></script></head>
<body><noscript><a href="/project">Weiter zu Typenook</a></noscript></body></html>`)
  }

  async #asset(req, res, pathname) {
    let base = this.config.assets
    let rel = decodeURIComponent(pathname)
    if (rel.startsWith('/lokal/')) {
      base = CLIENT
      rel = rel.slice('/lokal'.length)
    } else if (/^\/favicon[\w-]*\.svg$/.test(rel)) base = path.join(CLIENT, 'marke')
    else if (/^\/images\/overleaf-[\w-]+\.svg$/.test(rel)) {
      base = path.join(CLIENT, 'marke')
      rel = rel.includes('-grey-') ? '/zeichen-grau.svg' : '/symbol.svg'
    }
    const file = path.join(base, path.normalize(rel))
    if (!file.startsWith(base + path.sep) || path.basename(file) === 'manifest.json') return false
    const stat = await fs.stat(file).catch(() => null)
    if (!stat?.isFile()) return false
    if (/^\/js\/de-json-\w+\.js$/.test(rel)) {
      const text = correct(await fs.readFile(file, 'utf8'))
      res.writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-cache', 'Content-Security-Policy': csp(req.headers.host) }).end(text)
      return true
    }
    const hashed = /^\/(js|stylesheets)\//.test(pathname)
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
      // Web-Worker erben die Regeln der Seite nicht.
      'Content-Security-Policy': csp(req.headers.host),
    })
    createReadStream(file).pipe(res)
    return true
  }

  async #body(req) {
    const upload = /^multipart\/form-data/.test(req.headers['content-type'] ?? '')
    const limit = upload ? MAX_UPLOAD : MAX_JSON
    const parts = []
    let size = 0
    for await (const part of req) {
      size += part.length
      if (size > limit) throw new UserError('Die Datei ist zu groß.', 413)
      parts.push(part)
    }
    const bytes = Buffer.concat(parts)
    if (upload) return new Response(bytes, { headers: { 'Content-Type': req.headers['content-type'] } }).formData()
    if (!bytes.length) return {}
    try {
      return JSON.parse(bytes)
    } catch {
      throw new UserError('Ungültige Anfrage')
    }
  }

  /** Schreibt den Rumpf einer Anfrage in eine Datei unter System und liefert ihren Ort. Löschen muss sie der Aufrufer. */
  async receive(req, limit = MAX_FILE) {
    const file = path.join(this.config.system, `eingang-${newId()}.zip`)
    let size = 0
    try {
      await pipeline(
        req,
        async function* (parts) {
          for await (const part of parts) {
            size += part.length
            if (size > limit) throw new UserError('Die Datei ist zu groß.', 413)
            yield part
          }
        },
        createWriteStream(file, { flags: 'wx' })
      )
      return file
    } catch (error) {
      await fs.rm(file, { force: true })
      throw error
    }
  }

  html(res, page) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': csp(res.req.headers.host) })
    res.end(page)
  }

  /** Datei aus einem Projekt oder aus der TeX-Ausgabe. */
  async file(res, name, source, { download = false } = {}) {
    const ext = path.extname(name).toLowerCase()
    const type = SAFE.has(ext) ? TYPES[ext] : 'text/plain; charset=utf-8'
    const size = Buffer.isBuffer(source) ? source.length : (await fs.stat(source).catch(() => null))?.size
    if (size === undefined) throw new UserError('Nicht gefunden', 404)
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': size,
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`,
    })
    if (Buffer.isBuffer(source)) res.end(source)
    else createReadStream(source).on('error', () => res.destroy()).pipe(res)
  }

  #json(res, value, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(value))
  }

  #text(res, status, message) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(message)
  }

  #fail(res, error) {
    if (!(error instanceof UserError)) console.error(error)
    if (res.headersSent) return res.destroy()
    const known = { ENOSPC: 'Der Datenträger ist voll.', EACCES: 'Keine Berechtigung für diese Datei.', EPERM: 'Die Datei ist gerade gesperrt.', EBUSY: 'Die Datei ist gerade gesperrt.', ENOENT: 'Die Datei gibt es nicht mehr.' }
    const message = error instanceof UserError ? error.message : (known[error.code] ?? 'Interner Fehler, Einzelheiten stehen im Startfenster.')
    // Die Dialoge der Oberfläche zeigen einen Fehlertext nur bei Status 400 an.
    this.#json(res, { message, error: message }, error.status ?? (error.code in known ? 400 : 500))
  }

  // --- Verbindung zum Editor ----------------------------------------------------

  #send(client, message) {
    if (client.ws.readyState === 1) client.ws.send(JSON.stringify(message))
  }

  #broadcast(projectId, event, args) {
    for (const client of this.#clients) {
      // Vor dem Beitritt kennt der Browser den Baum noch nicht, er bekommt ihn gleich vollständig.
      if (client.projectId !== projectId || !client.joined) continue
      // Der Absender einer Änderung bekommt nur die Bestätigung, und die erst nach dem Speichern.
      if (event === 'otUpdateApplied' && args[0].meta.source === client.id) continue
      this.#send(client, { e: event, a: args })
    }
  }

  async #connect(ws, projectId) {
    const client = { ws, projectId, id: `P.${newId()}` }
    this.#clients.add(client)
    ws.on('close', () => this.#clients.delete(client))
    ws.on('error', () => ws.terminate())
    ws.on('message', data => this.#message(client, data).catch(error => console.error(error)))
    this.#send(client, { hallo: client.id })
    try {
      const project = await this.projects.get(projectId)
      if (ws.readyState !== 1) return
      // Vor dem Einlesen, damit keine Änderung dazwischen durchrutscht.
      this.watcher.attach(project)
      ws.on('close', () => this.watcher.detach(project))
      // Antworten gehen noch im selben Schritt hinaus, damit kein Abgleich dazwischen ein Ereignis schickt.
      await project.run(async () => {
        const { root, files } = await project.scan()
        const payload = this.pages.joinPayload(project, root, await project.rootDoc(files), await project.compiler(files))
        this.#send(client, { e: 'joinProjectResponse', a: [{ publicId: client.id, project: payload, permissionsLevel: 'owner', protocolVersion: 2 }] })
        client.joined = true
      })
      project.history.captureQuietly()
    } catch (error) {
      if (!(error instanceof UserError)) console.error(error)
      this.#send(client, { e: 'connectionRejected', a: [{ message: error.status === 404 ? 'project not found' : 'join failed' }] })
    }
  }

  async #message(client, data) {
    const { e: event, a: args, i: id } = JSON.parse(data)
    const reply = (...values) => id && this.#send(client, { r: id, a: values })
    if (event === 'clientTracking.getConnectedUsers') return reply(null, [])
    if (event !== 'joinDoc' && event !== 'applyOtUpdate') return reply(null)
    const project = await this.projects.get(client.projectId)
    const docId = args[0]
    try {
      if (event === 'joinDoc') {
        const from = typeof args[1] === 'number' ? args[1] : -1
        return await project.run(async () => {
          const doc = await project.doc(docId)
          reply(null, utf8Lines(doc.text), doc.version, from >= 0 ? doc.since(from) : [], doc.notes.ranges(utf8), 'sharejs-text-ot', { canSkipLeaveDoc: true })
        })
      }
      await project.run(async () => {
        const ack = await (await project.doc(docId)).apply(args[1], client.id)
        reply(null)
        this.#send(client, { e: 'otUpdateApplied', a: [ack] })
      })
    } catch (error) {
      if (error.code && event === 'applyOtUpdate') {
        // Schreiben gescheitert, etwa weil die Datei gesperrt oder der Datenträger voll ist. Ohne Bestätigung
        // zeigt der Editor „nicht gespeichert“ und versucht es alle fünf Sekunden erneut.
        console.error(`Speichern fehlgeschlagen (${error.code}), neuer Versuch folgt: ${error.path ?? ''}`)
        return
      }
      if (!(error instanceof UserError)) console.error(error)
      reply({ message: error.message })
    }
  }
}

// Der Editor erwartet Zeilen als UTF-8-Bytes in Zeichenform, siehe WebsocketController.joinDoc.
const utf8 = value => Buffer.from(value, 'utf8').toString('latin1')
const utf8Lines = content => content.split('\n').map(utf8)
