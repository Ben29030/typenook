import { ObjectId } from 'mongodb'
import logger from '@overleaf/logger'
import { db } from '../../../../app/src/infrastructure/mongodb.mjs'

const RETENTION_SECONDS = 90 * 24 * 60 * 60
let indexesReady = null

function ensureIndexes() {
  indexesReady ??= Promise.all([
    db.mcpAuditLog.createIndex({ ts: 1 }, { expireAfterSeconds: RETENTION_SECONDS }),
    db.mcpAuditLog.createIndex({ project_id: 1, ts: -1 }),
  ]).catch(err => {
    indexesReady = null
    throw err
  })
  return indexesReady
}

/**
 * Hält einen Tool-Aufruf fest, ohne Argumente und Ergebnisse: Dokumentinhalte gehören
 * nicht ins Protokoll. Ein Fehler beim Schreiben darf den Aufruf nicht scheitern lassen.
 */
export async function record({ userId, projectId, tokenId, tokenPartial, tool, ok, ms, ip }) {
  try {
    await ensureIndexes()
    await db.mcpAuditLog.insertOne({
      ts: new Date(),
      user_id: new ObjectId(userId),
      project_id: new ObjectId(projectId),
      token_id: tokenId,
      tokenPartial,
      tool,
      ok,
      ms,
      ip,
    })
  } catch (err) {
    logger.warn({ err, projectId, tool }, 'could not write MCP audit entry')
  }
}

/** Letzte Einträge eines Projekts. Wer nicht Eigentümer ist, sieht nur eigene Aufrufe. */
export async function recent(projectId, userId, isOwner) {
  const query = { project_id: new ObjectId(projectId) }
  if (!isOwner) query.user_id = new ObjectId(userId)
  const entries = await db.mcpAuditLog.find(query).sort({ ts: -1 }).limit(50).toArray()
  return entries.map(({ ts, tokenPartial, tool, ok, ms }) => ({ ts, tokenPartial, tool, ok, ms }))
}

export default { record, recent }
