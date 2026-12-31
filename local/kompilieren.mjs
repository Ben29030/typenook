// Übersetzt ein Projekt über das laufende Typenook und zeigt Fehler und Warnungen. Gedacht für KI-Werkzeuge.
// Aufruf: KOMPILIEREN [Projektordner], sonst gilt der aktuelle Ordner.
// Exit-Code: 0 ohne Fehler, 1 bei Fehlern im Dokument, 2 wenn das Übersetzen nicht möglich war.
import { ask, fail } from './lib/befehl.mjs'

const STATUS = {
  success: 'PDF erstellt',
  failure: 'Kein PDF erstellt',
  timedout: 'Abgebrochen, das Übersetzen dauerte zu lange',
  terminated: 'Abgebrochen',
  'validation-problems': 'Keine Hauptdatei mit \\documentclass gefunden',
}

const list = (title, entries) => {
  if (!entries.length) return
  console.log(`\n${title}:`)
  for (const { datei, zeile, text, stelle } of entries) {
    console.log(`- ${[datei, zeile].filter(Boolean).join(':') || 'ohne Ort'}: ${text}${stelle ? `\n    ${stelle}` : ''}`)
  }
}

async function main() {
  const report = await ask('kompilieren')
  const { fehler, warnungen, weitere } = report
  console.log(`${STATUS[report.status] ?? report.status}${report.status === 'success' && fehler.length ? ', aber mit Fehlern' : ''}: ${report.projekt}${report.hauptdatei ? `, Hauptdatei ${report.hauptdatei}` : ''}`)
  list('Fehler', fehler)
  list('Warnungen', warnungen)
  if (weitere) console.log(`\n${weitere} weitere Meldungen stehen im Protokoll.`)
  if (report.pdf) console.log(`\nPDF: ${report.pdf}`)
  if (report.protokoll) console.log(`Protokoll: ${report.protokoll}`)
  process.exitCode = report.status === 'success' && !fehler.length ? 0 : ['success', 'failure', 'timedout'].includes(report.status) ? 1 : 2
}

main().catch(fail)
