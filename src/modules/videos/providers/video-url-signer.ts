import { createHmac } from 'crypto';

/**
 * Signed link to a lesson video on the pcs-video Worker (see video-worker/ at the
 * repo root). The Worker recomputes the same HMAC, so the format here and in
 * video-worker/src/index.ts must stay identical:
 *
 *   {baseUrl}/v/{key, each path segment URI-encoded}?exp={unix seconds}&sig={base64url HMAC-SHA256(secret, key + "\n" + exp)}
 */
export function signVideoUrl(baseUrl: string, key: string, expiresAtSeconds: number, secret: string): string {
  const exp = Math.floor(expiresAtSeconds);
  const sig = createHmac('sha256', secret).update(`${key}\n${exp}`).digest('base64url');
  const path = key.split('/').map(encodeURIComponent).join('/');
  return `${baseUrl.replace(/\/+$/, '')}/v/${path}?exp=${exp}&sig=${sig}`;
}
