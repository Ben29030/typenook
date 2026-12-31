import { isUtf8 } from 'node:buffer'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { UserError } from './files.mjs'

const deflate = promisify(zlib.deflateRaw)
const inflate = promisify(zlib.inflateRaw)
const MAX_FILES = 5000
export const MAX_BYTES = 1024 ** 3

const MAX_OFFSET = 0xffffffff

/** Baut ein ZIP mit UTF-8-Namen Stück für Stück. `files` liefert { path, bytes, date, packed }, Ordner enden auf „/“. */
export async function* zipParts(files) {
  const directory = []
  let offset = 0
  for await (const { path, bytes, date = new Date(), packed: already } of files) {
    const name = Buffer.from(path, 'utf8')
    const method = already || !bytes.length ? 0 : 8
    const packed = method ? await deflate(bytes) : bytes
    const head = Buffer.alloc(26)
    head.writeUInt16LE(20, 0)
    head.writeUInt16LE(0x800, 2) // Namen sind UTF-8
    head.writeUInt16LE(method, 4)
    head.writeUInt16LE((date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1), 6)
    head.writeUInt16LE((Math.max(0, date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(), 8)
    head.writeUInt32LE(zlib.crc32(bytes), 10)
    head.writeUInt32LE(packed.length, 14)
    head.writeUInt32LE(bytes.length, 18)
    head.writeUInt16LE(name.length, 22)
    yield Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), head, name])
    yield packed
    const tail = Buffer.alloc(14)
    tail.writeUInt32LE(offset, 10)
    directory.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), head, tail, name]))
    offset += 30 + name.length + packed.length
    if (offset > MAX_OFFSET || directory.length > 0xffff) throw new UserError('Das Projekt ist zu groß für ein ZIP (höchstens 4 GB und 65535 Dateien).')
  }
  const list = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.write('PK\x05\x06', 0, 'latin1')
  end.writeUInt16LE(directory.length, 8)
  end.writeUInt16LE(directory.length, 10)
  end.writeUInt32LE(list.length, 12)
  end.writeUInt32LE(offset, 16)
  yield Buffer.concat([list, end])
}

export const writeZip = async files => Buffer.concat(await Array.fromAsync(zipParts(files)))

const bad = () => new UserError('Das ZIP lässt sich nicht lesen.', 422)

/** Liest ein ZIP über sein Inhaltsverzeichnis. Liefert { path, bytes } je Datei, ohne Ordner. */
export async function readZip(buffer) {
  const files = []
  for await (const file of zipEntries({ size: buffer.length, read: async (at, length) => buffer.subarray(at, at + length) })) {
    file.path = file.path.replaceAll('\\', '/')
    if (!file.path.endsWith('/')) files.push(file)
  }
  return files
}

/** Wie readZip, aber Eintrag für Eintrag. `source` ist { size, read(ab, Länge) }, Namen bleiben, wie sie im ZIP stehen. */
export async function* zipEntries(source, limits) {
  for (const entry of await zipDirectory(source, limits)) yield { path: entry.path, bytes: await zipContent(source, entry) }
}

// Fehler beim Lesen des Datenträgers behalten ihre Ursache.
const readable = error => (error instanceof UserError || error.syscall ? error : bad())

/** Inhaltsverzeichnis eines ZIP. Die Inhalte liefert zipContent(). */
export async function zipDirectory({ size: length, read }, { maxFiles = MAX_FILES, maxBytes = MAX_BYTES } = {}) {
  const entries = []
  const tailLength = Math.min(length, 22 + 0xffff)
  const tail = await read(length - tailLength, tailLength)
  const end = tail.lastIndexOf('PK\x05\x06', undefined, 'latin1')
  if (end < 0 || end + 22 > tail.length) throw bad()
  const count = tail.readUInt16LE(end + 10)
  if (count > maxFiles) throw new UserError(`Das ZIP enthält mehr als ${maxFiles} Dateien.`, 422)
  let total = 0
  try {
    const list = await read(tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12))
    let at = 0
    for (let n = 0; n < count; n++) {
      if (list.readUInt32LE(at) !== 0x02014b50) throw bad()
      const flags = list.readUInt16LE(at + 8)
      const method = list.readUInt16LE(at + 10)
      const crc = list.readUInt32LE(at + 16)
      const packedSize = list.readUInt32LE(at + 20)
      const size = list.readUInt32LE(at + 24)
      const nameLength = list.readUInt16LE(at + 28)
      const local = list.readUInt32LE(at + 42)
      const path = decodeName(list.subarray(at + 46, at + 46 + nameLength))
      at += 46 + nameLength + list.readUInt16LE(at + 30) + list.readUInt16LE(at + 32)
      if (flags & 1) throw new UserError('Das ZIP ist mit einem Passwort geschützt.', 422)
      total += size
      if (total > maxBytes) throw new UserError('Der Inhalt des ZIP ist zu groß.', 422)
      entries.push({ path, method, crc, packedSize, size, local })
    }
    return entries
  } catch (error) {
    throw readable(error)
  }
}

export async function zipContent({ read }, { method, crc, packedSize, size, local }) {
  try {
    const head = await read(local, 30)
    const packed = await read(local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28), packedSize)
    if (method !== 0 && method !== 8) throw bad()
    // maxOutputLength begrenzt auch Dateien, die eine falsche Größe angeben.
    const bytes = method === 0 ? packed : size ? await inflate(packed, { maxOutputLength: size }) : Buffer.alloc(0)
    if (bytes.length !== size || zlib.crc32(bytes) !== crc) throw bad()
    return bytes
  } catch (error) {
    throw readable(error)
  }
}

// Ohne UTF-8 stammen Umlaute meist aus dem alten DOS-Zeichensatz.
const DOS = { 0x84: 'ä', 0x94: 'ö', 0x81: 'ü', 0x8e: 'Ä', 0x99: 'Ö', 0x9a: 'Ü', 0xe1: 'ß', 0x82: 'é' }
function decodeName(bytes) {
  if (isUtf8(bytes)) return bytes.toString('utf8').normalize('NFC')
  return Array.from(bytes, b => (b < 128 ? String.fromCharCode(b) : (DOS[b] ?? '_'))).join('')
}
