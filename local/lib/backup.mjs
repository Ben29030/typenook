import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { inflateRawSync } from 'node:zlib'
import { WINDOWS } from './config.mjs'
import * as crypt from './crypt.mjs'
import { checkName, exists, fileKey, newId, readJson, retryBusy, UserError, writeAtomic } from './files.mjs'
import { sha256 } from './history.mjs'
import { stamp } from './projects.mjs'
import { zipEntries, zipParts } from './zip.mjs'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const FOLDER = 'Ultraleaf-Backup'
const MARKER = 'LIESMICH-Backup.txt'
const NAME = /^(.+) (\d{4})-(\d\d)-(\d\d) (\d\d)-(\d\d)-(\d\d) ([0-9a-f]{8})\.(age|zip)$/
const SKIPPED = /^(node_modules|venv|\.DS_Store|.+\.ultraleaf-tmp)$/i
const LIMITS = { maxFiles: 0xffff, maxBytes: 64 * 1024 ** 3 }
const FORMAT = 'ultraleaf-backup'
// Vorlagen haben keine Kennung. So heißen sie in den Einstellungen und in der Anzeige.
const TEMPLATE = 'Vorlage '

const marker = id => `Backups von Typenook
=====================

Diese Datei bitte nicht löschen. Typenook erkennt daran den Backup-Ordner.

Wiederherstellen: In Typenook auf "Backup" klicken, "Projekte wiederherstellen", diesen Ordner wählen.
Dateien mit der Endung .age sind verschlüsselt. Ohne den Wiederherstellungsschlüssel kann sie niemand öffnen.

Ohne Typenook: Das freie Programm age ab Version 1.3 (https://github.com/FiloSottile/age) öffnet sie:
    age -d -i schluessel.txt -o projekt.zip "Ultraleaf ... .age"
schluessel.txt enthält nur den Wiederherstellungsschlüssel. projekt.zip ist ein gewöhnliches ZIP.

Kennung: ${id}
`

/** Sichert geänderte Projekte und Vorlagen in den gewählten Ordner und stellt sie wieder her. */
export class Backups {
  #run // laufender Durchgang
  #offered // öffentlicher Teil des zuletzt angezeigten, noch nicht bestätigten Schlüssels

  constructor(config, projects) {
    Object.assign(this, { config, projects })
    this.file = path.join(config.system, 'backup.json')
    this.temp = path.join(config.system, 'Zwischenablage-Backup')
    this.state = { projects: {} }
  }

  /** Lädt die Einstellungen und räumt Reste eines abgebrochenen Laufs weg. */
  async load() {
    this.state = await readJson(this.file, { projects: {} })
    const system = this.config.system
    const leftovers = (await fs.readdir(system).catch(() => [])).filter(name => /^wiederherstellen-[0-9a-f]{24}$/.test(name)).map(name => path.join(system, name))
    for (const dir of [this.temp, ...leftovers]) await fs.rm(dir, { recursive: true, force: true })
    return this
  }

  schedule({ first = 2 * MINUTE, every = 10 * MINUTE } = {}) {
    const check = () => this.run().catch(error => console.error(`Backup: ${error.message}`))
    setTimeout(check, first).unref()
    this.timer = setInterval(check, every).unref()
  }

