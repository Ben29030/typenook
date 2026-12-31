import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { USER_ID } from './config.mjs'
import { decode, Doc, MAX_DOC_LENGTH, readLog } from './doc.mjs'
import { checkName, exists, fileKey, isIgnored, move, newId, readJson, retryBusy, UserError, writeAtomic } from './files.mjs'
import { History, rebuild } from './history.mjs'
import { declared, isLegacy, toUtf8 } from './kodierung.mjs'
import { docMetadata } from './metadata.mjs'
import { Notes, Threads } from './notes.mjs'
import { structure } from './struktur.mjs'
import { Templates } from './templates.mjs'
import { treeEvents } from './tree.mjs'

const sha256 = content => createHash('sha256').update(content).digest('hex')

const TEXT_EXT = new Set('tex latex sty cls bst bib bibtex txt tikz mtx rtex md asy lbx bbx cbx m lco dtx ins ist def clo ldf rmd qmd lua py gv mf yml yaml lhs lean lean4 hs mk xmpdata cfg rnw ltx inc'.split(' '))
const TEXT_NAMES = new Set(['latexmkrc', '.latexmkrc', 'makefile', 'gnumakefile'])
const ROOT_EXT = /\.(tex|Rtex|ltx|Rnw)$/
const isTextName = name => TEXT_NAMES.has(name.toLowerCase()) || TEXT_EXT.has(path.extname(name).slice(1).toLowerCase())
// Manche Programme benennen beim Speichern die alte Fassung so um. Sie ist kein neuer Ort der Datei.
const BACKUP = /(~|\.(bak|orig|old|tmp))$/i
// So lange darf eine Datei fehlen oder kein gültiger Text sein, bevor der Dateibaum das übernimmt.
const GRACE = 1000
/** Ortszeit für Ordnernamen, zum Beispiel „2026-12-30 14-05-09-123“. */
export const stamp = () => {
  const now = new Date()
  return new Date(now - now.getTimezoneOffset() * 60_000).toISOString().replace('T', ' ').replace(/[:.]/g, '-').slice(0, -1)
}
const notFound = () => new UserError('Nicht gefunden', 404)

/** Verwaltet alle Projekte. Jeder sichtbare Unterordner des Projektordners ist eines. */
export class Projects extends EventEmitter {
  #open = new Map()

  constructor(config) {
    super()
    this.config = config
    this.stateDir = path.join(config.system, 'projekte')
    this.templates = new Templates(this)
  }

  async start() {
    await fs.mkdir(this.config.projects, { recursive: true })
    await fs.mkdir(this.stateDir, { recursive: true })
    await this.templates.start()
    for (const id of await fs.readdir(this.stateDir)) {
      if (!/^[0-9a-f]{24}$/.test(id)) continue
      const state = await readJson(path.join(this.stateDir, id, 'projekt.json'))
      // Ist der Papierkorb geleert, braucht auch niemand mehr den Verlauf.
      if (state?.deleted && !(await exists(path.join(this.config.trash, state.deleted)))) await fs.rm(path.join(this.stateDir, id), { recursive: true, force: true })
      else if (state?.folder) this.#open.set(id, new Project(this, id, state))
    }
    this.shared = await readJson(path.join(this.config.system, 'einstellungen.json'), {})
    this.shared.tags ??= []
    this.shared.settings ??= {}
    this.shared.learned ??= []
    this.shared.tutorials ??= []
  }

  saveShared() {
    return writeAtomic(path.join(this.config.system, 'einstellungen.json'), JSON.stringify(this.shared, null, 2))
  }

