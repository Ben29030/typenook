// Zeigt offene Kommentare eines Projekts mit Datei und Zeile. Gedacht für KI-Werkzeuge, ändert nichts.
// Aufruf: KOMMENTARE [Projektordner], sonst gilt der aktuelle Ordner.
// Exit-Code: 0 bei Erfolg, auch ohne Kommentare, 2 wenn das Lesen nicht möglich war.
import { ask, fail } from './lib/befehl.mjs'

const indent = (text, by) => text.replaceAll('\n', `\n${by}`)

async function main() {
  const { projekt, kommentare, aenderungen } = await ask('kommentare')
  console.log(`${projekt}: ${['keine offenen Kommentare', 'ein offener Kommentar'][kommentare.length] ?? `${kommentare.length} offene Kommentare`}`)
  for (const { datei, zeile, stelle, fehlt, nachrichten } of kommentare) {
    console.log(`\n- ${datei ? `${datei}:${zeile}` : 'ohne Datei'}`)
    if (stelle) console.log(`    ${fehlt ? 'Stelle nicht mehr im Text' : 'Stelle'}: ${indent(stelle, '      ')}`)
    for (const [n, { text }] of nachrichten.entries()) console.log(`    ${n ? 'Antwort' : 'Kommentar'}: ${indent(text, '      ')}`)
  }
  if (aenderungen.length) {
    console.log('\nNoch nicht angenommene Änderungen:')
    for (const { datei, anzahl } of aenderungen) console.log(`- ${datei}: ${anzahl}`)
  }
}

main().catch(fail)
