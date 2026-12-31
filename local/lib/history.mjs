import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { ME, PROGRAM } from './config.mjs'
import { decode } from './doc.mjs'
import { exists, fileKey, newId, readJson, retryBusy, UserError, writeAtomic } from './files.mjs'
import { parts } from './ot.mjs'

const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
// Wie auf dem Server: Was derselbe Verfasser in dieser Zeit ändert, ist eine Version.
const TOGETHER = 5 * MINUTE
// Ruhe und längste Wartezeit, bis aus Änderungen eine Version wird.
const WAIT = { [ME]: [15 * SECOND, MINUTE], [PROGRAM]: [5 * SECOND, 30 * SECOND], ui: [SECOND, 5 * SECOND], locked: [30 * SECOND, MINUTE] }
const MAX_OLD_BYTES = 500 * 1024 * 1024
export const MAX_FILE = 500 * 1024 * 1024

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const gone = () => new UserError('Diesen Stand gibt es nicht mehr. Bitte den Verlauf neu öffnen.', 404)

/**
 * Verlauf eines Projekts. Eine Version ist { v, start, end, by, origin, files }, `files` enthält nur die Unterschiede zur
 * vorigen: Pfad → { h: Prüfsumme, s: Größe, m: Zeit und Größe auf dem Datenträger, t: ist Text, i: Kennung } oder null.
 * Nichts hier darf innerhalb von Project.run() abgewartet werden, weil capture() selbst darauf wartet.
 */
export class History {
  #versions // älteste zuerst
  #labels
  #latest = new Map() // Stand der neuesten Version
  #pending // { by, files } Fassungen, die der Dienst gelesen oder geschrieben hat und die noch keine Version sind
  #noted = new Map() // Pfad → Zeit und Größe der zuletzt gemeldeten Fassung
  #touched = new Set() // Pfade, die der Nutzer über die Oberfläche geändert hat
  #timers = {}
  #queue = Promise.resolve()
  #tidied = 0

  /** `scan` liest den Projektordner, `report` zeigt dem Nutzer einen Hinweis. */
  constructor({ dir, folder, scan, report, limit = MAX_OLD_BYTES }) {
    Object.assign(this, { dir, folder, scan, report, limit })
    this.logFile = path.join(dir, 'versionen.jsonl')
    this.labelFile = path.join(dir, 'namen.json')
    this.objects = path.join(dir, 'objekte')
  }