  #save() {
    return writeAtomic(this.file, JSON.stringify(this.state, null, 2))
  }

  // --- Einrichten ------------------------------------------------------------------

  /** Der geheime Teil geht nur an die Seite. Der Dienst merkt sich den öffentlichen, bis der Nutzer ihn bestätigt. */
  async offerKey() {
    const key = await crypt.newKey()
    this.#offered = await crypt.publicPart(key)
    return key
  }

  /** `key` ist nur nötig, wenn dieser Rechner noch keinen Schlüssel hat oder ein neuer angezeigt wurde. */
  async setUp({ folder, key, plain = false, companyOneDrive = false }) {
    let { recipient } = this.state
    if (key) {
      const given = await crypt.publicPart(key)
      if (given !== this.#offered && given !== recipient) throw new UserError('Das ist nicht der eben angezeigte Schlüssel. Bitte aus dem Passwortmanager einfügen.')
      recipient = given
    }
    if (!plain && !recipient) throw new UserError('Bitte zuerst einen Wiederherstellungsschlüssel erzeugen und bestätigen.')
    if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw new UserError('Bitte einen vollständigen Ordnerpfad angeben.')
    const chosen = await fs.realpath(folder).catch(() => {
      throw new UserError('Diesen Ordner gibt es nicht, oder er ist gerade nicht erreichbar.')
    })
    const inside = dir => !path.relative(dir, chosen).startsWith('..') && !path.isAbsolute(path.relative(dir, chosen))
    for (const dir of [this.config.home, this.config.projects]) {
      if (inside(await fs.realpath(dir))) throw new UserError('Das Backup darf nicht im Ultraleaf-Ordner selbst liegen. Bitte einen anderen Ordner wählen.')
    }
    if (plain) {
      const kind = oneDriveKind(chosen)
      if (!kind) throw new UserError('Ohne Verschlüsselung geht es nur im OneDrive der Firma. Dieser Ordner liegt in keinem OneDrive.')
      if (kind === 'privat') throw new UserError('Dieser Ordner liegt in einem privaten OneDrive. Dort sichert Typenook nur verschlüsselt.')
      if (companyOneDrive !== true) throw new UserError('Bitte bestätigen, dass dieser Ordner im OneDrive deiner Firma liegt.')
    }
    const target = path.basename(chosen) === FOLDER ? chosen : path.join(chosen, FOLDER)
    let id
    try {
      await fs.mkdir(target, { recursive: true })
      // Ein zweiter Rechner darf denselben Ordner benutzen.
      id = await readMarker(target)
      if (!id) {
        id = newId()
        await fs.writeFile(path.join(target, MARKER), marker(id).replaceAll('\n', '\r\n'))
      }
    } catch (error) {
      throw new UserError(`In diesen Ordner lässt sich nicht schreiben. ${reason(error)}`)
    }
    await this.#run?.catch(() => {})
    const moved = target !== this.state.folder || plain !== !!this.state.plain || recipient !== this.state.recipient
    if (moved) for (const entry of Object.values(this.state.projects)) entry.print = undefined
    Object.assign(this.state, { folder: target, marker: id, recipient, plain, error: undefined })
    this.#offered = undefined
    await this.#save()
  }

  async turnOff() {
    await this.#run?.catch(() => {})
    this.state = { recipient: this.state.recipient, projects: {} }
    await this.#save()
  }

  status() {
    const { folder, recipient, plain, lastOk, error, projects } = this.state
    const stuck = this.since && Date.now() - this.since > 30 * MINUTE
    const names = new Map([...this.projects.known()].map(p => [p.id, p.name]))
    for (const id of Object.keys(projects)) if (id.startsWith(TEMPLATE) && existsSync(templateOf(this.projects, id.slice(TEMPLATE.length)).dir)) names.set(id, id)
    return {
      configured: !!folder,
      folder,
      hasKey: !!recipient,
      encrypted: !plain,
      running: !!this.#run,
      lastOk,
      error: stuck ? 'Das Backup hängt seit über 30 Minuten. Ist das Ziel erreichbar?' : error,
      projects: Object.entries(projects).filter(([id]) => names.has(id)).map(([id, { last, error }]) => ({ name: names.get(id), last, error })),
    }
  }

  // --- Sichern ---------------------------------------------------------------------

  /** Sichert, was sich geändert hat. `now` übergeht den Mindestabstand von einer Stunde. */
  run({ now = false } = {}) {
    if (!this.state.folder) return Promise.resolve()
    this.since ??= Date.now()
    this.#run ??= this.#all(now).finally(() => {
      this.#run = undefined
      this.since = undefined
    })
    return this.#run
  }

  async #all(now) {
    const { state } = this
    let failure
    try {
      if ((await readMarker(state.folder)) !== state.marker) throw new UserError(`Der Backup-Ordner ist nicht erreichbar: „${state.folder}“.`)
      await this.#clearLeftovers()
      const templates = (await this.projects.templates.list()).map(name => templateOf(this.projects, name))
      for (const project of [...(await this.projects.list()), ...templates]) {
        const entry = (state.projects[project.id] ??= { code: newId().slice(0, 8) })
        try {
          await this.#one(project, entry, now)
          entry.error = undefined
        } catch (error) {
          if (!(await exists(project.dir))) continue // inzwischen gelöscht oder umbenannt
          entry.error = error instanceof UserError ? error.message : reason(error)
          failure ??= `„${project.label ?? project.name}“ ist nicht gesichert. ${entry.error}`
          if (!(error instanceof UserError)) console.error(`Backup: ${error.code ?? ''} ${error.message}`)
        }
      }
    } catch (error) {
      failure = error instanceof UserError ? error.message : reason(error)
    } finally {
      await fs.rm(this.temp, { recursive: true, force: true }).catch(() => {})
    }
    state.error = failure
    if (!failure) state.lastOk = Date.now()
    await this.#save()
  }

  async #clearLeftovers() {
    const codes = new Set(Object.values(this.state.projects).map(p => p.code))
    for (const name of await fs.readdir(this.state.folder)) {
      const [, base] = /^(.+)\.tmp$/.exec(name) ?? []
      if (base && codes.has(NAME.exec(base)?.[8])) await fs.rm(path.join(this.state.folder, name), { force: true }).catch(() => {})
    }
  }

  async #one(project, entry, now) {
    const { state } = this
    await project.history.captureQuietly()
    const items = await list(project.dir)
    const { verlauf, namen, refs } = await project.history.exported()
    const { folder, place, ...settings } = project.state
    const exported = await project.run(() => project.exportNotes())
    const notes = exported && Buffer.from(JSON.stringify(exported))
    const print = sha256(JSON.stringify([project.name, items.map(i => [i.path, i.key]), sha256(verlauf), sha256(namen), settings, ...(notes ? [sha256(notes)] : [])]))
    const there = entry.file && (await exists(path.join(state.folder, entry.file)))
    if (there && (print === entry.print || (!now && Math.abs(Date.now() - entry.last) < HOUR))) return

    const time = new Date()
    const ending = `${stamp().slice(0, 19)} ${entry.code}`
    const name = state.plain ? `${project.label ?? project.name} ${ending}.zip` : `Ultraleaf ${ending}.age`
    await fs.mkdir(this.temp, { recursive: true })
    const local = path.join(this.temp, newId())
    const archive = zipParts(contents(project, { items, verlauf, namen, refs, settings, notes, time }))
    const hash = createHash('sha256')
    const tee = new Transform({
      transform(chunk, _, done) {
        hash.update(chunk)
        done(null, chunk)
      },
    })
    const handle = await fs.open(local, 'wx')
    await pipeline(Readable.from(state.plain ? archive : crypt.encrypt(archive, state.recipient), { objectMode: false }), tee, handle.createWriteStream({ flush: true }))
    await this.#deliver(local, path.join(state.folder, name), hash.digest('hex'))
    Object.assign(entry, { print, last: time.getTime(), file: name })
    await this.#save()
    await this.#thin(entry.code)
  }

  /** Kopiert unter vorläufigem Namen ins Ziel, liest zurück und benennt erst eine unversehrte Datei um. */
  async #deliver(local, target, wanted) {
    const temp = `${target}.tmp`
    try {
      await retryBusy(() => fs.copyFile(local, temp))
      const handle = await fs.open(temp, 'r+')
      await handle.sync().finally(() => handle.close())
      if ((await hashFile(temp)) !== wanted) throw new UserError('Die Datei kam im Ziel nicht unversehrt an. Typenook versucht es erneut.')
      await retryBusy(() => fs.rename(temp, target))
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {})
      throw error
    }
    await fs.rm(local, { force: true })
  }

  async #thin(code) {
    const mine = (await fs.readdir(this.state.folder)).map(parseName).filter(b => b?.code === code)
    for (const { file } of expired(mine)) await fs.rm(path.join(this.state.folder, file), { force: true }).catch(error => console.error(`Altes Backup bleibt liegen: ${error.code}`))
  }

  // --- Wiederherstellen ----------------------------------------------------------------

  /** Alle Backups eines Ordners, neueste zuerst. Mit Schlüssel auch die Projektnamen der verschlüsselten. */
  async list(folder, key) {
    if (key) await crypt.publicPart(key)
    let dir = path.resolve(String(folder))
    if (await exists(path.join(dir, FOLDER))) dir = path.join(dir, FOLDER)
    const names = await fs.readdir(dir).catch(() => {
      throw new UserError('Diesen Ordner gibt es nicht, oder er ist gerade nicht erreichbar.')
    })
    const result = []
    for (const backup of names.map(parseName).filter(Boolean).sort((a, b) => b.time - a.time)) {
      const file = path.join(dir, backup.file)
      const info = { file, time: backup.time, code: backup.code, encrypted: backup.encrypted }
      try {
        info.size = (await fs.stat(file)).size
        if (!backup.encrypted) info.name = backup.name
        else if (key) {
          const { name, art } = await readHead(file, key)
          info.name = art === 'vorlage' ? TEMPLATE + name : name
        }
      } catch (error) {
        info.error = error instanceof UserError ? error.message : reason(error)
      }
      result.push(info)
    }
    return result
  }

  /** Legt aus einer Backup-Datei ein neues Projekt oder eine neue Vorlage an. Bei jedem Fehler bleibt nichts zurück. */
  async restore(file, key) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new UserError('Es fehlt die Backup-Datei.')
    const work = path.join(this.config.system, `wiederherstellen-${newId()}`)
    try {
      await fs.mkdir(work, { recursive: true })
      let zip = file
      if (!/\.zip$/i.test(file)) {
        if (!key) throw new UserError('Dieses Backup ist verschlüsselt. Bitte den Wiederherstellungsschlüssel eingeben.')
        zip = path.join(work, 'backup.zip')
        await pipeline(Readable.from(crypt.decrypt(createReadStream(file), key), { objectMode: false }), (await fs.open(zip, 'wx')).createWriteStream())
      }
      const unpacked = await unpack(zip, work)
      if (unpacked.template) return { template: await this.projects.templates.adopt(unpacked.name, unpacked.folder), renamed: unpacked.renamed }
      return { ...(await this.projects.adopt(unpacked)), renamed: unpacked.renamed }
    } catch (error) {
      throw error instanceof UserError ? error : new UserError(`Das Wiederherstellen ist fehlgeschlagen. ${reason(error)}`)
    } finally {
      await fs.rm(work, { recursive: true, force: true, maxRetries: 5 })
    }
  }

  // --- Ordnerauswahl ----------------------------------------------------------------------

  /** Unterordner für die Auswahl im Browser, der selbst keine Ordnerpfade kennt. */
  async browse(folder) {
    if (!folder) return { folder: '', parent: null, folders: await places() }
    const dir = path.resolve(String(folder))
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => {
      throw new UserError('Diesen Ordner gibt es nicht, oder er ist gerade nicht erreichbar.')
    })
    const folders = entries.filter(e => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.')).map(e => ({ name: e.name, path: path.join(dir, e.name) }))
    const parent = path.dirname(dir)
    return { folder: dir, parent: parent === dir ? '' : parent, folders: folders.sort((a, b) => a.name.localeCompare(b.name, 'de')), oneDrive: oneDriveKind(dir) }
  }
}

