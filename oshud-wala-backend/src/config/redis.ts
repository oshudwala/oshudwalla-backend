import Redis from 'ioredis';

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const isSecure = redisUrl.startsWith('rediss://');

export const redisConnection = new Redis(redisUrl, {
  lazyConnect: true, // OTP request na asa porjonto Upstash-e connect korbe na
  maxRetriesPerRequest: 3,
  enableReadyCheck: false,
  keepAlive: 10000,
  tls: isSecure ? { rejectUnauthorized: false } : undefined,
  retryStrategy: (times) => {
    if (times > 5) return null; // 5 bar fail hole infinite loop bondho korbe
    return Math.min(times * 200, 2000);
  },
});

redisConnection.on('connect', () => {
  console.log(`📦 Connected to Redis (${isSecure ? 'Upstash' : 'Local'}) - OTP Only`);
});

redisConnection.on('error', (err) => {
  console.error('❌ Redis Connection Error:', err.message);
});