import { Request, Response, NextFunction } from 'express';

interface CacheEntry {
    status: number;
    body: any;
    expiresAt: number;
}

const allCaches = new Map<string, Map<string, CacheEntry>>();
const MAX_KEYS_PER_CACHE = 200;

export const clearPublicCacheNamespace = (namespace?: string) => {
    if (!namespace) {
        allCaches.forEach((m) => m.clear());
        return;
    }
    allCaches.get(namespace)?.clear();
};

/**
 * Caches public GET responses in RAM for ttlMs and automatically invalidates
 * that namespace on any successful POST/PUT/PATCH/DELETE request.
 */
export const publicReadCache = (namespace: string, ttlMs = 30000, alsoClear: string[] = []) => {
    let store = allCaches.get(namespace);
    if (!store) {
        store = new Map<string, CacheEntry>();
        allCaches.set(namespace, store);
    }

    return (req: Request, res: Response, next: NextFunction) => {
        // Any write operation immediately invalidates cache so updates show up instantly
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.on('finish', () => {
                if (res.statusCode < 400) {
                    store!.clear();
                    for (const ns of alsoClear) {
                        clearPublicCacheNamespace(ns);
                    }
                }
            });
            return next();
        }

        // Skip admin / personal / explicit no-cache routes
        const pathLower = req.path.toLowerCase();
        if (
            pathLower.includes('/admin') ||
            pathLower.includes('/my') ||
            pathLower.includes('/me') ||
            req.query?.nocache === '1' ||
            req.headers['cache-control'] === 'no-cache'
        ) {
            return next();
        }

        const key = req.originalUrl;
        const now = Date.now();
        const hit = store!.get(key);
        if (hit && hit.expiresAt > now) {
            const maxAgeSec = Math.max(5, Math.floor((hit.expiresAt - now) / 1000));
            res.setHeader('X-Cache', 'HIT');
            res.setHeader('Cache-Control', `public, max-age=${maxAgeSec}, stale-while-revalidate=60`);
            return res.status(hit.status).json(hit.body);
        }

        const originalJson = res.json.bind(res);
        res.json = ((body: any) => {
            if (res.statusCode >= 200 && res.statusCode < 300) {
                if (store!.size >= MAX_KEYS_PER_CACHE) {
                    const oldest = store!.keys().next().value;
                    if (oldest) store!.delete(oldest);
                }
                store!.set(key, {
                    status: res.statusCode,
                    body,
                    expiresAt: Date.now() + ttlMs,
                });
                const maxAgeSec = Math.max(5, Math.floor(ttlMs / 1000));
                res.setHeader('X-Cache', 'MISS');
                res.setHeader('Cache-Control', `public, max-age=${maxAgeSec}, stale-while-revalidate=60`);
            }
            return originalJson(body);
        }) as any;

        return next();
    };
};
