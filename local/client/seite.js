// Gemeinsame Hilfen der eigenen Seiten.
const $ = id => document.getElementById(id)

const dunkel = matchMedia('(prefers-color-scheme: dark)')
const design = () => (document.body.dataset.theme = dunkel.matches ? 'default' : 'light')
design()
dunkel.addEventListener('change', design)

/** Fragt den Dienst. Mit `body` wird es eine Änderung. */
const ask = (url, body) => request(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})

/** Schickt eine Datei. Ihr Name steht im Kopf der Anfrage. */
const send = (url, file) => request(url, { method: 'POST', headers: { 'Content-Type': 'application/zip', 'X-Dateiname': encodeURIComponent(file.name) }, body: file })

async function request(url, options) {
  const answer = await fetch(url, options).catch(() => {
    throw new Error('Keine Verbindung zu Typenook. Läuft das Startfenster noch?')
  })
  const text = await answer.text()
  let value
  try {
    value = JSON.parse(text)
  } catch {
    value = { message: text }
  }
  if (!answer.ok) throw Object.assign(new Error(value.message), { status: answer.status })
  return value
}

function say(text) {
  $('meldung').textContent = text ?? ''
  $('meldung').hidden = !text
  if (text) $('meldung').scrollIntoView({ block: 'nearest' })
}

/** Führt eine Aktion aus, sperrt solange den Knopf und zeigt Fehler an. */
async function during(button, label, action) {
  const before = button.textContent
  button.disabled = true
  button.textContent = label
  say()
  try {
    await action()
  } catch (error) {
    say(error.message)
  } finally {
    button.disabled = false
    button.textContent = before
  }
}
