// Legt Projekte aus ZIP-Dateien an, einzeln oder viele aus einem Sammel-ZIP des Servers.
import fs from 'node:fs/promises'
import path from 'node:path'
import { checkName, isIgnored, UserError } from './files.mjs'
import { MAX_BYTES, readZip, zipContent, zipDirectory } from './zip.mjs'

const isZip = name => /\.zip$/i.test(name)
const isJunk = name => name.endsWith('/') || name.split('/').some(part => part.startsWith('.') || part === '__MACOSX')

/** Legt ein Projekt aus dem Inhalt eines ZIP an. */
export async function importZip(projects, bytes, name) {
  let files = (await readZip(bytes)).map(f => ({ ...f, parts: f.path.split('/').filter(p => p && p !== '.') }))
  if (files.some(f => f.parts.includes('..'))) throw new UserError('Das ZIP enthält ungültige Pfade.', 400)
  files = files.filter(f => !f.parts.some((part, i) => isIgnored(part, i < f.parts.length - 1)))
  if (!files.length) throw new UserError('Das ZIP enthält keine passenden Dateien.', 422)
  if (files.every(f => isZip(f.path))) throw new UserError('Dieses ZIP enthält mehrere Projekte. Bitte über „Projekte aus ZIP-Dateien“ einlesen.', 422)
  // Viele ZIPs enthalten genau einen Ordner, in dem alles liegt.
  if (files.every(f => f.parts.length > 1 && f.parts[0] === files[0].parts[0])) files = files.map(f => ({ ...f, parts: f.parts.slice(1) }))
  return projects.create(await projects.freeName(name), async dir => {
    for (const { parts, path: rel, bytes: content } of files) {
      const target = path.join(dir, ...parts.map(part => allowed(part, rel)))
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content)
    }
  })
}

/**
 * Liest eine ZIP-Datei vom Datenträger. Enthält sie nur weitere ZIPs, wird jedes ein eigenes Projekt.
 * Ein Fehler betrifft nur das eine Projekt. Liefert je Projekt { name, id } oder { name, fehler }.
 */
export async function importBundle(projects, file, fileName) {
  const handle = await fs.open(file)
  try {
    const { size } = await handle.stat()
    const read = async (at, length) => {
      if (at < 0 || length < 0 || at + length > size) throw new RangeError('außerhalb der Datei')
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, at)
      return buffer
    }
    const source = { size, read }
    const inner = (await zipDirectory(source, { maxBytes: Infinity })).filter(e => !isJunk(e.path.replaceAll('\\', '/')))
    if (!inner.length || !inner.every(e => isZip(e.path))) {
      if (size > MAX_BYTES) throw new UserError('Das ZIP ist zu groß für ein einzelnes Projekt.', 422)
      return [await attempt(projects, fileName, () => read(0, size))]
    }
    const results = []
    for (const entry of inner) {
      results.push(
        await attempt(projects, entry.path, () => {
          if (Math.max(entry.size, entry.packedSize) > MAX_BYTES) throw new UserError('Das Projekt ist zu groß.', 422)
          return zipContent(source, entry)
        })
      )
    }
    return results
  } finally {
    await handle.close()
  }
}

async function attempt(projects, fileName, load) {
  const name = projectName(fileName)
  try {
    const project = await importZip(projects, await load(), name)
    return { name: project.name, id: project.id }
  } catch (error) {
    // Ein voller Datenträger träfe auch alle folgenden Projekte.
    if (!(error instanceof UserError)) throw error
    return { name, fehler: error.message }
  }
}

/** Auf dem Server sind Namen erlaubt, die unter Windows nicht gehen. Sie sollen den Import nicht aufhalten. */
export function projectName(fileName) {
  const base = String(fileName).replaceAll('\\', '/').split('/').at(-1).replace(/\.zip$/i, '')
  const name = base.normalize('NFC').replace(/[<>:"|?*\u0000-\u001f]/g, '_').slice(0, 140).replace(/^[. ]+|[. ]+$/g, '') || 'Projekt'
  try {
    return checkName(name)
  } catch {
    return `Projekt ${name}`
  }
}

function allowed(part, rel) {
  try {
    return checkName(part)
  } catch {
    throw new UserError(`Der Dateiname „${rel}“ ist unter Windows nicht erlaubt.`, 422)
  }
}
