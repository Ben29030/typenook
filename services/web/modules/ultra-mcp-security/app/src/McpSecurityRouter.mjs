import { ObjectId } from 'mongodb'
import { expressify } from '@overleaf/promise-utils'
import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import SessionManager from '../../../../app/src/Features/Authentication/SessionManager.mjs'
import CollaboratorsGetter from '../../../../app/src/Features/Collaborators/CollaboratorsGetter.mjs'
import PrivilegeLevels from '../../../../app/src/Features/Authorization/PrivilegeLevels.mjs'
import McpTokenManager from './McpTokenManager.mjs'
import McpAuditLog from './McpAuditLog.mjs'

function validProject(req, res, next) {
  if (!ObjectId.isValid(req.params.project_id)) return res.sendStatus(404)
  next()
}

async function createToken(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const { access, expiresInDays, label } = req.body || {}
  const result = await McpTokenManager.create(userId, req.params.project_id, {
    access,
    expiresInDays: Number(expiresInDays),
    label,
  })
  if (result.error) {
    return res.status(result.status).json({ error: result.error })
  }
  res.json(result)
}

async function listTokens(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  res.json(await McpTokenManager.list(userId, req.params.project_id))
}

async function revokeToken(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const revoked = await McpTokenManager.revoke(
    userId,
    req.params.project_id,
    req.params.token_id
  )
  res.sendStatus(revoked ? 204 : 404)
}

async function auditLog(req, res) {
  const userId = SessionManager.getLoggedInUserId(req.session)
  const projectId = req.params.project_id
  const level = await CollaboratorsGetter.promises.getMemberIdPrivilegeLevel(userId, projectId)
  if (!level) return res.sendStatus(403)
  res.json(await McpAuditLog.recent(projectId, userId, level === PrivilegeLevels.OWNER))
}

export default {
  apply(webRouter) {
    const base = '/project/:project_id/mcp-tokens'
    const requireLogin = AuthenticationController.requireLogin()
    webRouter.get(base, requireLogin, validProject, expressify(listTokens))
    webRouter.post(base, requireLogin, validProject, expressify(createToken))
    webRouter.delete(`${base}/:token_id`, requireLogin, validProject, expressify(revokeToken))
    webRouter.get('/project/:project_id/mcp-audit', requireLogin, validProject, expressify(auditLog))
  },
}
