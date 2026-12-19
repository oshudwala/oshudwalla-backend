import { z } from 'zod';

// undefined = "field pathano hoyni" (kichu bodlabe na)
// null      = "mushe dao"
// ""        = khali input, tai null dhore nei
const emptyToNull = (val: unknown) => {
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (typeof val === 'string') {
        const s = val.trim();
        return s === '' ? null : s;
    }
    return val;
};

const optionalName = z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    z.string().trim().min(2, 'Full name must be at least 2 characters').max(120).optional()
);

const optionalEmail = z.preprocess((val) => {
    const v = emptyToNull(val);
    return typeof v === 'string' ? v.toLowerCase() : v;
}, z.string().email('Invalid email format').nullable().optional());

const optionalGender = z.preprocess((val) => {
    const v = emptyToNull(val);
    return typeof v === 'string' ? v.toUpperCase() : v;
}, z.enum(['MALE', 'FEMALE', 'OTHER']).nullable().optional());

const optionalDob = z.preprocess((val) => {
    const v = emptyToNull(val);
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
        return `${v}T00:00:00.000Z`;
    }
    return v;
}, z.string().datetime({ offset: true }).nullable().optional());

const optionalText = (maxLen: number) =>
    z.preprocess(emptyToNull, z.string().max(maxLen).nullable().optional());

const optionalAge = z.preprocess(
    (val) => {
        if (val === undefined) return undefined;
        if (val === null || val === '') return null;
        return Number(val);
    },
    z.number().int().min(0).max(120).nullable().optional()
);

export const updateProfileSchema = z.object({
    body: z.object({
        fullName: optionalName,
        name: optionalName,
        email: optionalEmail,
        dateOfBirth: optionalDob,
        age: optionalAge,
        gender: optionalGender,
        bloodGroup: optionalText(30),
        allergies: optionalText(1000),
        medicalNotes: optionalText(2000),
        visitNotes: optionalText(2000),
        avatarUrl: optionalText(1000),
        vehicleType: optionalText(120),
        vehicleNumber: optionalText(40),
        licenseNumber: optionalText(60),
        zone: optionalText(150),
        address: optionalText(300),
        upiId: optionalText(120),
    })
});
