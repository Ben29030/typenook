import logger from '@overleaf/logger'
import RateLimiterMiddleware from '../../../../app/src/Features/Security/RateLimiterMiddleware.mjs'
import requireMcpToken from '../../../ultra-mcp-security/app/src/requireMcpToken.mjs'
import McpController from './McpController.mjs'
import { rateLimiters } from './McpUtils.mjs'

export default {
  apply(webRouter, privateApiRouter, publicApiRouter) {
    logger.debug({}, 'Init MCP server router')

    // One MCP server per project. MCP clients send a Bearer token for that
    // project: on the public API router, outside the CSRF protection of the web
    // router
    publicApiRouter.post(
      '/project/:project_id/mcp',
      requireMcpToken,
      McpController.handleRequest
    )
    // Stateless server: no stream to open and no session to delete
    publicApiRouter.get('/project/:project_id/mcp', McpController.methodNotAllowed)
    publicApiRouter.delete('/project/:project_id/mcp', McpController.methodNotAllowed)

    // Links handed out by get_output_file_link, the token authorizes them
    publicApiRouter.get(
      '/project/:project_id/mcp/download/:token',
      RateLimiterMiddleware.rateLimit(rateLimiters.miscOutputDownload, {
        params: ['project_id'],
      }),
      McpController.downloadOutputFile
    )
  },
}
