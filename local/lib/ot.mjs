import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
// Derselbe Texttyp wie auf dem Server und im Browser.
export const text = require('../../services/document-updater/app/js/sharejs/types/text.js')
const DiffMatchPatch = require('../vendor/diff-match-patch/index.js')

const dmp = new DiffMatchPatch()
dmp.Diff_Timeout = 0.2

/** Unterschied als Liste aus [Art, Text]. Art ist 0 für gleich, 1 für eingefügt, -1 für gelöscht. */
export function parts(before, after) {
  const result = dmp.diff_main(before, after)
  dmp.diff_cleanupSemantic(result)
  return result
}

/** Unterschied als ShareJS-Operation, wie DiffCodec.js im document-updater. */
export function diff(before, after) {
  const op = []
  let p = 0
  for (const [type, content] of parts(before, after)) {
    if (type === -1) op.push({ d: content, p })
    else {
      if (type === 1) op.push({ i: content, p })
      p += content.length
    }
  }
  return op
}

/** Führt zwei Änderungen am selben Ausgangstext zusammen. Einfügungen beider Seiten bleiben erhalten. */
export function merge(base, mine, theirs) {
  const op = text.transform(diff(base, theirs), diff(base, mine), 'right')
  return { op, text: text.apply(mine, op) }
}

/** Nimmt eine Operation zurück. Kommentare (c) ändern den Text nicht. */
export const undo = (after, op) => text.apply(after, text.invert(op.filter(part => part.c === undefined)))

/** Wie viele Zeichen sich unterscheiden. */
export const distance = (a, b) => diff(a, b).reduce((sum, part) => sum + (part.i ?? part.d).length, 0)

/** Geänderte Bereiche, gemessen im Ausgangstext. */
function changedRanges(base, after) {
  const ranges = []
  let shift = 0
  for (const { i, d, p } of diff(base, after)) {
    const start = p - shift
    const end = start + (d?.length ?? 0)
    shift += (i?.length ?? 0) - (d?.length ?? 0)
    const last = ranges.at(-1)
    if (last && last.end >= start) last.end = Math.max(last.end, end)
    else ranges.push({ start, end })
  }
  return ranges
}

/**
 * Betreffen zwei Änderungen dieselbe Stelle? Zwei reine Einfügungen am selben Punkt stehen danach unversehrt
 * hintereinander, sie zählen nur mit `insertions`.
 */
export function collide(base, mine, theirs, { insertions = false } = {}) {
  const other = changedRanges(base, theirs)
  return changedRanges(base, mine).some(a =>
    other.some(b => a.start <= b.end && b.start <= a.end && (insertions || a.end > a.start || b.end > b.start)))
}

/** Prüfsumme, die der Editor mitschickt, siehe ShareJsUpdateManager._computeHash. */
export const editorHash = content =>
  createHash('sha1').update(`blob ${content.length}\x00`).update(content, 'utf8').digest('hex')
