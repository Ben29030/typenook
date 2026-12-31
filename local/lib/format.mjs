// Merkt sich, mit welchem Datenformat der Ordner System geschrieben ist.
import path from 'node:path'
import { APP } from './config.mjs'
import { readJson, writeAtomic } from './files.mjs'

/**
 * Bricht den Start ab, wenn eine neuere Fassung die Daten schon umgestellt hat. Fehlt die Nummer, stammen sie aus
 * einer Fassung vor 0.5.0 und haben Format 1. Ändert sich das Format, gehört die Umstellung samt Sicherung hierher.
 */
export async function checkFormat(config, app = APP) {
  const file = path.join(config.system, 'format.json')
  const saved = await readJson(file, {})
  if (saved.format > app.format) {
    throw new Error(`Deine Daten stammen aus Typenook ${saved.version}. Diese Fassung (${app.version}) ist zu alt dafür und hat nichts geändert. Bitte die neuere Fassung starten.`)
  }
  if (saved.format !== app.format || saved.version !== app.version) await writeAtomic(file, JSON.stringify({ format: app.format, version: app.version }))
}
