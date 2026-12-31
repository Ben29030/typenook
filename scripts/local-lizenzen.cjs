// Läuft im Ultraleaf-Image und schreibt alle npm-Pakete mit Version, Lizenz und Lizenztext nach stdout.
// Die Liste umfasst auch Pakete, die nur der Server oder der Bau braucht. Aufruf über scripts/build-local.
const fs = require('fs')
const path = require('path')

const CACHE = '.yarn/cache'
const texts = new Map() // Text → Pakete
const without = []
let count = 0

for (const zip of fs.readdirSync(CACHE).filter(name => name.endsWith('.zip')).sort()) {
  const modules = path.join(CACHE, zip, 'node_modules')
  for (const first of fs.readdirSync(modules)) {
    for (const name of first.startsWith('@') ? fs.readdirSync(path.join(modules, first)).map(n => `${first}/${n}`) : [first]) {
      const dir = path.join(modules, name)
      const info = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      const licence = info.license?.type ?? info.license ?? info.licenses?.map?.(l => l.type ?? l).join(' OR ') ?? 'ohne Angabe im Paket'
      const label = `${info.name} ${info.version} (${licence})`
      const files = fs.readdirSync(dir).filter(file => /^(licen[sc]e|copying|notice)/i.test(file) && fs.statSync(path.join(dir, file)).isFile())
      count++
      if (!files.length) without.push(label)
      for (const file of files) {
        const text = fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n').trim()
        texts.set(text, [...(texts.get(text) ?? []), label])
      }
    }
  }
}
const line = '='.repeat(100)
const parts = [`npm-Pakete, aus denen Oberfläche und Server gebaut sind: ${count}. Ein Teil davon steckt nur im Server.`]
if (without.length) parts.push(`Ohne eigene Lizenzdatei, hier zählt die Angabe des Pakets:\n${without.map(l => `- ${l}`).join('\n')}`)
for (const [text, labels] of texts) parts.push(`${line}\n${labels.map(l => `- ${l}`).join('\n')}\n\n${text}`)
process.stdout.write(parts.join('\n\n') + '\n')
