// Seite „Über Typenook“: Version, Fenster, Updates und Lizenzen.
;(function () {
  const TITLES = {
    'AGPL-3.0.txt': 'Lizenz von Typenook (AGPL-3.0)',
    'oberflaeche.txt': 'Bestandteile der Oberfläche mit Lizenztexten',
    'programme.txt': 'TeX, Node und weitere Programme mit Lizenzen',
  }

  function updates({ moeglich, grund, bereit, vorige }, restart) {
    $('stand').textContent = bereit
      ? `Version ${bereit} ist eingerichtet und gilt ab dem nächsten Start.${restart ? '' : ' Bitte das Startfenster schließen und Typenook neu starten.'}`
      : (grund ?? 'Wähle die Update-Datei aus, die du bekommen hast. Nicht entpacken.')
    $('einspielen').hidden = !moeglich || !!bereit
    $('neustart').hidden = !bereit || !restart
    $('zurueck').hidden = !vorige || !!bereit
    $('zurueck').textContent = `Zurück zu Version ${vorige}`
  }

  let restart = false
  async function refresh() {
    const { version, fenster, updates: state, neustart, texte } = await ask('/lokal/programm')
    restart = neustart
    $('version').textContent = version
    $('fenster').hidden = !fenster.moeglich.length
    $('wahl').replaceChildren(new Option('meinem gewohnten Browser', ''), ...fenster.moeglich.map(({ id, name }) => new Option(`einem eigenen Fenster (${name})`, id)))
    $('wahl').value = fenster.wahl
    updates(state, restart)
    $('texte').replaceChildren(
      ...texte.map(name => {
        const item = document.createElement('li')
        const title = TITLES[name] ?? (name.includes('Quellcode') ? `Quellcode herunterladen (${name})` : name)
        item.append(Object.assign(document.createElement('a'), { href: `/lokal/lizenzen/${encodeURIComponent(name)}`, textContent: title, target: name.endsWith('.txt') ? '_blank' : '' }))
        return item
      })
    )
  }

  $('wahl').onchange = () => ask('/lokal/programm/fenster', { wahl: $('wahl').value }).then(() => say(), error => say(error.message))

  $('einspielen').onsubmit = event => {
    event.preventDefault()
    during(event.submitter, 'Prüft und richtet ein …', async () => {
      updates(await send('/lokal/programm/update', $('datei').files[0]), restart)
      $('einspielen').reset()
    })
  }

  $('zurueck').onclick = () => {
    if (!confirm('Zur vorigen Version wechseln? Projekte und Einstellungen bleiben.')) return
    during($('zurueck'), 'Wechselt …', async () => {
      const state = await ask('/lokal/programm/zurueck', {})
      setTimeout(() => updates(state, restart)) // nach during(), das die alte Beschriftung zurücksetzt
    })
  }

  $('neustart').onclick = () =>
    during($('neustart'), 'Startet neu …', async () => {
      await ask('/lokal/programm/neustart', {})
      document.querySelector('main').replaceChildren('Typenook startet neu und öffnet sich gleich in einem neuen Fenster. Dieses hier kannst du schließen.')
    })

  refresh().then(() => location.hash && document.querySelector(location.hash)?.scrollIntoView(), error => say(error.message))
})()
