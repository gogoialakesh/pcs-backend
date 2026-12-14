/**
 * One-time Cloudflare Stream setup. Reads VIDEO_PROVIDER_ACCOUNT_ID and
 * VIDEO_PROVIDER_API_KEY from backend/.env, then:
 *   1. creates a signing key for signed playback URLs
 *   2. (optional) registers the webhook that marks videos ready
 *
 * Usage:
 *   npm run stream:setup                                   # signing key only
 *   npm run stream:setup -- https://<api-domain>/api/v1/videos/webhooks/stream
 *
 * Prints the env lines to add to backend/.env and, for production, to
 * /srv/pcs/shared/backend.env on the server. Keys are shown once by
 * Cloudflare — store them straight away.
 */
import 'dotenv/config';

const accountId = process.env.VIDEO_PROVIDER_ACCOUNT_ID;
const apiKey = process.env.VIDEO_PROVIDER_API_KEY;
const webhookUrl = process.argv[2];

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/stream${path}`, {
    method,
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json: any = await res.json();
  if (!res.ok || !json.success) {
    throw new Error(`${method} ${path} failed (${res.status}): ${JSON.stringify(json.errors ?? json)}`);
  }
  return json.result;
}

async function main() {
  if (!accountId || !apiKey || accountId.startsWith('REPLACE') || apiKey.startsWith('REPLACE')) {
    throw new Error('Set VIDEO_PROVIDER_ACCOUNT_ID and VIDEO_PROVIDER_API_KEY (Stream:Edit token) in backend/.env first.');
  }

  const existingKey = process.env.VIDEO_PROVIDER_SIGNING_KEY_ID;
  if (existingKey && !existingKey.startsWith('REPLACE')) {
    console.log(`\n# Signing key already configured (${existingKey}) — not creating another.`);
  } else {
    const key = await call('POST', '/keys');
    console.log('\n# Signed playback key — add to backend/.env and the server\'s backend.env:');
    console.log(`VIDEO_PROVIDER_SIGNING_KEY_ID=${key.id}`);
    console.log(`VIDEO_PROVIDER_SIGNING_KEY_PEM=${key.pem}`);
  }

  if (webhookUrl) {
    const hook = await call('PUT', '/webhook', { notificationUrl: webhookUrl });
    console.log('\n# Webhook (marks videos ready when encoding finishes):');
    console.log(`STREAM_WEBHOOK_SECRET=${hook.secret}`);
  } else {
    console.log('\n# Webhook skipped. After deploying the API, run again with its URL:');
    console.log('#   npm run stream:setup -- https://<api-domain>/api/v1/videos/webhooks/stream');
  }
  console.log('');
}

main().catch((err) => {
  console.error(`\n✖ ${err.message}\n`);
  process.exit(1);
});
