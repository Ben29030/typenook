// Spielt Updates ein, die der Nutzer als Datei auswählt. Typenook sucht selbst nie danach.
import { spawn } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { APP } from './config.mjs'
import { newId, retryBusy, UserError, writeAtomic } from './files.mjs'
import { readZip } from './zip.mjs'

export const KIND = 'typenook-update'
const FOLDER = /^app-(\d+\.\d+\.\d+)$/
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/
const MAX_UPDATE = 500 * 1024 * 1024
const BROKEN = 'Diese Datei ist kein unverändertes Update von Typenook. Bitte neu laden. Es wurde nichts geändert.'

/** Vergleicht zwei Versionen: negativ, 0 oder positiv. */
export function compare(a, b) {
  const [x, y] = [a, b].map(v => v.split('.').map(Number))
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/** Öffentlicher Schlüssel, 32 Byte in Base64url. Fehlt er, nimmt diese Fassung keine Updates an. */
export function publicKey(text = readFileSync(new URL('update-schluessel.txt', import.meta.url), 'utf8')) {
  const x = text.split('\n').map(line => line.trim()).find(line => line && !line.startsWith('#'))
  return x && createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' })
}

/** Startet die neue Fassung einmal zur Probe, ohne Daten anzufassen. */
function starts(app) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(app, 'local', 'start.mjs'), '--pruefen'], { stdio: 'ignore', windowsHide: true, timeout: 120_000 })
    child.on('error', () => resolve(false)).on('close', code => resolve(code === 0))
  })
}

export class Updates {
  #busy = false

  constructor(config, { key = publicKey(), app = APP, probe = starts } = {}) {
    // `packed` ist das Paket, `dir` der Ort für Updates. Unter Windows ist beides derselbe Ordner.
    Object.assign(this, { packed: config.programm, dir: config.ablage ?? config.programm, appDir: config.app, key, app, probe })
  }

  async #installed() {
    if (!this.dir) return []
    return [...new Set([...(await this.#versions(this.packed)), ...(await this.#versions(this.dir))])].sort(compare)
  }

  async #versions(dir) {
    const names = await fs.readdir(dir).catch(error => {
      if (error.code === 'ENOENT') return [] // vor dem ersten Update
      throw error
    })
    return names.map(name => FOLDER.exec(name)?.[1]).filter(Boolean).sort(compare)
  }

  async #active() {
    return FOLDER.exec((await fs.readFile(path.join(this.dir, 'aktuell.txt'), 'utf8').catch(() => '')).split('\n')[0].trim())?.[1]
  }

  async status() {
    const versions = await this.#installed()
    const next = this.dir && (await this.#active())
    return {
      moeglich: !!(this.dir && this.key),
      grund: !this.dir ? 'Updates gibt es nur im fertigen Paket.' : !this.key ? 'Diese Fassung nimmt noch keine Updates an.' : undefined,
      // Gilt ab dem nächsten Start
      bereit: next && next !== this.app.version ? next : undefined,
      vorige: versions.findLast(v => compare(v, this.app.version) < 0),
    }
  }

  async #alone(action) {
    if (!this.dir) throw new UserError('Updates gibt es nur im fertigen Paket.')
    if (this.#busy) throw new UserError('Es läuft schon ein Update.')
    this.#busy = true
    try {
      await fs.mkdir(this.dir, { recursive: true })
      return await action()
    } finally {
      this.#busy = false
    }
  }

  async #activate(version) {
    const beside = this.dir === this.packed ? '' : `paket app-${(await this.#versions(this.packed)).at(-1)}\n`
    await writeAtomic(path.join(this.dir, 'aktuell.txt'), `app-${version}\n${beside}`)
  }

  /** Prüft und entpackt ein Update. Erst der letzte Schritt schaltet um, davor bleibt alles beim Alten. */
  install(file) {
    return this.#alone(async () => {
      if (!this.key) throw new UserError('Diese Fassung nimmt noch keine Updates an.')
      const { head, content } = await this.#open(file)
      await this.#tidy()
      const temp = path.join(this.dir, `.neu-${newId()}`)
      const target = path.join(this.dir, `app-${head.version}`)
      try {
        for (const { path: name, bytes } of content) {
          const place = path.join(temp, ...name.split('/'))
          await fs.mkdir(path.dirname(place), { recursive: true })
          await retryBusy(() => fs.writeFile(place, bytes))
        }
        if (!(await this.probe(temp))) throw new UserError('Die neue Fassung startet auf diesem Rechner nicht. Es bleibt bei der bisherigen.')
        // Nach einem Rückweg kann der Ordner noch da sein.
        await retryBusy(() => fs.rename(target, path.join(this.dir, `.alt-${newId()}`))).catch(error => {
          if (error.code !== 'ENOENT') throw error
        })
        // Der Virenscanner sieht sich die neuen Dateien gerade an, das kann einige Sekunden dauern.
        await retryBusy(() => fs.rename(temp, target), 9)
        await this.#activate(head.version)
      } catch (error) {
        await fs.rm(temp, { recursive: true, force: true }).catch(() => {})
        throw error
      }
      await this.#tidy()
      // Die laufende Fassung bleibt für den Rückweg, ältere nicht.
      for (const version of await this.#installed()) if (![head.version, this.app.version].includes(version)) await this.#remove(`app-${version}`)
      return this.status()
    })
  }

