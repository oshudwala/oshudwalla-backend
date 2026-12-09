import { ApiError } from '../../utils/apiError';
import * as repo from './cart.repository';

const formatCart = (cart: any) => {
    let subtotalPaise = 0;
    let requiresPrescription = false;
    const items = cart.items.map((item: any) => {
        let unitPricePaise = item.product.mrpPaise;
        let mrpPaise = item.product.mrpPaise;

        if (item.product.description) {
            try {
                const meta = JSON.parse(item.product.description);
                if (meta && typeof meta === 'object') {
                    if (meta.sellingPricePaise !== undefined) unitPricePaise = Number(meta.sellingPricePaise);
                    else if (meta.sellingPrice !== undefined) unitPricePaise = Math.round(Number(meta.sellingPrice) * 100);
                    if (meta.mrpPaise !== undefined) mrpPaise = Number(meta.mrpPaise);
                    else if (meta.mrp !== undefined) mrpPaise = Math.round(Number(meta.mrp) * 100);
                }
            } catch {}
        }

        const lineTotalPaise = unitPricePaise * item.quantity;
        subtotalPaise += lineTotalPaise;
        if (item.product.requiresPrescription) requiresPrescription = true;
        return {
            ...item,
            unitPricePaise,
            mrpPaise,
            price: unitPricePaise / 100,
            mrp: mrpPaise / 100,
            lineTotalPaise,
        };
    });
    return {
        id: cart.id,
        items,
        itemCount: items.reduce((sum: number, i: any) => sum + i.quantity, 0),
        subtotalPaise,
        requiresPrescription,
    };
};

export const getMyCart = async (userId: string) => {
    const cart = await repo.getOrCreateCart(userId);
    return formatCart(cart);
};

export const addItem = async (userId: string, productId: string, quantity: number, meta?: any) => {
    const product = await repo.resolveProduct(productId, meta);
    if (!product) throw new ApiError(404, 'Active product not found');
    const cart = await repo.upsertCartItem(userId, product.id, quantity);
    return formatCart(cart);
};

export const updateItemQuantity = async (userId: string, productId: string, quantity: number) => {
    let targetProductId = productId;
    if (!repo.isUuid(productId)) {
        const prod = await repo.resolveProduct(productId);
        if (prod) targetProductId = prod.id;
    }
    if (quantity > 0) {
        const product = await repo.findActiveProduct(targetProductId);
        if (!product) throw new ApiError(404, 'Active product not found');
    }
    const cart = await repo.setCartItemQuantity(userId, targetProductId, quantity);
    return formatCart(cart);
};

export const removeItem = async (userId: string, productId: string) => {
    let targetProductId = productId;
    if (!repo.isUuid(productId)) {
        const prod = await repo.resolveProduct(productId);
        if (prod) targetProductId = prod.id;
    }
    const cart = await repo.setCartItemQuantity(userId, targetProductId, 0);
    return formatCart(cart);
};

export const clearMyCart = async (userId: string) => {
    const cart = await repo.clearCart(userId);
    return formatCart(cart);
};
