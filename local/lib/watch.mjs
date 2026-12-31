import { watch } from 'node:fs'
import { isIgnored } from './files.mjs'

const QUIET = 100
const AT_MOST = 1000
const EVERY = 10_000
// So lange kann eine neue Überwachung nach dem Start noch taub sein.
const DEAF = 1000

/**
 * Stößt den Abgleich an, wenn sich in einem geöffneten Projekt etwas ändert. Ereignisse können fehlen oder ohne
 * Namen kommen, etwa bei sehr vielen Änderungen unter Windows. Deshalb läuft der Abgleich zusätzlich regelmäßig.
 */
export class Watcher {
  #open = new Map() // Projekt → { windows, timer, since, last }
  #watch

  constructor(dir, { every = EVERY, start = watch } = {}) {
    Object.assign(this, { dir, every, start })
  }

  attach(project) {
    const entry = this.#open.get(project)
    if (entry) entry.windows++
    else this.#open.set(project, { windows: 1 })
    this.#listen()
    this.#schedule(project)
    this.timer ??= setInterval(() => {
      this.#listen()
      for (const project of this.#open.keys()) this.#schedule(project)
    }, this.every).unref()
  }

  detach(project) {
    const entry = this.#open.get(project)
    if (!entry || --entry.windows > 0) return
    clearTimeout(entry.timer)
    this.#open.delete(project)
    if (!this.#open.size) this.close()
  }

  close() {
    for (const entry of this.#open.values()) clearTimeout(entry.timer)
    this.#open.clear()
    clearTimeout(this.warmup)
    clearInterval(this.timer)
    this.timer = undefined
    this.#watch?.close()
    this.#watch = undefined
  }

  /** Eine Überwachung für alle Projekte: Unter Windows ließe sich ein einzeln überwachter Ordner schlechter umbenennen. */
  #listen() {
    if (this.#watch) return
    const failed = error => {
      this.#watch?.close()
      this.#watch = undefined
      if (!this.reported) console.error(`Änderungen von außen erscheinen verzögert (${error.code ?? error.message}).`)
      this.reported = true
    }
    try {
      this.#watch = this.start(this.dir, { recursive: true }, (_, name) => this.#event(name))
      this.#watch.on('error', failed)
      clearTimeout(this.warmup)
      this.warmup = setTimeout(() => {
        for (const project of this.#open.keys()) this.#schedule(project)
      }, DEAF).unref()
    } catch (error) {
      failed(error)
    }
  }

  #event(name) {
    const parts = name?.split(/[\\/]/)
    // Eigene Zwischendateien und Hilfsdateien von TeX gehören nicht zum Projekt.
    if (parts?.slice(1).some((part, i) => isIgnored(part, i < parts.length - 2))) return
    const folder = parts?.[0].normalize('NFC')
    for (const project of this.#open.keys()) if (!folder || project.name.normalize('NFC') === folder) this.#schedule(project)
  }

  #schedule(project, delay = QUIET) {
    const entry = this.#open.get(project)
    if (!entry) return
    entry.since ??= Date.now()
    clearTimeout(entry.timer)
    entry.timer = setTimeout(() => this.#sync(project, entry), Math.min(delay, Math.max(0, entry.since + AT_MOST - Date.now())))
  }

  async #sync(project, entry) {
    entry.since = undefined
    try {
      const again = await project.sync()
      entry.failed = undefined
      if (again) this.#schedule(project, again)
    } catch (error) {
      // Der nächste Abgleich versucht es erneut. Dieselbe Meldung nur einmal.
      const message = `Abgleich von „${project.name}“ fehlgeschlagen: ${error.code ?? ''} ${error.message}`
      if (entry.failed !== message) console.error(message)
      entry.failed = message
    }
  }
}
