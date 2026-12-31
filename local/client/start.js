// Erste Seite nach dem Start. Kennt der Browser den Namen typenook.localhost, geht es dort weiter, sonst unter 127.0.0.1.
;(async function () {
  const meta = name => document.querySelector(`meta[name="${name}"]`)?.content
  const MARK = 'ultraleaf.umzug'

  // Lesezeichen, Aufteilung und offene Tabs hängen im Browser an der Adresse. Beim ersten Mal kommen sie mit.
  const moved = meta('umzug')
  try {
    if (moved && !localStorage.getItem(MARK)) {
      for (const [key, value] of Object.entries(JSON.parse(moved))) if (localStorage.getItem(key) === null) localStorage.setItem(key, value)
      localStorage.setItem(MARK, new Date().toISOString())
    }
  } catch {} // Ohne diese Angaben fehlt nur Bequemlichkeit

  const target = meta('ziel')
  try {
    if (target && (await fetch(`${target}/lokal/da`, { cache: 'no-store', signal: AbortSignal.timeout(4000) })).ok) {
      const answer = await fetch('/lokal/umzug', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eintraege: { ...localStorage } }) })
      if (answer.ok) return location.replace((await answer.json()).url)
    }
  } catch {} // Name unbekannt oder gesperrt
  location.replace('/project')
})()
