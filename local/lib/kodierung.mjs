import { isUtf8 } from 'node:buffer'

// Ältere LaTeX-Projekte, etwa aus TeXnicCenter 1, sind oft nicht in UTF-8 gespeichert.
const DECLARED = /\\(?:usepackage|RequirePackage)\s*\[([^\]]*)\]\s*\{inputenc\}|\\inputencoding\s*\{([^}]*)\}/g
const CODES = { latin1: 'windows-1252', ansinew: 'windows-1252', cp1252: 'windows-1252', latin9: 'iso-8859-15', applemac: 'macintosh', cp1250: 'windows-1250', latin2: 'iso-8859-2' }

export const isLegacy = bytes => bytes.length > 0 && !isUtf8(bytes) && !bytes.includes(0)

/** Die im Projekt angegebene Kodierung, sonst die von Windows in Westeuropa. */
export function declared(contents) {
  for (const bytes of contents) {
    for (const [, option, command] of bytes.toString('latin1').matchAll(DECLARED)) {
      const code = CODES[(option ?? command).trim()]
      if (code) return code
    }
  }
  return 'windows-1252'
}

/** Inhalt als UTF-8. Die Angabe für inputenc wird mit angepasst, sonst wären danach die Umlaute falsch. */
export function toUtf8(bytes, code) {
  const text = isUtf8(bytes) ? bytes.toString('utf8') : new TextDecoder(code).decode(bytes)
  return Buffer.from(text.replace(DECLARED, (all, option, command) => (Object.hasOwn(CODES, (option ?? command).trim()) ? all.replace(option ?? command, 'utf8') : all)))
}
