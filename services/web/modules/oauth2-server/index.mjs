import { ObjectId } from 'mongodb'
import { db } from '../../app/src/infrastructure/mongodb.mjs'
import OAuthPersonalAccessTokenRouter from './app/src/OAuthPersonalAccessTokenRouter.mjs'
const OAuth2ServerModule = {
  router: OAuthPersonalAccessTokenRouter,
  hooks: {
    promises: {
      // Ultraleaf: Git-Tokens eines gelöschten Kontos nicht als Waisen zurücklassen.
      // Der Token-Manager speichert user_id teils als String, daher beide Formen.
      async cleanupPersonalAccessTokens(userId) {
        await db.oauthAccessTokens.deleteMany({
          user_id: { $in: [new ObjectId(userId), String(userId)] },
          type: 'personal_access_token',
        })
      },
    },
  },
}
export default OAuth2ServerModule