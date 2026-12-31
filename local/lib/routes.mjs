import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP, ME, PROGRAM_ID } from './config.mjs'
import { browsers } from './fenster.mjs'
import { importBundle, importZip } from './einlesen.mjs'
import { checkName, isIgnored, newId, UserError } from './files.mjs'
import { docMetadata } from './metadata.mjs'
import { USER } from './page.mjs'
import { LOCAL_USER_ID } from './projects.mjs'
import { writeZip } from './zip.mjs'

const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'services', 'web', 'app', 'templates', 'project_files')
const COMPILERS = ['pdflatex', 'lualatex', 'xelatex', 'latex']
const OWNER = { _id: LOCAL_USER_ID, first_name: USER.first_name, last_name: USER.last_name, email: USER.email }

// Verfasser im Verlauf und bei Kommentaren, so wie ihn die Oberfläche erwartet
const AUTHOR = { id: LOCAL_USER_ID, email: USER.email, first_name: USER.first_name, last_name: '' }
const OTHER_PROGRAM = { id: PROGRAM_ID, email: '', first_name: 'Anderes Programm', last_name: '' }
const authors = by =>
  by.map(who => (who === ME ? AUTHOR : OTHER_PROGRAM))
const withUsers = ({ by, ...meta }) => ({ ...meta, users: authors(by) })
const label = l => ({ ...l, user_id: LOCAL_USER_ID, user_display_name: USER.first_name })
const versionOf = value => {
  const version = Number(value)
  if (!Number.isInteger(version) || version < 0) throw new UserError('Ungültige Version')
  return version
}

// `:id` ist eine 24-stellige Kennung, `:rest` der ganze übrige Pfad.
const route = (method, pattern, handler) => [
  method,
  new RegExp(`^${pattern.replace(/\./g, '\\.').replace(/:rest/g, '(.+)').replace(/:id/g, '([0-9a-f]{24})').replace(/(?<!\?):\w+/g, '([^/]+)')}/?$`, 'i'),
  handler,
]
const inProject = (method, pattern, handler) =>
  route(method, `/project/:id${pattern}`, async context => {
    const [id, ...params] = context.params
    return handler({ ...context, params, project: await context.projects.get(id) })
  })

async function listProjects(projects) {
  const all = await projects.list()
  return Promise.all(
    all.map(async project => {
      const { files } = await project.run(() => project.scan())
      const newest = files.reduce((max, f) => Math.max(max, f.stat.mtimeMs), 0) || (await fs.stat(project.dir)).mtimeMs
      const user = { id: LOCAL_USER_ID, email: USER.email, firstName: USER.first_name, lastName: USER.last_name }
      return {
        id: project.id,
        name: project.name,
        archived: !!project.state.archived,
        trashed: !!project.state.trashed,
        accessLevel: 'owner',
        source: 'owner',
        lastUpdated: new Date(newest).toISOString(),
        lastUpdatedBy: user,
        owner: user,
      }
    })
  )
}

const created = project => ({ project_id: project.id, name: project.name, lastUpdated: new Date(), owner_ref: LOCAL_USER_ID, owner: OWNER })

async function zipProject(project, prefix = '') {
  const { files } = await project.run(() => project.scan())
  return Promise.all(files.map(async f => ({ path: prefix + f.path, bytes: await fs.readFile(path.join(project.dir, f.path)), date: f.stat.mtime })))
}

const withAuthor = message => ({ ...message, user: AUTHOR })
const tracking = project => ({ [LOCAL_USER_ID]: !!project.state.trackChanges })

/** Dokument zu einer Kennung samt Schreibzugriff auf seine Anmerkungen. */
const inNotes = (project, id, action) =>
  project.run(async () => {
    const doc = await project.doc(id)
    action(doc.notes)
    await doc.saveNotes()
  })

function setFlag(key, value) {
  return async ({ project }) => {
    project.state[key] = value
    if (value) project.state[key === 'archived' ? 'trashed' : 'archived'] = false
    await project.save()
    return {}
  }
}