// --- Inhalt eines Backups ------------------------------------------------------------------

/** Eine Vorlage in der Form eines Projekts ohne Verlauf und Kommentare. */
const templateOf = (projects, name) => ({
  id: TEMPLATE + name,
  name,
  label: TEMPLATE + name,
  art: 'vorlage',
  dir: path.join(projects.templates.dir, name),
  state: { entities: {} },
  run: action => action(),
  exportNotes: () => null,
  history: { captureQuietly: () => {}, exported: () => ({ verlauf: Buffer.alloc(0), namen: Buffer.from('[]'), refs: [] }) },
})

/** Alle Dateien und Ordner eines Projekts, auch die im Dateibaum ausgeblendeten. */
async function list(root, rel = '') {
  const items = []
  for (const entry of await retryBusy(() => fs.readdir(path.join(root, rel), { withFileTypes: true }))) {
    if (SKIPPED.test(entry.name) || !(entry.isDirectory() || entry.isFile())) continue
    const child = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) items.push({ path: `${child}/`, key: '' }, ...(await list(root, child)))
    else {
      const stat = await fs.stat(path.join(root, child)).catch(() => null)
      if (stat) items.push({ path: child, key: fileKey(stat), stat })
    }
  }
  return items
}

async function* contents(project, { items, verlauf, namen, refs, settings, notes, time }) {
  const sums = {}
  const entry = (name, bytes, more) => {
    const rel = name.normalize('NFC')
    if (Object.hasOwn(sums, rel)) throw new UserError(`„${rel}“ gibt es zweimal mit verschieden gespeicherten Umlauten.`)
    sums[rel] = sha256(bytes)
    return { path: rel, bytes, date: time, ...more }
  }
  const json = value => Buffer.from(JSON.stringify(value, null, 2))
  // Ganz vorn, damit die Auswahl beim Wiederherstellen nur den Anfang der Datei lesen muss.
  yield entry('ultraleaf-backup.json', json({ format: FORMAT, version: 1, name: project.name, art: project.art, created: time.toISOString() }))
  const stored = new Set()
  const times = {}
  for (const { path: rel, stat } of items) {
    if (!stat) {
      yield entry(`Projekt/${rel}`, Buffer.alloc(0))
      continue
    }
    const bytes = await retryBusy(() => fs.readFile(path.join(project.dir, rel))).catch(error => {
      if (error.code === 'ENOENT') return null // seit dem Auflisten gelöscht, der nächste Lauf bemerkt es
      throw Object.assign(error, { file: rel })
    })
    if (!bytes) continue
    stored.add(sha256(bytes))
    times[`Projekt/${rel}`.normalize('NFC')] = stat.mtimeMs
    yield entry(`Projekt/${rel}`, bytes, { date: stat.mtime })
  }
  yield entry('Verwaltung/projekt.json', json(settings))
  yield entry('Verwaltung/versionen.jsonl', verlauf)
  yield entry('Verwaltung/namen.json', namen)
  // Ältere Fassungen von Typenook übergehen diese Datei.
  if (notes) yield entry('Verwaltung/anmerkungen.json', notes)
  for (const h of refs) {
    if (stored.has(h)) continue // liegt schon als Projektdatei im Backup
    const bytes = await project.history.packed(h)
    if (bytes) yield entry(`Verwaltung/objekte/${h}`, bytes, { packed: true })
  }
  yield { path: 'pruefsummen.json', bytes: json({ sums, times }), date: time }
}

