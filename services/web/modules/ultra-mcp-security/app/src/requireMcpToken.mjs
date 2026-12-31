import { ObjectId } from 'mongodb'
import { expressify } from '@overleaf/promise-utils'
import McpTokenManager from './McpTokenManager.mjs'

/**
 * Akzeptiert nur ein MCP-Token im Authorization-Header, nie in der URL, weil Adressen in
 * Protokollen landen. Git-Tokens gelten hier bewusst nicht.
 */
export default expressify(async (req, res, next) => {
  const projectId = req.params.project_id
  if (!ObjectId.isValid(projectId)) return res.sendStatus(404)
  const match = /^Bearer (\S+)$/.exec(req.headers.authorization || '')
  const result = match
    ? await McpTokenManager.authenticate(match[1], new ObjectId(projectId))
    : { status: 401 }
  if (result.status) {
    if (result.status === 401) res.set('WWW-Authenticate', 'Bearer')
    return res.status(result.status).json({ message: 'unauthorized' })
  }
  req.oauth_user = { _id: result.userId }
  req.mcpToken = result
  next()
})