const tagById = (projects, id) => {
  const tag = projects.shared.tags.find(t => t._id === id)
  if (!tag) throw new UserError('Nicht gefunden', 404)
  return tag
}

export const routes = [
  route('GET', '/', ({ res }) => void res.writeHead(302, { Location: '/project' }).end()),
  route('GET', '/project(?:/(?:owned|shared|archived|trashed))?', async ({ server, res, pages, projects, origin }) => {
    const all = await listProjects(projects)
    server.html(res, pages.list({ totalSize: all.length, projects: all }, origin))
  }),
  route('POST', '/api/project', async ({ projects }) => {
    const all = await listProjects(projects)
    return { totalSize: all.length, projects: all }
  }),
  route('GET', '/user/projects', async ({ projects }) => ({
    projects: (await projects.list()).filter(p => !p.state.archived && !p.state.trashed).map(p => ({ _id: p.id, name: p.name, accessLevel: 'owner' })),
  })),

  // --- Projekte anlegen und verwalten ---
  route('POST', '/project/new', async ({ projects, body }) => {
    const { projectName, template } = await body()
    const name = checkName(projectName?.trim())
    const project = await projects.create(name, async dir => {
      if (template === 'example') await fs.cp(path.join(TEMPLATES, 'example-project'), dir, { recursive: true })
      else await fs.copyFile(path.join(TEMPLATES, 'mainbasic.tex'), path.join(dir, 'main.tex'))
      const main = path.join(dir, 'main.tex')
      const now = new Date()
      const values = { project_name: name.replace(/[\\{}%$#&_^~]/g, ' '), month: now.toLocaleString('en', { month: 'long' }), year: now.getFullYear() }
      const content = (await fs.readFile(main, 'utf8')).replace(/<%= *([\w.]+) *%>/g, (_, key) => values[key] ?? '')
      await fs.writeFile(main, content.replace(/\\author\{\s*\}/, '\\author{}'))
    })
    return created(project)
  }),
  route('POST', '/project/new/upload', async ({ projects, body }) => {
    const form = await body()
    const upload = form.get('qqfile')
    if (!(upload instanceof Blob)) throw new UserError('Es fehlt die ZIP-Datei.', 422)
    const name = checkName(String(form.get('name') ?? upload.name).replace(/\.zip$/i, '').trim())
    const project = await importZip(projects, Buffer.from(await upload.arrayBuffer()), name)
    return { success: true, project_id: project.id }
  }),
  inProject('POST', '/clone', async ({ projects, project, body }) => {
    const { projectName, tags = [] } = await body()
    const { files, notes } = await project.run(async () => ({ files: (await project.scan()).files, notes: await project.exportNotes() }))
    const { compiler, spellCheckLanguage, rootDocId, trackChanges, entities, parked, zotero } = structuredClone(project.state)
    const copy = await projects.create(
      checkName(projectName?.trim()),
      async dir => {
        for (const file of files) await fs.cp(path.join(project.dir, file.path), path.join(dir, file.path))
      },
      // Kennungen gelten nur innerhalb eines Projekts. Mit denselben passen Kommentare und Hauptdatei auch in der Kopie.
      { compiler, spellCheckLanguage, rootDocId, trackChanges, entities, parked, zotero },
      notes
    )
    for (const { id } of tags) tagById(projects, id).project_ids.push(copy.id)
    if (tags.length) await projects.saveShared()
    return created(copy)
  }),
  inProject('POST', '/rename', async ({ project, body }) => rename(project, (await body()).newProjectName)),
  inProject('POST', '/archive', setFlag('archived', true)),
  inProject('DELETE', '/archive', setFlag('archived', false)),
  inProject('POST', '/trash', setFlag('trashed', true)),
  inProject('DELETE', '/trash', setFlag('trashed', false)),
  inProject('DELETE', '', async ({ projects, compiler, project }) => {
    await compiler.clear(project)
    await projects.remove(project)
    for (const tag of projects.shared.tags) tag.project_ids = tag.project_ids.filter(id => id !== project.id)
    await projects.saveShared()
    return {}
  }),
  inProject('GET', '/download/zip', async ({ server, res, project }) =>
    server.file(res, `${project.name}.zip`, await writeZip(await zipProject(project)), { download: true })),
  route('GET', '/project/download/zip', async ({ server, res, projects, query }) => {
    const chosen = await Promise.all((query.get('project_ids') ?? '').split(',').map(id => projects.get(id)))
    const files = (await Promise.all(chosen.map(p => zipProject(p, `${p.name}/`)))).flat()
    await server.file(res, 'Typenook-Projekte.zip', await writeZip(files), { download: true })
  }),

  // --- Schlagwörter ---
  route('POST', '/tag', async ({ projects, body }) => {
    const { name, color } = await body()
    const tag = { _id: newId(), user_id: LOCAL_USER_ID, name: String(name).slice(0, 50), color, project_ids: [] }
    projects.shared.tags.push(tag)
    await projects.saveShared()
    return tag
  }),
  route('POST', '/tag/:id/(?:edit|rename)', async ({ projects, params, body }) => {
    const { name, color } = await body()
    Object.assign(tagById(projects, params[0]), { name: String(name).slice(0, 50), ...(color && { color }) })
    await projects.saveShared()
  }),
  route('DELETE', '/tag/:id', async ({ projects, params }) => {
    projects.shared.tags = projects.shared.tags.filter(t => t._id !== params[0])
    await projects.saveShared()
  }),
  route('POST', '/tag/:id/projects', async ({ projects, params, body }) => {
    const tag = tagById(projects, params[0])
    tag.project_ids = [...new Set([...tag.project_ids, ...(await body()).projectIds])]
    await projects.saveShared()
  }),
  route('POST', '/tag/:id/projects/remove', async ({ projects, params, body }) => {
    const { projectIds } = await body()
    const tag = tagById(projects, params[0])
    tag.project_ids = tag.project_ids.filter(id => !projectIds.includes(id))
    await projects.saveShared()
  }),
  route('DELETE', '/tag/:id/project/:id', async ({ projects, params }) => {
    const tag = tagById(projects, params[0])
    tag.project_ids = tag.project_ids.filter(id => id !== params[1])
    await projects.saveShared()
  }),

  // --- Editor ---
  inProject('GET', '', ({ server, res, pages, origin, project }) => server.html(res, pages.editor(project, origin))),
  inProject('GET', '/(detacher|detached)', ({ server, res, pages, origin, project, params }) => server.html(res, pages.editor(project, origin, params[0]))),
  inProject('POST', '/settings', async ({ project, body }) => {
    const change = await body()
    if (change.name !== undefined) await rename(project, change.name)
    const { state } = project
    if (change.compiler !== undefined) {
      if (!COMPILERS.includes(change.compiler)) throw new UserError('Unbekannter Compiler')
      state.compiler = change.compiler
      project.emit('compilerUpdated', change.compiler)
    }
    if (change.spellCheckLanguage !== undefined) {
      state.spellCheckLanguage = String(change.spellCheckLanguage)
      project.emit('spellCheckLanguageUpdated', state.spellCheckLanguage)
    }
    if (change.rootDocId !== undefined) {
      project.pathOf(change.rootDocId)
      state.rootDocId = change.rootDocId
      project.emit('rootDocUpdated', change.rootDocId)
    }
    if (change.mainBibliographyDocId !== undefined) {
      state.mainBibliographyDocId = change.mainBibliographyDocId || undefined
      project.emit('mainBibliographyDocUpdated', state.mainBibliographyDocId)
    }
    if (change.referenceFormat !== undefined) {
      state.referenceFormat = change.referenceFormat
      project.emit('referenceFormatUpdated', change.referenceFormat)
    }
    await project.save()
  }),
  inProject('GET', '/entities', async ({ project }) => {
    const { files } = await project.run(() => project.scan())
    return { project_id: project.id, entities: files.map(f => ({ path: `/${f.path}`, type: f.isDoc ? 'doc' : 'file' })) }
  }),
  // --- Zusätze im Editor, siehe client/editor.js ---
  inProject('GET', '/lokal/struktur', ({ project }) => project.run(() => project.structure())),
  inProject('POST', '/lokal/umwandeln', async ({ project }) => ({ dateien: await project.convertLegacy() })),

  inProject('GET', '/metadata', async ({ project }) => {
    const projectMeta = await project.run(async () => {
      const { files } = await project.scan()
      const texts = files.filter(f => f.isDoc)
      return Object.fromEntries(await Promise.all(texts.map(async f => [f._id, docMetadata(await fs.readFile(path.join(project.dir, f.path), 'utf8'))])))
    })
    return { projectId: project.id, projectMeta }
  }),
  inProject('POST', '/doc/:id/metadata', async ({ project, params, body }) => {
    const { broadcast } = await body()
    const doc = await project.run(() => project.doc(params[0]))
    const answer = { docId: params[0], meta: docMetadata(doc.text) }
    if (broadcast === false) return answer
    project.emit('broadcastDocMeta', answer)
    return {}
  }),

  // --- Dateibaum ---
  inProject('POST', '/doc', async ({ project, body }) => {
    const { parent_folder_id: parent, name } = await body()
    return project.run(() => project.addDoc(parent, name))
  }),
  inProject('POST', '/folder', async ({ project, body }) => {
    const { parent_folder_id: parent, name } = await body()
    return project.run(() => project.addFolder(parent, name))
  }),
  inProject('POST', '/upload', async ({ project, query, body }) => {
    const form = await body()
    const upload = form.get('qqfile')
    if (!(upload instanceof Blob)) throw new UserError('Es fehlt die Datei.', 422)
    const relative = form.get('relativePath')
    const bytes = Buffer.from(await upload.arrayBuffer())
    const { id, type, hash } = await project.run(() =>
      project.upload(query.get('folder_id'), relative && relative !== 'null' ? String(relative) : '', String(form.get('name') ?? upload.name), bytes))
    return { success: true, entity_id: id, entity_type: type, hash }
  }),
  inProject('POST', '/(?:doc|file|folder)/:id/rename', async ({ project, params, body }) => {
    const { name } = await body()
    await project.run(() => project.rename(params[0], name))
  }),
  inProject('POST', '/(?:doc|file|folder)/:id/move', async ({ project, params, body }) => {
    const { folder_id: folder } = await body()
    await project.run(() => project.moveTo(params[0], folder))
  }),
  inProject('DELETE', '/(?:doc|file|folder)/:id', ({ project, params }) => project.run(() => project.remove(params[0]))),
  inProject('GET', '/file/:id', ({ server, res, project, params }) => server.file(res, path.basename(project.pathOf(params[0])), project.absolute(params[0]))),
  inProject('GET', '/doc/:id/download', ({ server, res, project, params }) =>
    server.file(res, path.basename(project.pathOf(params[0])), project.absolute(params[0]), { download: true })),

  // --- Quellen aus Zotero ---
  // Der Dialog „Neue Datei“, „Von Zotero“ nennt Sammlungen und Gruppen beide „Gruppe“.
  route('GET', '/zotero/groups', async ({ zotero }) => ({ groups: await zotero.list() })),
  inProject('POST', '/linked_file', async ({ project, zotero, body }) => {
    const { parent_folder_id: parent, name, provider, data } = await body()
    if (provider !== 'zotero') throw new UserError('Nicht verfügbar')
    if (!/\.bib$/i.test(name)) throw new UserError('Der Name muss auf „.bib“ enden.')
    const found = await zotero.bib(data?.group_id || undefined)
    return { new_file_id: await project.run(() => project.addZotero(parent, name, found)) }
  }),
  inProject('POST', '/lokal/zotero/:id', async ({ project, zotero, params, body }) => {
    const { ersetzen } = await body()
    const link = project.state.zotero?.[params[0]]
    if (!link) throw new UserError('Diese Datei stammt nicht aus Zotero.')
    const found = await zotero.bib(link.quelle)
    await project.history.capture()
    return project.run(() => project.refreshZotero(params[0], found, !!ersetzen))
  }),

  // --- Kommentare und nachverfolgte Änderungen ---
  inProject('GET', '/threads', async ({ project }) => {
    const threads = await project.run(() => project.threads.all())
    return Object.fromEntries(
      Object.entries(threads).map(([id, { messages, ...thread }]) => [id, { ...thread, ...(thread.resolved && { resolved_by_user: AUTHOR }), messages: messages.map(withAuthor) }])
    )
  }),
  inProject('GET', '/ranges', async ({ project }) => (await project.run(() => project.annotatedDocs())).map(doc => ({ id: doc.id, ranges: doc.notes.ranges() }))),
  inProject('GET', '/changes/users', () => [OTHER_PROGRAM]),
  inProject('POST', '/track_changes', async ({ project, body }) => {
    const on = (await body()).on_for?.[LOCAL_USER_ID] === true
    await project.run(() => project.track(on))
    project.emit('toggle-track-changes', tracking(project))
  }),
  inProject('POST', '/doc/:id/changes/accept', async ({ project, params, body }) => {
    const { change_ids: ids } = await body()
    if (!Array.isArray(ids)) throw new UserError('Ungültige Anfrage')
    await inNotes(project, params[0], notes => notes.accept(ids))
    project.emit('accept-changes', params[0], ids)
  }),
  inProject('POST', '/thread/:id/messages', async ({ project, params, body }) => {
    const { content } = await body()
    const message = await project.run(() => project.threads.add(params[0], content))
    project.emit('new-comment', params[0], withAuthor(message))
  }),
  inProject('POST', '/thread/:id/messages/:id/edit', async ({ project, params, body }) => {
    const { content } = await body()
    await project.run(() => project.threads.edit(params[0], params[1], content))
    project.emit('edit-message', params[0], params[1], content)
  }),
  inProject('DELETE', '/thread/:id/(?:own-)?messages/:id', async ({ project, params }) => {
    await project.run(() => project.threads.removeMessage(params[0], params[1]))
    project.emit('delete-message', params[0], params[1])
  }),
  inProject('POST', '/doc/:id/thread/:id/resolve', async ({ project, params }) => {
    await project.run(() => project.threads.resolve(params[1]))
    project.emit('resolve-thread', params[1], AUTHOR)
  }),
  inProject('POST', '/doc/:id/thread/:id/reopen', async ({ project, params }) => {
    await project.run(() => project.threads.reopen(params[1]))
    project.emit('reopen-thread', params[1])
  }),
  inProject('DELETE', '/doc/:id/thread/:id', async ({ project, params }) => {
    // Erst die Stelle, dann der Text: Bricht es dazwischen ab, ist der Text noch da.
    await inNotes(project, params[0], notes => notes.removeComment(params[1]))
    await project.run(() => project.threads.remove(params[1]))
    project.emit('delete-thread', params[1])
  }),

  // --- Verlauf ---
  inProject('GET', '/updates', async ({ project, query }) => {
    const before = query.has('before') ? versionOf(query.get('before')) : undefined
    // Auch bei vollem Datenträger lassen sich die vorhandenen Versionen ansehen.
    if (before === undefined) await project.history.captureQuietly()
    const { updates, nextBeforeTimestamp } = await project.history.updates(before, Math.min(Number(query.get('min_count')) || 10, 100))
    return { updates: updates.map(u => ({ ...u, meta: withUsers(u.meta), labels: u.labels.map(label) })), nextBeforeTimestamp }
  }),
  inProject('GET', '/filetree/diff', async ({ project, query }) => ({ diff: await project.history.treeDiff(versionOf(query.get('from')), versionOf(query.get('to'))) })),
  inProject('GET', '/diff', async ({ project, query }) => {
    const diff = await project.history.docDiff(versionOf(query.get('from')), versionOf(query.get('to')), query.get('pathname') ?? '')
    return { diff: Array.isArray(diff) ? diff.map(({ meta, ...part }) => ({ ...part, ...(meta && { meta: withUsers(meta) }) })) : diff }
  }),
  inProject('GET', '/labels', async ({ project }) => (await project.history.labels()).map(label)),
  inProject('POST', '/labels', async ({ project, body }) => {
    const { comment, version } = await body()
    if (typeof comment !== 'string' || !comment.trim()) throw new UserError('Es fehlt der Name.')
    return label(await project.history.addLabel(comment.trim(), versionOf(version)))
  }),
  inProject('DELETE', '/labels/:id', ({ project, params }) => project.history.removeLabel(params[0])),
  inProject('POST', '/re(?:store|vert)_file', async ({ project, body }) => {
    const { version, pathname } = await body()
    const [restored] = await project.restore(versionOf(version), String(pathname))
    return restored
  }),
  inProject('POST', '/revert-project', async ({ project, body }) => project.restore(versionOf((await body()).version))),
  inProject('GET', '/version/:version/zip', async ({ server, res, project, params }) => {
    const { time, files, read } = await project.history.at(versionOf(params[0]))
    const entries = []
    for (const [rel, file] of files) entries.push({ path: rel, bytes: await read(file), date: new Date(time) })
    await server.file(res, `${project.name} (Version ${params[0]}).zip`, await writeZip(entries), { download: true })
  }),

  // --- Stand des Projekts für Suche, Literaturangaben und Wortzählung ---
  inProject('POST', '/flush', () => ({})),
  inProject('GET', '/latest/history', async ({ project }) => {
    const { version, files } = await project.run(() => project.snapshot())
    return { chunk: { history: { snapshot: { files }, changes: [] }, startVersion: version } }
  }),
  inProject('GET', '/changes', async ({ project, query }) => {
    const since = Number(query.get('since'))
    const { version, operations } = await project.run(() => project.snapshot(since))
    // Der Browser zählt je Änderung eine Version weiter, leere Änderungen füllen auf.
    const changes = Array.from({ length: Math.max(0, version - since) }, (_, i) => ({ operations: i ? [] : operations, timestamp: new Date().toISOString(), authors: [] }))
    return { changes, hasMore: false }
  }),
  inProject('GET', '/blob/([0-9a-f]{40})', async ({ server, res, project, params }) => {
    const { name, bytes } = await project.blob(params[0])
    await server.file(res, name, Buffer.from(bytes))
  }),
  inProject('POST', '/references/indexAll', async ({ project, body }) => {
    const { shouldBroadcast, clientId } = await body()
    if (shouldBroadcast) project.emit('references:keys:updated', [], true, clientId)
    return { keys: [] }
  }),

  // --- Übersetzen ---
  inProject('POST', '/compile', async ({ compiler, project, body }) => {
    const { rootDoc_id: rootDocId, rootResourcePath, draft, stopOnFirstError } = await body()
    return compiler.compile(project, { rootDocId, rootResourcePath, draft, stopOnFirstError })
  }),
  inProject('POST', '/compile/stop', ({ compiler, project }) => compiler.stop(project)),
  inProject('DELETE', '/output', ({ compiler, project }) => compiler.clear(project)),
  inProject('GET', '/build/:build/output/:rest', ({ server, res, compiler, project, params, query }) =>
    server.file(res, path.posix.basename(params[1]), compiler.outputFile(project, params[0], params[1]), { download: query.has('popupDownload') })),
  route('GET', '/download/project/:id/build/:build/output/output.pdf', async ({ server, res, projects, compiler, params }) => {
    const project = await projects.get(params[0])
    await server.file(res, `${project.name}.pdf`, compiler.outputFile(project, params[1], 'output.pdf'), { download: true })
  }),
  inProject('GET', '/sync/code', async ({ compiler, project, query }) => {
    const [line, column] = ['line', 'column'].map(key => Number.parseInt(query.get(key), 10) || 0)
    return { pdf: await compiler.fromCode(project, { file: query.get('file') ?? '', line, column, buildId: query.get('buildId') }) }
  }),
  inProject('GET', '/sync/pdf', async ({ compiler, project, query }) => {
    const [page, h, v] = ['page', 'h', 'v'].map(key => Number.parseFloat(query.get(key)) || 0)
    return { code: await compiler.fromPdf(project, { page, h, v, buildId: query.get('buildId') }) }
  }),
  inProject('GET', '/wordcount', async ({ compiler, project, query }) => {
    const { files } = await project.run(() => project.scan())
    const file = files.find(f => f.path === query.get('rootResourcePath')) ?? (await project.rootDoc(files))
    if (!file) throw new UserError('Keine Hauptdatei gefunden')
    return { texcount: await compiler.wordCount(project, file.path) }
  }),

  // Ohne Zusatzpaket bleibt die Rechtschreibprüfung, die im Browser läuft.
  inProject('POST', '/languagetool/check', async ({ languagetool, body }) => languagetool.check(await body())),

  // --- Eigene Vorlagen ---
  route('GET', '/lokal/vorlagen', async ({ projects }) => ({
    folder: projects.templates.dir,
    templates: await projects.templates.list(),
    projects: (await projects.list()).filter(p => !p.state.archived && !p.state.trashed).map(p => ({ id: p.id, name: p.name })),
  })),
  route('POST', '/lokal/vorlagen/anlegen', async ({ projects, body }) => {
    const { template, name } = await body()
    return created(await projects.templates.use(template, checkName(name?.trim())))
  }),
  route('POST', '/lokal/vorlagen/speichern', async ({ projects, body }) => {
    const { project, name, replace } = await body()
    await projects.templates.save(await projects.get(project), checkName(name?.trim()), { replace: replace === true })
    return {}
  }),
  route('POST', '/lokal/vorlagen/loeschen', async ({ projects, body }) => {
    await projects.templates.remove((await body()).template)
    return {}
  }),

  // --- Mehrere Projekte auf einmal übernehmen. Der Name der Datei steht im Kopf der Anfrage, nicht in der Adresse. ---
  route('POST', '/lokal/import', async ({ server, req, projects }) => {
    const file = await server.receive(req)
    try {
      return { projekte: await importBundle(projects, file, headerText(req, 'x-dateiname')) }
    } finally {
      await fs.rm(file, { force: true })
    }
  }),

  // --- Wechsel von 127.0.0.1 auf den Namen, siehe client/start.js ---
  route('POST', '/lokal/umzug', async ({ server, body }) => ({ url: server.moveUrl(storageEntries((await body()).eintraege)) })),

  // --- Programm: Version, Fenster, Updates, Lizenzen ---
  route('GET', '/lokal/programm', async ({ projects, updates, restart }) => ({
    ...APP,
    fenster: { wahl: projects.shared.fenster ?? '', moeglich: (await browsers()).map(({ id, name }) => ({ id, name })) },
    updates: await updates.status(),
    neustart: !!restart,
    texte: await updates.licences(),
  })),
  route('POST', '/lokal/programm/fenster', async ({ projects, body }) => {
    const { wahl } = await body()
    if (wahl && !(await browsers()).some(b => b.id === wahl)) throw new UserError('Diesen Browser gibt es hier nicht.')
    projects.shared.fenster = wahl || undefined
    await projects.saveShared()
    return {}
  }),
  route('POST', '/lokal/programm/update', async ({ server, req, updates }) => {
    const file = await server.receive(req)
    try {
      return await updates.install(file)
    } finally {
      await fs.rm(file, { force: true })
    }
  }),
  route('POST', '/lokal/programm/zurueck', ({ updates }) => updates.back()),
  route('POST', '/lokal/programm/neustart', ({ res, restart }) => {
    if (!restart) throw new UserError('Bitte das Startfenster schließen und Typenook neu starten.')
    res.on('finish', restart)
    return {}
  }),
  route('GET', '/lokal/lizenzen/:name', async ({ server, res, updates, params }) => {
    const { file, name } = await updates.licence(params[0])
    await server.file(res, name, file, { download: !name.endsWith('.txt') })
  }),

  // --- Backup. Pfade und Schlüssel stehen immer im Rumpf der Anfrage, nie in der Adresse. ---
  route('GET', '/lokal/backup/status', ({ backups }) => backups.status()),
  route('POST', '/lokal/backup/ordner', async ({ backups, body }) => backups.browse((await body()).folder)),
  route('POST', '/lokal/backup/schluessel', async ({ backups }) => ({ key: await backups.offerKey() })),
  route('POST', '/lokal/backup/einrichten', async ({ backups, body }) => {
    await backups.setUp(await body())
    backups.run({ now: true }).catch(error => console.error(`Backup: ${error.message}`))
    return backups.status()
  }),
  route('POST', '/lokal/backup/ausschalten', async ({ backups }) => {
    await backups.turnOff()
    return backups.status()
  }),
  route('POST', '/lokal/backup/jetzt', async ({ backups }) => {
    await backups.run({ now: true })
    return backups.status()
  }),
  route('POST', '/lokal/backup/liste', async ({ backups, body }) => {
    const { folder, key } = await body()
    return backups.list(folder, key)
  }),
  route('POST', '/lokal/backup/wiederherstellen', async ({ backups, body }) => {
    const { file, key } = await body()
    return backups.restore(file, key)
  }),

  // --- Einstellungen, die für alle Projekte gelten ---
  route('POST', '/user/settings', async ({ projects, pages, body }) => {
    const known = Object.keys(pages.settings())
    const change = Object.fromEntries(Object.entries(await body()).filter(([key]) => known.includes(key)))
    Object.assign(projects.shared.settings, change)
    await projects.saveShared()
  }),
  route('POST', '/spelling/learn', async ({ projects, body }) => {
    projects.shared.learned = [...new Set([...projects.shared.learned, String((await body()).word)])]
    await projects.saveShared()
  }),
  route('POST', '/spelling/unlearn', async ({ projects, body }) => {
    const { word } = await body()
    projects.shared.learned = projects.shared.learned.filter(w => w !== word)
    await projects.saveShared()
  }),
  route('POST', '/tutorial/:key/:action', async ({ projects, params }) => {
    if (!projects.shared.tutorials.includes(params[0])) projects.shared.tutorials.push(params[0])
    await projects.saveShared()
  }),
  route('GET', '/user/features', ({ pages }) => pages.features()),
  route('GET', '/system/features', () => ({ ai: false, githubSync: false, gitlabSync: false, giteaSync: false, dropbox: false, zotero: true, mendeley: false })),
  route('GET', '/system/messages', () => []),
  route('GET', '/notifications', () => []),
  route('GET', '/user/emails', () => []),
  route('POST', '/error/client', async ({ body }) => {
    const { error } = await body()
    console.error('Fehler in der Oberfläche:', String(error?.message ?? 'ohne Text').slice(0, 300))
  }),
  // Nutzungsdaten fragt die Oberfläche an, hier werden sie verworfen.
  route('POST', '/event/:name', () => {}),
  route('PUT', '/(?:editingSession|event)/:rest', () => {}),
]

function headerText(req, key) {
  try {
    return decodeURIComponent(req.headers[key] ?? '')
  } catch {
    throw new UserError('Ungültiger Dateiname')
  }
}

function storageEntries(value) {
  if (!value || typeof value !== 'object') throw new UserError('Ungültige Anfrage')
  return Object.fromEntries(Object.entries(value).filter(([, text]) => typeof text === 'string'))
}

async function rename(project, name) {
  await project.run(() => project.projects.rename(project, checkName(name?.trim())))
  project.emit('projectNameUpdated', project.name)
}
