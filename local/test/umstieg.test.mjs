import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { structure } from '../lib/struktur.mjs'
import { openProjects, sandbox, startServer } from './helfer.mjs'

const latin1 = text => Buffer.from(text, 'latin1')

test('Gliederung über alle eingebundenen Dateien in Lesereihenfolge', () => {
  const texts = new Map([
    ['arbeit.tex', '\\documentclass{scrartcl}\n\\begin{document}\n\\section[Kurz]{Einleitung \\& Ziel}\\label{s}\n\\input{kapitel/über uns}\n% \\section{Auskommentiert}\n\\include{fehlt}\n\\end{document}\n\\section{Danach}'],
    ['kapitel/über uns.tex', '\\subsection{Die \\emph{Analyse}}\n\\begin{figure}\n\\includegraphics{a}\n\\caption{Bild \\cite{x}eins}\n\\end{figure}\n% TODO: Quelle fehlt\n\\begin{verbatim}\n\\section{Nur Beispiel}\n\\end{verbatim}\n\\input{kapitel/tabelle.tex}'],
    ['kapitel/tabelle.tex', '\\begin{table}\\caption{Zahlen}\\end{table}\\todo{prüfen}\n\\input{arbeit}'],
    ['alleine.tex', '\\section{Nicht eingebunden}'],
  ])
  assert.deepEqual(
    structure(texts, 'arbeit.tex').map(i => [i.kind, i.title, i.path, i.line]),
    [
      ['abschnitt', 'Einleitung & Ziel', 'arbeit.tex', 3],
      ['abschnitt', 'Die Analyse', 'kapitel/über uns.tex', 1],
      ['abbildung', 'Bild eins', 'kapitel/über uns.tex', 2],
      ['offen', 'Quelle fehlt', 'kapitel/über uns.tex', 6],
      ['tabelle', 'Zahlen', 'kapitel/tabelle.tex', 1],
      ['offen', 'prüfen', 'kapitel/tabelle.tex', 1],
      ['fehlt', 'fehlt', 'arbeit.tex', 6],
    ]
  )
})

test('Ein großes Dokument ist schnell gegliedert', () => {
  const text = '\\section{A}\nText mit \\emph{Wort} und % Kommentar\n'.repeat(20_000)
  const begin = performance.now()
  assert.equal(structure(new Map([['a.tex', text]]), 'a.tex').length, 20_000)
  assert.ok(performance.now() - begin < 1500, `${performance.now() - begin} ms`)
})

test('Projekt aus TeXnicCenter: alte Kodierung umstellen, Hauptdatei übernehmen, alte Fassung bleibt im Verlauf', async t => {
  const config = await sandbox(t)
  const before = latin1('\\documentclass{article}\n\\usepackage[latin1]{inputenc}\n\\begin{document}\nÄrger mit Größe, 5 \x80\n\\end{document}\n')
  const { projects, project } = await openProjects(config, {
    'Arbeit.tcp': '[FormatInfo]\r\nType=TeXnicCenterProjectInformation\r\nVersion=4\r\n\r\n[ProjectInfo]\r\nMainPath=Text\\Diplom.tex\r\nUseBiBTeX=1\r\n',
    'Text/Diplom.tex': before,
    'main.tex': '\\documentclass{article}',
    'neu.tex': 'schon UTF-8: ä',
    'bild.txt': Buffer.from([0, 200, 1]),
  })
  const { call } = await startServer(t, config, projects)
  const read = async () => (await call('GET', `/project/${project.id}/lokal/struktur`)).json()
  assert.deepEqual(await read(), { hauptdatei: 'main.tex', eintraege: [], alteKodierung: ['Text/Diplom.tex'], zotero: [] })

  assert.deepEqual(await (await call('POST', `/project/${project.id}/lokal/umwandeln`, {})).json(), { dateien: ['Text/Diplom.tex'] })
  const file = path.join(project.dir, 'Text/Diplom.tex')
  assert.equal(await fs.readFile(file, 'utf8'), '\\documentclass{article}\n\\usepackage[utf8]{inputenc}\n\\begin{document}\nÄrger mit Größe, 5 €\n\\end{document}\n')
  assert.equal(await fs.readFile(path.join(project.dir, 'neu.tex'), 'utf8'), 'schon UTF-8: ä')
  const after = await read()
  assert.deepEqual([after.hauptdatei, after.alteKodierung], ['Text/Diplom.tex', []])

  await project.restore(1, 'Text/Diplom.tex')
  assert.deepEqual(await fs.readFile(file), before)
})

test('Eigenes Logo und korrigierte Texte ersetzen die der gebauten Oberfläche erst beim Ausliefern', async t => {
  const config = await sandbox(t)
  const { projects } = await openProjects(config, { 'main.tex': 'x' })
  for (const [name, content] of Object.entries({
    'favicon.svg': 'alt',
    'images/overleaf-o-white-e8340a.svg': 'alt',
    'images/overleaf-o-grey-1db35e.svg': 'alt',
    'js/de-json-0a1b.js': `e.exports=JSON.parse('{"untrash":"Wiederherstellen","trash":"Löschen","menu":"Ultraleaf-Menü","last_updated_date_by_x":"__lastUpdatedDate__ von __person__"}')`,
  })) {
    await fs.mkdir(path.dirname(path.join(config.assets, name)), { recursive: true })
    await fs.writeFile(path.join(config.assets, name), content)
  }
  const { call } = await startServer(t, config, projects)
  const get = async name => (await call('GET', name)).text()
  const brand = name => fs.readFile(new URL(`../client/marke/${name}`, import.meta.url), 'utf8')
  assert.equal(await get('/favicon.svg'), await brand('favicon.svg'))
  assert.equal(await get('/images/overleaf-o-white-e8340a.svg'), await brand('symbol.svg'))
  assert.equal(await get('/images/overleaf-o-grey-1db35e.svg'), await brand('zeichen-grau.svg'))
  assert.equal(await get('/js/de-json-0a1b.js'), `e.exports=JSON.parse('{"untrash":"Wiederherstellen","trash":"Papierkorb","menu":"Typenook-Menü","last_updated_date_by_x":"__lastUpdatedDate__"}')`)
})