/** Entpackt in den Arbeitsordner und prüft jede Datei. */
async function unpack(zip, work) {
  const target = path.join(work, 'inhalt')
  const project = path.join(target, 'Projekt')
  const place = safePaths()
  const handle = await fs.open(zip)
  const found = new Map()
  let head, sums, times, settings, log, labels, notes
  try {
    const { size } = await handle.stat()
    const read = async (at, length) => {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, at)
      return buffer.subarray(0, bytesRead)
    }
    await fs.mkdir(path.join(target, 'verlauf', 'objekte'), { recursive: true })
    await fs.mkdir(project)
    for await (const { path: name, bytes } of zipEntries({ size, read }, LIMITS)) {
      if (name === 'pruefsummen.json') {
        ;({ sums, times } = JSON.parse(bytes))
        continue
      }
      const entry = { sum: sha256(bytes) }
      found.set(name, entry)
      if (name === 'ultraleaf-backup.json') head = JSON.parse(bytes)
      else if (name === 'Verwaltung/projekt.json') settings = JSON.parse(String(bytes).normalize('NFC'))
      else if (name === 'Verwaltung/versionen.jsonl') log = String(bytes).normalize('NFC')
      else if (name === 'Verwaltung/namen.json') labels = bytes
      else if (name === 'Verwaltung/anmerkungen.json') notes = JSON.parse(bytes)
      else if (/^Verwaltung\/objekte\/[0-9a-f]{64}$/.test(name)) {
        const h = path.posix.basename(name)
        const file = path.join(target, 'verlauf', 'objekte', h.slice(0, 2), h.slice(2))
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, bytes)
      } else if (name.startsWith('Projekt/')) {
        entry.file = path.join(project, ...place(name.slice('Projekt/'.length)))
        if (name.endsWith('/')) await fs.mkdir(entry.file, { recursive: true })
        else {
          await fs.mkdir(path.dirname(entry.file), { recursive: true })
          await fs.writeFile(entry.file, bytes, { flag: 'wx' })
        }
      }
    }
  } catch (error) {
    if (error instanceof SyntaxError) throw damaged()
    throw error
  } finally {
    await handle.close()
  }
  if (head?.format !== FORMAT) throw new UserError('Das ist kein Backup von Typenook.')
  if (head.version !== 1) throw new UserError('Dieses Backup stammt aus einer neueren Fassung von Typenook.')
  if (!sums || !settings || Object.keys(sums).length !== found.size) throw damaged()
  for (const [name, { sum, file }] of found) {
    if (sums[name] !== sum) throw damaged()
    if (file && times[name]) await fs.utimes(file, new Date(), new Date(times[name]))
  }
  // Kommentare hängen an der Kennung einer Datei. Sie muss auch gelten, wenn die Datei hier anders heißt.
  for (const key of ['entities', 'parked']) settings[key] = Object.fromEntries(Object.entries(settings[key] ?? {}).map(([rel, id]) => [place.known(rel), id]))
  return { name: cleanName(String(head.name).normalize('NFC')), template: head.art === 'vorlage', folder: project, history: path.join(target, 'verlauf'), log, labels, settings, notes, renamed: place.renamed }
}

