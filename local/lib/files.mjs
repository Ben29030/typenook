import { randomBytes } from 'node:crypto'
import { renameSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const newId = () => randomBytes(12).toString('hex')

/** Fehler, dessen Text der Nutzer sehen darf. */
export class UserError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

// Virenscanner und Synchronisation halten Dateien unter Windows kurz offen. Hat ein Programm die Datei in seinen
// Speicher eingeblendet, scheitert das Überschreiben mit einem Code, den Node nur als UNKNOWN weitergibt.
export const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY', 'UNKNOWN'])
export async function retryBusy(action, tries = 6) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action()
    } catch (error) {
      if (!BUSY.has(error.code) || attempt >= tries) throw error
      await sleep(25 * 2 ** attempt)
    }
  }
}

/** Zeit und Größe einer Datei. Ändert ein Programm die Datei, ändert sich dieser Wert. */
export const fileKey = stat => `${stat.mtimeMs}:${stat.size}`

/**
 * Ersetzt eine Datei in einem Schritt, damit nach einem Absturz nie eine halbe Datei bleibt.
 * Liefert den Stand der neuen Datei, oder null, wenn `stillFine` unmittelbar vor dem Ersetzen ablehnt.
 */
export async function writeAtomic(file, data, stillFine) {
  const temp = path.join(path.dirname(file), `.${newId()}.ultraleaf-tmp`)
  try {
    const mode = await fs.stat(file).then(s => s.mode & 0o777, () => undefined)
    const handle = await fs.open(temp, 'wx', mode)
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    // Vor dem Ersetzen lesen: Danach könnte schon ein anderes Programm in die Datei geschrieben haben.
    const stat = await fs.stat(temp)
    // Synchron, damit zwischen Prüfung und Ersetzen nur Mikrosekunden liegen.
    const replaced = await retryBusy(async () => {
      if (stillFine && !stillFine()) return false
      renameSync(temp, file)
      return true
    })
    if (replaced) return stat
    await fs.rm(temp, { force: true })
    return null
  } catch (error) {
    await fs.rm(temp, { force: true })
    throw error
  }
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    // Eine beschädigte Verwaltungsdatei darf den Start nicht verhindern, soll aber erhalten bleiben.
    if (!(error instanceof SyntaxError)) throw error
    await fs.rename(file, `${file}.defekt-${Date.now()}`)
    return fallback
  }
}

/** Verschiebt auch über Laufwerksgrenzen. */
export async function move(from, to) {
  await fs.mkdir(path.dirname(to), { recursive: true })
  try {
    await retryBusy(() => fs.rename(from, to))
  } catch (error) {
    if (error.code !== 'EXDEV') throw error
    await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false })
    await fs.rm(from, { recursive: true, force: true })
  }
}

export async function exists(file) {
  return fs.lstat(file).then(() => true, () => false)
}

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i
/** Namen müssen auf beiden Systemen gültig sein, damit ein Projekt den Rechner wechseln kann. */
export function checkName(name) {
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    name.length > 150 ||
    /[<>:"/\\|?*\u0000-\u001f]/.test(name) ||
    /[. ]$/.test(name) ||
    /^ /.test(name) ||
    RESERVED.test(name)
  ) {
    throw new UserError('Dieser Name ist nicht erlaubt. Nicht möglich sind < > : " / \\ | ? *, ein Punkt oder Leerzeichen am Ende und Namen wie „con“.')
  }
  return name
}

// Entspricht fileIgnorePattern aus services/web/config/settings.defaults.js, dazu node_modules und weitere
// Hilfsdateien von TeX. In vorhandenen Ordnern liegen sie oft neben dem Dokument.
const IGNORED_DIR = /^(__MACOSX|venv|node_modules)$/i
const IGNORED_EXT = /\.(dvi|aux|log|toc|out|pdfsync|synctex|synctex\(busy\)|fdb_latexmk|fls|nlo|ind|glo|gls|glg|bbl|blg|bcf|run\.xml|lof|lot|nav|snm|vrb|xdv|idx|ilg|acn|acr|alg|tcp|tps|doc|docx|gz|swp)$/i
export function isIgnored(name, isDirectory) {
  if (name.startsWith('.')) return name.toLowerCase() !== '.latexmkrc'
  return isDirectory ? IGNORED_DIR.test(name) : IGNORED_EXT.test(name)
}
