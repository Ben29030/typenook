import McpSecurityRouter from './app/src/McpSecurityRouter.mjs'
import McpTokenManager from './app/src/McpTokenManager.mjs'

/** Eigene MCP-Tokens je Projekt mit Scope, Ablaufdatum und Audit-Log. */
export default {
  router: McpSecurityRouter,
  hooks: {
    // Unter `promises`, weil direkte Hooks als Callback-Funktion aufgerufen werden und
    // eine async-Funktion nie zurückmelden würde: Das Löschen eines Kontos hinge endlos.
    promises: {
      async cleanupPersonalAccessTokens(userId) {
        await McpTokenManager.removeAllForUser(userId)
      },
    },
  },
}
