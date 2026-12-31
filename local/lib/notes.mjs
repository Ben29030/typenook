import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { PROGRAM_ID, USER_ID } from './config.mjs'
import { newId, readJson, UserError, writeAtomic } from './files.mjs'
import { diff, text } from './ot.mjs'

// Dieselbe Verwaltung der Bereiche wie auf dem Server und im Browser. Deshalb kommen beide Seiten zum selben Ergebnis.
const RangesTracker = createRequire(import.meta.url)('../../libraries/ranges-tracker/index.cjs')
// Kürzere Stellen wie „der“ stehen zu oft im Text, um eine verlorene Position daran wiederzufinden.
const MIN_QUOTE = 4

/** Kennzeichnung für eine Änderung durch ein anderes Programm, die als Vorschlag erscheinen soll. */
export const suggestion = () => ({ tc: RangesTracker.generateIdSeed(), user_id: PROGRAM_ID })

/**
 * Positionen der Kommentare und nachverfolgten Änderungen einer Textdatei. Gespeichert ist auch der Text, auf den sie
 * sich beziehen, und seine Version. Was danach kam, steht im Änderungsprotokoll des Dokuments und wird beim Öffnen
 * nachgeholt, deshalb schreibt eine gewöhnliche Eingabe hier nichts.
 */
export class Notes {
  #tracker
  #quotes = {} // Kommentar → [ursprünglich markierter Text, Text vor dem Verschwinden]

  constructor(file) {
    this.file = file
  }

  get active() {
    return !!this.#tracker
  }

  get changes() {
    return this.#tracker?.changes ?? []
  }

  get comments() {
    return this.#tracker?.comments ?? []
  }

  quote(id) {
    return this.#quotes[id]?.[0]
  }

  /** Lädt den gespeicherten Stand und holt nach, was im Protokoll steht. Liefert Text und Version danach. */
  async replay(log) {
    const saved = await readJson(this.file)
    if (!saved) return undefined
    this.#tracker = new RangesTracker(saved.changes, saved.comments)
    this.#quotes = saved.quotes ?? {}
    let { text: state, v } = saved
    for (const entry of log) {
      if (entry.v !== v) continue
      try {
        const next = text.apply(state, entry.op)
        this.#apply(entry, next)
        state = next
        v++
      } catch {
        break // Der Rest ergibt sich aus dem Unterschied zur Datei.
      }
    }
    return { state, v }
  }

  /** Führt den gespeicherten Stand bis `now` nach. Liefert die Version, der er danach entspricht. */
  async open(now, log, tracking) {
    const replayed = await this.replay(log)
    if (!replayed) return undefined
    let { state, v } = replayed
    if (state !== now) {
      const op = diff(state, now)
      this.add({ op, meta: { ts: Date.now(), ...(tracking && suggestion()) } }, now)
      for (const part of this.lost(now)) this.add({ op: [part], meta: { ts: Date.now() } }, now)
      v = undefined
    }
    this.#repair(now)
    return v
  }

  begin() {
    this.#tracker ??= new RangesTracker()
  }

  /** Übernimmt eine Änderung, die der Text `now` schon enthält. */
  add(entry, now) {
    try {
      this.#apply(entry, now)
    } catch (error) {
      console.error(`Kommentare: ${error.message}`)
      this.#repair(now)
    }
  }

  #apply({ op, meta }, now) {
    const tracker = this.#tracker
    const before = new Map(tracker.comments.map(c => [c.id, c.op.c]))
    tracker.track_changes = !!meta.tc
    if (meta.tc) tracker.setIdSeed(meta.tc)
    for (const part of op) tracker.applyOp(part, { user_id: meta.user_id ?? null, ts: new Date(meta.ts).toISOString() })
    for (const { id, op: { c } } of tracker.comments) {
      const old = before.get(id)
      if (old === undefined || !this.#quotes[id]) this.#quotes[id] = [c || old || '']
      // Der Rest beim Löschen Zeichen für Zeichen ist kein brauchbarer Anhaltspunkt.
      else if (!c && old && old.length * 2 >= this.#quotes[id][0].length) this.#quotes[id] = [this.#quotes[id][0], old]
    }
    tracker.resetDirtyState()
    tracker.validate(now)
  }

  /** Was nicht mehr zum Text passt, verliert die Stelle, aber nie den Kommentar. */
  #repair(now) {
    for (const { op } of this.comments) {
      if (now.slice(op.p, op.p + op.c.length) === op.c) continue
      op.p = Math.min(op.p, now.length)
      op.c = ''
    }
    if (this.#tracker) {
      this.#tracker.changes = this.changes.filter(({ op }) => (op.i === undefined ? op.p <= now.length : now.slice(op.p, op.p + op.i.length) === op.i))
    }
    for (const part of this.lost(now)) this.#tracker.moveCommentId(part.t, part.p, part.c)
  }

