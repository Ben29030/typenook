import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ME, PROGRAM, USER_ID, WINDOWS } from './config.mjs'
import { fileKey, retryBusy, UserError, writeAtomic } from './files.mjs'
import { suggestion } from './notes.mjs'
import { collide, diff, distance, editorHash, merge, text, undo } from './ot.mjs'

export const MAX_DOC_LENGTH = 2 * 1024 * 1024
const KEEP_OPS = 300
const MAX_LOG_LINES = 2000
// Abstand nach einer Änderung bei beendetem Dienst: ältere Fenster erkennen, dass ihnen etwas fehlt.
const EPOCH_GAP = 1000
// So lange muss eine Datei unverändert sein, bevor sie als fertig geschrieben gilt.
const SETTLE = 100
const PATIENCE = 1000
// Schreibt ein Programm eine Fassung zurück, die so alt ist, kannte es die Änderung des Nutzers noch nicht.
const STALE = 3000
const RECENT = 10 * 60_000
const SEARCH_TIME = 300

const sha = bytes => createHash('sha256').update(bytes).digest('base64')

/** Liefert null, wenn die Datei nicht als Text bearbeitet werden kann. */
export function decode(bytes) {
  if (bytes.length > 3 * MAX_DOC_LENGTH || !isUtf8(bytes) || bytes.includes(0)) return null
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const raw = bytes.toString('utf8', bom ? 3 : 0)
  const crlf = raw.split('\r\n').length - 1
  const lf = raw.split('\n').length - 1 - crlf
  const content = raw.replace(/\r\n?/g, '\n')
  if (content.length > MAX_DOC_LENGTH) return null
  return { text: content, format: { bom, eol: crlf > lf ? '\r\n' : '\n' } }
}

export function encode(content, { bom, eol }) {
  const raw = eol === '\n' ? content : content.replaceAll('\n', eol)
  return Buffer.from((bom ? '\ufeff' : '') + raw, 'utf8')
}

/**
 * Ein geöffnetes Dokument. `text` ist der Stand im Editor, `base` der letzte bekannte Stand der Datei.
 * Aufrufe müssen nacheinander laufen, dafür sorgt Project.run().
 */
export class Doc {
  /** `notes` sind die Kommentare und nachverfolgten Änderungen, `tracking()` sagt, ob gerade nachverfolgt wird. */
  constructor(id, locate, logFile, broadcast, { notes, tracking, onConflict = () => {}, onVersion = () => {} }) {
    this.id = id
    this.notes = notes
    this.tracking = tracking
    this.onVersion = onVersion // bekommt (Verfasser, Dateiinhalt, Zeit und Größe) für den Verlauf
    this.onConflict = onConflict // bekommt { mine, theirs, removed } als Dateiinhalte
    this.locate = locate // liefert den aktuellen Pfad, er ändert sich beim Umbenennen
    this.logFile = logFile
    this.broadcast = broadcast
    this.ops = [] // { v, op, meta }
    this.unlogged = [] // übernommen, aber noch nicht in der Datei
    this.replaced = [] // Fassungen der Datei, die der Dienst zuletzt ersetzt hat: { text, until }
  }

  async open() {
    const bytes = await fs.readFile(this.locate())
    const content = decode(bytes)
    if (!content) throw new UserError('Diese Datei ist kein UTF-8-Text und lässt sich hier nicht bearbeiten.')
    this.#onDisk(bytes, content, await fs.stat(this.locate()))
    this.text = content.text

    const log = await readLog(this.logFile)
    const last = log.at(-1)
    if (!last) this.version = 1
    else if (last.h === this.diskHash) {
      this.version = last.v + 1
      this.ops = consecutive(log).slice(-KEEP_OPS)
    } else this.version = last.v + 1 + EPOCH_GAP
    this.logLines = log.length
    const reached = await this.notes.open(this.text, log, this.tracking())
    if (this.notes.active ? reached !== this.version : this.tracking()) await this.saveNotes()
    return this
  }

