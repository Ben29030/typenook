// Baut aus dem ZIP der App eine unterschriebene Update-Datei. Gelesen wird sie von updates.mjs.
import { createHash, sign } from 'node:crypto'
import { KIND } from './updates.mjs'
import { readZip, writeZip } from './zip.mjs'

export async function signedUpdate(app, key) {
  const info = (await readZip(app)).find(f => f.path === 'local/version.json')
  if (!info) throw new Error('Das ist kein Update aus scripts/pack-local.')
  const { version, mindestens, stand } = JSON.parse(info.bytes)
  const head = { art: KIND, version, mindestens, stand, sha256: createHash('sha256').update(app).digest('hex') }
  const json = Buffer.from(JSON.stringify(head))
  const files = [['update.json', json], ['update.sig', sign(null, json, key)], ['app.zip', app]]
  return { head, bytes: await writeZip(files.map(([path, bytes]) => ({ path, bytes, packed: true }))) }
}
