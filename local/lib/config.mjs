import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LOCAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const REPO = path.dirname(LOCAL)
export const WINDOWS = process.platform === 'win32'
/** Version des Programms und Nummer des Datenformats unter System, siehe format.mjs. */
export const APP = JSON.parse(readFileSync(path.join(LOCAL, 'version.json'), 'utf8'))
// Verfasser im Verlauf
export const ME = 'ich'
export const PROGRAM = 'programm'
// Dieselben beiden als Kennung für die Oberfläche
export const USER_ID = '000000000000000000000001'
export const PROGRAM_ID = '000000000000000000000002'

// Browser lösen Namen unter .localhost selbst auf den eigenen Rechner auf. Fremde können darunter nichts eintragen.
export const NAME = 'typenook.localhost'

/** Alle Orte an einer Stelle. Standard ist ein einziger Ordner im Nutzerordner. */
export function loadConfig(env = process.env) {
  const home = path.resolve(env.ULTRALEAF_HOME || path.join(os.homedir(), 'Ultraleaf'))
  const system = path.join(home, 'System')
  return {
    home,
    system,
    projects: path.resolve(env.ULTRALEAF_PROJECTS || path.join(home, 'Projekte')),
    templates: path.join(home, 'Vorlagen'),
    trash: path.join(system, 'Papierkorb'),
    // Ordner programm/ eines Pakets, gesetzt von paket/starter.mjs. Nur dort gibt es Updates.
    programm: env.TYPENOOK_PROGRAMM ? path.resolve(env.TYPENOOK_PROGRAMM) : undefined,
    // Ort für Updates. Auf dem Mac nicht im Programm selbst, siehe paket/starter.mjs.
    ablage: env.TYPENOOK_ABLAGE || env.TYPENOOK_PROGRAMM ? path.resolve(env.TYPENOOK_ABLAGE || env.TYPENOOK_PROGRAMM) : undefined,
    app: REPO,
    assets: path.resolve(env.ULTRALEAF_ASSETS || path.join(LOCAL, 'build', 'oberflaeche')),
    // Fester Port: Editor-Einstellungen und Sicherungen im Browser hängen an der Adresse samt Port.
    port: Number(env.ULTRALEAF_PORT ?? 47810),
    tex: env.ULTRALEAF_TEX || path.join(REPO, 'tex'),
    // Zusatzpaket, darf fehlen. Im Paket setzt paket/starter.mjs den Ort.
    // Port von Zotero auf diesem Rechner. Nur für Tests und geänderte Einstellungen.
    zotero: Number(env.ULTRALEAF_ZOTERO || 23119),
    languagetool: path.resolve(env.ULTRALEAF_LANGUAGETOOL || path.join(REPO, 'languagetool')),
  }
}

/** Synchronisierte Ordner können Dateien sperren, deshalb warnt der Start davor. */
export function inOneDrive(dir, env = process.env) {
  const roots = [env.OneDrive, env.OneDriveCommercial, env.OneDriveConsumer].filter(Boolean)
  return (
    roots.some(root => !path.relative(root, dir).startsWith('..') && !path.isAbsolute(path.relative(root, dir))) ||
    /[\\/](OneDrive[^\\/]*|CloudStorage|Mobile Documents)[\\/]/i.test(dir + path.sep)
  )
}
