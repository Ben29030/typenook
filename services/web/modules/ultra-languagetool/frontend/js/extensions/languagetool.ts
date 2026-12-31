import { ensureSyntaxTree, language } from '@codemirror/language'
import {
  EditorState,
  type Extension,
  StateEffect,
  StateField,
} from '@codemirror/state'
import {
  closeHoverTooltips,
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view'
import { postJSON } from '@/infrastructure/fetch-json'
import getMeta from '@/utils/meta'
import {
  addLearnedWord,
  addLearnedWordEffect,
  learnedWords,
} from '@/features/source-editor/extensions/spelling/learned-words'
import { misspelledWordsField } from '@/features/source-editor/extensions/spelling/misspelled-words'
import { getSpellCheckLanguage } from '@/features/source-editor/extensions/spelling'
import { blocksInRange, type Block } from './annotation'

const DEBOUNCE_MS = 1000
const RETRY_MS = 60000
const MAX_BLOCK_LENGTH = 15000
const MAX_CACHE_ENTRIES = 2000
const IGNORED_STORAGE_KEY = 'ultra-languagetool.ignored'

type ApiMatch = {
  offset: number
  length: number
  message: string
  replacements: string[]
  ruleId: string
  issueType: string
}

type Issue = ApiMatch & { from: number; to: number; word: string }

const cache = new Map<string, ApiMatch[]>()

function loadIgnored(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(IGNORED_STORAGE_KEY) || '[]'))
  } catch {
    return new Set()
  }
}

const ignored = loadIgnored()
const ignoreKey = (issue: Issue) => `${issue.ruleId}\0${issue.word}`

function isVisibleIssue(issue: Issue) {
  return (
    !ignored.has(ignoreKey(issue)) &&
    !(issue.issueType === 'misspelling' && learnedWords.global.has(issue.word))
  )
}

const setIssues = StateEffect.define<{ blocks: Block[]; issues: Issue[] }>()
const clearIssues = StateEffect.define<null>()
const hideIssues = StateEffect.define<(issue: Issue) => boolean>()

function markClass(issue: Issue) {
  if (issue.issueType === 'misspelling') return 'ol-cm-lt-spelling'
  // Viele deutsche Grammatikregeln tragen keinen eigenen Typ, daher nur Stil ausnehmen.
  if (['style', 'typographical', 'locale-violation'].includes(issue.issueType)) {
    return 'ol-cm-lt-style'
  }
  return 'ol-cm-lt-grammar'
}

const issuesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, transaction) {
    if (transaction.docChanged) {
      marks = marks
        .update({
          filter: (from, to) => !transaction.changes.touchesRange(from, to),
        })
        .map(transaction.changes)
    }
    for (const effect of transaction.effects) {
      if (effect.is(clearIssues)) {
        marks = Decoration.none
      } else if (effect.is(setIssues)) {
        const { blocks, issues } = effect.value
        marks = marks.update({
          filter: from =>
            !blocks.some(block => from >= block.from && from <= block.to),
          add: issues.map(issue =>
            Decoration.mark({ class: markClass(issue), issue }).range(
              issue.from,
              issue.to
            )
          ),
          sort: true,
        })
      } else if (effect.is(hideIssues)) {
        marks = marks.update({
          filter: (from, to, mark) => !effect.value(mark.spec.issue),
        })
      } else if (effect.is(addLearnedWordEffect)) {
        marks = marks.update({
          filter: (from, to, mark) =>
            !(
              mark.spec.issue.issueType === 'misspelling' &&
              mark.spec.issue.word === effect.value
            ),
        })
      }
    }
    return marks
  },
})

/** Wörter, die Hunspell schon rot markiert, sollen nicht doppelt unterstrichen sein. */
function coveredByHunspell(state: EditorState, from: number, to: number) {
  const misspelled = state.field(misspelledWordsField, false)
  let covered = false
  misspelled?.between(from, to, (markFrom, markTo) => {
    if (markFrom < to && markTo > from) {
      covered = true
      return false
    }
  })
  return covered
}

