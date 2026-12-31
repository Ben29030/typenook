#!/usr/bin/env node
// Unterschreibt ein Update aus scripts/pack-local mit dem geheimen Schlüssel des Nutzers.
// Aufruf: node scripts/update-signieren.mjs APP.zip Typenook-Update-VERSION.zip
import fs from 'node:fs'
import { askHidden, privateKey, publicPart } from './update-geheim.mjs'
import { signedUpdate } from '../local/lib/update-bauen.mjs'
import { publicKey } from '../local/lib/updates.mjs'

const [source, target] = process.argv.slice(2)
if (!source || !target) {
  console.error('Aufruf: node scripts/update-signieren.mjs APP.zip Typenook-Update-VERSION.zip')
  process.exit(1)
}
try {
  const key = privateKey(await askHidden('Geheimen Update-Schlüssel aus dem Passwortmanager einfügen und Enter drücken (es erscheint nichts): '))
  if (publicPart(key) !== publicKey()?.export({ format: 'jwk' }).x) throw new Error('Der Schlüssel passt nicht zu local/lib/update-schluessel.txt.')
  const { bytes, head } = await signedUpdate(fs.readFileSync(source), key)
  fs.writeFileSync(target, bytes, { flag: 'wx' })
  console.log(`${target}: Version ${head.version}, ${(bytes.length / 1e6).toFixed(0)} MB, SHA-256 der App ${head.sha256}`)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
