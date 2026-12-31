import { UserError } from './files.mjs'

// Einzige Stelle, die das Verschlüsselungspaket kennt. Format: https://age-encryption.org/v1
const load = () =>
  import('../vendor/age/index.js').catch(() => {
    throw new UserError('In dieser Fassung von Typenook fehlt die Verschlüsselung.')
  })

const badKey = () => new UserError('Das ist kein gültiger Wiederherstellungsschlüssel. Er beginnt mit AGE-SECRET-KEY-PQ-1 und muss vollständig sein.')

/** Neuer geheimer Wiederherstellungsschlüssel. */
export async function newKey() {
  return (await load()).generateHybridIdentity()
}

/** Öffentlicher Teil. Damit lässt sich verschlüsseln, aber nichts öffnen. */
export async function publicPart(key) {
  const { identityToRecipient } = await load()
  // Fehler des Pakets könnten die Eingabe enthalten und dürfen nicht weitergereicht werden.
  return identityToRecipient(String(key).trim()).catch(() => {
    throw badKey()
  })
}

export async function* encrypt(source, recipient) {
  const { Encrypter } = await load()
  const encrypter = new Encrypter()
  encrypter.addRecipient(recipient)
  yield* await encrypter.encrypt(ReadableStream.from(source))
}

/** Bricht bei falschem Schlüssel und bei jeder Veränderung ab. Alles bis dahin Gelieferte ist echt, aber unvollständig. */
export async function* decrypt(source, key) {
  const { Decrypter } = await load()
  await publicPart(key)
  const decrypter = new Decrypter()
  decrypter.addIdentity(String(key).trim())
  let failure // Fehler beim Lesen der Datei, zum Beispiel ein abgezogener Stick
  const guarded = (async function* () {
    try {
      yield* source
    } catch (error) {
      failure = error
      throw error
    }
  })()
  try {
    yield* await decrypter.decrypt(ReadableStream.from(guarded))
  } catch (error) {
    if (failure) throw failure
    if (/no identity matched/i.test(error?.message)) throw new UserError('Der Schlüssel passt nicht zu diesem Backup.')
    throw new UserError('Das Backup ist beschädigt oder unvollständig. Bitte ein anderes wählen.')
  }
}
