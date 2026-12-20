import { prisma } from '../../config/prisma';

const cartInclude = {
    items: {
        orderBy: { addedAt: 'asc' as const },
        include: {
            product: {
                select: {
                    id: true,
                    name: true,
                    slug: true,
                    packSize: true,
                    mrpPaise: true,
                    description: true,
                    requiresPrescription: true,
                    imageUrls: true,
                    isActive: true,
                },
            },
        },
    },
};

export const isUuid = (id: string) =>
    Boolean(id && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id));

export const findActiveProduct = (productId: string) => {
    if (!isUuid(productId)) return Promise.resolve(null);
    return prisma.product.findFirst({ where: { id: productId, isActive: true } });
};

export const findProductByNameOrSlug = async (query: string) => {
    if (!query) return null;
    const trimmed = query.trim();
    return prisma.product.findFirst({
        where: {
            OR: [
                { name: { equals: trimmed, mode: 'insensitive' } },
                { slug: { equals: trimmed.toLowerCase() } },
            ],
            isActive: true,
        },
    });
};

export const autoProvisionProduct = async (meta: any) => {
    const toSlug = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    let defaultCategory = await prisma.category.findFirst({ where: { isActive: true } });
    if (!defaultCategory) {
        defaultCategory = await prisma.category.create({
            data: {
                name: 'General Medicines',
                slug: 'general-medicines',
                isActive: true,
            },
        });
    }

    const name = String(meta.name || meta.title || 'Medicine Item').trim();
    const mrpNum = Math.max(1, Number(meta.mrp || meta.price || meta.sellingPrice || 100));
    const sellingNum = Math.max(1, Number(meta.price || meta.sellingPrice || meta.mrp || 100));
    const mrpPaise = Math.round(Math.max(mrpNum, sellingNum) * 100);
    const sellingPricePaise = Math.round(sellingNum * 100);
    const discount = meta.discount || (mrpNum > sellingNum ? `${Math.round(((mrpNum - sellingNum) / mrpNum) * 100)}%` : '0%');
    const requiresRx = Boolean(meta.prescriptionRequired || meta.requiresPrescription || meta.isRxRequired);
    const imageUrls = meta.image ? [String(meta.image)] : [];

    const descriptionMeta = JSON.stringify({
        sellingPrice: sellingNum,
        sellingPricePaise,
        mrp: mrpNum,
        mrpPaise,
        discount,
        brand: meta.brand || 'Oshud Wala Assured',
        genericName: meta.genericName || null,
        inStock: meta.inStock !== false,
        isRxRequired: requiresRx,
        isAutoProvisioned: true,
    });

    let catId = defaultCategory.id;
    if (meta.categoryId && isUuid(meta.categoryId)) {
        const cExists = await prisma.category.findUnique({ where: { id: meta.categoryId } });
        if (cExists) catId = cExists.id;
    } else if (meta.category) {
        const cBySlug = await prisma.category.findUnique({ where: { slug: toSlug(meta.category) } });
        if (cBySlug) catId = cBySlug.id;
    }

    const productSlug = `${toSlug(name)}-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`;
    return prisma.product.create({
        data: {
            name,
            slug: productSlug,
            categoryId: catId,
            mrpPaise,
            description: descriptionMeta,
            genericName: meta.genericName?.trim() || null,
            manufacturer: meta.brand?.trim() || null,
            packSize: meta.packSize || meta.form || 'Pack',
            requiresPrescription: requiresRx,
            imageUrls,
            isActive: true,
        },
    });
};

export const resolveProduct = async (productId: string, meta?: any) => {
    if (productId && isUuid(productId)) {
        const prod = await prisma.product.findUnique({ where: { id: productId } });
        if (prod) return prod;
    }
    if (meta?.name || productId) {
        const prod = await findProductByNameOrSlug(meta?.name || productId);
        if (prod) return prod;
    }
    if (meta?.name) {
        return autoProvisionProduct(meta);
    }
    return null;
};

export const getOrCreateCart = (userId: string) =>
    prisma.cart.upsert({
        where: { userId },
        create: { userId },
        update: {},
        include: cartInclude,
    });

export const upsertCartItem = async (userId: string, productId: string, quantityDelta: number) => {
    const cart = await prisma.cart.upsert({ where: { userId }, create: { userId }, update: {} });
    await prisma.cartItem.upsert({
        where: { cartId_productId: { cartId: cart.id, productId } },
        create: { cartId: cart.id, productId, quantity: quantityDelta },
        update: { quantity: { increment: quantityDelta } },
    });
    return prisma.cart.findUniqueOrThrow({ where: { id: cart.id }, include: cartInclude });
};

export const setCartItemQuantity = async (userId: string, productId: string, quantity: number) => {
    const cart = await prisma.cart.upsert({ where: { userId }, create: { userId }, update: {} });
    if (quantity <= 0) {
        await prisma.cartItem.deleteMany({ where: { cartId: cart.id, productId } });
    } else {
        await prisma.cartItem.upsert({
            where: { cartId_productId: { cartId: cart.id, productId } },
            create: { cartId: cart.id, productId, quantity },
            update: { quantity },
        });
    }
    return prisma.cart.findUniqueOrThrow({ where: { id: cart.id }, include: cartInclude });
};

export const clearCart = async (userId: string) => {
    const cart = await prisma.cart.findUnique({ where: { userId } });
    if (cart) {
        await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
    }
    return getOrCreateCart(userId);
};
