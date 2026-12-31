#!/usr/bin/env node
// Erzeugt einmalig das Schlüsselpaar für Updates. Der geheime Teil geht nur in die Zwischenablage, nie in eine Datei
// oder auf den Bildschirm. Aufruf auf dem Mac: node scripts/update-schluessel.mjs
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import { askHidden, PREFIX, privateKey, publicPart } from './update-geheim.mjs'
import { publicKey } from '../local/lib/updates.mjs'

const file = new URL('../local/lib/update-schluessel.txt', import.meta.url)
if (publicKey()) {
  console.error('Es gibt schon einen Schlüssel. Ein neuer macht Updates für alle ausgelieferten Pakete unmöglich. Abgebrochen.')
  process.exit(1)
}
const copy = text => spawnSync('pbcopy', { input: text }).status === 0
const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })
if (!copy(PREFIX + jwk.d)) {
  console.error('Die Zwischenablage ist nicht erreichbar. Es ist nichts entstanden.')
  process.exit(1)
}
console.log('Der geheime Schlüssel ist in der Zwischenablage. Lege ihn jetzt im Passwortmanager ab, Name zum Beispiel „Typenook Updates“.')
const back = await askHidden('Zur Kontrolle von dort kopieren, hier einfügen und Enter drücken (es erscheint nichts): ')
copy('')
let same = false
try {
  same = publicPart(privateKey(back)) === jwk.x
} catch {}
if (!same) {
  console.error('Das ist nicht derselbe Schlüssel. Es ist nichts gespeichert, bitte noch einmal starten.')
  process.exit(1)
}
fs.appendFileSync(file, `${jwk.x}\n`)
console.log('Passt. Der öffentliche Teil steht in local/lib/update-schluessel.txt, die Zwischenablage ist geleert.')
