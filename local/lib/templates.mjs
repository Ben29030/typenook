import fs from 'node:fs/promises'
import path from 'node:path'
import { checkName, exists, isIgnored, move, newId, UserError } from './files.mjs'

/** Compiler, Sprache und Hauptdatei einer Vorlage. Fehlt die Datei, entscheidet Typenook wie bei jedem neuen Ordner. */
const INFO = '.ultraleaf-vorlage.json'
const UNFINISHED = /^\.neu-[0-9a-f]{24}$/

/** Eigene Vorlagen. Jeder Ordner im Vorlagenordner ist eine, auch wenn der Nutzer ihn selbst dorthin kopiert hat. */
export class Templates {
  constructor(projects) {
    this.projects = projects
    this.dir = projects.config.templates
  }

  async start() {
    await fs.mkdir(this.dir, { recursive: true })
    for (const name of await fs.readdir(this.dir)) if (UNFINISHED.test(name)) await fs.rm(path.join(this.dir, name), { recursive: true, force: true })
  }

  async list() {
    const entries = await fs.readdir(this.dir, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [] // während des Betriebs gelöscht, das nächste Speichern legt ihn neu an
      throw error
    })
    return entries.filter(e => e.isDirectory() && !isIgnored(e.name, true)).map(e => e.name).sort((a, b) => a.localeCompare(b, 'de'))
  }

  async #folder(name) {
    if (!(await this.list()).includes(name)) throw new UserError('Diese Vorlage gibt es nicht mehr.', 404)
    return path.join(this.dir, name)
  }

  /** Speichert den jetzigen Stand eines Projekts als Vorlage, ohne Verlauf, Kommentare und Hilfsdateien. */
  async save(project, name, { replace = false } = {}) {
    checkName(name)
    if (isIgnored(name, true)) throw new UserError('Dieser Name ist nicht erlaubt.')
    const target = path.join(this.dir, name)
    if (!replace && (await exists(target))) throw new UserError('Eine Vorlage mit diesem Namen gibt es schon.', 409)
    const temp = path.join(this.dir, `.neu-${newId()}`)
    try {
      await fs.mkdir(temp, { recursive: true })
      await project.run(async () => {
        const { files } = await project.scan()
        for (const file of files) await fs.cp(path.join(project.dir, file.path), path.join(temp, file.path))
        const { compiler, spellCheckLanguage, rootDocId } = project.state
        await fs.writeFile(path.join(temp, INFO), JSON.stringify({ compiler, spellCheckLanguage, hauptdatei: files.find(f => f._id === rootDocId)?.path }, null, 2))
      })
      await this.projects.toTrash(target, `Vorlage ${name}`)
      await move(temp, target)
    } finally {
      await fs.rm(temp, { recursive: true, force: true })
    }
  }

  /** Legt ein neues Projekt aus einer Vorlage an. */
  async use(name, projectName) {
    const from = await this.#folder(name)
    const { compiler, spellCheckLanguage, hauptdatei } = await readInfo(from)
    const rootDocId = typeof hauptdatei === 'string' ? newId() : undefined
    const copy = async (source, target) => {
      for (const entry of await fs.readdir(source, { withFileTypes: true })) {
        if (entry.name === INFO || isIgnored(entry.name, entry.isDirectory())) continue
        const [a, b] = [path.join(source, entry.name), path.join(target, entry.name)]
        if (entry.isDirectory()) await fs.mkdir(b).then(() => copy(a, b))
        else if (entry.isFile()) await fs.copyFile(a, b)
      }
    }
    return this.projects.create(projectName, dir => copy(from, dir), { compiler, spellCheckLanguage, rootDocId, entities: rootDocId ? { [hauptdatei]: rootDocId } : {} })
  }

  async remove(name) {
    await this.projects.toTrash(await this.#folder(name), `Vorlage ${name}`)
  }

  /** Übernimmt einen fertigen Ordner, etwa aus einem Backup. Vorhandene Vorlagen bleiben. */
  async adopt(name, folder) {
    await fs.mkdir(this.dir, { recursive: true })
    const taken = new Set((await fs.readdir(this.dir)).map(n => n.toLowerCase()))
    for (let n = 1; ; n++) {
      const free = n === 1 ? name : `${name} (${n})`
      if (taken.has(free.toLowerCase())) continue
      await move(folder, path.join(this.dir, free))
      return free
    }
  }
}

/** Der Nutzer kann die Datei von Hand ändern, unbrauchbare Angaben gelten als nicht vorhanden. */
async function readInfo(dir) {
  const text = await fs.readFile(path.join(dir, INFO), 'utf8').catch(() => '{}')
  try {
    const { compiler, spellCheckLanguage, hauptdatei } = JSON.parse(text)
    return {
      compiler: ['pdflatex', 'lualatex', 'xelatex', 'latex'].includes(compiler) ? compiler : undefined,
      spellCheckLanguage: typeof spellCheckLanguage === 'string' ? spellCheckLanguage : undefined,
      hauptdatei: typeof hauptdatei === 'string' && (await exists(path.join(dir, hauptdatei))) ? hauptdatei : undefined,
    }
  } catch {
    return {}
  }
}
