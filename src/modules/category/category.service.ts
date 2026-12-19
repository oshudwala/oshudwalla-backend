import { RoleName } from '@prisma/client';
import { ApiError } from '../../utils/apiError';
import { prisma } from '../../config/prisma';
import * as repo from './category.repository';

type Actor = { id: string; role: RoleName };

const toSlug = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const isUuid = (id: string) => Boolean(id && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id));

async function removeOrDeactivateProducts(productIds: string[]) {
    if (!productIds.length) return;
    for (const pid of productIds) {
        try {
            await prisma.cartItem.deleteMany({ where: { productId: pid } });
            const [orderCount, rxCount] = await Promise.all([
                prisma.orderItem.count({ where: { productId: pid } }),
                prisma.prescriptionItem.count({ where: { productId: pid } }),
            ]);
            if (orderCount === 0 && rxCount === 0) {
                await prisma.product.delete({ where: { id: pid } });
            } else {
                await prisma.product.update({ where: { id: pid }, data: { isActive: false } });
            }
        } catch {
            try {
                await prisma.product.update({ where: { id: pid }, data: { isActive: false } });
            } catch {}
        }
    }
}

export const syncCategoryItemsToProducts = async (rawMap: any) => {
    if (!rawMap || typeof rawMap !== 'object') return {};
    const updatedMap: Record<string, any[]> = {};

    // Deduplicate entries by resolved category so id & slug keys don't overwrite each other
    const resolvedByCatId = new Map<string, { category: any; items: any[]; keys: string[] }>();

    for (const [catKey, items] of Object.entries(rawMap)) {
        if (!Array.isArray(items)) continue;

        let category: any = null;
        if (isUuid(catKey)) {
            category = await prisma.category.findUnique({ where: { id: catKey } });
        }
        if (!category) {
            category = await prisma.category.findUnique({ where: { slug: toSlug(catKey) } });
        }
        if (!category) {
            category = await prisma.category.findFirst({
                where: { name: { equals: catKey.replace(/-/g, ' ').trim(), mode: 'insensitive' }, isActive: true },
            });
        }
        if (!category) {
            // Never auto-resurrect a deleted category for an empty list
            if (items.length === 0) continue;
            const catName = catKey.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
            category = await prisma.category.create({
                data: { name: catName, slug: toSlug(catKey), isActive: true },
            });
        }

        if (!category.isActive) continue;

        const existingEntry = resolvedByCatId.get(category.id);
        if (!existingEntry) {
            resolvedByCatId.set(category.id, { category, items, keys: [catKey] });
        } else {
            // Prefer UUID key over slug key, or shorter updated array if both provided
            existingEntry.keys.push(catKey);
            if (isUuid(catKey) || items.length < existingEntry.items.length) {
                existingEntry.items = items;
            }
        }
    }

    for (const { category, items } of resolvedByCatId.values()) {
        const updatedItems: any[] = [];
        for (const item of items) {
            if (!item || !item.name) continue;

            const mrpNum = Math.max(1, Number(item.mrp || item.sellingPrice || 100));
            const sellingNum = Math.max(1, Number(item.sellingPrice || item.mrp || 100));
            const mrpPaise = Math.round(Math.max(mrpNum, sellingNum) * 100);
            const sellingPricePaise = Math.round(sellingNum * 100);
            const discount = item.discount || (mrpNum > sellingNum ? `${Math.round(((mrpNum - sellingNum) / mrpNum) * 100)}%` : '0%');
            const requiresRx = Boolean(item.isRxRequired || item.prescriptionRequired);

            const descriptionMeta = JSON.stringify({
                sellingPrice: sellingNum,
                sellingPricePaise,
                mrp: mrpNum,
                mrpPaise,
                discount,
                brand: item.brand || 'Oshud Wala Assured',
                genericName: item.genericName || null,
                inStock: item.inStock !== false,
                isRxRequired: requiresRx,
            });

            let product: any = null;
            if (item.id && isUuid(item.id)) {
                product = await prisma.product.findUnique({ where: { id: item.id } });
            }
            if (!product) {
                product = await prisma.product.findFirst({
                    where: {
                        name: { equals: String(item.name).trim(), mode: 'insensitive' },
                        categoryId: category.id,
                    },
                });
            }

            if (product) {
                product = await prisma.product.update({
                    where: { id: product.id },
                    data: {
                        name: String(item.name).trim(),
                        genericName: item.genericName ? String(item.genericName).trim() : null,
                        manufacturer: item.brand ? String(item.brand).trim() : null,
                        categoryId: category.id,
                        mrpPaise,
                        description: descriptionMeta,
                        packSize: item.packSize || item.form || 'Pack',
                        requiresPrescription: requiresRx,
                        imageUrls: item.image !== undefined ? (item.image ? [String(item.image)] : []) : product.imageUrls,
                        isActive: item.inStock !== false,
                    },
                });
            } else {
                const slug = `${toSlug(item.name)}-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`;
                product = await prisma.product.create({
                    data: {
                        name: String(item.name).trim(),
                        slug,
                        genericName: item.genericName ? String(item.genericName).trim() : null,
                        manufacturer: item.brand ? String(item.brand).trim() : null,
                        categoryId: category.id,
                        mrpPaise,
                        description: descriptionMeta,
                        packSize: item.packSize || item.form || 'Pack',
                        requiresPrescription: requiresRx,
                        imageUrls: item.image ? [String(item.image)] : [],
                        isActive: item.inStock !== false,
                    },
                });
            }

            updatedItems.push({
                ...item,
                id: product.id,
                productId: product.id,
                categoryId: category.id,
                mrp: String(mrpNum),
                sellingPrice: String(sellingNum),
                mrpPaise,
                sellingPricePaise,
                price: sellingNum,
                discount,
                prescriptionRequired: requiresRx,
                isRxRequired: requiresRx,
            });
        }

        // Remove or deactivate ANY products in this category that were deleted (even when 0 items remain)
        const activeProductIds = updatedItems.map((it) => it.id).filter(isUuid);
        const staleProducts = await prisma.product.findMany({
            where: {
                categoryId: category.id,
                ...(activeProductIds.length > 0 ? { id: { notIn: activeProductIds } } : {}),
            },
            select: { id: true },
        });
        await removeOrDeactivateProducts(staleProducts.map((p) => p.id));

        if (category.id) updatedMap[category.id] = updatedItems;
        if (category.slug) updatedMap[category.slug] = updatedItems;
    }

    return updatedMap;
};

