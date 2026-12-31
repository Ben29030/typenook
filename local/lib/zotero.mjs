// Holt Quellen aus einem laufenden Zotero auf demselben Rechner. Zotero bietet dafür ab Version 7 seine Web-API unter
// 127.0.0.1 an, Lesen braucht keine Anmeldung. Typenook fragt nur, wenn der Nutzer den Dialog oder „Neu abrufen“ benutzt.
import { UserError } from './files.mjs'

const SOURCE = /^(?:users\/0|groups\/\d{1,12})(?:\/collections\/[A-Z0-9]{8})?$/
const OWN = 'users/0'
const MAX_SIZE = 50 * 1024 * 1024
const TIME = 60_000
const ENTRY = /^\s*@(?!comment|string|preamble)\w+\s*\{/gim

const OFF = 'Zotero antwortet nicht. Bitte Zotero auf diesem Rechner starten und es noch einmal versuchen.'
const FORBIDDEN = 'Zotero erlaubt den Zugriff noch nicht. Bitte in Zotero unter „Einstellungen“, „Erweitert“ einschalten, dass andere Programme auf diesem Rechner mit Zotero kommunizieren dürfen.'

export class Zotero {
  constructor({ zotero: port = 23119 } = {}) {
    this.base = `http://127.0.0.1:${port}/api`
  }

  async #get(path) {
    try {
      const answer = await fetch(`${this.base}/${path}`, { headers: { 'Zotero-API-Version': '3' }, redirect: 'error', signal: AbortSignal.timeout(TIME) })
      if (answer.status === 403) throw new UserError(FORBIDDEN, 403)
      if (answer.status === 404) throw new UserError('Diese Sammlung oder Gruppe gibt es in Zotero nicht mehr.')
      if (!answer.ok) throw new UserError(`Zotero meldet einen Fehler (${answer.status}).`)
      const parts = []
      let size = 0
      for await (const part of answer.body) {
        size += part.length
        if (size > MAX_SIZE) throw new UserError('Die Antwort von Zotero ist zu groß. Bitte eine einzelne Sammlung wählen.')
        parts.push(part)
      }
      return Buffer.concat(parts).toString('utf8')
    } catch (error) {
      if (error instanceof UserError) throw error
      throw new UserError(error.name === 'TimeoutError' ? 'Zotero hat nicht rechtzeitig geantwortet. Bitte eine kleinere Sammlung wählen.' : OFF)
    }
  }

  async #list(path) {
    const text = await this.#get(path)
    try {
      const list = JSON.parse(text)
      if (Array.isArray(list)) return list
    } catch {} // auf dem Port antwortet ein anderes Programm
    throw new UserError(OFF)
  }

  /** Sammlungen einer Bibliothek mit ihrem ganzen Pfad, „Studium / Hausarbeit“. */
  async #collections(library, prefix = '') {
    const all = new Map((await this.#list(`${library}/collections`)).map(({ key, data }) => [key, data]))
    const nameOf = (key, seen = new Set()) => {
      const { name, parentCollection: parent } = all.get(key)
      return parent && all.has(parent) && !seen.has(parent) ? `${nameOf(parent, seen.add(key))} / ${name}` : name
    }
    return [...all.keys()].map(key => ({ id: `${library}/collections/${key}`, name: prefix + nameOf(key) })).sort((a, b) => a.name.localeCompare(b.name, 'de'))
  }

  /** Auswahl für den Dialog. „Meine Bibliothek“ steht dort schon. */
  async list() {
    const [own, groups] = await Promise.all([this.#collections(OWN), this.#list(`${OWN}/groups`)])
    const shared = await Promise.all(
      groups.map(async ({ id, data }) => {
        const name = `Gruppe ${data.name}`
        return [{ id: `groups/${id}`, name }, ...(await this.#collections(`groups/${id}`, `${name} / `))]
      })
    )
    return [...own, ...shared.flat()]
  }

  /** Quellen als BibLaTeX samt Kennung und Name ihrer Herkunft. */
  async bib(source = OWN) {
    if (!SOURCE.test(source)) throw new UserError('Unbekannte Auswahl')
    try {
      const [content, all] = await Promise.all([this.#get(`${source}/items?format=biblatex`), source === OWN ? [] : this.list()])
      const count = content.match(ENTRY)?.length ?? 0
      if (!count) throw new UserError('Dort liegen in Zotero keine Quellen.')
      return { content, count, source, name: all.find(item => item.id === source)?.name ?? 'Meine Bibliothek' }
    } catch (error) {
      // Der Dialog zeigt den Text nur bei Status 400.
      throw error.status === 403 ? new UserError(error.message) : error
    }
  }
}
