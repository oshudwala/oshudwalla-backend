import type { Prisma } from '@prisma/client';

export async function lookupActiveProduct(db: Pick<Prisma.TransactionClient, 'product'>, id?: string, name?: string) {
    const key = id?.trim();
    if (key && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
        return db.product.findFirst({ where: { id: key, isActive: true } });
    }
    const label = name?.trim() || key;
    if (!label) return null;
    const matches = await db.product.findMany({
        where: {
            isActive: true,
            OR: [
                { name: { equals: label, mode: 'insensitive' } },
                { slug: { equals: (key || label).toLowerCase() } },
            ],
        },
        take: 2,
    });
    return matches.length === 1 ? matches[0] : null;
}
