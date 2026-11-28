import Redis from 'ioredis';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const isSecure = redisUrl.startsWith('rediss://');

export const redisConnection = new Redis(redisUrl, {
  maxRetriesPerRequest: 3,
  enableReadyCheck: false,
  tls: isSecure ? { rejectUnauthorized: false } : undefined,
});

redisConnection.on('connect', () => {
  console.log(`📦 Connected to Redis (${isSecure ? 'Upstash' : 'Local'}) - OTP Mode`);
});

redisConnection.on('error', (err) => {
  console.error('❌ Redis Connection Error:', err.message);
});