  /** Entfernt Reste früherer, auch abgebrochener Updates. */
  async #tidy() {
    for (const name of await fs.readdir(this.dir)) if (/^\.((neu|alt)-[0-9a-f]{24}|[0-9a-f]{24}\.ultraleaf-tmp)$/.test(name)) await this.#remove(name)
  }

  /** Übrig gebliebene Ordner stören nicht, deshalb hält ein Fehler hier nichts auf. */
  #remove(name) {
    return fs.rm(path.join(this.dir, name), { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }

  async #open(file) {
    if ((await fs.stat(file)).size > MAX_UPDATE) throw new UserError(BROKEN)
    let head
    let content
    try {
      const outer = new Map((await readZip(await fs.readFile(file))).map(f => [f.path, f.bytes]))
      const [json, signature, zip] = ['update.json', 'update.sig', 'app.zip'].map(name => outer.get(name))
      // Erst die Unterschrift, dann der Inhalt: Ungeprüftes wird nicht ausgewertet.
      if (!verify(null, json, this.key, signature)) throw new Error('Unterschrift')
      head = JSON.parse(json)
      if (head.art !== KIND || !VERSION.test(head.version) || !VERSION.test(head.mindestens)) throw new Error('Angaben')
      if (createHash('sha256').update(zip).digest('hex') !== head.sha256) throw new Error('Prüfsumme')
      content = await readZip(zip)
      if (content.some(f => f.path.split('/').some(part => !part || part === '.' || part === '..' || part.includes(':')))) throw new Error('Pfade')
    } catch {
      throw new UserError(BROKEN)
    }
    if (compare(head.version, this.app.version) <= 0) throw new UserError(`Das Update enthält Version ${head.version}. Installiert ist schon ${this.app.version}.`)
    if (compare(this.app.version, head.mindestens) < 0) throw new UserError(`Dieses Update braucht mindestens Version ${head.mindestens}. Bitte das volle Paket nehmen.`)
    return { head, content }
  }

  /** Schaltet auf die vorige Fassung zurück. Projekte bleiben, wie sie sind. */
  back() {
    return this.#alone(async () => {
      const { vorige } = await this.status()
      if (!vorige) throw new UserError('Es gibt keine vorige Fassung.')
      await this.#activate(vorige)
      return this.status()
    })
  }

  async #texts() {
    const texts = new Map([['AGPL-3.0.txt', path.join(this.appDir, 'LICENSE')]])
    for (const dir of [this.appDir, this.packed].filter(Boolean)) {
      for (const name of await fs.readdir(path.join(dir, 'lizenzen')).catch(() => [])) texts.set(name, path.join(dir, 'lizenzen', name))
    }
    return texts
  }

  /** Mitgelieferte Lizenztexte, Bestandslisten und das Quellarchiv. */
  async licences() {
    return [...(await this.#texts()).keys()]
  }

  async licence(name) {
    const file = (await this.#texts()).get(name)
    if (!file) throw new UserError('Nicht gefunden', 404)
    return { name, file }
  }
}
