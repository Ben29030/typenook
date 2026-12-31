// Öffnet Typenook im gewohnten Browser oder auf Wunsch in einem eigenen Fenster ohne Adresszeile.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { NAME, WINDOWS } from './config.mjs'
import { exists } from './files.mjs'

const windows = (env, ...rest) => ['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'].filter(key => env[key]).map(key => path.join(env[key], ...rest))
const PLACES = env =>
  WINDOWS
    ? { edge: windows(env, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), chrome: windows(env, 'Google', 'Chrome', 'Application', 'chrome.exe') }
    : { edge: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'], chrome: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] }
const NAMES = { edge: 'Microsoft Edge', chrome: 'Google Chrome' }

/** Installierte Browser, die ein Fenster ohne Adresszeile öffnen können. */
export async function browsers(env = process.env) {
  const found = []
  for (const [id, places] of Object.entries(PLACES(env))) {
    for (const file of places) {
      if (!(await exists(file))) continue
      found.push({ id, name: NAMES[id], file })
      break
    }
  }
  return found
}

/** Programm und Argumente zum Öffnen. Ist der gewählte Browser nicht mehr da, gilt der gewohnte. */
export async function opener(url, choice) {
  const own = choice && (await browsers()).find(b => b.id === choice)
  // Ein solches Fenster blendet eine Adressleiste ein, sobald sich der Ursprung ändert. Deshalb gleich unter dem Namen,
  // den Edge und Chrome immer selbst auflösen.
  if (own) return [own.file, [`--app=${url.replace('//127.0.0.1:', `//${NAME}:`)}`]]
  return WINDOWS ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : ['open', [url]]
}

export async function openWindow(url, choice, log) {
  const [file, args] = await opener(url, choice)
  spawn(file, args, { stdio: 'ignore', detached: true }).on('error', () => log(`Bitte diese Adresse im Browser öffnen: ${url}`)).unref()
}
