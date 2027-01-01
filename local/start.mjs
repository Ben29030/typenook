import fs from 'node:fs/promises'
import path from 'node:path'
import { APP, inOneDrive, loadConfig } from './lib/config.mjs'
import { Backups } from './lib/backup.mjs'
import { Compiler } from './lib/compile.mjs'
import { openWindow } from './lib/fenster.mjs'
import { readJson } from './lib/files.mjs'
import { checkFormat } from './lib/format.mjs'
import { Pages } from './lib/page.mjs'
import { Projects } from './lib/projects.mjs'
import { Server } from './lib/server.mjs'
import { findTex, killAll } from './lib/tex.mjs'

// Mit diesem Code beendet, startet das Startskript Typenook sofort wieder, dann in der aktuellen Fassung.
const RESTART = 75
const config = loadConfig()
const log = text => console.log(text)

/** Läuft Typenook schon, liefert die laufende Instanz eine Startadresse. */
async function askRunning() {
  const { token } = await readJson(path.join(config.system, 'sitzung.json'), {})
  if (!token) return
  const answer = await fetch(`http://127.0.0.1:${config.port}/lokal/code`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(2000),
  }).catch(() => null)
  return answer?.ok ? (await answer.json()).url : undefined
}

async function openBrowser(url) {
  if (process.env.ULTRALEAF_KEIN_BROWSER) return log(`STARTADRESSE ${url}`)
  const { fenster } = await readJson(path.join(config.system, 'einstellungen.json'), {})
  await openWindow(url, fenster, log)
}

async function main() {
  const constants = await readJson(path.join(config.assets, '..', 'konstanten.json'))
  if (!constants) throw new Error('Die gebaute Oberfläche fehlt. Zuerst scripts/build-local ausführen.')
  // So prüft ein Update vor dem Umschalten, ob die neue Fassung hier läuft.
  if (process.argv[2] === '--pruefen') return
  await fs.mkdir(config.system, { recursive: true })
  const running = await askRunning()
  if (running) {
    log('Typenook läuft schon und wird im Browser geöffnet.')
    return openBrowser(running)
  }
  await checkFormat(config)
  // Reste abgebrochener Importe und Updates
  for (const name of await fs.readdir(config.system)) if (/^eingang-[0-9a-f]{24}\.zip$/.test(name)) await fs.rm(path.join(config.system, name), { force: true })
  if (inOneDrive(config.home)) log('Achtung: Der Ultraleaf-Ordner liegt in einem synchronisierten Ordner. Besser ist ein Ort außerhalb, etwa direkt im Nutzerordner.')

  const projects = new Projects(config)
  await projects.start()
  const tex = await findTex(config)
  const backups = await new Backups(config, projects).load()
  let stopping
  const restart = process.env.TYPENOOK_NEUSTART ? () => stop(RESTART) : undefined
  const server = new Server(config, projects, new Pages(config, projects, constants), new Compiler(config, tex), { backups, restart })
  try {
    await server.listen()
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error
    throw new Error(`Port ${config.port} ist schon belegt. Mit ULTRALEAF_PORT lässt sich ein anderer wählen.`)
  }
  const stop = (code = 0) => {
    stopping ??= (async () => {
      killAll()
      // Unter Windows bleiben nach dem Schließen des Fensters wenige Sekunden.
      await Promise.race([Promise.all([server.close(), projects.close()]), new Promise(resolve => setTimeout(resolve, 3000))])
      process.exit(code)
    })()
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop())
  // Auf dem Mac hält Typenook.app diese Leitung offen. Endet es unerwartet, soll kein Dienst übrig bleiben.
  if (process.env.TYPENOOK_LEITUNG) process.stdin.on('end', () => stop()).resume()
  process.on('exit', killAll)

  log(`Typenook ${APP.version}`)
  log(`Projekte: ${config.projects}`)
  log(process.env.TYPENOOK_LEITUNG ? 'Typenook läuft, bis du es im Dock beendest.' : 'Typenook läuft, solange dieses Fenster offen ist.')
  if (await server.languagetool.java()) log('LanguageTool ist vorhanden und startet, sobald es gebraucht wird.')
  await openBrowser(server.startUrl())
  projects.captureAll().catch(error => log(`Der Versionsverlauf ließ sich nicht beginnen: ${error.message}`))
  backups.schedule()
  if (tex) await tex.prepare(log).catch(error => log(`TeX ließ sich nicht vorbereiten: ${error.message}`))
  else log('Achtung: TeX wurde nicht gefunden. Bearbeiten geht, Kompilieren nicht.')
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
