// Seite zum Übernehmen von Projekten aus ZIP-Dateien.
;(function () {
  const cell = (...content) => {
    const td = document.createElement('td')
    td.append(...content)
    return td
  }

  function show(results) {
    const good = results.filter(r => r.id).length
    $('summe').textContent = good === results.length ? `${good} ${good === 1 ? 'Projekt' : 'Projekte'} importiert` : `${good} von ${results.length} Projekten importiert`
    $('liste').replaceChildren(
      ...results.map(({ name, id, fehler }) => {
        const row = document.createElement('tr')
        const result = cell(id ? Object.assign(document.createElement('a'), { href: `/project/${id}`, textContent: 'Öffnen' }) : fehler)
        if (fehler) result.className = 'fehler'
        row.append(cell(name), result)
        return row
      })
    )
    $('ergebnis').hidden = false
  }

  $('import').onsubmit = event => {
    event.preventDefault()
    during(event.submitter, 'Importiert …', async () => {
      const results = []
      for (const file of $('dateien').files) {
        try {
          results.push(...(await send('/lokal/import', file)).projekte)
        } catch (error) {
          results.push({ name: file.name, fehler: error.message })
        }
        show(results)
      }
      $('import').reset()
      $('ergebnis').scrollIntoView({ block: 'nearest' })
    })
  }
})()
