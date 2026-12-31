// Startet die eingerichtete Fassung von Typenook. Ein Update tauscht nur die Ordner app-*, nicht diese Datei.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const COMMANDS = { start: 'start.mjs', testen: 'test/bericht.mjs', kompilieren: 'kompilieren.mjs', kommentare: 'kommentare.mjs' }
const FOLDER = /^app-(\d+)\.(\d+)\.(\d+)$/

const programm = path.dirname(fileURLToPath(import.meta.url))
const [node, , command, ...rest] = process.argv
const current = path.join(programm, 'aktuell.txt')
const order = name => FOLDER.exec(name).slice(1).reduce((sum, part) => sum * 1e5 + Number(part), 0)

// Zuerst die eingerichtete Fassung, danach die übrigen, neueste zuerst.
let wanted = ''
try {
  wanted = fs.readFileSync(current, 'utf8').trim()
} catch {}
const all = fs.readdirSync(programm).filter(name => FOLDER.test(name)).sort((a, b) => order(b) - order(a))
const candidates = all.includes(wanted) ? [wanted, ...all.filter(name => name !== wanted)] : all

process.env.TYPENOOK_PROGRAMM = programm
for (const [key, name] of [['ULTRALEAF_TEX', 'tex'], ['ULTRALEAF_LANGUAGETOOL', 'languagetool']]) {
  const dir = path.join(programm, name)
  if (!process.env[key] && fs.existsSync(dir)) process.env[key] = dir
}

let failure = new Error('Es ist keine Fassung von Typenook vorhanden. Bitte das Paket neu entpacken.')
let started = false
for (const name of COMMANDS[command] ? candidates : []) {
  const file = path.join(programm, name, 'local', ...COMMANDS[command].split('/'))
  process.argv = [node, file, ...rest]
  try {
    await import(pathToFileURL(file).href)
    started = true
    // Startet die eingerichtete Fassung nicht, gilt ab jetzt die, die gerade läuft.
    if (command === 'start' && wanted !== name) fs.writeFileSync(current, `${name}\n`)
    break
  } catch (error) {
    if (started) break // läuft, nur aktuell.txt ließ sich nicht schreiben
    failure = error
    if (command === 'start') console.error(`${name} ist unvollständig (${error.code ?? error.message}). Typenook versucht die vorige Fassung.`)
  }
}
if (!started) {
  console.error(failure.message)
  process.exitCode = 2
}