export const listCategories = async (parentId?: string) => {
    return await repo.listActive(parentId === 'null' ? null : parentId);
};

export const getCategoryItems = async () => {
    const setting = await prisma.platformSetting.findUnique({
        where: { key: 'homepage_category_items' }
    });
    return setting?.value || {};
};

export const saveCategoryItems = async (value: any, actor: Actor) => {
    const syncedValue = await syncCategoryItemsToProducts(value);
    const setting = await prisma.platformSetting.upsert({
        where: { key: 'homepage_category_items' },
        update: { value: syncedValue, updatedBy: actor.id },
        create: { key: 'homepage_category_items', value: syncedValue, updatedBy: actor.id }
    });
    return setting.value;
};

export const createCategory = async (body: any, actor: Actor) => {
    const slug = body.slug ? body.slug.trim().toLowerCase() : toSlug(body.name);
    if (body.parentId) {
        const parent = await repo.findById(body.parentId);
        if (!parent) throw new ApiError(404, 'Parent category not found');
    }

    // If an old soft-deleted category occupies this slug, archive its slug so admin can re-add cleanly
    const existingBySlug = await prisma.category.findUnique({ where: { slug } });
    if (existingBySlug && !existingBySlug.isActive) {
        await prisma.category.update({
            where: { id: existingBySlug.id },
            data: { slug: `${slug}__archived_${Date.now()}` },
        });
    }

    try {
        return await repo.createWithAudit(
            {
                name: String(body.name).trim(),
                slug,
                parentId: body.parentId ?? null,
                imageUrl: body.imageUrl ?? null,
                sortOrder: body.sortOrder ?? 0,
                isActive: body.isActive ?? true,
            },
            actor
        );
    } catch (error: any) {
        if (error?.code === 'P2002') throw new ApiError(409, 'Category with this slug already exists');
        throw new ApiError(500, 'Failed to create category');
    }
};

export const updateCategory = async (id: string, body: any, actor: Actor) => {
    const existing = isUuid(id) ? await repo.findById(id) : await prisma.category.findUnique({ where: { slug: id } });
    if (!existing) throw new ApiError(404, 'Category not found');

    const data: any = {};
    if (body.name !== undefined) data.name = String(body.name).trim();
    if (body.parentId !== undefined) data.parentId = body.parentId;
    if (body.imageUrl !== undefined) data.imageUrl = body.imageUrl;
    if (body.sortOrder !== undefined) data.sortOrder = body.sortOrder;
    if (body.isActive !== undefined) data.isActive = body.isActive;

    return await repo.updateWithAudit(existing.id, existing, data, actor);
};

export const deleteCategory = async (id: string, actor: Actor) => {
    const existing = isUuid(id) ? await repo.findById(id) : await prisma.category.findUnique({ where: { slug: id } });
    if (!existing) return null;

    // 1. Detach child categories
    await prisma.category.updateMany({
        where: { parentId: existing.id },
        data: { parentId: null },
    });

    // 2. Remove all unreferenced products belonging to this category (deactivate only if referenced by past orders)
    const catProducts = await prisma.product.findMany({
        where: { categoryId: existing.id },
        select: { id: true },
    });
    await removeOrDeactivateProducts(catProducts.map((p) => p.id));

    // 3. Purge category keys from homepage_category_items setting so deleted items never return
    try {
        const setting = await prisma.platformSetting.findUnique({ where: { key: 'homepage_category_items' } });
        if (setting?.value && typeof setting.value === 'object' && !Array.isArray(setting.value)) {
            const nextMap = { ...(setting.value as Record<string, any>) };
            delete nextMap[existing.id];
            if (existing.slug) delete nextMap[existing.slug];
            await prisma.platformSetting.update({
                where: { key: 'homepage_category_items' },
                data: { value: nextMap, updatedBy: actor.id },
            });
        }
    } catch {}

    // 4. Hard delete category if no order-referenced products remain; else archive slug + deactivate so it can be re-added
    try {
        return await repo.deleteWithAudit(existing.id, existing, actor);
    } catch (err: any) {
        if (err?.code === 'P2003') {
            return await repo.updateWithAudit(
                existing.id,
                existing,
                { isActive: false, slug: `${existing.slug}__deleted_${Date.now()}` },
                actor
            );
        }
        throw err;
    }
};