  async list() {
    const entries = await fs.readdir(this.config.projects, { withFileTypes: true })
    const folders = new Set(entries.filter(e => e.isDirectory() && !isIgnored(e.name, true)).map(e => e.name))
    const known = new Map([...this.#open.values()].filter(p => !p.state.deleted).map(p => [p.state.folder, p]))
    for (const folder of folders) {
      const stat = await fs.stat(path.join(this.config.projects, folder)).catch(() => null)
      if (!stat) continue
      const place = identity('folder', stat)
      let project = known.get(folder)
      if (project?.state.place === place) continue
      // Von außen umbenannt oder aus dem Papierkorb zurückgeholt: Kennung und Verlauf bleiben.
      project ??= [...this.#open.values()].find(p => p.state.place === place && (p.state.deleted || !folders.has(p.state.folder)))
      project ??= new Project(this, newId(), {})
      Object.assign(project.state, { folder, place, deleted: undefined })
      this.#open.set(project.id, project)
      await project.save()
      if (this.live) project.history.captureQuietly()
    }
    return [...this.#open.values()].filter(p => !p.state.deleted && folders.has(p.state.folder))
  }

  /** Hält alle Projekte fest, damit zu jeder späteren Änderung die vorige Fassung im Verlauf steht. */
  async captureAll() {
    this.live = true
    for (const project of await this.list()) await project.history.captureQuietly()
  }

  known() {
    return [...this.#open.values()].filter(p => !p.state.deleted)
  }

  /** Übernimmt ein entpacktes Backup als neues Projekt. Der Ordner erscheint erst, wenn alles andere fertig ist. */
  async adopt({ name, folder, history, log, labels, settings, notes }) {
    const files = (await fs.readdir(folder, { recursive: true, withFileTypes: true })).filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name))
    await rebuild(history, { log, labels, files })
    const { entities, parked, trackChanges, compiler, spellCheckLanguage, rootDocId, mainBibliographyDocId, referenceFormat, archived, zotero } = settings
    const id = newId()
    const free = await this.freeName(name)
    const project = new Project(this, id, { entities, parked, trackChanges, compiler, spellCheckLanguage, rootDocId, mainBibliographyDocId, referenceFormat, archived, zotero, folder: free })
    try {
      await project.save()
      await move(history, path.join(project.stateDir, 'verlauf'))
      if (notes) await project.importNotes(notes)
      this.#open.set(id, project)
      await move(folder, project.dir)
    } catch (error) {
      this.#open.delete(id)
      await fs.rm(project.stateDir, { recursive: true, force: true })
      throw error
    }
    await this.list()
    return { id, name: free }
  }

  /** Letzte Gelegenheit vor dem Beenden. */
  async close() {
    await Promise.all([...this.#open.values()].map(project => project.history.close()))
  }

  async get(id) {
    const project = this.#open.get(id)
    if (!project || project.state.deleted || !(await exists(project.dir))) throw notFound()
    return project
  }

  /** Projekt zu einem Ordner auf dem Datenträger, auch zu einem Unterordner davon. */
  async at(folder) {
    const [base, target] = await Promise.all([this.config.projects, String(folder)].map(dir => fs.realpath(dir).catch(() => null)))
    const rel = base && target ? path.relative(base, target) : ''
    const name = rel.split(path.sep)[0].normalize('NFC')
    const project = !path.isAbsolute(rel) && name && (await this.list()).find(p => p.name.normalize('NFC') === name)
    if (!project) throw new UserError(`Dieser Ordner gehört zu keinem Projekt unter ${this.config.projects}.`, 404)
    return project
  }

  /** Legt einen neuen, leeren Projektordner an und füllt ihn mit `fill(ordner)`. `notes` siehe exportNotes(). */
  async create(name, fill, state = {}, notes) {
    checkName(name)
    const dir = path.join(this.config.projects, name)
    if (isIgnored(name, true)) throw new UserError('Dieser Name ist nicht erlaubt.')
    try {
      await fs.mkdir(dir)
    } catch (error) {
      if (error.code === 'EEXIST') throw new UserError('Ein Projekt mit diesem Namen gibt es schon.')
      throw error
    }
    try {
      await fill(dir)
    } catch (error) {
      await fs.rm(dir, { recursive: true, force: true })
      throw error
    }
    const project = new Project(this, newId(), { ...state, folder: name })
    await project.save()
    if (notes) await project.importNotes(notes)
    this.#open.set(project.id, project)
    await this.list() // merkt sich, welcher Ordner es ist, und beginnt den Verlauf
    return project
  }

  async rename(project, name) {
    if (name === project.name) return
    const target = path.join(this.config.projects, name)
    const [own, other] = await Promise.all([project.dir, target].map(d => fs.lstat(d, { bigint: true }).catch(() => null)))
    if (isIgnored(name, true) || (other && other.ino !== own?.ino)) throw new UserError('Ein Projekt mit diesem Namen gibt es schon.')
    await move(project.dir, target)
    project.state.folder = name
    await project.save()
  }

  async freeName(name) {
    for (let n = 1; ; n++) {
      const candidate = n === 1 ? name : `${name} (${n})`
      if (!(await exists(path.join(this.config.projects, candidate)))) return candidate
    }
  }

  /** Verschiebt einen Ordner oder eine Datei in den Papierkorb, falls vorhanden. */
  async toTrash(from, name) {
    if (await exists(from)) await move(from, path.join(this.config.trash, `${stamp()} ${name}`))
  }

  /** „Endgültig löschen“ verschiebt in den Papierkorb. Der Verlauf bleibt, solange der Ordner dort liegt. */
  async remove(project) {
    await project.history.close()
    const deleted = `${stamp()} ${project.name}`
    await project.run(() => move(project.dir, path.join(this.config.trash, deleted)))
    project.state.deleted = deleted
    await project.save()
  }
}

export class Project {
  #queue = Promise.resolve()
  #docs = new Map()
  #types = new Map() // Pfad → { key, length }, length ist null bei Dateien, die kein Text sind
  #blobs = new Map() // Kennung einer Dateifassung → Pfad
  #snapshots = [] // zuletzt ausgelieferte Stände für Suche und Literaturangaben
  #tree // Stand, den der Browser kennt: Kennung → { id, path, parentId, kind, entity }
  #identities = new Map() // Kennung → Dateinummer und Anlegezeit, daran ist eine umbenannte Datei zu erkennen
  #doubts = new Map() // Kennung → seit wann der Eintrag fehlt oder kein gültiger Text ist
  #indexed // Kennung → Fassung, die Querverweise und Literaturangaben im Browser kennen

  constructor(projects, id, state) {
    this.projects = projects
    this.id = id
    // `parked`: Pfad → Kennung gelöschter Dateien mit Kommentaren. Entsteht die Datei neu, bekommt sie beides zurück.
    this.state = { ...state, entities: state.entities ?? {}, parked: state.parked ?? {} }
    this.stateDir = path.join(projects.stateDir, id)
    this.notesDir = path.join(this.stateDir, 'anmerkungen')
    this.threads = new Threads(path.join(this.notesDir, 'gespraeche.json'))
    this.history = new History({
      dir: path.join(this.stateDir, 'verlauf'),
      folder: () => this.dir,
      scan: () => this.run(() => this.scan()),
      report: text => this.emit('hinweis', text),
    })
  }

  get name() {
    return this.state.folder
  }

  get dir() {
    return path.join(this.projects.config.projects, this.state.folder)
  }

  save() {
    return fs
      .mkdir(this.stateDir, { recursive: true })
      .then(() => writeAtomic(path.join(this.stateDir, 'projekt.json'), JSON.stringify(this.state, null, 2)))
  }

  /** Alles, was Dateien eines Projekts ändert, läuft nacheinander. */
  run(action) {
    const result = this.#queue.then(action)
    this.#queue = result.catch(() => {})
    return result
  }

  emit(event, ...args) {
    this.projects.emit('broadcast', this.id, event, args)
  }

  // --- Dateibaum -----------------------------------------------------------

  #idFor(rel) {
    if (!this.state.entities[rel]) {
      this.state.entities[rel] = this.state.parked[rel] ?? newId()
      delete this.state.parked[rel]
      this.changed = true
    }
    return this.state.entities[rel]
  }

  /**
   * Liest den Ordner, vergleicht ihn mit dem Stand im Browser und meldet die Unterschiede dorthin. Das ist die einzige
   * Stelle für Baum-Ereignisse, auch für Änderungen über die Oberfläche.
   * Liefert den Baum für den Browser und alle Dateien, mit Pfad relativ zum Projekt und immer mit „/“.
   */
  async scan() {
    const { found, unsure } = await this.#read()
    await this.#followRenames(found)
    const before = this.#tree
    const now = new Map()
    const files = []
    const doubts = new Map()
    const identities = new Map()
    const wait = id => {
      const since = this.#doubts.get(id) ?? Date.now()
      if (Date.now() - since >= GRACE) return false
      doubts.set(id, since)
      return true
    }
    for (const { path: rel, kind, stat, length } of found.values()) {
      const name = path.posix.basename(rel)
      const known = before?.get(this.state.entities[rel])
      const unfinished = known?.kind === 'doc' && kind === 'file' && wait(known.id)
      if (known && known.kind !== kind && !unfinished) this.#forget(rel)
      const _id = this.#idFor(rel)
      if (rel) identities.set(_id, identity(kind, stat))
      const parentId = rel ? this.#idFor(path.posix.dirname(rel).replace(/^\.$/, '')) : null
      const hash = kind === 'folder' ? undefined : this.#hash(rel, stat)
      if (hash) files.push({ path: rel, _id, isDoc: kind === 'doc', length, stat, hash })
      const entity = kind === 'file' ? { _id, name, linkedFileData: null, created: stat.mtime, hash } : { _id, name }
      now.set(_id, unfinished ? known : { id: _id, path: rel, parentId, kind, entity })
    }
    for (const [id, item] of before ?? []) {
      // Über die Oberfläche gelöschte Einträge haben ihre Kennung schon verloren und verschwinden sofort.
      if (now.has(id) || this.state.entities[item.path] !== id) continue
      const locked = [...unsure].some(rel => item.path === rel || item.path.startsWith(rel + '/'))
      if (!locked && !wait(id)) continue
      now.set(id, item)
      identities.set(id, this.#identities.get(id))
    }
    for (const [rel, id] of Object.entries(this.state.entities)) {
      if (!now.has(id) && !this.#docs.has(id)) {
        this.#park(rel, id)
        delete this.state.entities[rel]
        this.changed = true
      }
    }
    if (this.changed) {
      this.changed = false
      await this.save()
    }
    this.#tree = now
    this.#identities = identities
    this.#doubts = doubts
    if (before) for (const event of treeEvents(before, now, id => this.#docs.has(id), LOCAL_USER_ID)) this.emit(...event)
    // Was gerade fehlt oder gesperrt ist, gilt noch nicht als gelöscht oder geändert.
    const waiting = [...now.values()].filter(({ id, path: rel, kind }) => doubts.has(id) || (kind !== 'folder' && !found.has(rel))).map(item => item.path)
    const result = { root: this.#folders(), files, unsure: waiting }
    this.history.look(result)
    return result
  }

  /** Alle Einträge auf dem Datenträger, Ordner vor ihrem Inhalt. `unsure` sind Pfade, die sich gerade nicht lesen lassen. */
  async #read() {
    const found = new Map([['', { path: '', kind: 'folder' }]])
    const unsure = new Set()
    const attempt = async (rel, action) => {
      try {
        return await retryBusy(action, 3)
      } catch (error) {
        if (!rel) throw error // Fehlt der Projektordner selbst, sind nicht alle Dateien gelöscht.
        if (error.code !== 'ENOENT') unsure.add(rel)
        found.delete(rel)
      }
    }
    const walk = async rel => {
      const entries = (await attempt(rel, () => fs.readdir(path.join(this.dir, rel), { withFileTypes: true }))) ?? []
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'de'))) {
        // Verknüpfungen werden übergangen, sie könnten aus dem Projekt herausführen.
        if (isIgnored(entry.name, entry.isDirectory()) || !(entry.isDirectory() || entry.isFile())) continue
        const child = rel ? `${rel}/${entry.name}` : entry.name
        const stat = await attempt(child, () => fs.stat(path.join(this.dir, child)))
        if (!stat) continue
        if (entry.isDirectory()) {
          found.set(child, { path: child, kind: 'folder', stat })
          await walk(child)
        } else {
          const length = await attempt(child, () => this.#textLength(child, stat))
          if (length !== undefined) found.set(child, { path: child, kind: length === null ? 'file' : 'doc', stat, length })
        }
      }
    }
    await walk('')
    return { found, unsure }
  }

  /** Gibt Dateien und Ordnern, die ein anderes Programm umbenannt oder verschoben hat, ihre Kennung zurück. */
  async #followRenames(found) {
    const { entities } = this.state
    const fresh = new Map()
    for (const { path: rel, kind, stat } of found.values()) {
      if (Object.hasOwn(entities, rel) || BACKUP.test(rel) || !stat) continue
      const key = identity(kind, stat)
      fresh.set(key, fresh.has(key) ? null : rel)
    }
    if (!fresh.size) return
    // Ordner zuerst, ihr Inhalt wandert mit.
    for (const [old, id] of Object.entries(entities).sort(([a], [b]) => a.split('/').length - b.split('/').length)) {
      const from = entities[old] === id ? old : this.pathOf(id)
      const to = fresh.get(this.#identities.get(id))
      if (!to || Object.hasOwn(entities, to)) continue
      if (found.has(from)) {
        // Während des Einlesens verschoben: Dann taucht der Eintrag an beiden Orten auf.
        if (await exists(path.join(this.dir, from))) continue
        for (const rel of found.keys()) if (rel === from || rel.startsWith(from + '/')) found.delete(rel)
      }
      this.#rekey(from, to)
    }
  }

  #rekey(from, to) {
    const { entities } = this.state
    for (const [old, id] of Object.entries(entities)) {
      if (old !== from && !old.startsWith(from + '/')) continue
      delete entities[old]
      entities[to + old.slice(from.length)] = id
    }
    this.changed = true
  }

  #folders() {
    const folders = new Map()
    for (const { id, path: rel, kind } of this.#tree.values()) {
      if (kind === 'folder') folders.set(id, { _id: id, name: rel ? path.posix.basename(rel) : 'rootFolder', folders: [], docs: [], fileRefs: [] })
    }
    for (const { id, parentId, kind, entity } of this.#tree.values()) {
      const parent = folders.get(parentId)
      if (kind === 'folder') parent?.folders.push(folders.get(id))
      else parent?.[kind === 'doc' ? 'docs' : 'fileRefs'].push(entity)
    }
    return folders.get(this.state.entities[''])
  }

  /**
   * Übernimmt alles, was andere Programme geändert haben, in Dateibaum und geöffnete Dokumente.
   * Liefert die Wartezeit bis zum nächsten Abgleich, falls etwas noch in der Schwebe ist.
   */
  sync() {
    return this.run(async () => {
      const { files } = await this.scan()
      await this.#announceContents(files)
      await this.#openTracked(files)
      let failure
      for (const doc of this.#docs.values()) {
        await doc.refresh().catch(error => {
          // Kein Text mehr: Bleibt es dabei, nimmt der nächste Abgleich das Dokument aus dem Editor.
          if (!(error instanceof UserError)) failure = error
        })
      }
      if (failure) throw failure
      return this.#doubts.size ? GRACE : 0
    })
  }

  /** Vorschläge für Querverweise und Literatur sollen auch kennen, was andere Programme geschrieben haben. */
  async #announceContents(files) {
    const before = this.#indexed
    this.#indexed = new Map(files.filter(f => f.isDoc).map(f => [f._id, f.hash]))
    if (!before) return
    const changed = files.filter(f => f.isDoc && before.get(f._id) !== f.hash && this.#docs.get(f._id)?.stat !== fileKey(f.stat))
    for (const { _id, path: rel } of changed) {
      const content = await fs.readFile(path.join(this.dir, rel), 'utf8').catch(() => null)
      if (content !== null) this.emit('broadcastDocMeta', { docId: _id, meta: docMetadata(content) })
    }
    if (changed.some(f => /\.bib$/i.test(f.path))) this.emit('references:keys:updated', [], true, '')
  }

  async #textLength(rel, stat) {
    if (!isTextName(path.posix.basename(rel))) return null
    const key = fileKey(stat)
    const cached = this.#types.get(rel)
    if (cached?.key === key) return cached.length
    const length = decode(await fs.readFile(path.join(this.dir, rel)))?.text.length ?? null
    this.#types.set(rel, { key, length })
    return length
  }

  /** Kennung einer Dateifassung im Format, das die Oberfläche für Inhalte aus dem Verlauf erwartet. */
  #hash(rel, stat) {
    const hash = createHash('sha1').update(`${rel}\0${stat.mtimeMs}\0${stat.size}`).digest('hex')
    this.#blobs.set(hash, rel)
    return hash
  }

  /** Inhalt zu einer Kennung. Textdateien so, wie der Editor sie sieht. */
  async blob(hash) {
    const rel = this.#blobs.get(hash)
    if (rel === undefined) throw notFound()
    const bytes = await fs.readFile(path.join(this.dir, rel))
    return { name: path.posix.basename(rel), bytes: (isTextName(rel) && decode(bytes)?.text) || bytes }
  }

  /**
   * Suche, Literaturangaben und Wortzählung laden das Projekt über die Verlauf-Endpunkte.
   * Ohne Verlauf liefert der Dienst den aktuellen Stand und danach nur die Unterschiede.
   */
  async snapshot(since) {
    await this.refreshDocs()
    const { files } = await this.scan()
    const now = new Map(files.map(f => [f.path, f.isDoc ? { hash: f.hash, stringLength: f.length } : { hash: f.hash, byteLength: f.stat.size }]))
    const latest = this.#snapshots.at(-1)
    const before = this.#snapshots.find(s => s.version === since)?.files ?? new Map()
    const operations = changes(before, now)
    if (!latest || changes(latest.files, now).length) {
      this.#snapshots.push({ version: (latest?.version ?? 0) + 1, files: now })
      if (this.#snapshots.length > 20) this.#snapshots.shift()
    }
    return { version: this.#snapshots.at(-1).version, files: Object.fromEntries(now), operations }
  }

  pathOf(id) {
    const found = Object.entries(this.state.entities).find(([, value]) => value === id)
    if (!found) throw notFound()
    return found[0]
  }

  absolute(id) {
    return path.join(this.dir, this.pathOf(id))
  }

  async #target(parentId, name) {
    checkName(name)
    if (isIgnored(name, false) || isIgnored(name, true)) {
      throw new UserError('Dateien mit diesem Namen oder dieser Endung blendet Typenook aus. Bitte einen anderen Namen wählen.')
    }
    const parent = parentId ? this.pathOf(parentId) : ''
    const rel = parent ? `${parent}/${name}` : name
    return { rel, file: path.join(this.dir, rel) }
  }

  async addDoc(parentId, name, content = '') {
    const { rel, file } = await this.#target(parentId, name)
    await writeNew(file, content)
    this.history.touch(rel)
    await this.scan()
    return { _id: this.#idFor(rel), name }
  }

  async addFolder(parentId, name) {
    const { rel, file } = await this.#target(parentId, name)
    await fs.mkdir(file).catch(error => {
      throw error.code === 'EEXIST' ? duplicate() : error
    })
    await this.scan()
    return { _id: this.#idFor(rel), name, folders: [], docs: [], fileRefs: [] }
  }

  /** Hochgeladene Datei. `relative` enthält den Pfad, wenn ein ganzer Ordner hochgeladen wird. */
  async upload(folderId, relative, name, bytes) {
    let parentId = folderId || this.#idFor('')
    for (const part of (relative ? relative.split(/[\\/]/).slice(0, -1) : []).filter(Boolean)) {
      const parent = this.pathOf(parentId)
      const rel = parent ? `${parent}/${part}` : part
      const existing = await fs.stat(path.join(this.dir, rel)).catch(() => null)
      if (existing && !existing.isDirectory()) throw duplicate()
      parentId = existing ? this.#idFor(rel) : (await this.addFolder(parentId, part))._id
    }
    const { rel, file } = await this.#target(parentId, name)
    const before = await fs.lstat(file).catch(() => null)
    if (before && !before.isFile()) throw duplicate()
    this.history.touch(rel)
    const isDoc = isTextName(name) && decode(bytes) !== null
    const wasDoc = before && (await this.#textLength(rel, before)) !== null
    if (before) {
      const old = this.#idFor(rel)
      if (isDoc && wasDoc) {
        // Der geöffnete Editor bekommt den neuen Inhalt als Änderung.
        await this.toTrash(rel, { copy: true })
        await writeAtomic(file, bytes)
        await this.#docs.get(old)?.refresh()
        return { id: old, type: 'doc' }
      }
      await this.toTrash(rel)
      this.#forget(rel)
    }
    await writeNew(file, bytes)
    const { files } = await this.scan()
    const { _id: id, hash } = files.find(f => f.path === rel) ?? {}
    if (!id) throw notFound()
    return isDoc ? { id, type: 'doc' } : { id, type: 'file', hash }
  }

  // --- Quellen aus Zotero, siehe zotero.mjs -----------------------------------
  // `zotero` im Projektstand: Kennung der .bib → Herkunft, Zeitpunkt und Prüfsumme des abgeholten Inhalts.

  async addZotero(parentId, name, found) {
    const { _id } = await this.addDoc(parentId, name, found.content)
    await this.#linkZotero(_id, found)
    return _id
  }

  /** Ersetzt die .bib durch den Stand aus Zotero. Eigene Änderungen darin gehen nur mit `replace` verloren. */
  async refreshZotero(id, found, replace) {
    const rel = this.pathOf(id)
    const before = await fs.readFile(path.join(this.dir, rel))
    if (before.equals(Buffer.from(found.content))) {
      await this.#linkZotero(id, found)
      return { anzahl: found.count, neu: false }
    }
    if (!replace && sha256(before) !== this.state.zotero?.[id]?.summe) return { geaendert: true }
    const parent = path.posix.dirname(rel)
    const { id: now } = await this.upload(parent === '.' ? '' : this.state.entities[parent], '', path.posix.basename(rel), Buffer.from(found.content))
    await this.#linkZotero(now, found)
    return { anzahl: found.count, neu: true }
  }

  async #linkZotero(id, { source, name, content }) {
    const known = new Set(Object.values(this.state.entities))
    const kept = Object.entries(this.state.zotero ?? {}).filter(([old]) => known.has(old))
    this.state.zotero = { ...Object.fromEntries(kept), [id]: { quelle: source, name, stand: new Date().toISOString(), summe: sha256(content) } }
    await this.save()
  }

  async rename(id, name) {
    const from = this.pathOf(id)
    if (!from) throw new UserError('Der Hauptordner lässt sich hier nicht umbenennen.')
    const parent = path.posix.dirname(from)
    await this.#relocate(id, from, parent === '.' ? undefined : this.state.entities[parent], name)
  }

  async moveTo(id, folderId) {
    const from = this.pathOf(id)
    const target = this.pathOf(folderId)
    if (!from || target === from || target.startsWith(from + '/')) throw new UserError('Ein Ordner kann nicht in sich selbst liegen.')
    await this.#relocate(id, from, folderId, path.posix.basename(from))
  }

  async #relocate(id, from, parentId, name) {
    const { rel, file } = await this.#target(parentId, name)
    if (rel === from) return
    const source = path.join(this.dir, from)
    // Auf Mac und Windows ist „A.tex“ dieselbe Datei wie „a.tex“, reines Ändern der Schreibweise ist erlaubt.
    const [own, other] = await Promise.all([source, file].map(f => fs.lstat(f, { bigint: true }).catch(() => null)))
    if (!own) throw notFound()
    if (other && other.ino !== own.ino) throw duplicate()
    await move(source, file)
    this.history.touch(from, rel)
    this.#rekey(from, rel)
    await this.scan()
  }

  async remove(id) {
    const rel = this.pathOf(id)
    if (!rel) throw new UserError('Der Hauptordner lässt sich nicht löschen.')
    await this.toTrash(rel)
    this.history.touch(rel)
    this.#forget(rel)
    await this.scan()
  }

  #forget(rel) {
    this.changed = true
    for (const [old, entity] of Object.entries(this.state.entities)) {
      if (old !== rel && !old.startsWith(rel + '/')) continue
      delete this.state.entities[old]
      this.#docs.delete(entity)
      // Kommentare überleben das Löschen, sie brauchen dafür auch das Änderungsprotokoll.
      if (this.#park(old, entity)) continue
      fs.rm(this.#logFile(entity), { force: true }).catch(() => {})
    }
  }

  async toTrash(rel, { copy = false } = {}) {
    const from = path.join(this.dir, rel)
    if (!(await exists(from))) return
    const to = path.join(this.projects.config.trash, `${stamp()} ${this.name}`, rel)
    if (copy) await fs.cp(from, to, { recursive: true })
    else await move(from, to)
  }

  // --- Dokumente -----------------------------------------------------------

  #logFile(id) {
    return path.join(this.stateDir, 'aenderungen', `${id}.jsonl`)
  }

  async doc(id) {
    // Umbenannt, ohne dass der Abgleich schon lief: Sonst entstünde die Datei am alten Ort neu.
    if (!(await exists(this.absolute(id)))) await this.scan()
    let doc = this.#docs.get(id)
    if (doc) await doc.refresh()
    else {
      this.pathOf(id)
      doc = await new Doc(
        id,
        () => this.absolute(id),
        this.#logFile(id),
        update => this.emit('otUpdateApplied', update),
        {
          notes: new Notes(this.#notesFile(id)),
          tracking: () => !!this.state.trackChanges,
          onConflict: versions => this.#keepBoth(this.pathOf(id), versions),
          onVersion: (by, bytes, key) => this.history.note(by, this.pathOf(id), bytes, key, id),
        }
      ).open()
      this.#docs.set(id, doc)
    }
    return doc
  }

  /** Legt beide Fassungen einer Stelle ab, die sich nicht sauber zusammenführen ließ, und weist im Editor darauf hin. */
  async #keepBoth(rel, { mine, theirs, removed }) {
    const folder = `${stamp()} ${this.name}`
    const { dir, name, ext } = path.parse(rel)
    const target = path.join(this.projects.config.system, 'Konflikte', folder, dir)
    await fs.mkdir(target, { recursive: true })
    await fs.writeFile(path.join(target, `${name} (Editor)${ext}`), mine)
    await fs.writeFile(path.join(target, `${name} (anderes Programm)${ext}`), theirs)
    const what = removed
      ? 'Ein anderes Programm hat Text entfernt, den du gerade geschrieben hast. Seine Fassung gilt.'
      : 'Du und ein anderes Programm habt dieselbe Stelle geändert. Eingefügter Text beider Seiten steht jetzt ineinander, bitte prüfe die Stelle.'
    const text = `${rel}: ${what} Beide vollständigen Fassungen liegen in System/Konflikte/${folder}.`
    console.log(text)
    this.emit('hinweis', text)
  }

  /** Übernimmt Änderungen von außen in alle geöffneten Dokumente, etwa vor einem Compile. */
  async refreshDocs() {
    for (const doc of this.#docs.values()) await doc.refresh()
  }

  // --- Kommentare und nachverfolgte Änderungen ------------------------------------
  // Alles hier läuft innerhalb von run(), außer importNotes() vor dem ersten Öffnen.

  #notesFile(id) {
    return path.join(this.notesDir, `${id}.json`)
  }

  /** Merkt sich eine verschwundene Datei, wenn sie Anmerkungen hat. */
  #park(rel, id) {
    if (!existsSync(this.#notesFile(id))) return false
    this.state.parked[rel] = id
    return true
  }

  async #annotated() {
    const names = await fs.readdir(this.notesDir).catch(() => [])
    return names.flatMap(name => /^([0-9a-f]{24})\.json$/.exec(name)?.[1] ?? [])
  }

  /** Alle Dokumente mit Anmerkungen, auf dem Stand der Dateien. */
  async annotatedDocs() {
    const docs = []
    const known = new Set(Object.values(this.state.entities))
    for (const id of await this.#annotated()) {
      // Eine gelöschte Datei behält ihren Platz, solange sie im Editor offen ist.
      if (!known.has(id) || !(await exists(this.absolute(id)))) continue
      const doc = await this.doc(id).catch(error => {
        if (error instanceof UserError || error.code === 'ENOENT') return null // gelöscht oder gerade kein Text
        throw error
      })
      if (doc) docs.push(doc)
    }
    return docs
  }

  /** Solange nachverfolgt wird, kennt der Dienst jede Textdatei. Sonst fehlte ihm bei Änderungen von außen die alte Fassung. */
  async #openTracked(files) {
    if (!this.state.trackChanges) return
    for (const { _id, isDoc } of files) {
      if (!isDoc || this.#docs.has(_id)) continue
      await this.doc(_id).catch(error => {
        if (!(error instanceof UserError) && error.code !== 'ENOENT') throw error
      })
    }
  }

  async track(on) {
    const { files } = await this.scan()
    this.state.trackChanges = on || undefined
    await this.save()
    await this.#openTracked(files)
    for (const doc of this.#docs.values()) if (on || doc.notes.active) await doc.saveNotes()
  }

  /** Alle Anmerkungen zum Mitnehmen in eine Kopie oder ein Backup, oder null. */
  async exportNotes() {
    const threads = await this.threads.all()
    // Version 0 passt zu keinem Änderungsprotokoll, am neuen Ort zählt allein der Text.
    const docs = Object.fromEntries((await this.annotatedDocs()).map(doc => [doc.id, doc.notes.stored(doc.text, 0)]))
    for (const id of await this.#annotated()) {
      if (docs[id]) continue
      const notes = new Notes(this.#notesFile(id))
      const last = await notes.replay(await readLog(this.#logFile(id)))
      if (last) docs[id] = notes.stored(last.state, 0)
    }
    return Object.keys(threads).length || Object.keys(docs).length ? { threads, docs } : null
  }

  async importNotes({ threads, docs }) {
    await fs.mkdir(this.notesDir, { recursive: true })
    await writeAtomic(this.threads.file, JSON.stringify(threads, null, 2))
    for (const [id, notes] of Object.entries(docs)) if (/^[0-9a-f]{24}$/.test(id)) await writeAtomic(this.#notesFile(id), JSON.stringify(notes))
  }

  // --- Wiederherstellen --------------------------------------------------------

  /** Setzt eine Datei oder ohne `only` das ganze Projekt auf eine Version zurück. Der jetzige Stand bleibt im Verlauf. */
  async restore(version, only) {
    await this.history.capture()
    await this.history.seal()
    const { time, files, latest, read } = await this.history.at(version)
    if (only && !files.has(only)) throw notFound()
    const wanted = [...files].filter(([rel]) => !only || rel === only)
    const extra = only ? [] : [...latest.keys()].filter(rel => !files.has(rel))
    // Erst alles lesen und prüfen. Ist ein Inhalt beschädigt, bleibt das Projekt unberührt.
    const changed = []
    for (const [rel, file] of wanted) if (latest.get(rel)?.h !== file.h) changed.push({ rel, file, bytes: await read(file) })
    const restored = await this.run(async () => {
      await this.refreshDocs()
      for (const rel of [...changed.map(c => c.rel), ...extra]) {
        const stat = await fs.stat(path.join(this.dir, rel)).catch(() => null)
        if ((stat ? fileKey(stat) : undefined) !== latest.get(rel)?.m) throw new UserError(`„${rel}“ wurde gerade geändert. Bitte noch einmal versuchen.`)
      }
      for (const rel of extra) {
        await this.toTrash(rel)
        this.#forget(rel)
      }
      for (const { rel, file, bytes } of changed) await this.#put(rel, file, bytes)
      const now = new Map((await this.scan()).files.map(f => [f.path, f]))
      return wanted.map(([rel]) => now.get(rel) && { id: now.get(rel)._id, type: now.get(rel).isDoc ? 'doc' : 'file', path: rel }).filter(Boolean)
    })
    if (changed.length || extra.length) await this.history.capture({ origin: { kind: only ? 'file-restore' : 'project-restore', path: only, version, timestamp: time } })
    return restored
  }

  async #put(rel, { i: id }, bytes) {
    const file = path.join(this.dir, rel)
    const content = isTextName(rel) && decode(bytes)
    const known = this.state.entities[rel]
    const doc = this.#docs.get(known) ?? (content && existsSync(this.#notesFile(known)) && (await exists(file)) ? await this.doc(known) : undefined)
    if (doc && content) return doc.replace(content)
    if (doc) this.#forget(rel)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await writeAtomic(file, bytes)
    // Eine zurückgeholte Datei bekommt ihre alte Kennung, damit ihr Verlauf zusammenhängt.
    if (!this.state.entities[rel] && !this.state.parked[rel] && !Object.values(this.state.entities).includes(id)) this.state.entities[rel] = id
    this.changed = true
  }

  // --- Einstellungen ---------------------------------------------------------

  /** Gliederung über alle eingebundenen Dateien, dazu Dateien in alter Kodierung. */
  async structure() {
    const { files } = await this.scan()
    const main = await this.rootDoc(files)
    const texts = new Map()
    for (const f of files.filter(f => f.isDoc && ROOT_EXT.test(f.path))) texts.set(f.path, await fs.readFile(path.join(this.dir, f.path), 'utf8'))
    const ids = new Map(files.map(f => [f.path, f._id]))
    const legacy = await this.#legacy(files)
    return {
      hauptdatei: main?.path ?? null,
      eintraege: main ? structure(texts, main.path).map(item => ({ ...item, id: ids.get(item.path) })) : [],
      alteKodierung: legacy.map(f => f.path),
      zotero: files.flatMap(f => (this.state.zotero?.[f._id] ? [{ id: f._id, path: f.path, name: this.state.zotero[f._id].name, stand: this.state.zotero[f._id].stand }] : [])),
    }
  }

  /** Quelltexte, die kein UTF-8 sind. Der Editor kann sie nicht öffnen. */
  async #legacy(files) {
    const found = []
    for (const f of files) {
      if (f.isDoc || !/\.(tex|ltx|sty|cls|bib|bst|txt)$/i.test(f.path) || f.stat.size > MAX_DOC_LENGTH) continue
      const bytes = await fs.readFile(path.join(this.dir, f.path))
      if (isLegacy(bytes)) found.push({ ...f, bytes })
    }
    return found
  }

  /** Stellt alle Quelltexte in alter Kodierung auf UTF-8 um. Die alte Fassung bleibt im Verlauf. */
  async convertLegacy() {
    await this.history.capture()
    const converted = await this.run(async () => {
      const { files } = await this.scan()
      const legacy = await this.#legacy(files)
      if (!legacy.length) return []
      const docs = files.filter(f => f.isDoc && /\.(tex|ltx|sty|cls)$/i.test(f.path))
      const contents = await Promise.all(docs.map(async f => ({ ...f, bytes: await fs.readFile(path.join(this.dir, f.path)) })))
      const code = declared([...legacy, ...contents].map(f => f.bytes))
      for (const { path: rel, bytes } of [...legacy, ...contents]) {
        const after = toUtf8(bytes, code)
        if (after.equals(bytes)) continue
        this.history.touch(rel)
        await writeAtomic(path.join(this.dir, rel), after)
      }
      await this.refreshDocs()
      await this.scan()
      return legacy.map(f => f.path)
    })
    await this.history.capture()
    return converted
  }

  /** TeXnicCenter merkt sich die Hauptdatei in einer .tcp-Datei im Projektordner. Der Dateibaum blendet sie aus. */
  async #texnicCenterMain(files) {
    for (const name of (await fs.readdir(this.dir)).filter(name => /\.tcp$/i.test(name))) {
      const text = await fs.readFile(path.join(this.dir, name), 'latin1').catch(() => '')
      const main = /^\s*MainPath\s*=\s*(.+?)\s*$/im.exec(text)?.[1].replaceAll('\\', '/')
      const file = main && files.find(f => f.isDoc && f.path === path.posix.normalize(main))
      if (file) return file
    }
  }

  /** Hauptdatei: gewählte Datei, sonst die aus TeXnicCenter, sonst die erste mit \documentclass, bevorzugt im Hauptordner. */
  async rootDoc(files) {
    const chosen = files.find(f => f._id === this.state.rootDocId && f.isDoc)
    if (chosen) return chosen
    const imported = await this.#texnicCenterMain(files)
    if (imported) return imported
    const depth = f => f.path.split('/').length
    const rank = f => (/^main\.tex$/i.test(f.path) ? 0 : depth(f))
    for (const file of files.filter(f => f.isDoc && ROOT_EXT.test(f.path)).sort((a, b) => rank(a) - rank(b))) {
      const content = await fs.readFile(path.join(this.dir, file.path), 'utf8')
      if (/^[^%\n]*\\documentclass/m.test(content)) return file
    }
  }

  /** Ohne eigene Wahl entscheidet der Inhalt: fontspec läuft nicht mit pdfLaTeX. */
  async compiler(files) {
    if (this.state.compiler) return this.state.compiler
    for (const file of files.filter(f => f.isDoc && /\.(tex|sty|cls)$/i.test(f.path))) {
      const content = await fs.readFile(path.join(this.dir, file.path), 'utf8')
      const wanted = content.match(/^%\s*!TeX\s+(?:TS-)?program\s*=\s*(pdflatex|lualatex|xelatex)\b/im)
      if (wanted) return wanted[1].toLowerCase()
      if (/^[^%\n]*(\{[^}\n]*\b(fontspec|luacode|unicode-math)\b[^}\n]*\}|\\directlua)/m.test(content)) return 'lualatex'
    }
    return 'pdflatex'
  }
}

export const identity = (kind, { ino, birthtimeMs }) => `${kind === 'folder'}:${ino}:${birthtimeMs}`

export const LOCAL_USER_ID = USER_ID
const duplicate = () => new UserError('Eine Datei oder ein Ordner mit diesem Namen gibt es schon.')

function changes(before, now) {
  const operations = []
  for (const [pathname, file] of now) if (before.get(pathname)?.hash !== file.hash) operations.push({ pathname, file })
  for (const pathname of before.keys()) if (!now.has(pathname)) operations.push({ pathname, newPathname: '' })
  return operations
}

async function writeNew(file, data) {
  await fs.writeFile(file, data, { flag: 'wx' }).catch(error => {
    throw error.code === 'EEXIST' ? duplicate() : error
  })
}
