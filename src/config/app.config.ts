import { registerAs } from '@nestjs/config';

export default registerAs('app', () => ({
  nodeEnv: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '4000', 10),
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:3000',

  jwt: {
    secret: process.env.JWT_SECRET,
    refreshSecret: process.env.JWT_REFRESH_SECRET,
    expiresIn: process.env.JWT_EXPIRES_IN || '15m',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
  },

  security: {
    bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS || '12', 10),
    maxDevicesPerStudent: parseInt(process.env.MAX_DEVICES_PER_STUDENT || '2', 10),
    maxConcurrentPlayback: parseInt(process.env.MAX_CONCURRENT_PLAYBACK || '1', 10),
    playbackTokenTtlSeconds: parseInt(process.env.PLAYBACK_TOKEN_TTL_SECONDS || '300', 10),
  },

  livekit: {
    url: process.env.LIVEKIT_URL,
    apiKey: process.env.LIVEKIT_API_KEY,
    apiSecret: process.env.LIVEKIT_API_SECRET,
  },

  video: {
    provider: process.env.VIDEO_PROVIDER || 'stub',
    apiKey: process.env.VIDEO_PROVIDER_API_KEY,
    accountId: process.env.VIDEO_PROVIDER_ACCOUNT_ID,
    signingKeyId: process.env.VIDEO_PROVIDER_SIGNING_KEY_ID,
    signingKeyPem: process.env.VIDEO_PROVIDER_SIGNING_KEY_PEM,
  },

  storage: {
    provider: process.env.STORAGE_PROVIDER || 'local',
    bucket: process.env.STORAGE_BUCKET,
    region: process.env.STORAGE_REGION || 'ap-south-1',
    accessKey: process.env.STORAGE_ACCESS_KEY,
    secretKey: process.env.STORAGE_SECRET_KEY,
    endpoint: process.env.STORAGE_ENDPOINT,
    signedUrlTtlSeconds: parseInt(process.env.STORAGE_SIGNED_URL_TTL_SECONDS || '3600', 10),
  },

  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID,
    keySecret: process.env.RAZORPAY_KEY_SECRET,
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
  },
}));