const damaged = () => new UserError('Das Backup ist beschädigt oder unvollständig. Bitte ein anderes wählen.')

/** Ein Name vom Mac kann unter Windows verboten sein. Dann bekommt die Datei einen erlaubten. */
function cleanName(name) {
  if (!WINDOWS && name !== '.' && name !== '..' && !name.includes('/')) return name
  try {
    return checkName(name)
  } catch {
    const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '_').replace(/^ /, '_').slice(0, 150)
    return /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(cleaned) ? `_${cleaned}` : cleaned || '_'
  }
}

/** Liefert zu Pfaden aus dem Backup sichere Pfade. Gleichlautende Namen bekommen einen Zusatz. */
function safePaths() {
  const places = new Map([['', []]])
  const used = new Set()
  const place = rel => {
    const parts = rel.split('/').filter(Boolean)
    if (!parts.length || parts.some(p => p === '.' || p === '..')) throw damaged()
    let known = ''
    for (const part of parts) {
      const parent = places.get(known)
      known = known ? `${known}/${part}` : part
      if (places.has(known)) continue
      let name = cleanName(part)
      while (used.has([...parent, name].join('/').toLowerCase())) name = `_${name}`
      used.add([...parent, name].join('/').toLowerCase())
      if (name !== part) place.renamed.push(known)
      places.set(known, [...parent, name])
    }
    return places.get(known)
  }
  place.renamed = []
  place.known = rel => places.get(rel)?.join('/') ?? rel
  return place
}

