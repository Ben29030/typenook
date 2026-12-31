// Gemeinsame Hilfen für den geheimen Update-Schlüssel.
import { createPrivateKey, createPublicKey } from 'node:crypto'

export const PREFIX = 'typenook-update-geheim-'
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex')

export function privateKey(text) {
  const seed = text.trim().startsWith(PREFIX) && Buffer.from(text.trim().slice(PREFIX.length), 'base64url')
  if (seed?.length !== 32) throw new Error('Das ist kein geheimer Update-Schlüssel.')
  return createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' })
}

export const publicPart = key => createPublicKey(key).export({ format: 'jwk' }).x

/** Liest eine Zeile, ohne sie anzuzeigen. */
export function askHidden(question) {
  const { stdin, stdout } = process
  stdout.write(question)
  stdin.setRawMode?.(true)
  return new Promise((resolve, reject) => {
    let text = ''
    const done = action => {
      stdin.setRawMode?.(false)
      stdin.pause()
      stdout.write('\n')
      action()
    }
    stdin.setEncoding('utf8').on('data', part => {
      for (const char of part) {
        if (char === '\u0003') return done(() => reject(new Error('Abgebrochen')))
        if (char === '\r' || char === '\n') return done(() => resolve(text))
        text = char === '\u007f' ? text.slice(0, -1) : text + char
      }
    }).on('end', () => resolve(text))
  })
}
