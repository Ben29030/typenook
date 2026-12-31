// Seite für Backup und Wiederherstellung. Schlüssel bleiben in den Feldern und werden nirgends gespeichert.
;(function () {
  const ask = (what, body) => window.ask(`/lokal/backup/${what}`, body)
  const date = time => (time ? new Date(time).toLocaleString('de', { dateStyle: 'medium', timeStyle: 'short' }) : 'noch keins')
  const cell = (text, className) => Object.assign(document.createElement('td'), { textContent: text, className: className ?? '' })

  // --- Stand ---
  let status
  function show(next, { editing = false } = {}) {
    status = next
    $('stand').hidden = !status.configured
    $('einrichten').hidden = status.configured && !editing
    $('abbrechen').hidden = !status.configured
    $('schluessel-da').hidden = !status.hasKey
    $('schluessel-neu').hidden = status.hasKey
    if (!status.configured) return
    $('zusammenfassung').textContent = status.running
      ? 'Das Backup läuft gerade.'
      : status.error
        ? `Achtung: ${status.error} Letztes vollständiges Backup: ${date(status.lastOk)}.`
        : `Alles gesichert. Zuletzt geprüft: ${date(status.lastOk)}.`
    $('zusammenfassung').className = status.error ? 'fehler' : ''
    $('ziel').textContent = `Ordner: ${status.folder}. ${status.encrypted ? 'Verschlüsselt.' : 'Nicht verschlüsselt, laut deiner Bestätigung im OneDrive deiner Firma.'}`
    $('projekte').replaceChildren(
      ...status.projects.map(({ name, last, error }) => {
        const row = document.createElement('tr')
        row.append(cell(name), cell(error ? `${date(last)}. ${error}` : date(last), error ? 'fehler' : ''))
        return row
      })
    )
  }
  async function refresh() {
    show(await ask('status'))
    if (status.running) setTimeout(() => refresh().catch(error => say(error.message)), 1500)
  }

  $('jetzt').onclick = () => during($('jetzt'), 'Sichert …', async () => show(await ask('jetzt', {})))
  $('aendern').onclick = () => {
    $('ordner').value = status.folder
    $('klartext').checked = $('firma').checked = false
    $('firma-zeile').hidden = true
    show(status, { editing: true })
  }
  $('abbrechen').onclick = () => show(status)
  $('aus').onclick = () => {
    if (confirm('Backup ausschalten? Vorhandene Backup-Dateien bleiben liegen, neue entstehen nicht mehr.')) during($('aus'), 'Schaltet aus …', async () => show(await ask('ausschalten', {})))
  }

  // --- Einrichten ---
  $('neuer-schluessel').onclick = () => {
    $('schluessel-da').hidden = true
    $('schluessel-neu').hidden = false
    $('ersetzt').hidden = false
  }
  $('erzeugen').onclick = () =>
    during($('erzeugen'), 'Erzeugt …', async () => {
      $('neu').value = (await ask('schluessel', {})).key
      $('anzeige').hidden = false
      $('neu').select()
    })
  $('kopieren').onclick = () => during($('kopieren'), 'Kopiert', () => navigator.clipboard.writeText($('neu').value).then(() => new Promise(resolve => setTimeout(resolve, 1200))))
  $('klartext').onchange = () => {
    $('firma-zeile').hidden = !$('klartext').checked
    $('firma').checked = false
  }
  $('ordner').oninput = () => {
    $('klartext').checked = $('firma').checked = false
    $('firma-zeile').hidden = true
  }
  $('einrichten').onsubmit = event => {
    event.preventDefault()
    during(event.submitter, 'Prüft …', async () => {
      const next = await ask('einrichten', { folder: $('ordner').value.trim(), key: $('bestaetigung').value.trim() || undefined, plain: $('klartext').checked, companyOneDrive: $('firma').checked })
      for (const id of ['neu', 'bestaetigung']) $(id).value = ''
      $('anzeige').hidden = $('ersetzt').hidden = true
      show(next)
      await refresh()
    })
  }

  // --- Ordnerauswahl ---
  for (const box of document.querySelectorAll('.auswahl')) {
    const field = $(box.dataset.feld)
    const open = async folder => {
      try {
        const { parent, folders } = await ask('ordner', { folder })
        const items = parent === null ? folders : [{ name: '↑ Übergeordneter Ordner', path: parent, up: true }, ...folders]
        box.replaceChildren(
          ...items.map(item => {
            const button = Object.assign(document.createElement('button'), { type: 'button', textContent: item.name })
            button.onclick = () => {
              field.value = item.path
              field.dispatchEvent(new Event('input'))
              open(item.path)
            }
            return button
          })
        )
      } catch (error) {
        say(error.message)
      }
    }
    field.onchange = () => open(field.value.trim())
    open('')
  }

  // --- Wiederherstellen ---
  const size = bytes => (bytes === undefined ? '' : `${(bytes / 1e6).toLocaleString('de', { maximumFractionDigits: 1 })} MB`)
  $('wiederherstellen').onsubmit = event => {
    event.preventDefault()
    $('ergebnis').textContent = ''
    during(event.submitter, 'Liest …', async () => {
      const key = $('schluessel').value.trim() || undefined
      const backups = await ask('liste', { folder: $('quelle').value.trim(), key })
      $('liste').hidden = !backups.length
      if (!backups.length) $('ergebnis').textContent = 'In diesem Ordner liegt kein Backup von Typenook.'
      $('liste').tBodies[0].replaceChildren(
        ...backups.map(backup => {
          const row = document.createElement('tr')
          const button = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Wiederherstellen', disabled: !!backup.error || (backup.encrypted && !key) })
          button.onclick = () =>
            during(button, 'Läuft …', async () => {
              const { id, name, template, renamed } = await ask('wiederherstellen', { file: backup.file, key })
              const link = Object.assign(document.createElement('a'), template ? { href: '/lokal/vorlagen.html', textContent: `Vorlage ${template}` } : { href: `/project/${id}`, textContent: name })
              const more = renamed.length ? ` ${renamed.length} Dateien oder Ordner haben hier einen anderen Namen, weil der alte auf diesem System nicht erlaubt ist: ${renamed.join(', ')}` : ''
              $('ergebnis').replaceChildren('Wiederhergestellt als ', link, `.${more}`)
              $('ergebnis').scrollIntoView({ block: 'nearest' })
            })
          const last = document.createElement('td')
          last.append(button)
          row.append(cell(backup.name ?? backup.error ?? 'Verschlüsselt, Schlüssel fehlt', backup.error ? 'fehler' : ''), cell(date(backup.time)), cell(size(backup.size)), last)
          return row
        })
      )
    })
  }

  refresh().catch(error => say(error.message))
})()
