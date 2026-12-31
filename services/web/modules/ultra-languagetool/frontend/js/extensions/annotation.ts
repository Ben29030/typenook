import { EditorState } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { SyntaxNodeRef } from '@lezer/common'
import { noSpellCheckProp } from '@/features/source-editor/utils/node-props'

export type Segment = { text: string } | { markup: string; interpretAs: string }

export type Block = {
  from: number
  to: number
  text: string
  segments: Segment[]
  // Textstellen relativ zum Block. Treffer außerhalb davon werden verworfen.
  spans: Array<[number, number]>
}

const STANDALONE_LINE =
  /^\s*\\(begin|end|part|chapter|section|subsection|subsubsection|paragraph|subparagraph|title|author|date|caption|maketitle|tableofcontents|bibliography|usepackage|documentclass|input|include|label)\b/
const LIST_ITEM_LINE = /^\s*\\item\b/
const PLACEHOLDER_MARKUP =
  /\$|\\\(|\\\[|\\(cite\w*|ref|eqref|autoref|cref|Cref|pageref|nameref|gls\w*)\b/
const WRAPPER_MARKUP = /\\[a-zA-Z]+\*?(\[[^\]]*\])?\{|[{}]/g
const ESCAPED_CHARACTER = /^\\([%&_#$])$/

/** Was die Grammatikprüfung anstelle eines LaTeX-Abschnitts lesen soll. */
export function interpretMarkup(markup: string): string {
  const escaped = ESCAPED_CHARACTER.exec(markup)
  if (escaped) return escaped[1]
  const code = markup.replace(/(^|[^\\])%.*$/gm, '$1')
  if (PLACEHOLDER_MARKUP.test(code)) return 'X'
  if (code.includes('~')) return ' '
  const rest = code.replace(WRAPPER_MARKUP, '')
  return /\s/.test(code) || rest.trim() ? ' ' : ''
}

function textSpans(state: EditorState, from: number, to: number) {
  const spans: Array<[number, number]> = []
  syntaxTree(state).iterate({
    from,
    to,
    enter(node: SyntaxNodeRef) {
      if (
        node.type.prop(noSpellCheckProp)?.some(context => {
          return node.matchContext(context)
        })
      ) {
        return false
      }
      if (node.type.name === 'Normal') {
        const start = Math.max(node.from, from)
        const end = Math.min(node.to, to)
        const last = spans[spans.length - 1]
        if (last && last[1] === start) {
          last[1] = end
        } else if (end > start) {
          spans.push([start, end])
        }
        return false
      }
      return true
    },
  })
  return spans
}

function buildBlock(
  state: EditorState,
  from: number,
  to: number
): Block | null {
  const spans = textSpans(state, from, to)
  if (spans.length === 0) return null
  const text = state.sliceDoc(from, to)
  const segments: Segment[] = []
  let position = from
  const addMarkup = (end: number) => {
    if (end > position) {
      const markup = state.sliceDoc(position, end)
      segments.push({ markup, interpretAs: interpretMarkup(markup) })
    }
  }
  for (const [start, end] of spans) {
    addMarkup(start)
    segments.push({ text: state.sliceDoc(start, end) })
    position = end
  }
  addMarkup(to)
  return {
    from,
    to,
    text,
    segments,
    spans: spans.map(([start, end]) => [start - from, end - from]),
  }
}

/** Zerlegt den sichtbaren Bereich in Absätze, damit nur Geändertes geprüft wird. */
export function blocksInRange(
  state: EditorState,
  from: number,
  to: number,
  maxLength: number
): Block[] {
  const { doc } = state
  const isBoundary = (text: string) => !text.trim()
  let lineNumber = doc.lineAt(from).number
  // Zurück zum Absatzanfang, damit auch ein angeschnittener Absatz ganz geprüft wird.
  while (lineNumber > 1 && !isBoundary(doc.line(lineNumber - 1).text)) {
    const previous = doc.line(lineNumber - 1).text
    if (STANDALONE_LINE.test(previous)) break
    lineNumber--
    if (LIST_ITEM_LINE.test(previous)) break
  }

  const blocks: Block[] = []
  let start: number | null = null
  let end = 0
  const flush = () => {
    if (start !== null && end - start <= maxLength) {
      const block = buildBlock(state, start, end)
      if (block) blocks.push(block)
    }
    start = null
  }
  for (; lineNumber <= doc.lines; lineNumber++) {
    const line = doc.line(lineNumber)
    if (isBoundary(line.text)) {
      flush()
    } else if (STANDALONE_LINE.test(line.text)) {
      flush()
      start = line.from
      end = line.to
      flush()
    } else {
      if (LIST_ITEM_LINE.test(line.text)) flush()
      if (start === null) start = line.from
      end = line.to
    }
    if (line.from > to && start === null) break
  }
  flush()
  return blocks
}