const shownIssues = EditorView.decorations.compute(
  [issuesField, misspelledWordsField],
  state =>
    state.field(issuesField).update({
      filter: (from, to, mark) =>
        !(
          mark.spec.issue.issueType === 'misspelling' &&
          coveredByHunspell(state, from, to)
        ),
    })
)

function toIssues(block: Block, matches: ApiMatch[]): Issue[] {
  const issues: Issue[] = []
  for (const match of matches) {
    const start = match.offset
    const end = match.offset + match.length
    // Treffer, die LaTeX-Befehle berühren, ließen sich nicht sicher ersetzen.
    if (
      match.length > 0 &&
      block.spans.some(([from, to]) => start >= from && end <= to)
    ) {
      const issue = {
        ...match,
        from: block.from + start,
        to: block.from + end,
        word: block.text.slice(start, end),
      }
      if (isVisibleIssue(issue)) issues.push(issue)
    }
  }
  return issues
}

const checker = ViewPlugin.fromClass(
  class {
    timer: number | undefined
    running = false
    destroyed = false
    stopped = false
    languageCode: string | undefined

    constructor(readonly view: EditorView) {
      this.languageCode = getSpellCheckLanguage(view.state)
      this.schedule()
    }

    update(update: ViewUpdate) {
      const languageCode = getSpellCheckLanguage(update.state)
      if (languageCode !== this.languageCode) {
        this.languageCode = languageCode
        this.stopped = false
        // dispatch ist während eines Updates nicht erlaubt
        queueMicrotask(() => {
          if (!this.destroyed) {
            this.view.dispatch({ effects: clearIssues.of(null) })
          }
        })
        this.schedule()
      } else if (update.docChanged || update.viewportChanged) {
        this.schedule()
      }
    }

    schedule(delay = DEBOUNCE_MS) {
      window.clearTimeout(this.timer)
      this.timer = window.setTimeout(() => this.run(), delay)
    }

    currentBlocks() {
      const { state, visibleRanges } = this.view
      if (state.facet(language)?.name !== 'latex') return []
      if (visibleRanges.length === 0) return []
      const from = visibleRanges[0].from
      const to = visibleRanges[visibleRanges.length - 1].to
      if (!ensureSyntaxTree(state, Math.min(state.doc.length, to + 2000), 100)) {
        return null
      }
      return blocksInRange(state, from, to, MAX_BLOCK_LENGTH)
    }

    /** Neu berechnet nach jeder Antwort, weil sich das Dokument geändert haben kann. */
    async run() {
      if (this.running || this.destroyed || this.stopped) return
      if (!this.languageCode) return
      this.running = true
      try {
        while (!this.destroyed && !this.stopped) {
          const blocks = this.currentBlocks()
          if (blocks === null) {
            this.schedule()
            return
          }
          const languageCode = this.languageCode
          const key = (block: Block) => `${languageCode}\0${block.text}`
          const missing = blocks.find(block => !cache.has(key(block)))
          const ready = blocks.filter(block => cache.has(key(block)))
          this.view.dispatch({
            effects: setIssues.of({
              blocks: ready,
              issues: ready.flatMap(block =>
                toIssues(block, cache.get(key(block))!)
              ),
            }),
          })
          if (!missing) return
          const { matches } = await postJSON<{ matches: ApiMatch[] }>(
            `/project/${getMeta('ol-project_id')}/languagetool/check`,
            { body: { language: languageCode, annotation: missing.segments } }
          )
          if (cache.size >= MAX_CACHE_ENTRIES) {
            cache.delete(cache.keys().next().value!)
          }
          cache.set(key(missing), matches)
        }
      } catch (error: any) {
        const status = error?.response?.status
        if (status === 400 || status === 401 || status === 403) {
          // Sprache nicht unterstützt oder kein Zugriff: Hunspell bleibt aktiv.
          this.stopped = true
        } else {
          this.schedule(RETRY_MS)
        }
      } finally {
        this.running = false
      }
    }

    destroy() {
      this.destroyed = true
      window.clearTimeout(this.timer)
    }
  }
)

