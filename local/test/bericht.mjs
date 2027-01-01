// Führt alle Tests aus und schreibt BERICHT.txt ohne Nutzernamen und Ordnerpfade.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const local = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
// Im Paket liegt der Bericht neben TESTEN.cmd, ein Update nimmt ihn sonst mit.
const place = process.env.TYPENOOK_ABLAGE ?? process.env.TYPENOOK_PROGRAMM ?? local
const temp = path.join(place, 'arbeit')
const { version } = JSON.parse(fs.readFileSync(path.join(local, 'version.json'), 'utf8'))

// Dieselben Bereiche wie in Phase 0, siehe docs/performance/lokales-tex.
const KEYS = ['HKCU\\Software', 'HKCU\\Environment', 'HKCU\\Software\\Classes', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall']
function registry() {
  if (process.platform !== 'win32') return undefined
  const entries = new Set()
  for (const key of KEYS) {
    const { status, stdout } = spawnSync('reg.exe', ['query', key], { encoding: 'latin1', timeout: 20_000, windowsHide: true })
    if (status !== 0) return undefined
    for (const line of stdout.split(/\r?\n/)) if (line.trim()) entries.add(`${key}|${line.trim()}`)
  }
  return entries
}
function traces(old, now) {
  if (!old || !now) return 'Registry: nicht geprüft'
  const added = [...now].filter(entry => !old.has(entry))
  const own = added.filter(entry => /typenook|ultraleaf|texlive/i.test(entry))
  // Namen fremder Einträge gehören nicht in den Bericht.
  return `Registry: ${own.length} eigene, ${added.length} neue Einträge insgesamt in ${KEYS.length} geprüften Bereichen`
}

fs.mkdirSync(temp, { recursive: true })
console.log('Die Tests laufen, das dauert bis zu zehn Minuten ...')
const files = fs.readdirSync(path.join(local, 'test')).filter(f => f.endsWith('.test.mjs')).map(f => path.join('test', f))
const before = registry()
const { stdout, stderr } = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...files], {
  cwd: local,
  encoding: 'utf8',
  maxBuffer: 1e8,
  env: { ...process.env, TYPENOOK_BEFEHLE: process.env.TYPENOOK_PROGRAMM ?? '', TYPENOOK_PROGRAMM: '', TYPENOOK_ABLAGE: '', TEMP: temp, TMP: temp, TMPDIR: temp, ULTRALEAF_TEX: process.env.ULTRALEAF_TEX ?? path.join(local, '..', 'tex') },
})
const hide = [[path.resolve(local, '..'), '[ordner]'], [path.resolve(place), '[paket]'], ...(process.env.TYPENOOK_PROGRAMM ? [[path.resolve(process.env.TYPENOOK_PROGRAMM), '[paket]']] : []), [os.homedir(), '[nutzerordner]'], [os.hostname(), '[rechner]'], [os.userInfo().username, '[nutzer]']]
let report = `Typenook ${version}, ${process.platform} ${os.release()}, Node ${process.version}\n${traces(before, registry())}\n\n${stdout}${stderr}`
for (const [text, name] of hide) {
  // Pfade stehen auch als Zeichenkette mit doppelten Schrägstrichen und als Adresse file:/// darin.
  const forms = [text, text.replaceAll('\\', '\\\\'), ...(path.isAbsolute(text) ? [pathToFileURL(text).href] : [])]
  for (const form of forms) report = report.replaceAll(form, name)
}
fs.writeFileSync(path.join(place, 'BERICHT.txt'), report)
console.log(report.match(/^. (pass|fail|skipped) \d+/gm)?.join('\n') ?? 'Die Tests sind nicht gestartet.')
console.log(`Der Bericht liegt unter ${path.join(place, 'BERICHT.txt')}`)
