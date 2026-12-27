import { randomBytes } from 'node:crypto'

/**
 * Generate the UI password / instance password used by the remote openchamber.
 * URL-safe (base64url, no `+` `/` `=`); 18 bytes = 144 bits — ample for a
 * local single-user deployment.
 */
export function generateSecret(): string {
  return randomBytes(18).toString('base64url')
}