function createTooltipDom(view: EditorView, issue: Issue) {
  const dom = document.createElement('div')
  dom.className = 'ol-cm-lt-tooltip'
  const message = document.createElement('div')
  message.textContent = issue.message
  dom.append(message)

  const addButton = (
    label: string,
    className: string,
    action: () => void
  ) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = className
    button.textContent = label
    button.addEventListener('mousedown', event => event.preventDefault())
    button.addEventListener('click', () => {
      action()
      view.dispatch({ effects: closeHoverTooltips })
      view.focus()
    })
    dom.append(button)
  }

  if (!view.state.readOnly) {
    for (const replacement of issue.replacements) {
      addButton(replacement || '(remove)', 'ol-cm-lt-replacement', () => {
        // Die Stelle kann sich verschoben haben, seit der Tooltip offen ist.
        let range: { from: number; to: number } | null = null
        view.state.field(issuesField).between(0, view.state.doc.length, (from, to, mark) => {
          if (mark.spec.issue === issue) {
            range = { from, to }
            return false
          }
        })
        if (range) {
          view.dispatch({
            changes: { ...(range as { from: number; to: number }), insert: replacement },
            userEvent: 'input.complete',
          })
        }
      })
    }
  }

  const actions = document.createElement('div')
  dom.append(actions)
  addButton('Ignore', 'ol-cm-lt-action', () => {
    ignored.add(ignoreKey(issue))
    try {
      localStorage.setItem(IGNORED_STORAGE_KEY, JSON.stringify([...ignored]))
    } catch {
      // Ohne Speicher gilt das Ignorieren nur bis zum Neuladen.
    }
    view.dispatch({
      effects: hideIssues.of(
        other => ignoreKey(other) === ignoreKey(issue)
      ),
    })
  })
  if (issue.issueType === 'misspelling') {
    addButton('Add to dictionary', 'ol-cm-lt-action', () => {
      postJSON('/spelling/learn', { body: { word: issue.word } })
        .then(() => view.dispatch(addLearnedWord(issue.word)))
        .catch(() => {})
    })
  }
  return { dom }
}

const issueTooltip = hoverTooltip(
  (view, position) => {
    let found: { from: number; to: number; issue: Issue } | null = null
    view.state.field(issuesField).between(position, position, (from, to, mark) => {
      if (!coveredByHunspell(view.state, from, to) || mark.spec.issue.issueType !== 'misspelling') {
        found = { from, to, issue: mark.spec.issue }
        return false
      }
    })
    if (!found) return null
    const { from, to, issue } = found as { from: number; to: number; issue: Issue }
    return {
      pos: from,
      end: to,
      above: true,
      create: () => createTooltipDom(view, issue),
    }
  },
  { hoverTime: 300 }
)

const theme = EditorView.baseTheme({
  '.ol-cm-lt-spelling, .ol-cm-lt-grammar, .ol-cm-lt-style': {
    textDecorationLine: 'underline',
    textDecorationStyle: 'wavy',
    textDecorationThickness: '1px',
    textDecorationSkipInk: 'none',
    textUnderlineOffset: '0.2em',
  },
  '.ol-cm-lt-spelling': { textDecorationColor: '#d9363e' },
  '.ol-cm-lt-grammar': { textDecorationColor: '#2f6fed' },
  '.ol-cm-lt-style': { textDecorationColor: '#b7791f' },
  '.cm-tooltip .ol-cm-lt-tooltip': {
    maxWidth: '360px',
    padding: '8px',
    fontFamily: 'var(--bs-body-font-family, sans-serif)',
    fontSize: '13px',
    lineHeight: '1.4',
  },
  '.ol-cm-lt-tooltip button': {
    marginTop: '6px',
    marginRight: '6px',
    padding: '1px 8px',
    borderRadius: '4px',
    border: '1px solid currentColor',
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
  },
  '.ol-cm-lt-tooltip button.ol-cm-lt-replacement': { fontWeight: '600' },
  '.ol-cm-lt-tooltip button.ol-cm-lt-action': { opacity: '0.75' },
})

// overleafModuleImports.sourceEditorExtensions erwartet `item.import.extension`.
export const extension = (): Extension => [
  issuesField,
  shownIssues,
  checker,
  issueTooltip,
  theme,
]
