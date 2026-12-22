import { getWrappedKeys } from '../lib/kv.js';

// The vault is shared by design, so any signed-in account reaches the same records. An
// account that was never given a key cannot decrypt them, yet the app offers it first-time
// setup, which would replace the family's index with an empty one. Once a vault exists,
// only accounts holding a key may change anything. Runs after verifySession.
export async function requireVaultMember(c, next) {
  if (c.req.method === 'GET') return next();

  const userId = c.get('jwtPayload').sub;
  const wrappedKeys = await getWrappedKeys(c.env.KV, userId);
  if (wrappedKeys.length === 0) {
    const index = await c.env.KV.get('vault:index', 'json');
    if (index?.ciphertext) {
      return c.json({ error: 'This vault is already set up. Ask someone with access to share it with you.' }, 403);
    }
  }
  return next();
}
