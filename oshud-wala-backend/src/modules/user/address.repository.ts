import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

export const getAddresses = async (userId: string) => {
    return await prisma.address.findMany({
        where: { userId, deletedAt: null },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }]
    });
};

// Prothom address hole nijei default. Notun default hole purono default off.
export const createAddress = async (userId: string, data: any) => {
    return await prisma.$transaction(async (tx) => {
        const total = await tx.address.count({ where: { userId, deletedAt: null } });
        const makeDefault = total === 0 || data.isDefault === true;

        if (makeDefault && total > 0) {
            await tx.address.updateMany({
                where: { userId, isDefault: true, deletedAt: null },
                data: { isDefault: false }
            });
        }
        return await tx.address.create({ data: { ...data, userId, isDefault: makeDefault } });
    });
};

// Address nijer na hole ba deleted hole null ferot dey (service 404 dey)
export const updateAddress = async (id: string, userId: string, data: any) => {
    return await prisma.$transaction(async (tx) => {
        const existing = await tx.address.findFirst({ where: { id, userId, deletedAt: null } });
        if (!existing) return null;

        const { isDefault, ...rest } = data;
        const patch: any = { ...rest };

        if (isDefault === true) {
            await tx.address.updateMany({
                where: { userId, isDefault: true, deletedAt: null, id: { not: id } },
                data: { isDefault: false }
            });
            patch.isDefault = true;
        }
        // isDefault: false ignore kora hoy, karon default thaka lagbei.
        // Onno address ke default korle ei ta nijei off hoye jabe.

        return await tx.address.update({ where: { id }, data: patch });
    });
};

export const softDeleteAddress = async (id: string, userId: string) => {
    return await prisma.$transaction(async (tx) => {
        const existing = await tx.address.findFirst({ where: { id, userId, deletedAt: null } });
        if (!existing) return false;

        await tx.address.update({ where: { id }, data: { deletedAt: new Date(), isDefault: false } });

        // Default delete hole sobcheye notun baki address ta default hobe
        if (existing.isDefault) {
            const next = await tx.address.findFirst({
                where: { userId, deletedAt: null },
                orderBy: { createdAt: 'desc' }
            });
            if (next) {
                await tx.address.update({ where: { id: next.id }, data: { isDefault: true } });
            }
        }
        return true;
    });
};