  #run(action) {
    const result = this.#queue.then(async () => {
      await this.#load()
      return action()
    })
    this.#queue = result.catch(() => {})
    return result
  }

  async #load() {
    if (this.#versions) return
    const lines = (await fs.readFile(this.logFile, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return ''
      throw error
    })).split('\n')
    const versions = []
    let damaged = lines.pop() !== '' // nach hartem Beenden kann die letzte Zeile halb sein
    for (const [n, line] of lines.entries()) {
      let entry
      try {
        entry = JSON.parse(line)
        if (!(entry.v > (versions.at(-1)?.v ?? 0)) || typeof entry.files !== 'object') throw new SyntaxError()
      } catch {
        // Spätere Zeilen bauen auf dieser auf. Alles bis hier gilt, der Rest bleibt zur Untersuchung liegen.
        damaged = true
        if (n < lines.length - 1) {
          await fs.copyFile(this.logFile, `${this.logFile}.defekt-${Date.now()}`)
          this.report('Der Versionsverlauf ist beschädigt. Ältere Versionen sind noch da, ein Teil der neueren fehlt.')
        }
        break
      }
      if (entry.replaces) versions.pop()
      delete entry.replaces
      versions.push(entry)
    }
    this.#labels = await readJson(this.labelFile, [])
    this.#latest = stateAt(versions, versions.length - 1)
    this.#versions = versions
    if (damaged) await this.#rewrite()
  }

  #rewrite() {
    return writeAtomic(this.logFile, this.#versions.map(v => JSON.stringify(v) + '\n').join(''))
  }

  // --- Festhalten --------------------------------------------------------------

  /** Meldet eine Fassung eines offenen Dokuments. Wechselt der Verfasser, wird vorher festgehalten, was offen ist. */
  note(by, rel, bytes, key, id) {
    if (this.#pending && this.#pending.by !== by) this.#background(() => this.flush())
    this.#pending ??= { by, files: new Map() }
    this.#pending.files.set(rel, { bytes, m: key, t: true, i: id })
    this.#noted.set(rel, key)
    this.#soon('flush', () => this.flush(), WAIT[by])
  }

  /** Der Nutzer hat über die Oberfläche etwas angelegt, verschoben oder gelöscht. */
  touch(...paths) {
    for (const rel of paths) this.#touched.add(rel)
    this.#soon('all', () => this.capture(), WAIT.ui)
  }

  /** Bekommt jeden gelesenen Stand des Ordners und plant eine Version, wenn er vom Verlauf abweicht. */
  look({ files, unsure }) {
    if (!this.#versions) return
    const { changed, removed } = this.#differences(files, unsure)
    if (changed.length || removed.length) this.#soon('all', () => this.capture(), WAIT[PROGRAM])
  }

  /** Macht aus den gemeldeten Fassungen eine Version. */
  flush() {
    const batch = this.#pending
    this.#pending = undefined
    this.#cancel('flush')
    if (!batch) return this.#queue
    return this.#run(async () => {
      try {
        const files = {}
        for (const [rel, { bytes, ...file }] of batch.files) files[rel] = { ...file, ...(await this.#store(bytes)) }
        await this.#commit(batch.by, files)
      } catch (error) {
        // Beim nächsten vollständigen Festhalten zählt dann der Stand auf dem Datenträger.
        for (const [rel, { m }] of batch.files) {
          if (this.#noted.get(rel) === m) this.#noted.delete(rel)
          if (batch.by === ME) this.#touched.add(rel)
        }
        this.#soon('all', () => this.capture(), WAIT[PROGRAM])
        throw error
      }
    })
  }

  /** Hält den ganzen Projektordner fest. `origin` beschreibt eine Wiederherstellung. */
  async capture({ origin } = {}) {
    this.#cancel('all')
    if (origin && this.#pending?.by === ME) {
      // Die eingesetzten Fassungen gehören zur Wiederherstellung und werden unten vom Datenträger gelesen.
      for (const rel of this.#pending.files.keys()) this.#noted.delete(rel)
      this.#pending = undefined
      this.#cancel('flush')
    }
    await this.flush()
    return this.#run(async () => {
      const { files, unsure } = await this.scan()
      this.#cancel('all') // das Einlesen selbst hat gerade look() ausgelöst
      const touched = this.#touched
      this.#touched = new Set()
      try {
        const { changed, removed, open } = this.#differences(files, unsure)
        const first = !this.#versions.length
        const mine = rel => first || !!origin || [...touched].some(t => rel === t || rel.startsWith(t + '/'))
        const groups = { [PROGRAM]: {}, [ME]: {} }
        let again = false
        for (const { path: rel, _id, isDoc } of changed) {
          const file = path.join(this.folder(), rel)
          const before = await statKey(file)
          const bytes = before && (await retryBusy(() => fs.readFile(file)))
          // Gerade in Arbeit, oder der Editor hat inzwischen gespeichert und meldet diese Fassung selbst.
          if (!before || before !== (await statKey(file))) again = true
          else if (this.#noted.get(rel) !== before) groups[mine(rel) ? ME : PROGRAM][rel] = { m: before, t: isDoc, i: _id, ...(await this.#store(bytes)) }
        }
        for (const rel of removed) groups[mine(rel) ? ME : PROGRAM][rel] = null
        await this.#commit(PROGRAM, groups[PROGRAM])
        await this.#commit(ME, groups[ME], origin)
        if (again || open) this.#soon('all', () => this.capture(), again ? WAIT[PROGRAM] : WAIT.locked)
      } catch (error) {
        for (const rel of touched) this.#touched.add(rel)
        throw error
      }
      if (Date.now() - this.#tidied > HOUR) await this.#tidy().catch(error => console.error(`Verlauf aufräumen: ${error.message}`))
      return this.#versions.at(-1)?.v ?? 0
    })
  }

  /** Vergleicht mit der neuesten Version, nur nach Zeit und Größe. `open`: Etwas ist gerade nicht lesbar. */
  #differences(files, unsure = []) {
    const skip = new Set(unsure)
    const seen = new Set()
    const changed = []
    for (const file of files) {
      seen.add(file.path)
      const key = fileKey(file.stat)
      if (skip.has(file.path) || this.#noted.get(file.path) === key || file.stat.size > MAX_FILE) continue
      const known = this.#latest.get(file.path)
      if (known?.m !== key || known.i !== file._id || known.t !== file.isDoc) changed.push(file)
    }
    const removed = [...this.#latest.keys()].filter(rel => !seen.has(rel) && !skip.has(rel) && !this.#pending?.files.has(rel))
    return { changed, removed, open: skip.size > 0 }
  }

  async #store(bytes) {
    const h = sha256(bytes)
    const file = this.#object(h)
    if (!(await exists(file))) {
      await fs.mkdir(path.dirname(file), { recursive: true })
      await writeAtomic(file, await gzip(bytes))
    }
    return { h, s: bytes.length }
  }

  #object(h) {
    return path.join(this.objects, h.slice(0, 2), h.slice(2))
  }

  async #commit(by, files, origin) {
    const now = Date.now()
    const last = this.#versions.at(-1)
    for (const [rel, file] of Object.entries(files)) {
      if (file && this.#noted.get(rel) === file.m) this.#noted.delete(rel)
      const known = this.#latest.get(rel)
      if (!same(known, file)) continue
      if (known) known.m = file.m // Nur die Dateizeit ist neu.
      delete files[rel]
    }
    if (!Object.keys(files).length && !origin) return
    const version = { v: (last?.v ?? 0) + 1, start: now, end: now, by: [by], origin, files }
    const extend =
      !origin && this.#versions.length > 1 && !last.origin && last.v !== this.sealed && last.by.length === 1 && last.by[0] === by && now - last.start < TOGETHER && !this.#labelled(last.v)
    if (extend) {
      version.start = last.start
      version.files = { ...last.files, ...files }
      const before = stateAt(this.#versions, this.#versions.length - 2)
      for (const [rel, file] of Object.entries(version.files)) if (same(before.get(rel), file)) delete version.files[rel]
    }
    await fs.mkdir(this.dir, { recursive: true })
    const log = await retryBusy(() => fs.open(this.logFile, 'a'))
    try {
      const { size } = await log.stat()
      try {
        await log.appendFile(JSON.stringify({ ...version, ...(extend && { replaces: last.v }) }) + '\n')
        await log.sync()
      } catch (error) {
        await log.truncate(size) // sonst hinge die nächste Zeile an einer halben
        throw error
      }
    } finally {
      await log.close()
    }
    if (extend) this.#versions.pop()
    this.#versions.push(version)
    for (const [rel, file] of Object.entries(files)) {
      if (file) this.#latest.set(rel, file)
      else this.#latest.delete(rel)
    }
  }

  // --- Zeitplan ------------------------------------------------------------------

  #soon(name, action, [quiet, most]) {
    const timer = (this.#timers[name] ??= { since: Date.now() })
    clearTimeout(timer.id)
    timer.id = setTimeout(() => this.#background(action), Math.min(quiet, Math.max(0, timer.since + most - Date.now()))).unref()
  }

  #cancel(name) {
    clearTimeout(this.#timers[name]?.id)
    delete this.#timers[name]
  }

  /** Ein Fehler im Verlauf stört das Schreiben nicht, bleibt aber nicht unbemerkt. */
  async #background(action) {
    try {
      await action()
      this.failed = false
    } catch (error) {
      if (!(await exists(this.folder()))) return // Projekt inzwischen gelöscht oder umbenannt
      console.error(`Verlauf: ${error.code ?? ''} ${error.message}`)
      this.#soon('all', () => this.capture(), WAIT[PROGRAM])
      if (this.failed) return
      this.failed = true
      const reason = { ENOSPC: 'Der Datenträger ist voll.', EACCES: 'Der Zugriff ist verweigert.', EPERM: 'Der Zugriff ist verweigert.', EBUSY: 'Eine Datei ist gesperrt.' }[error.code]
      this.report(`Der Versionsverlauf lässt sich gerade nicht schreiben. ${reason ?? 'Einzelheiten stehen im Startfenster.'} Dein Text wird trotzdem gespeichert.`)
    }
  }

  /** Wie capture(), aber ohne Fehler für den Aufrufer. */
  captureQuietly() {
    return this.#background(() => this.capture())
  }

  /** Letzte Gelegenheit vor dem Beenden. */
  async close() {
    this.#cancel('all')
    await this.flush().catch(() => {})
    this.#cancel('all')
    this.#cancel('flush')
  }

  // --- Aufräumen -----------------------------------------------------------------

  #labelled(v) {
    return this.#labels.some(label => label.version === v)
  }

  tidy(now) {
    return this.#run(() => this.#tidy(now))
  }

  async #tidy(now = Date.now()) {
    this.#tidied = Date.now()
    const drop = new Set()
    let bucket
    for (const [n, version] of [...this.#versions.entries()].reverse()) {
      const next = this.#versions[n + 1]
      const age = now - version.end
      if (!next || age < DAY) continue
      const time = new Date(version.end)
      const slot = `${time.toDateString()} ${age < 30 * DAY ? time.getHours() : ''}`
      const beforeOther = age < 30 * DAY && (next.origin || (next.by.includes(PROGRAM) && !version.by.includes(PROGRAM)))
      if (slot === bucket && !beforeOther && !this.#labelled(version.v)) drop.add(version.v)
      bucket = slot
    }
    if (drop.size) await this.#drop(drop)
    await this.#sweep()
  }

  async #drop(drop) {
    const before = this.#versions
    this.#versions = without(before, drop)
    try {
      await this.#rewrite()
    } catch (error) {
      this.#versions = before
      throw error
    }
  }

  /** Hält die Platzgrenze ein und löscht Inhalte, die keine Version mehr braucht. */
  async #sweep() {
    const sizes = new Map() // Datei unter objekte/ → Größe
    for (const prefix of await fs.readdir(this.objects).catch(() => [])) {
      for (const name of await fs.readdir(path.join(this.objects, prefix)).catch(() => [])) {
        const stat = await fs.stat(path.join(this.objects, prefix, name)).catch(() => null)
        if (stat) sizes.set(prefix + name, { size: stat.size, file: path.join(this.objects, prefix, name) })
      }
    }
    const needed = versions => new Set(versions.flatMap(v => Object.values(v.files)).filter(Boolean).map(f => f.h))
    const current = new Set([...this.#latest.values()].map(f => f.h))
    const old = versions => [...needed(versions)].reduce((sum, h) => sum + (current.has(h) ? 0 : (sizes.get(h)?.size ?? 0)), 0)
    const drop = new Set()
    for (let rest = this.#versions; old(rest) > this.limit; rest = without(this.#versions, drop)) {
      const candidates = rest.slice(0, -1).filter(v => !this.#labelled(v.v))
      if (!candidates.length) break
      for (const { v } of candidates.slice(0, Math.ceil(candidates.length / 10))) drop.add(v)
    }
    if (drop.size) await this.#drop(drop)
    const keep = needed(this.#versions)
    for (const [h, { file }] of sizes) if (!keep.has(h)) await fs.rm(file, { force: true }).catch(() => {})
  }

  // --- Lesen -----------------------------------------------------------------------

  /** Stelle der Version, sonst der nächsten jüngeren: Beim Zusammenfassen bleibt der jüngere Stand. */
  #index(v) {
    const n = this.#versions.findIndex(version => version.v >= v)
    if (v < 0 || n < 0) throw gone()
    return n
  }

  /** Ausgangsstand eines Vergleichs. 0 steht für das leere Projekt vor der ersten Version. */
  #indexBefore(v) {
    return this.#versions.findLastIndex(version => version.v <= v)
  }

  updates(before, count) {
    return this.#run(() => {
      const updates = []
      let n = before === undefined ? this.#versions.length - 1 : this.#indexBefore(before)
      for (; n >= 0 && updates.length < count; n--) {
        const { v, start, end, by, origin } = this.#versions[n]
        const from = this.#versions[n - 1]?.v ?? 0
        const files = compare(stateAt(this.#versions, n - 1), stateAt(this.#versions, n)).filter(f => f.operation)
        if (!files.length && !origin) continue // alles wieder rückgängig gemacht
        updates.push({
          fromV: from,
          toV: v,
          meta: { by, start_ts: start, end_ts: end, origin },
          labels: this.#labels.filter(l => l.version === v),
          pathnames: files.filter(f => f.operation === 'edited').map(f => f.pathname),
          project_ops: files.filter(f => f.operation !== 'edited').map(({ operation, pathname, newPathname }) => ({
            [{ added: 'add', removed: 'remove', renamed: 'rename' }[operation]]: { pathname, newPathname },
            atV: from,
          })),
        })
      }
      return { updates, nextBeforeTimestamp: n >= 0 ? this.#versions[n].v : undefined }
    })
  }

  treeDiff(from, to) {
    return this.#run(() => {
      const [a, b] = [this.#indexBefore(from), this.#index(to)]
      return compare(stateAt(this.#versions, a), stateAt(this.#versions, b)).map(file => {
        if (file.operation !== 'removed') return file
        const at = this.#versions.findLastIndex((version, n) => n <= b && version.files[file.pathname] === null)
        return { ...file, deletedAtV: this.#versions[at - 1].v }
      })
    })
  }

  /** Unterschied einer Datei als Liste aus { u }, { i } und { d }, wie ihn die Verlaufsansicht erwartet. */
  docDiff(from, to, rel) {
    return this.#run(async () => {
      const [a, b] = [this.#indexBefore(from), this.#index(to)]
      const [before, after] = [stateAt(this.#versions, a), stateAt(this.#versions, b)]
      const now = after.get(rel)
      const old = before.get(rel) ?? (now && [...before].find(([p, f]) => f.i === now.i && !after.has(p))?.[1])
      if (!now && !old) throw gone()
      const texts = []
      for (const file of [old, now]) {
        const content = file ? file.t && decode(await this.#read(file)) : { text: '' }
        if (!content) return { binary: true }
        texts.push(content.text)
      }
      const involved = this.#versions.slice(a + 1, b + 1).filter(version => Object.hasOwn(version.files, rel))
      const meta = { by: [...new Set(involved.flatMap(v => v.by))], start_ts: involved[0]?.start, end_ts: involved.at(-1)?.end }
      return parts(...texts).map(([type, text]) => (type === 0 ? { u: text } : { [type === 1 ? 'i' : 'd']: text, meta }))
    })
  }

  async #read({ h }) {
    const bytes = await retryBusy(() => fs.readFile(this.#object(h))).then(gunzip).catch(error => {
      if (error.code !== 'ENOENT' && !/^Z_/.test(error.code)) throw error
    })
    if (!bytes || sha256(bytes) !== h) throw new UserError('Dieser Stand ist beschädigt und lässt sich nicht lesen. Das Projekt ist unverändert.')
    return bytes
  }

  /** Ab hier beginnt eine neue Version. So bleibt der Stand vor einer Wiederherstellung erhalten. */
  seal() {
    return this.#run(() => {
      this.sealed = this.#versions.at(-1)?.v
    })
  }

  /** Zeitpunkt und alle Dateien einer Version. `read` liefert den geprüften Inhalt. */
  at(v) {
    return this.#run(() => {
      const n = this.#versions.findIndex(version => version.v === v)
      if (n < 0) throw gone()
      return { time: this.#versions[n].end, files: stateAt(this.#versions, n), latest: new Map(this.#latest), read: file => this.#read(file) }
    })
  }

  // --- Für das Backup ---------------------------------------------------------------------

  /** Protokoll, benannte Stände und die Prüfsummen aller Inhalte, die dazugehören. */
  exported() {
    return this.#run(() => ({
      verlauf: Buffer.from(this.#versions.map(v => JSON.stringify(v) + '\n').join('')),
      namen: Buffer.from(JSON.stringify(this.#labels, null, 2)),
      refs: [...new Set(this.#versions.flatMap(v => Object.values(v.files)).filter(Boolean).map(f => f.h))],
    }))
  }

  /** Gepackter Inhalt, oder null, wenn er fehlt. */
  packed(h) {
    return fs.readFile(this.#object(h)).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
  }

  // --- Benannte Stände ---------------------------------------------------------------

  labels() {
    return this.#run(() => this.#labels)
  }

  addLabel(comment, v) {
    return this.#run(async () => {
      const label = { id: newId(), comment: String(comment).slice(0, 200), version: this.#versions[this.#index(v)].v, created_at: new Date().toISOString() }
      await this.#saveLabels([...this.#labels, label])
      return label
    })
  }

  removeLabel(id) {
    return this.#run(() => this.#saveLabels(this.#labels.filter(label => label.id !== id)))
  }

  async #saveLabels(labels) {
    await writeAtomic(this.labelFile, JSON.stringify(labels, null, 2))
    this.#labels = labels
  }
}

const statKey = file => fs.stat(file).then(fileKey, () => null)

/** Nimmt Versionen heraus. Ihre Unterschiede gehen in der jeweils folgenden auf. */
function without(versions, drop) {
  const result = []
  let open
  for (const version of versions) {
    const merged = open
      ? { ...version, start: open.start, by: [...new Set([...open.by, ...version.by])], files: { ...open.files, ...version.files } }
      : version
    open = drop.has(version.v) ? merged : undefined
    if (!open) result.push(merged)
  }
  return result
}

const same = (a, b) => (a ? a.h === b?.h && a.i === b.i && a.t === b.t : !b)

/** Alle Dateien nach der Version an Stelle `n`: Pfad → Datei. */
function stateAt(versions, n) {
  const state = new Map()
  for (const { files } of versions.slice(0, n + 1)) {
    for (const [rel, file] of Object.entries(files)) {
      if (file) state.set(rel, file)
      else state.delete(rel)
    }
  }
  return state
}

/** Unterschiede zweier Stände je Datei. Unveränderte Dateien haben keine `operation`. */
function compare(before, after) {
  const left = new Map([...before].filter(([rel]) => !after.has(rel)).map(([rel, file]) => [file.i, rel]))
  const result = []
  for (const [rel, file] of after) {
    const old = before.get(rel)
    const from = left.get(file.i)
    if (old) result.push({ pathname: rel, editable: file.t, operation: old.h === file.h ? undefined : 'edited' })
    else if (from) {
      left.delete(file.i)
      result.push({ pathname: from, newPathname: rel, editable: file.t, operation: 'renamed' })
    } else result.push({ pathname: rel, editable: file.t, operation: 'added' })
  }
  for (const rel of left.values()) result.push({ pathname: rel, editable: before.get(rel).t, operation: 'removed' })
  return result.sort((a, b) => (a.newPathname ?? a.pathname).localeCompare(b.newPathname ?? b.pathname, 'de'))
}

/** Baut aus einem Backup den Verlauf wieder auf. Inhalte, die dem Projekt gleichen, liegen dort nur als Datei. */
export async function rebuild(dir, { log, labels, files }) {
  const needed = new Set([...(log ?? '').matchAll(/"h":"([0-9a-f]{64})"/g)].map(m => m[1]))
  for await (const file of files) {
    const bytes = await fs.readFile(file)
    const h = sha256(bytes)
    if (!needed.delete(h)) continue
    const target = path.join(dir, 'objekte', h.slice(0, 2), h.slice(2))
    if (await exists(target)) continue
    await fs.mkdir(path.dirname(target), { recursive: true })
    await writeAtomic(target, await gzip(bytes))
  }
  await writeAtomic(path.join(dir, 'versionen.jsonl'), log ?? '')
  await writeAtomic(path.join(dir, 'namen.json'), labels ?? '[]')
}
