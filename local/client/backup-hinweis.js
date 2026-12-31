// Zeigt in der Projektliste den Weg zu Vorlagen, Import, Backup und Programmseite. Im Editor meldet es sich nur, wenn mit dem Backup etwas nicht stimmt.
;(function () {
  const icon = path => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`
  const entry = (href, path) => {
    const link = Object.assign(document.createElement('a'), { href, innerHTML: icon(path) })
    const text = document.createElement('span')
    link.append(text)
    return { link, text }
  }
  const inEditor = !!document.querySelector('meta[name="ol-project_id"]')
  const templates = entry('/lokal/vorlagen.html', '<path d="M8 4h9l3 3v10H8z"/><path d="M4 8v12h12"/>')
  const backup = entry('/lokal/backup.html', '<path d="M4 5h16v4H4z"/><path d="M5.5 9v10h13V9"/><path d="M12 11v5m-2.5-2.5L12 16l2.5-2.5"/>')
  const imports = entry('/lokal/import.html', '<path d="M4 14v6h16v-6"/><path d="M12 4v11m-4-4 4 4 4-4"/>')
  const about = entry('/lokal/programm.html', '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5m0-8.2v.1"/>')
  templates.text.textContent = 'Eigene Vorlagen'
  imports.text.textContent = 'Projekte importieren'
  about.text.textContent = 'Über Typenook'
  backup.text.textContent = 'Backup'
  const bar = Object.assign(document.createElement('nav'), { className: 'lokal-leiste', ariaLabel: 'Typenook' })
  bar.append(templates.link, imports.link, backup.link, about.link)
  const date = time => new Date(time).toLocaleString('de', { dateStyle: 'short', timeStyle: 'short' })
  let box
  let dismissed

  // React baut die Seitenleiste neu auf, etwa beim Wechsel in den Papierkorb. Auf schmalen Fenstern gibt es sie nicht.
  function place() {
    const side = document.querySelector('.ds-nav-sidebar-lower')
    const target = side?.offsetParent ? side : document.body
    if (bar.parentElement !== target) target.prepend(bar)
  }
  if (!inEditor) {
    place()
    addEventListener('resize', place)
    new MutationObserver(place).observe(document.getElementById('project-list-root'), { childList: true, subtree: true })
  }

  function warn(text) {
    if (dismissed === text) return
    box?.remove()
    box = Object.assign(document.createElement('div'), { className: 'lokal-hinweis', role: 'alert' })
    const link = Object.assign(document.createElement('a'), { href: '/lokal/backup.html', target: '_blank', textContent: 'Backup ansehen' })
    const message = document.createElement('p')
    message.append(text, ' ', link)
    const button = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Schließen' })
    button.onclick = () => {
      dismissed = text
      box.remove()
    }
    box.append(message, button)
    document.body.append(box)
  }

  async function check() {
    let status
    try {
      status = await (await fetch('/lokal/backup/status')).json()
    } catch {
      return // ohne Verbindung meldet sich die Oberfläche selbst
    }
    const { configured, error, lastOk } = status
    const last = lastOk ? `Letztes vollständiges Backup: ${date(lastOk)}` : 'Es gibt noch kein vollständiges Backup.'
    if (inEditor) {
      if (error) warn(`Backup fehlgeschlagen. ${error} ${last}`)
      else box?.remove()
      return
    }
    backup.link.classList.toggle('lokal-backup-fehler', !!error)
    backup.text.textContent = configured ? 'Backup' : 'Backup einrichten'
    if (!configured) return
    const detail = document.createElement('small')
    detail.textContent = error ? `Fehlgeschlagen. ${error} ${last}` : lastOk ? `Zuletzt ${date(lastOk)}` : 'Läuft gerade'
    backup.text.append(detail)
  }
  check()
  setInterval(check, 60_000)
})()
