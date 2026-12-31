import crypto from 'node:crypto'
import { ObjectId } from 'mongodb'
import { db } from '../../../../app/src/infrastructure/mongodb.mjs'
import CollaboratorsGetter from '../../../../app/src/Features/Collaborators/CollaboratorsGetter.mjs'
import PrivilegeLevels from '../../../../app/src/Features/Authorization/PrivilegeLevels.mjs'

const TOKEN_TYPE = 'mcp_token'
const SCOPES = { read: 'mcp:read', write: 'mcp:write' }
const WRITE_LEVELS = [
  PrivilegeLevels.OWNER,
  PrivilegeLevels.READ_AND_WRITE,
  PrivilegeLevels.REVIEW,
]
export const ALLOWED_EXPIRY_DAYS = [7, 30, 90, 365]
const MAX_TOKENS_PER_USER = 50

function hash(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

/**
 * Rolle im Projekt selbst. Bewusst nicht AuthorizationManager: Der gewährt Site-Admins
 * Zugriff auf jedes Projekt, ein Agenten-Token soll das nicht erben.
 */
async function getMembership(userId, projectId) {
  return await CollaboratorsGetter.promises.getMemberIdPrivilegeLevel(
    userId,
    projectId
  )
}

function accessOf(scope) {
  return scope === SCOPES.write ? 'write' : 'read'
}

function summary(doc) {
  return {
    _id: doc._id,
    tokenPartial: doc.accessTokenPartial,
    label: doc.label,
    access: accessOf(doc.scope),
    createdAt: doc.createdAt,
    expiresAt: doc.accessTokenExpiresAt,
    lastUsedAt: doc.lastUsedAt,
  }
}

async function create(userId, projectId, { access, expiresInDays, label }) {
  if (!SCOPES[access] || !ALLOWED_EXPIRY_DAYS.includes(expiresInDays)) {
    return { error: 'invalid', status: 400 }
  }
  const level = await getMembership(userId, projectId)
  if (!level || (access === 'write' && !WRITE_LEVELS.includes(level))) {
    return { error: 'forbidden', status: 403 }
  }
  const count = await db.oauthAccessTokens.countDocuments({
    user_id: new ObjectId(userId),
    type: TOKEN_TYPE,
  })
  if (count >= MAX_TOKENS_PER_USER) {
    return { error: 'too_many_tokens', status: 400 }
  }
  const token = `olm_${crypto.randomBytes(30).toString('base64url')}`
  const createdAt = new Date()
  const doc = {
    accessToken: hash(token),
    accessTokenPartial: token.substring(0, 8),
    type: TOKEN_TYPE,
    scope: SCOPES[access],
    project_id: new ObjectId(projectId),
    user_id: new ObjectId(userId),
    label: String(label || '').slice(0, 80),
    createdAt,
    accessTokenExpiresAt: new Date(
      createdAt.getTime() + expiresInDays * 24 * 60 * 60 * 1000
    ),
  }
  await db.oauthAccessTokens.insertOne(doc)
  return { token, summary: summary(doc) }
}

async function list(userId, projectId) {
  const docs = await db.oauthAccessTokens
    .find({
      user_id: new ObjectId(userId),
      project_id: new ObjectId(projectId),
      type: TOKEN_TYPE,
    })
    .sort({ createdAt: -1 })
    .toArray()
  return docs.map(summary)
}

async function revoke(userId, projectId, tokenId) {
  if (!ObjectId.isValid(tokenId)) return false
  const { deletedCount } = await db.oauthAccessTokens.deleteOne({
    _id: new ObjectId(tokenId),
    user_id: new ObjectId(userId),
    project_id: new ObjectId(projectId),
    type: TOKEN_TYPE,
  })
  return deletedCount === 1
}

async function removeAllForUser(userId) {
  await db.oauthAccessTokens.deleteMany({
    user_id: new ObjectId(userId),
    type: TOKEN_TYPE,
  })
}

/**
 * Prüft ein Token für genau dieses Projekt. Liefert bei Fehlern nur den Status, damit
 * Antworten nichts über fremde Tokens oder Projekte verraten.
 */
async function authenticate(token, projectId) {
  const doc = await db.oauthAccessTokens.findOne({
    accessToken: hash(token),
    type: TOKEN_TYPE,
  })
  if (!doc || !(doc.accessTokenExpiresAt > new Date())) {
    return { status: 401 }
  }
  const user = await db.users.findOne(
    { _id: doc.user_id },
    { projection: { suspended: 1 } }
  )
  if (!user || user.suspended) {
    return { status: 401 }
  }
  if (!doc.project_id.equals(projectId)) {
    return { status: 403 }
  }
  const level = await getMembership(doc.user_id, projectId)
  if (!level) {
    return { status: 403 }
  }
  await db.oauthAccessTokens.updateOne(
    { _id: doc._id },
    { $set: { lastUsedAt: new Date() } }
  )
  // Verliert ein Mitglied das Schreibrecht, gilt auch ein Schreib-Token nur noch lesend.
  const access =
    accessOf(doc.scope) === 'write' && WRITE_LEVELS.includes(level)
      ? 'write'
      : 'read'
  return {
    userId: doc.user_id.toString(),
    access,
    tokenId: doc._id,
    tokenPartial: doc.accessTokenPartial,
  }
}

export default { create, list, revoke, removeAllForUser, authenticate }
