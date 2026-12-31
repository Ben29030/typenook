// Eigene Ladehilfe, nicht Teil des Pakets: age.js ist die unveränderte Veröffentlichung für Browser
// und legt nur eine Variable `age` an. Hier bekommt sie Exporte, ohne etwas global abzulegen.
import { readFileSync } from 'node:fs'
import { compileFunction } from 'node:vm'
import { fileURLToPath } from 'node:url'

const filename = fileURLToPath(new URL('./age.js', import.meta.url))
const age = compileFunction(`${readFileSync(filename, 'utf8')}\nreturn age`, [], { filename })()

export const { Decrypter, Encrypter, generateHybridIdentity, identityToRecipient } = age
