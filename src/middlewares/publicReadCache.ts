import { Request, Response, NextFunction } from 'express';

interface CacheEntry {
  statusCode: number;
  body: any;
  expiresAt: number;
}

const CACHE_TTL_MS = 45_000;
const MAX_CACHE_ENTRIES = 300;
const cache = new Map<string, CacheEntry>();

const CACHEABLE_PREFIXES = [
  '/api/v1/doctors',
  '/api/v1/pharmacies',
  '/api/v1/products',
  '/api/v1/categories',
  '/api/v1/promotions',
  '/api/v1/locations',
  '/api/v1/announcements',
  '/api/v1/coupons/active',
];

const EXCLUDED_SUBSTRINGS = [
  '/my',
  '/availability',
  '/schedule',
  '/duty-status',
  '/admin',
];

const isPublicCacheableGet = (req: Request): boolean => {
  if (req.method !== 'GET') return false;
  if (req.headers['cache-control'] === 'no-cache' || req.headers.pragma === 'no-cache') {
    return false;
  }
  const path = (req.originalUrl || req.url || '').split('?')[0];
  if (!CACHEABLE_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return false;
  }
  if (EXCLUDED_SUBSTRINGS.some((sub) => path.includes(sub))) {
    return false;
  }
  return true;
};

export const clearPublicReadCache = () => {
  cache.clear();
};

const PUBLIC_DOMAIN_ROOTS = [
  '/api/v1/doctors',
  '/api/v1/pharmacies',
  '/api/v1/products',
  '/api/v1/categories',
  '/api/v1/promotions',
  '/api/v1/locations',
  '/api/v1/announcements',
  '/api/v1/coupons',
];

const invalidatePublicCacheForMutation = (reqUrl: string) => {
  const path = (reqUrl || '').split('?')[0];
  if (path.startsWith('/api/v1/admin') || path.startsWith('/api/v1/schedules')) {
    cache.clear();
    return;
  }
  const matchedRoot = PUBLIC_DOMAIN_ROOTS.find((r) => path.startsWith(r));
  if (!matchedRoot) return;
  for (const key of cache.keys()) {
    if (key.startsWith(matchedRoot)) {
      cache.delete(key);
    }
  }
};

export const publicReadCacheMiddleware = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (req.method !== 'GET') {
    if (req.method !== 'OPTIONS' && req.method !== 'HEAD') {
      invalidatePublicCacheForMutation(req.originalUrl || req.url || '');
    }
    return next();
  }

  if (!isPublicCacheableGet(req)) {
    return next();
  }

  const key = req.originalUrl || req.url;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) {
    res.setHeader('X-Cache', 'HIT');
    return res.status(hit.statusCode).json(hit.body);
  }

  const origJson = res.json.bind(res);
  res.json = ((body: any) => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const firstKey = cache.keys().next().value;
        if (firstKey) cache.delete(firstKey);
      }
      cache.set(key, {
        statusCode: res.statusCode,
        body,
        expiresAt: Date.now() + CACHE_TTL_MS,
      });
    }
    return origJson(body);
  }) as any;

  return next();
};
