// Startet die eingerichtete Fassung von Typenook. Ein Update tauscht nur die Ordner app-*, nicht diese Datei.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const COMMANDS = { start: 'start.mjs', testen: 'test/bericht.mjs', kompilieren: 'kompilieren.mjs', kommentare: 'kommentare.mjs' }
const FOLDER = /^app-(\d+)\.(\d+)\.(\d+)$/

const programm = path.dirname(fileURLToPath(import.meta.url))
const [node, , command, ...rest] = process.argv
// Auf dem Mac liegt alles in Typenook.app. Ändert sich darin etwas, gilt die Signatur nicht mehr. Updates liegen deshalb daneben.
const ablage = programm.includes('.app/Contents/') ? path.join(path.resolve(process.env.ULTRALEAF_HOME || path.join(os.homedir(), 'Ultraleaf')), 'System', 'Programm') : programm
const split = ablage !== programm
const current = path.join(ablage, 'aktuell.txt')
const order = name => FOLDER.exec(name).slice(1).reduce((sum, part) => sum * 1e5 + Number(part), 0)

// Zuerst die eingerichtete Fassung, danach die übrigen, neueste zuerst.
const versions = dir => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => FOLDER.test(name)) : []).sort((a, b) => order(b) - order(a))
const packed = versions(programm)
let [wanted = '', beside = ''] = []
try {
  ;[wanted = '', beside = ''] = fs.readFileSync(current, 'utf8').split('\n').map(line => line.trim())
} catch {}
// Nach dem Austausch von Typenook.app gilt die alte Wahl nicht mehr, sondern die neueste Fassung.
if (split && beside !== `paket ${packed[0]}`) wanted = ''
const all = split ? [...new Set([...packed, ...versions(ablage)])].sort((a, b) => order(b) - order(a)) : packed
const candidates = all.includes(wanted) ? [wanted, ...all.filter(name => name !== wanted)] : all

process.env.TYPENOOK_PROGRAMM = programm
if (split) process.env.TYPENOOK_ABLAGE = ablage
for (const [key, name] of [['ULTRALEAF_TEX', 'tex'], ['ULTRALEAF_LANGUAGETOOL', 'languagetool']]) {
  const dir = [ablage, programm].map(place => path.join(place, name)).find(place => fs.existsSync(place))
  if (!process.env[key] && dir) process.env[key] = dir
}

let failure = new Error('Es ist keine Fassung von Typenook vorhanden. Bitte das Paket neu entpacken.')
let started = false
for (const name of COMMANDS[command] ? candidates : []) {
  const file = path.join(packed.includes(name) ? programm : ablage, name, 'local', ...COMMANDS[command].split('/'))
  process.argv = [node, file, ...rest]
  try {
    await import(pathToFileURL(file).href)
    started = true
    // Startet die eingerichtete Fassung nicht, gilt ab jetzt die, die gerade läuft.
    if (command === 'start' && wanted !== name) {
      fs.mkdirSync(ablage, { recursive: true })
      fs.writeFileSync(current, `${name}\n${split ? `paket ${packed[0]}\n` : ''}`)
    }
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
