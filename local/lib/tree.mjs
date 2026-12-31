import path from 'node:path'

const depth = item => item.path.split('/').length

/**
 * Ereignisse, mit denen der Dateibaum im Browser vom Stand `before` zum Stand `now` kommt.
 * Beide sind Maps von Kennung auf { id, path, parentId, kind, entity }. `isOpen(id)` meldet geöffnete Dokumente.
 * Die Reihenfolge zählt: Ein Eintrag darf nur in Ordner wandern, die es im Browser schon gibt und die nicht mehr
 * verschoben werden.
 */
export function treeEvents(before, now, isOpen, userId) {
  const events = []
  const name = item => path.posix.basename(item.path)
  const items = [...now.values()].filter(item => item.path).sort((a, b) => depth(a) - depth(b))
  const create = ({ kind, parentId, entity }) => {
    if (kind === 'doc') events.push(['reciveNewDoc', parentId, entity, 'editor', userId])
    else if (kind === 'file') events.push(['reciveNewFile', parentId, entity, 'editor', null, userId])
    else events.push(['reciveNewFolder', parentId, { ...entity, folders: [], docs: [], fileRefs: [] }, userId])
  }
  for (const item of items) {
    const old = before.get(item.id)
    if (!old && item.kind === 'folder') create(item)
    if (!old) continue
    if (old.parentId !== item.parentId) events.push(['reciveEntityMove', item.id, item.parentId])
    if (name(old) !== name(item)) events.push(['reciveEntityRename', item.id, name(item)])
  }
  const removed = [...before.values()].filter(item => !now.has(item.id)).sort((a, b) => depth(b) - depth(a))
  for (const item of removed) {
    // Mit dem Ordner verschwindet im Browser auch sein Inhalt. Nur ein geöffnetes Dokument braucht ein eigenes
    // Ereignis, sonst zeigt der Editor es weiter an.
    if (now.has(item.parentId) || isOpen(item.id)) events.push(['removeEntity', item.id, 'editor'])
  }
  for (const item of items) {
    const old = before.get(item.id)
    if (item.kind === 'folder') continue
    if (!old) create(item)
    else if (item.kind === 'file' && old.entity.hash !== item.entity.hash) {
      // Neue Fassung eines Bilds oder PDFs. Der Browser erkennt sie nur an der neuen Prüfsumme.
      events.push(['removeEntity', item.id, 'editor'])
      create(item)
    }
  }
  return events
}
