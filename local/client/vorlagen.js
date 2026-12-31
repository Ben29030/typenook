// Seite für eigene Vorlagen.
;(function () {
  const options = (select, entries, value) => {
    const before = value ?? select.value
    select.replaceChildren(...entries.map(([value, text]) => new Option(text, value)))
    if (entries.some(([value]) => value === before)) select.value = before
  }

  async function refresh(template) {
    const { folder, templates, projects } = await ask('/lokal/vorlagen')
    $('ort').textContent = folder
    $('leer').hidden = !!templates.length
    $('anlegen').hidden = !templates.length
    $('speichern').hidden = !projects.length
    options($('vorlage'), templates.map(name => [name, name]), template)
    options($('projekt'), projects.map(({ id, name }) => [id, name]))
    suggest()
  }

  let suggested = ''
  function suggest() {
    const field = $('vorlagenname')
    if (field.value && field.value !== suggested) return
    field.value = suggested = $('projekt').selectedOptions[0]?.text ?? ''
  }
  $('projekt').onchange = suggest

  $('anlegen').onsubmit = event => {
    event.preventDefault()
    during(event.submitter, 'Legt an …', async () => {
      const { project_id: id } = await ask('/lokal/vorlagen/anlegen', { template: $('vorlage').value, name: $('projektname').value })
      location.href = `/project/${id}`
    })
  }

  $('loeschen').onclick = () => {
    const template = $('vorlage').value
    if (!confirm(`Vorlage „${template}“ löschen? Sie kommt in den Papierkorb von Typenook. Projekte daraus bleiben.`)) return
    during($('loeschen'), 'Löscht …', async () => {
      await ask('/lokal/vorlagen/loeschen', { template })
      await refresh()
      $('ergebnis').textContent = `Vorlage „${template}“ gelöscht.`
    })
  }

  $('speichern').onsubmit = event => {
    event.preventDefault()
    during(event.submitter, 'Speichert …', async () => {
      const name = $('vorlagenname').value.trim()
      const save = replace => ask('/lokal/vorlagen/speichern', { project: $('projekt').value, name, replace })
      try {
        await save(false)
      } catch (error) {
        if (error.status !== 409) throw error
        if (!confirm(`Die Vorlage „${name}“ gibt es schon. Ersetzen? Die alte kommt in den Papierkorb von Typenook.`)) return
        await save(true)
      }
      await refresh(name)
      $('ergebnis').textContent = `Vorlage „${name}“ gespeichert.`
      $('ergebnis').scrollIntoView({ block: 'nearest' })
    })
  }

  refresh().catch(error => say(error.message))
})()