  #onDisk(bytes, { text: content, format }, stat, own = false) {
    // Ein Programm kennt seine eigene Fassung. Nur was der Dienst seitdem gespeichert hat, kann ihm fehlen.
    if (own) this.replaced = [{ text: this.base, until: Date.now() }, ...this.replaced.filter(r => Date.now() - r.until < 2 * STALE)]
    else this.replaced = []
    this.base = content
    this.format = format
    this.diskHash = sha(bytes)
    this.stat = fileKey(stat)
  }

  /** Übernimmt Änderungen, die ein anderes Programm in die Datei geschrieben hat. */
  async refresh() {
    await this.#takeOver()
    if (this.text !== this.base || this.unlogged.length) await this.#save()
  }

  /** Stand der Datei, oder null, wenn es sie nicht gibt. */
  async #statFile() {
    return fs.stat(this.locate()).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
  }

  #readFile() {
    return retryBusy(() => fs.readFile(this.locate())).catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
  }

  /** Wartet kurz, falls ein Programm gerade noch schreibt. */
  async #readSettled(statFile = () => this.#statFile(), readFile = () => this.#readFile()) {
    for (const begin = Date.now(); ; await sleep(25)) {
      const before = await statFile()
      if (!before) return null
      const bytes = await readFile()
      const stat = bytes && (await statFile())
      if (!stat) return null
      const content = decode(bytes)
      const suspicious = !content || (!content.text && this.base)
      const age = Date.now() - stat.mtimeMs
      // Dateizeiten sind genauer als Date.now(), eine eben geschriebene Datei wirkt deshalb kurz neuer als jetzt.
      const writing = fileKey(before) !== fileKey(stat) || (age > -SETTLE && age < (suspicious ? PATIENCE : SETTLE))
      if (!writing || Date.now() - begin > PATIENCE + SETTLE) return { bytes, stat, content }
    }
  }

  async #takeOver() {
    const now = await this.#statFile()
    // Gelöscht: Der Stand im Editor bleibt, das nächste Speichern legt die Datei neu an.
    if (!now || fileKey(now) === this.stat) return
    const read = await this.#readSettled()
    if (!read) return
    const { bytes, stat, content: theirs } = read
    if (sha(bytes) === this.diskHash) {
      this.stat = fileKey(stat)
      return
    }
    if (!theirs) throw new UserError('Die Datei wurde von außen geändert und ist kein UTF-8-Text mehr. Typenook überschreibt sie nicht.')
    this.onVersion(PROGRAM, bytes, fileKey(stat))
    if (theirs.text === this.text) return this.#onDisk(bytes, theirs, stat)
    const result = await this.#combine(theirs.text, stat)
    this.#onDisk(bytes, theirs, stat)
    if (result.op.length) this.#commitOutside(result.op, result.text)
  }

  async #combine(theirs, stat, from = this.base) {
    // Eine alte Dateizeit, etwa bei einer zurückkopierten Datei, sagt nichts über den Ablauf.
    const ageOf = time => (stat.mtimeMs > time ? stat.mtimeMs : Date.now()) - time
    // Hat das Programm die Datei gelesen, bevor die letzten Eingaben darin standen? Dann ist seine Fassung einer
    // früheren ähnlicher als der jetzigen, und von dort aus wird zusammengeführt.
    let best = distance(from, theirs)
    for (const old of this.replaced) {
      const cost = ageOf(old.until) <= STALE ? distance(old.text, theirs) : Infinity
      if (cost < best) [from, best] = [old.text, cost]
    }
    const stale = from !== this.base && from !== theirs
    if (!stale && this.#removesRecentInput(theirs)) await this.#conflict(this.text, theirs, true)
    const base = stale ? from : this.base
    // Steht an der Stelle der letzten Eingabe etwas anderes, ist offen, ob das Programm sie kannte. Dann bleibt beides.
    if (collide(base, this.text, theirs, { insertions: stale })) await this.#conflict(this.text, theirs)
    return merge(base, this.text, theirs)
  }

  #conflict(mine, theirs, removed = false) {
    return this.onConflict({ mine: encode(mine, this.format), theirs: encode(theirs, this.format), removed })
  }

  /** Fehlt in der neuen Fassung, was der Nutzer in den letzten Minuten geschrieben hat? */
  #removesRecentInput(theirs) {
    const begin = Date.now()
    let state = this.text
    let best = distance(this.base, theirs)
    for (const entry of this.ops.toReversed()) {
      if (begin - entry.meta.ts > RECENT || Date.now() - begin > SEARCH_TIME) break
      state = undo(state, entry.op)
      if (this.unlogged.includes(entry)) continue // stand noch nie in der Datei
      const cost = distance(state, theirs)
      if (cost < best && entry.meta.source !== 'datei') return true
      best = Math.min(best, cost)
    }
    return false
  }

  /** Schreibt den Stand des Editors. Hat ein Programm die Datei inzwischen geändert, wird zuerst zusammengeführt. */
  async #save() {
    const untouched = () => {
      const stat = statSync(this.locate(), { throwIfNoEntry: false })
      return !stat || fileKey(stat) === this.stat
    }
    for (let attempt = 1; this.text !== this.base || !(await this.#statFile()); attempt++) {
      if (attempt > 5) throw Object.assign(new Error('Die Datei wird laufend von außen geändert'), { code: 'EBUSY', path: this.locate() })
      const file = this.locate()
      const bytes = encode(this.text, this.format)
      await fs.mkdir(path.dirname(file), { recursive: true })
      // Unter Windows würde die offene Datei das Ersetzen stören.
      const old = WINDOWS ? null : await fs.open(file).catch(() => null)
      try {
        const before = this.stat
        const stat = await writeAtomic(file, bytes, untouched)
        if (stat) {
          this.#onDisk(bytes, { text: this.text, format: this.format }, stat, true)
          this.onVersion(ME, bytes, fileKey(stat))
          if (old) await this.#lateChange(old, before)
        } else await this.#takeOver()
      } finally {
        await old?.close()
      }
    }
    // Erst jetzt passt die Prüfsumme im Änderungslog zum Inhalt der Datei.
    while (this.unlogged.length) {
      await this.#log(this.unlogged[0])
      this.unlogged.shift()
    }
  }

  /** Hat ein Programm noch in die eben ersetzte Datei geschrieben? Dann steht das nur dort. */
  async #lateChange(old, before) {
    if (fileKey(await old.stat()) === before) return
    const { content: theirs, stat } = await this.#readSettled(() => old.stat(), async () => {
      const { size } = await old.stat()
      const bytes = Buffer.alloc(size)
      const { bytesRead } = await old.read(bytes, 0, size, 0)
      return bytes.subarray(0, bytesRead)
    })
    const [previous] = this.replaced
    if (!theirs || theirs.text === previous.text || (!theirs.text && previous.text)) return
    const { op, text: next } = await this.#combine(theirs.text, stat, previous.text)
    if (op.length) this.#commitOutside(op, next)
  }

  #commitOutside(op, next) {
    this.#commit(op, next, { source: 'datei', ...(this.tracking() && suggestion()) })
  }

  #commit(op, next, meta) {
    const entry = { v: this.version, op, meta: { ...meta, ts: Date.now() } }
    this.text = next
    this.version++
    this.ops.push(entry)
    if (this.ops.length > KEEP_OPS) this.ops.shift()
    this.unlogged.push(entry)
    this.broadcast({ doc: this.id, ...entry })
    if (!this.notes.active) return
    this.notes.add(entry, next)
    // Kehrt Text zurück, sitzt der Kommentar wieder dort. Bei eigenen Eingaben gilt das nur für Rückgängig.
    if (!op.some(part => part.i && (part.u || meta.source === 'datei' || meta.source === 'verlauf'))) return
    for (const part of this.notes.lost(next)) this.#commit([part], next, { source: 'anmerkung' })
  }

  /** Schreibt Kommentare und nachverfolgte Änderungen. Nötig, wenn sich etwas ohne Texteingabe geändert hat. */
  async saveNotes() {
    if (this.text !== this.base || this.unlogged.length) await this.#save()
    if (this.tracking()) this.notes.begin()
    await this.notes.save(this.text, this.version, this.tracking())
  }

  async #log(entry) {
    await fs.mkdir(path.dirname(this.logFile), { recursive: true })
    const line = e => JSON.stringify({ ...e, h: this.diskHash }) + '\n'
    if (++this.logLines > MAX_LOG_LINES) {
      // Gekürzt fehlt dem Protokoll, was die Anmerkungen seit dem letzten Speichern nachholen müssten.
      await this.notes.save(this.text, this.version, this.tracking())
      await writeAtomic(this.logFile, this.ops.map(line).join(''))
      this.logLines = this.ops.length
    } else await fs.appendFile(this.logFile, line(entry))
  }

  /** Rückgabe erst, wenn die Änderung in der Datei steht. Danach bestätigt der Aufrufer sie dem Editor. */
  async apply(update, clientId) {
    await this.refresh()
    const { v, op, dupIfSource = [], hash } = update
    if (!Number.isInteger(v) || v < 0 || !Array.isArray(op)) throw new Error('Invalid update')
    if (v > this.version) throw new Error('Op at future version')
    const tc = /^[0-9a-f]{18}$/.test(update.meta?.tc) ? update.meta.tc : undefined
    if (!this.notes.active && (tc || op.some(part => part.c !== undefined))) {
      // Der Ausgangsstand muss gespeichert sein, bevor die erste Anmerkung im Protokoll steht.
      this.notes.begin()
      await this.notes.save(this.text, this.version, true)
    }
    const missed = this.since(v)
    const known = missed.find(e => dupIfSource.includes(e.meta.source))
    if (known) {
      await this.#save() // der erste Versuch kann am Schreiben gescheitert sein
      return { v: known.v, doc: this.id }
    }
    let own = op
    for (const entry of missed) own = text.transform(own, entry.op, 'left')
    // Das Umrechnen lässt die Kennzeichnung für Rückgängig und Ablehnen fallen.
    if (missed.length && op.every(part => part.u)) own = own.map(part => ({ ...part, u: true }))
    const next = text.apply(this.text, own)
    if (next.length > MAX_DOC_LENGTH) throw new Error('Update takes doc over max doc size')
    if (hash && !missed.length && hash !== editorHash(next)) throw new Error('Invalid hash')
    if (missed.some(e => e.meta.source === 'datei')) {
      const before = missed.toReversed().reduce((state, entry) => undo(state, entry.op), this.text)
      const mine = text.apply(before, op)
      if (collide(before, mine, this.text)) await this.#conflict(mine, this.text)
    }
    const at = this.version
    this.#commit(own, next, { source: clientId, user_id: USER_ID, tc })
    await this.#save()
    return { v: at, doc: this.id }
  }

  /** Setzt eine frühere Fassung ein. Der Editor bekommt sie als Änderung. */
  async replace({ text: next, format }) {
    await this.refresh()
    const op = diff(this.text, next)
    if (op.length) this.#commit(op, next, { source: 'verlauf' })
    this.format = format
    await this.#save()
  }

  since(version) {
    if (version > this.version) throw new Error('doc updated while offline')
    const missed = this.ops.filter(entry => entry.v >= version)
    if (missed.length !== this.version - version) throw new Error('doc ops range is not loaded')
    return missed
  }
}

export async function readLog(file) {
  const lines = (await fs.readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  return lines.flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return [] // die letzte Zeile kann nach einem Absturz unvollständig sein
    }
  })
}

function consecutive(log) {
  let start = log.length - 1
  while (start > 0 && log[start - 1].v === log[start].v - 1) start--
  return log.slice(start)
}