/** Beschreibung aus dem Anfang einer verschlüsselten Datei. */
async function readHead(file, key) {
  const parts = []
  let size = 0
  const source = createReadStream(file, { highWaterMark: 64 * 1024 })
  try {
    for await (const part of crypt.decrypt(source, key)) {
      parts.push(part)
      size += part.length
      if (size >= 4096) break
    }
  } finally {
    source.destroy()
  }
  // Der erste Eintrag ist immer die Beschreibung, siehe contents().
  const start = Buffer.concat(parts)
  const from = 30 + start.readUInt16LE(26) + start.readUInt16LE(28)
  return JSON.parse(inflateRawSync(start.subarray(from, from + start.readUInt32LE(18))))
}

// --- Hilfen ------------------------------------------------------------------------------------

function parseName(file) {
  const match = NAME.exec(file)
  if (!match) return null
  const [, name, year, month, day, hour, minute, second, code, ext] = match
  return { file, name, code, encrypted: ext === 'age', time: new Date(year, month - 1, day, hour, minute, second).getTime() }
}

/** Alle der letzten 24 Stunden, das letzte je Tag für 14 Tage, je Woche für 26 Wochen, mindestens die letzten drei. */
export function expired(backups, now = Date.now()) {
  const slots = new Set()
  return backups.toSorted((a, b) => b.time - a.time).filter(({ time }, n) => {
    const age = now - time
    if (age < DAY) return false
    const day = Math.floor((time - new Date(time).getTimezoneOffset() * MINUTE) / DAY)
    const slot = age < 14 * DAY ? `Tag ${day}` : age < 26 * 7 * DAY ? `Woche ${Math.floor((day + 3) / 7)}` : null
    const first = slot && !slots.has(slot)
    slots.add(slot)
    return !first && n >= 3
  })
}

