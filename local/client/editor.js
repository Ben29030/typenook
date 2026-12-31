// Zusätze im Editor: Gliederung des ganzen Dokuments, Lesezeichen, Anführungszeichen und Hilfe bei alten Dateien.
// Nutzt nur Ereignisse, die die gebaute Oberfläche von sich aus anbietet. Bei einem Upstream-Update prüfen.
;(function () {
  const projectId = document.querySelector('meta[name="ol-project_id"]').content
  const url = `/project/${projectId}/lokal`
  const read = (key, fallback) => {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? fallback
    } catch {
      return fallback
    }
  }
  const write = (key, value) => {
    try {
      localStorage.setItem(key, JSON.stringify(value))
    } catch {} // voller oder gesperrter Speicher darf das Schreiben nicht stören
  }
  const make = (tag, props = {}, ...children) => {
    const element = Object.assign(document.createElement(tag), props)
    element.append(...children)
    return element
  }

  // --- Titel des Fensters ---
  const tidyTitle = () => {
    const tidy = document.title.replace(/ - Online LaTeX Editor /, ' – ')
    if (tidy !== document.title) document.title = tidy
  }
  new MutationObserver(tidyTitle).observe(document.head, { childList: true, subtree: true, characterData: true })

  // --- Datei und Zeile öffnen ---
  const openDocId = () => window.overleaf?.unstable?.store?.get('editor.open_doc_id')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

  async function openFile(id, path) {
    if (openDocId() === id) return true
    const entry = () => document.querySelector(`.file-tree-inner [data-file-id="${id}"]`)
    // Zugeklappte Ordner stehen nicht im Dokument. Sie werden der Reihe nach geöffnet.
    let scope = document.querySelector('.file-tree-inner')
    for (const name of path.split('/').slice(0, -1)) {
      if (entry()) break
      const folder = [...(scope?.querySelectorAll('li[role="treeitem"][aria-expanded]') ?? [])].find(item => item.getAttribute('aria-label') === name)
      if (!folder) return false
      if (folder.getAttribute('aria-expanded') === 'false') folder.querySelector('.folder-expand-collapse-button')?.click()
      await wait(50)
      scope = folder.nextElementSibling
    }
    const target = entry()
    if (!target) return false
    const opened = new Promise(resolve => {
      const done = event => {
        if (event.detail.docId !== id) return
        window.removeEventListener('doc:after-opened', done)
        resolve(true)
      }
      window.addEventListener('doc:after-opened', done)
      setTimeout(() => resolve(false), 5000)
    })
    ;(target.querySelector('.file-tree-entity-button') ?? target).click()
    return opened
  }

  async function jump({ id, path, line }) {
    if (!(await openFile(id, path))) return
    await wait(50) // die Oberfläche stellt nach dem Öffnen erst die alte Stelle wieder her
    window.dispatchEvent(new CustomEvent('editor:gotoLine', { detail: { gotoLine: line, gotoColumn: 0 } }))
    view?.focus()
  }

  // --- Gliederung ---
  const VIEWS = {
    abschnitt: { label: 'Gliederung', empty: 'Das Dokument hat noch keine Abschnitte.' },
    abbildung: { label: 'Abbildungen', empty: 'Keine Abbildungen gefunden.' },
    tabelle: { label: 'Tabellen', empty: 'Keine Tabellen gefunden.' },
    offen: { label: 'Offene Punkte', empty: 'Vermerke mit \\todo{…} oder „% TODO“ erscheinen hier.' },
    lesezeichen: { label: 'Lesezeichen', empty: 'Strg+F2 setzt ein Lesezeichen in der aktuellen Zeile. F2 springt zum nächsten, Umschalt+F2 zum vorigen.' },
  }
  const NAMES = { abschnitt: 'Abschnitt', abbildung: 'Abbildung', tabelle: 'Tabelle', offen: 'Offener Punkt' }
  let structure = { hauptdatei: null, eintraege: [], alteKodierung: [], zotero: [] }
  let cursorLine = 1
  let shown = 'abschnitt'

  const list = make('ul')
  const sources = make('footer', { hidden: true })
  const empty = make('p')
  const choice = make('select', { ariaLabel: 'Anzeigen' }, ...Object.entries(VIEWS).map(([value, { label }]) => make('option', { value, textContent: label })))
  choice.onchange = () => {
    shown = choice.value
    render()
  }
  const panel = make('section', { className: 'lokal-aufbau', ariaLabel: 'Aufbau des Dokuments' }, make('header', {}, make('h4', { textContent: 'Dokument' }), choice), empty, list, sources)

  function render() {
    const items =
      shown === 'lesezeichen'
        ? Object.entries(bookmarks).flatMap(([id, { path, lines }]) => lines.map(({ line, text }) => ({ id, path, line, title: text })))
        : structure.eintraege.filter(item => item.kind === shown || (shown === 'abschnitt' && item.kind === 'fehlt'))
    const top = Math.min(...items.filter(item => item.kind === 'abschnitt').map(item => item.level))
    let depth = 0
    list.replaceChildren(
      ...items.map(item => {
        if (item.kind === 'abschnitt') depth = item.level - top
        const button = make('button', { type: 'button' }, item.title || `${NAMES[item.kind] ?? 'Zeile'} ohne Titel`)
        button.style.setProperty('--tiefe', shown === 'abschnitt' ? depth : 0)
        if (item.kind === 'fehlt') {
          button.className = 'fehlt'
          button.textContent = `Datei fehlt: ${item.title}`
        }
        if (shown !== 'abschnitt') button.append(make('br'), make('small', { textContent: `${item.path}, Zeile ${item.line}` }))
        button.title = `${item.path}, Zeile ${item.line}`
        button.onclick = () => jump(item)
        button.item = item
        return make('li', {}, button)
      })
    )
    empty.textContent = shown !== 'lesezeichen' && !structure.hauptdatei ? 'Keine Hauptdatei mit \\documentclass gefunden.' : VIEWS[shown].empty
    empty.hidden = items.length > 0
    mark()
  }

  /** Hebt den Abschnitt hervor, in dem der Cursor steht. */
  function mark() {
    const id = openDocId()
    let current
    if (shown === 'abschnitt') for (const { firstChild: button } of list.children) if (button.item.id === id && button.item.line <= cursorLine) current = button
    const before = list.querySelector('[aria-current]')
    if (before === current) return
    before?.removeAttribute('aria-current')
    current?.setAttribute('aria-current', 'true')
    current?.scrollIntoView({ block: 'nearest' })
  }

  // React baut die Leiste neu auf, wenn man sie schließt und wieder öffnet.
  function place() {
    const container = document.querySelector('.file-outline-panel .outline-container')
    if (!container || panel.parentElement === container) return
    container.closest('.file-outline-panel').classList.add('lokal-gliederung')
    container.append(panel)
  }

  let timer
  const refreshSoon = () => {
    clearTimeout(timer)
    timer = setTimeout(refresh, 1200)
  }
  async function refresh() {
    const answer = await fetch(`${url}/struktur`).catch(() => null)
    if (!answer?.ok) return
    structure = await answer.json()
    render()
    renderSources()
    offerConversion()
  }
  window.addEventListener('doc:changed', refreshSoon)
  window.addEventListener('doc:after-opened', refreshSoon)
  window.addEventListener('reference:added', refreshSoon) // nach „Neue Datei“, „Von Zotero“

  // --- Quellen aus Zotero ---
  const messages = new Map() // Kennung → { text, fehler, ersetzen, wartet }
  const time = new Intl.DateTimeFormat('de', { day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })

  function renderSources() {
    sources.hidden = !structure.zotero.length
    sources.replaceChildren(
      ...structure.zotero.map(item => {
        const message = messages.get(item.id) ?? {}
        const button = make('button', { type: 'button', disabled: !!message.wartet, textContent: message.wartet ? 'Lädt…' : message.ersetzen ? 'Trotzdem ersetzen' : 'Neu abrufen' })
        button.setAttribute('aria-label', `${item.path}: ${button.textContent}`)
        button.onclick = () => fetchSources(item, !!message.ersetzen)
        const text = make('small', { role: 'status', textContent: message.text ?? `Stand ${time.format(new Date(item.stand))}` })
        text.classList.toggle('fehler', !!message.fehler)
        return make('div', {}, item.path, make('small', { textContent: `Zotero: ${item.name}` }), button, text)
      })
    )
  }

  async function fetchSources({ id }, ersetzen) {
    const show = message => {
      messages.set(id, message)
      renderSources()
    }
    show({ wartet: true, text: 'Zotero wird gelesen' })
    const answer = await fetch(`${url}/zotero/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ersetzen }) }).catch(() => null)
    const result = await answer?.json().catch(() => null)
    if (!answer?.ok || !result) return show({ fehler: true, text: result?.message ?? 'Keine Verbindung zu Typenook. Läuft das Startfenster noch?' })
    if (result.geaendert) return show({ ersetzen: true, fehler: true, text: 'Die Datei wurde seitdem geändert. Die jetzige Fassung bleibt im Verlauf.' })
    const count = `${result.anzahl} ${result.anzahl === 1 ? 'Quelle' : 'Quellen'}`
    show({ text: result.neu ? `Aktualisiert, ${count}` : `Schon aktuell, ${count}` })
    refreshSoon()
  }

  // --- Dateien in alter Windows-Kodierung ---
  let asked = ''
  function offerConversion() {
    const files = structure.alteKodierung
    if (!files.length || asked === files.join()) return
    asked = files.join()
    const convert = make('button', { type: 'button', className: 'haupt', textContent: 'Umwandeln' })
    const later = make('button', { type: 'button', textContent: 'Später' })
    const text = make('p', {
      textContent: `${files.length === 1 ? `„${files[0]}“ ist` : `${files.length} Dateien sind`} in einer alten Windows-Kodierung gespeichert, wie sie TeXnicCenter früher verwendet hat. Nach dem Umwandeln in UTF-8 lassen sie sich hier bearbeiten. Die alte Fassung bleibt im Verlauf.`,
    })
    const box = make('div', { className: 'lokal-hinweis', role: 'status' }, text, convert, later)
    later.onclick = () => box.remove()
    convert.onclick = async () => {
      convert.disabled = later.disabled = true
      const answer = await fetch(`${url}/umwandeln`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => null)
      if (answer?.ok) return location.reload() // so öffnet sich die Hauptdatei, die vorher niemand lesen konnte
      text.textContent = 'Das Umwandeln hat nicht geklappt. Ist eine der Dateien noch in einem anderen Programm geöffnet?'
      convert.disabled = later.disabled = false
    }
    document.body.append(box)
  }

  // --- Lesezeichen und Anführungszeichen im Editor ---
  const BOOKMARKS = `ultraleaf.lesezeichen.${projectId}`
  let bookmarks = read(BOOKMARKS, {})
  let view

  const QUOTES = { aus: null, deutsch: ['„', '“'], babel: ['"`', '"\''], englisch: ['``', "''"] }
  const LABELS = { aus: 'Nicht ersetzen', deutsch: '„Text“', babel: '"`Text"\' (babel)', englisch: "``Text''" }

  window.addEventListener('UNSTABLE_editor:extensions', event => {
    const { CodeMirror, extensions } = event.detail
    const { Decoration, EditorSelection, EditorView, Prec, StateEffect, StateField, ViewPlugin, keymap, syntaxTree } = CodeMirror

    const setLines = StateEffect.define()
    const line = Decoration.line({ class: 'lokal-lesezeichen' })
    const field = StateField.define({
      create: () => Decoration.none,
      update(marks, transaction) {
        marks = marks.map(transaction.changes)
        for (const effect of transaction.effects) {
          if (!effect.is(setLines)) continue
          const { doc } = transaction.state
          marks = Decoration.set([...new Set(effect.value)].filter(n => n >= 1 && n <= doc.lines).sort((a, b) => a - b).map(n => line.range(doc.line(n).from)))
        }
        return marks
      },
      provide: f => EditorView.decorations.from(f),
    })
    const linesOf = state => {
      const lines = new Set()
      state.field(field).between(0, state.doc.length, from => void lines.add(state.doc.lineAt(from).number))
      return [...lines].sort((a, b) => a - b)
    }
    const save = state => {
      const id = openDocId()
      if (!id) return
      const lines = linesOf(state).map(n => ({ line: n, text: state.doc.line(n).text.trim().slice(0, 120) || 'Leere Zeile' }))
      if (lines.length) bookmarks[id] = { path: window.overleaf.unstable.store.get('editor.open_doc_name') ?? '', lines }
      else delete bookmarks[id]
      const entry = document.querySelector(`.file-tree-inner [data-file-id="${id}"]`)
      if (entry && bookmarks[id]) bookmarks[id].path = pathOf(entry)
      write(BOOKMARKS, bookmarks)
      if (shown === 'lesezeichen') render()
    }
    const toggle = target => {
      const here = target.state.doc.lineAt(target.state.selection.main.head).number
      const lines = linesOf(target.state)
      target.dispatch({ effects: setLines.of(lines.includes(here) ? lines.filter(n => n !== here) : [...lines, here]) })
      save(target.state)
      return true
    }
    const go = step => target => {
      const lines = linesOf(target.state)
      if (!lines.length) return true
      const here = target.state.doc.lineAt(target.state.selection.main.head).number
      const next = step > 0 ? (lines.find(n => n > here) ?? lines[0]) : (lines.findLast(n => n < here) ?? lines.at(-1))
      const { from } = target.state.doc.line(next)
      target.dispatch({ selection: EditorSelection.cursor(from), effects: EditorView.scrollIntoView(from, { y: 'center' }) })
      return true
    }

    const plugin = ViewPlugin.define(created => {
      view = created
      const load = () => {
        const saved = bookmarks[openDocId()]
        if (saved && view === created) created.dispatch({ effects: setLines.of(saved.lines.map(item => item.line)) })
      }
      const start = setTimeout(load, 0)
      window.addEventListener('doc:after-opened', load)
      let saving
      return {
        update(update) {
          if (update.docChanged && update.state.field(field).size) {
            clearTimeout(saving)
            saving = setTimeout(() => save(created.state), 800)
          }
          if (update.selectionSet || update.docChanged) {
            cursorLine = update.state.doc.lineAt(update.state.selection.main.head).number
            mark()
          }
        },
        destroy() {
          clearTimeout(start)
          clearTimeout(saving)
          window.removeEventListener('doc:after-opened', load)
        },
      }
    })

    const quotes = EditorView.inputHandler.of((target, from, to, text) => {
      const pair = QUOTES[read('ultraleaf.anfuehrungszeichen', 'aus')]
      if (text !== '"' || !pair || !/\.(tex|ltx)$/i.test(window.overleaf?.unstable?.store?.get('editor.open_doc_name') ?? '')) return false
      const { state } = target
      if (state.selection.ranges.length > 1) return false
      const before = state.sliceDoc(Math.max(0, from - 1), from)
      if (before === '\\') return false // \"a ist ein Umlaut
      for (let node = syntaxTree(state).resolveInner(from, -1); node; node = node.parent) if (/Math|Verb|Lst|Url|Comment|Listing/i.test(node.name)) return false
      const [open, close] = pair
      if (from !== to) {
        const selected = state.sliceDoc(from, to)
        target.dispatch({ changes: { from, to, insert: open + selected + close }, selection: EditorSelection.range(from + open.length, from + open.length + selected.length), userEvent: 'input.type' })
        return true
      }
      const insert = /^$|[\s([{–—~-]/.test(before) ? open : close
      target.dispatch({ changes: { from, to, insert }, selection: EditorSelection.cursor(from + insert.length), userEvent: 'input.type' })
      return true
    })

    extensions.push(
      field,
      plugin,
      Prec.highest(quotes),
      Prec.highest(keymap.of([{ key: 'Mod-F2', run: toggle }, { key: 'Ctrl-F2', run: toggle }, { key: 'F2', run: go(1), shift: go(-1) }])),
      EditorView.baseTheme({ '.cm-line.lokal-lesezeichen': { backgroundColor: 'color-mix(in srgb, var(--l-accent) 12%, transparent)', boxShadow: 'inset 3px 0 var(--l-accent)' } })
    )
  })

  function pathOf(entry) {
    const names = []
    for (let item = entry.closest('li[role="treeitem"]'); item; item = item.closest('ul')?.previousElementSibling?.closest?.('li[role="treeitem"]')) names.unshift(item.getAttribute('aria-label'))
    return names.join('/')
  }

  // --- Auswahl der Anführungszeichen in den Einstellungen des Editors ---
  function placeSetting() {
    for (const option of document.querySelectorAll('.ide-setting option')) if (option.textContent === 'None') option.textContent = 'Keine'
    const neighbour = document.querySelector('#setting-autoPairDelimiters')
    if (!neighbour || document.querySelector('#setting-anfuehrungszeichen')) return
    const select = make('select', { id: 'anfuehrungszeichen', className: 'ide-dropdown-setting ide-dropdown-setting-wide form-select form-select-sm' }, ...Object.entries(LABELS).map(([value, textContent]) => make('option', { value, textContent })))
    select.value = read('ultraleaf.anfuehrungszeichen', 'aus')
    select.onchange = () => write('ultraleaf.anfuehrungszeichen', select.value)
    const text = make('div', {}, make('label', { htmlFor: select.id, className: 'ide-setting-title', textContent: 'Anführungszeichen beim Tippen' }), make('div', { className: 'ide-setting-description', textContent: 'Ersetzt das gerade Zeichen " durch öffnende und schließende.' }))
    neighbour.after(make('div', { id: 'setting-anfuehrungszeichen', className: 'ide-setting' }, text, make('div', { className: 'ide-setting-input' }, select)))
  }

  let scheduled = false
  new MutationObserver(() => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      place()
      placeSetting()
    })
  }).observe(document.body, { childList: true, subtree: true })
  place()
  render()
  refresh()
})()