  /** Kommentare ohne Textstelle, deren Text wieder genau einmal da ist, als Operationen zum Zurücksetzen. */
  lost(now) {
    return this.comments.flatMap(({ id, op }) => {
      if (op.c) return []
      for (const c of (this.#quotes[id] ?? []).toSorted((a, b) => b.length - a.length)) {
        const p = c.length >= MIN_QUOTE ? now.indexOf(c) : -1
        if (p >= 0 && now.indexOf(c, p + 1) < 0) return [{ c, p, t: op.t }]
      }
      return []
    })
  }

  accept(ids) {
    this.#tracker?.removeChangeIds(ids)
  }

  removeComment(id) {
    this.#tracker?.removeCommentId(id)
    delete this.#quotes[id]
  }

  /** `keep` behält auch einen Stand ohne Anmerkungen, damit spätere Änderungen von außen als Vorschlag erscheinen. */
  async save(now, v, keep) {
    if (!this.#tracker) return
    if (!keep && !this.changes.length && !this.comments.length) {
      await fs.rm(this.file, { force: true })
      this.#tracker = undefined
      this.#quotes = {}
      return
    }
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    await writeAtomic(this.file, JSON.stringify(this.stored(now, v)))
  }

  /** Alles, was nötig ist, um die Stellen später wiederzufinden. */
  stored(now, v) {
    return { v, text: now, changes: this.changes, comments: this.comments, quotes: this.#quotes }
  }

  /** Form für den Editor. Er erwartet Text als UTF-8-Bytes in Zeichenform. */
  ranges(encode = value => value) {
    const convert = ({ op, ...rest }) => ({ ...rest, op: Object.fromEntries(Object.entries(op).map(([key, value]) => [key, 'icd'.includes(key) ? encode(value) : value])) })
    return { ...(this.changes.length && { changes: this.changes.map(convert) }), ...(this.comments.length && { comments: this.comments.map(convert) }) }
  }
}

/** Die Texte aller Kommentare eines Projekts. Jede Änderung steht auf dem Datenträger, bevor sie bestätigt wird. */
export class Threads {
  #data

  constructor(file) {
    this.file = file
  }

  async all() {
    return (this.#data ??= await readJson(this.file, {}))
  }

  async #change(id, action, { create = false } = {}) {
    const next = structuredClone(await this.all())
    if (create) next[id] ??= { messages: [] }
    if (!next[id]) throw new UserError('Diesen Kommentar gibt es nicht mehr.', 404)
    const result = action(next[id], next)
    await fs.mkdir(path.dirname(this.file), { recursive: true })
    await writeAtomic(this.file, JSON.stringify(next, null, 2))
    this.#data = next
    return result
  }

  add(id, content) {
    const message = { id: newId(), content: checked(content), timestamp: Date.now(), user_id: USER_ID }
    return this.#change(id, thread => (thread.messages.push(message), message), { create: true })
  }

  edit(id, messageId, content) {
    const value = checked(content)
    return this.#change(id, thread => {
      const message = thread.messages.find(m => m.id === messageId)
      if (!message) throw new UserError('Diesen Kommentar gibt es nicht mehr.', 404)
      Object.assign(message, { content: value, edited_at: Date.now() })
    })
  }

  removeMessage(id, messageId) {
    return this.#change(id, thread => {
      thread.messages = thread.messages.filter(m => m.id !== messageId)
    })
  }

  resolve(id) {
    return this.#change(id, thread => Object.assign(thread, { resolved: true, resolved_at: new Date().toISOString(), resolved_by_user_id: USER_ID }))
  }

  reopen(id) {
    return this.#change(id, thread => {
      for (const key of ['resolved', 'resolved_at', 'resolved_by_user_id']) delete thread[key]
    })
  }

  remove(id) {
    return this.#change(id, (_, all) => {
      delete all[id]
    })
  }
}

function checked(content) {
  if (typeof content !== 'string' || !content.trim()) throw new UserError('Der Kommentar ist leer.')
  if (content.length > 10_000) throw new UserError('Der Kommentar ist zu lang, höchstens 10.000 Zeichen.')
  return content
}