async function readMarker(folder) {
  const text = await fs.readFile(path.join(folder, MARKER), 'utf8').catch(() => '')
  return /^Kennung: ([0-9a-f]{24})\r?$/m.exec(text)?.[1]
}

async function hashFile(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

/**
 * „firma“, „privat“, „unklar“ oder null außerhalb von OneDrive. Windows kennt nur geschäftliche und private Konten, auch
 * ein Hochschulkonto gilt als geschäftlich. Deshalb muss der Nutzer die Firma zusätzlich bestätigen.
 */
export function oneDriveKind(dir, env = process.env) {
  const within = root => root && !path.relative(root, dir).startsWith('..') && !path.isAbsolute(path.relative(root, dir))
  if (within(env.OneDriveConsumer)) return 'privat'
  if (within(env.OneDriveCommercial)) return 'firma'
  const [part] = dir.split(/[\\/]/).filter(p => /^OneDrive\d*(\s?-|$)/i.test(p))
  if (!part) return within(env.OneDrive) ? 'unklar' : null
  if (/^OneDrive\d*\s?-\s?(personal|persönlich)$/i.test(part.normalize('NFC'))) return 'privat'
  return part.includes('-') ? 'firma' : 'unklar'
}

/** Startpunkte für die Ordnerauswahl. */
async function places() {
  const home = os.homedir()
  const children = async dir => (await fs.readdir(dir, { withFileTypes: true }).catch(() => [])).filter(e => !e.name.startsWith('.')).map(e => path.join(dir, e.name))
  const { OneDrive, OneDriveCommercial, OneDriveConsumer } = process.env
  const candidates = WINDOWS
    ? [OneDriveCommercial, OneDriveConsumer, OneDrive, path.join(home, 'Nextcloud'), home, ...Array.from('CDEFGHIJKLMNOPQRSTUVWXYZ', c => `${c}:\\`)]
    : [...(await children(path.join(home, 'Library', 'CloudStorage'))), path.join(home, 'Nextcloud'), ...(await children('/Volumes')), home]
  // Ein getrenntes Netzlaufwerk kann lange nicht antworten, dann fehlt es in der Liste.
  const reachable = await Promise.all(
    [...new Set(candidates.filter(Boolean))].map(dir => Promise.race([fs.stat(dir).then(s => s.isDirectory(), () => false), new Promise(resolve => setTimeout(resolve, 1500, false).unref())]).then(ok => ok && dir))
  )
  return reachable.filter(Boolean).map(dir => ({ name: dir, path: dir }))
}

function reason(error) {
  const known = {
    ENOSPC: 'Der Datenträger ist voll.',
    EDQUOT: 'Der Speicherplatz im Ziel ist aufgebraucht.',
    EACCES: 'Der Zugriff ist verweigert.',
    EPERM: 'Der Zugriff ist verweigert.',
    EROFS: 'Der Datenträger ist schreibgeschützt.',
    EBUSY: 'Eine Datei ist gesperrt.',
    ENOENT: 'Datei oder Ordner sind nicht mehr da.',
    EIO: 'Der Datenträger meldet einen Fehler.',
    ENOTCONN: 'Das Netzlaufwerk ist nicht verbunden.',
  }[error.code]
  const text = known ?? `Unerwarteter Fehler${error.code ? ` (${error.code})` : ''}, Einzelheiten stehen im Startfenster.`
  return error.file ? `${text} Betroffen ist „${error.file}“.` : text
}
