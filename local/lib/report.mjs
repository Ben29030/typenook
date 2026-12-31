import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const MAX_ENTRIES = 30

/** Offene Kommentare und nachverfolgte Änderungen eines Projekts für ein KI-Werkzeug. Läuft innerhalb von Project.run(). */
export async function notesReport(project) {
  const threads = await project.threads.all()
  const open = new Map(Object.entries(threads).filter(([, { resolved, messages }]) => !resolved && messages.length))
  const texts = ({ messages }) => messages.map(({ content, timestamp }) => ({ zeit: new Date(timestamp).toISOString(), text: content }))
  const report = { projekt: project.name, kommentare: [], aenderungen: [] }
  for (const doc of await project.annotatedDocs()) {
    const datei = project.pathOf(doc.id)
    const zeile = p => doc.text.slice(0, p).split('\n').length
    for (const { id, op } of doc.notes.comments.toSorted((a, b) => a.op.p - b.op.p)) {
      if (!open.has(id)) continue
      report.kommentare.push({ datei, zeile: zeile(op.p), stelle: op.c || doc.notes.quote(id), fehlt: !op.c, nachrichten: texts(open.get(id)) })
      open.delete(id)
    }
    if (doc.notes.changes.length) report.aenderungen.push({ datei, anzahl: doc.notes.changes.length })
  }
  report.kommentare.sort((a, b) => a.datei.localeCompare(b.datei, 'de') || a.zeile - b.zeile)
  for (const thread of open.values()) report.kommentare.push({ nachrichten: texts(thread) })
  return report
}

/** Übersetzt ein Projekt für ein KI-Werkzeug und fasst das Protokoll zusammen. */
export async function compileReport(compiler, project, signal) {
  let result
  do {
    result = await compiler.compile(project, { signal })
    // Der Nutzer kompiliert gerade in der Oberfläche. Danach ist dieses Werkzeug an der Reihe.
  } while (result.status === 'compile-in-progress' && !signal.aborted && (await sleep(300, true)))

  const { build } = result.outputFiles.find(f => f.path === 'output.log') ?? {}
  const file = name => compiler.outputFile(project, build, name)
  const has = name => result.outputFiles.some(f => f.path === name)
  const report = { projekt: project.name, status: result.status, hauptdatei: result.hauptdatei, fehler: [], warnungen: [] }
  if (!build) return report

  // Dieselben Parser wie in der Oberfläche, damit beide dieselben Meldungen zeigen.
  const parsers = '../../services/web/frontend/js/ide/log-parser/'
  const { default: LatexParser } = await import(`${parsers}latex-log-parser.ts`)
  const { default: BibLogParser } = await import(`${parsers}bib-log-parser.ts`)
  const parsed = [new LatexParser(await fs.readFile(file('output.log'), 'utf8'), { ignoreDuplicates: true }).parse()]
  for (const { path: name } of result.outputFiles.filter(f => f.path.endsWith('.blg'))) {
    parsed.push(new BibLogParser(await fs.readFile(file(name), 'utf8'), {}).parse())
  }
  const base = compiler.dirOf(project)
  const main = path.posix.dirname(result.hauptdatei)
  const where = raw => {
    if (!raw) return undefined
    const name = raw.replaceAll('"', '') // TeX setzt Namen mit Leerzeichen in Anführungszeichen
    const absolute = path.isAbsolute(name) ? name : path.join(base, main, name)
    const relative = path.relative(base, absolute)
    return relative.startsWith('..') || path.isAbsolute(relative) ? name : relative.split(path.sep).join('/')
  }
  const entry = ({ file, line, message, content }) => ({
    datei: where(file),
    zeile: Number(line) || undefined,
    text: message.trim(),
    stelle: content?.match(/^l\.\d+ ?(.*)$/m)?.[1].trim() || undefined,
  })
  for (const { errors, warnings } of parsed) {
    report.fehler.push(...errors.map(entry))
    report.warnungen.push(...warnings.map(entry))
  }
  report.weitere = Math.max(0, report.fehler.length - MAX_ENTRIES) + Math.max(0, report.warnungen.length - MAX_ENTRIES)
  report.fehler.length = Math.min(report.fehler.length, MAX_ENTRIES)
  report.warnungen.length = Math.min(report.warnungen.length, MAX_ENTRIES)
  if (has('output.pdf')) report.pdf = file('output.pdf')
  report.protokoll = file('output.log')
  return report
}
