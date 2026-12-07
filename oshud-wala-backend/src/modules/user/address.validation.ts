import { z } from 'zod';

// undefined = pathano hoyni, "" ba null = mushe dao
const emptyToNull = (val: unknown) => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (typeof val === 'string') {
        const s = val.trim();
        return s === '' ? null : s;
    }
    return val;
};

const optionalText = (max: number) =>
    z.preprocess(emptyToNull, z.string().max(max).nullable().optional());

const optionalCoord = (min: number, max: number) =>
    z.preprocess((val) => {
        const v = emptyToNull(val);
        if (typeof v === 'string') return Number(v);
        return v;
    }, z.number().min(min).max(max).nullable().optional());

const boolish = z.preprocess((val) => {
    if (val === 'true') return true;
    if (val === 'false') return false;
    return val;
}, z.boolean().optional());

const addressBody = z.object({
    label: optionalText(50),
    fullName: z.string().trim().min(2, 'Full name is required').max(120),
    phone: z.string().trim().min(10, 'Valid phone is required').max(15),
    line1: z.string().trim().min(2, 'Address Line 1 is required').max(200),
    line2: optionalText(200),
    landmark: optionalText(200),
    city: z.string().trim().min(2, 'City is required').max(100),
    state: z.string().trim().min(2, 'State is required').max(100),
    pincode: z.preprocess(
        (v) => (typeof v === 'number' ? String(v) : v),
        z.string().trim().regex(/^\d{4,10}$/, 'Valid pincode is required')
    ),
    latitude: optionalCoord(-90, 90),
    longitude: optionalCoord(-180, 180),
    isDefault: boolish
});

export const addressIdSchema = z.object({
    params: z.object({ id: z.string().uuid('Invalid address id') })
});

export const createAddressSchema = z.object({
    body: addressBody
});

export const updateAddressSchema = z.object({
    params: z.object({ id: z.string().uuid('Invalid address id') }),
    body: addressBody.partial()
});
