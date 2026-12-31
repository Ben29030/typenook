import path from 'node:path'

// Aufbau des ganzen Dokuments über alle eingebundenen Dateien, für die Gliederung im Editor.

const LEVELS = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph']
const SYNONYMS = { addpart: 'part', addchap: 'chapter', addsec: 'section', minisec: 'paragraph' }
const TOKENS = new RegExp(
  [
    String.raw`\\(?<level>${[...LEVELS, ...Object.keys(SYNONYMS)].join('|')})\*?\s*(?=[[{])`,
    String.raw`\\(?<include>input|include|subfile)\s*\{(?<file>[^{}]+)\}`,
    String.raw`\\begin\s*\{(?<open>figure|wrapfigure|sidewaysfigure|table|wraptable|sidewaystable|longtable|verbatim|lstlisting|minted|comment)\*?\}`,
    String.raw`\\end\s*\{(?<close>figure|wrapfigure|sidewaysfigure|table|wraptable|sidewaystable|longtable)\*?\}`,
    String.raw`\\(?<caption>caption|captionof\s*\{\w+\})\*?\s*(?=[[{])`,
    String.raw`\\(?<todo>todo)\s*(?=[[{])`,
    String.raw`\\(?<stop>end\s*\{document\})`,
  ].join('|'),
  'g'
)
const MAX_DEPTH = 20

/** Inhalt der Klammer ab `at`, mit geschachtelten Klammern. */
function group(text, at) {
  if (text[at] !== '{') return null
  let depth = 0
  for (let i = at; i < text.length && i < at + 5000; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) return { value: text.slice(at + 1, i), end: i + 1 }
  }
  return null
}

/** Titel hinter einem Befehl. Eine Kurzfassung in eckigen Klammern wird übersprungen. */
function argument(text, at) {
  if (text[at] === '[') {
    const end = text.indexOf(']', at)
    if (end < 0) return null
    at = end + 1
    while (/\s/.test(text[at] ?? '')) at++
  }
  return group(text, at)
}

/** Aus „Die \emph{Analyse}\label{x}“ wird „Die Analyse“. */
export const plain = value =>
  value
    .replace(/\\(label|footnote|index|cite\w*|ref)\s*(\[[^\]]*\])*\{[^{}]*\}/g, '')
    .replace(/\\texorpdfstring\s*\{[^{}]*\}/g, '')
    .replace(/\\([%&#_$ ])/g, '$1')
    .replace(/\\[a-zA-Z]+\*?\s*(\[[^\]]*\])?/g, '')
    .replace(/[{}]/g, '')
    .replace(/~|\s+/g, ' ')
    .trim()
    .slice(0, 200)

/** Ersetzt Kommentare und wörtliche Umgebungen durch Leerzeichen, damit alle Stellen gleich bleiben. */
const blank = text =>
  text
    .replace(/(?<=(?:^|[^\\])(?:\\\\)*)%.*/gm, match => ' '.repeat(match.length))
    .replace(/\\begin\s*\{(verbatim|lstlisting|minted|comment)\*?\}[^]*?\\end\s*\{\1\*?\}/g, match => match.replace(/[^\n]/g, ' '))

function scan(text) {
  const starts = [0]
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  const lineOf = at => {
    let [low, high] = [0, starts.length - 1]
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (starts[middle] <= at) low = middle
      else high = middle - 1
    }
    return low + 1
  }
  const items = []
  let float = null
  const code = blank(text)
  for (const match of code.matchAll(TOKENS)) {
    const { level, include, file, open, close, caption, todo, stop } = match.groups
    const line = lineOf(match.index)
    const value = () => argument(code, match.index + match[0].length)?.value ?? ''
    if (stop) break
    if (level) items.push({ kind: 'abschnitt', level: LEVELS.indexOf(SYNONYMS[level] ?? level), title: plain(value()), line })
    else if (include) items.push({ kind: 'datei', file: file.trim(), line })
    else if (todo) items.push({ kind: 'offen', title: plain(value()), line })
    else if (open && /figure|table/.test(open)) items.push((float = { kind: /figure/.test(open) ? 'abbildung' : 'tabelle', title: '', line }))
    else if (close) float = null
    else if (caption) {
      const kind = /\{(figure|table)\}/.exec(caption)?.[1]
      if (float) float.title ||= plain(value())
      else if (kind) items.push({ kind: kind === 'figure' ? 'abbildung' : 'tabelle', title: plain(value()), line })
    }
  }
  // Vermerke wie „% TODO: Quelle fehlt“ stehen in Kommentaren.
  text.split('\n').forEach((content, index) => {
    const note = /(?:^|[^\\])%+\s*(?:TODO|FIXME)\b[:\s]*(.*)/.exec(content)
    if (note) items.push({ kind: 'offen', title: note[1].trim().slice(0, 200), line: index + 1 })
  })
  return items.sort((a, b) => a.line - b.line)
}

/**
 * `texts` ordnet jedem Pfad seinen Inhalt zu. Ergebnis ist eine flache Liste in Lesereihenfolge.
 * TeX sucht eingebundene Dateien vom Ordner der Hauptdatei aus.
 */
export function structure(texts, main) {
  const items = []
  const seen = new Set()
  const walk = (file, depth) => {
    seen.add(file)
    for (const item of scan(texts.get(file))) {
      if (item.kind !== 'datei') {
        items.push({ ...item, path: file })
        continue
      }
      const target = [path.posix.dirname(main), path.posix.dirname(file)]
        .flatMap(dir => [path.posix.join(dir, `${item.file}.tex`), path.posix.join(dir, item.file)])
        .find(candidate => texts.has(candidate))
      if (!target) items.push({ kind: 'fehlt', title: item.file, path: file, line: item.line })
      else if (!seen.has(target) && depth < MAX_DEPTH) walk(target, depth + 1)
    }
  }
  if (texts.has(main)) walk(main, 0)
  return items
}
