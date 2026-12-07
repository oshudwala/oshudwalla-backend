import { z } from 'zod';

const optionalGender = z.preprocess((val) => {
    if (val === '' || val === null || val === undefined) return null;
    return String(val).trim().toUpperCase();
}, z.enum(['MALE', 'FEMALE', 'OTHER']).nullable().optional());

const optionalDob = z.preprocess((val) => {
    if (val === '' || val === null || val === undefined) return null;
    const str = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
        return `${str}T00:00:00.000Z`;
    }
    return str;
}, z.string().datetime().nullable().optional());

const optionalNullableString = (maxLen = 1000) =>
    z.preprocess((val) => {
        if (val === undefined) return undefined;
        if (val === null) return null;
        const str = String(val).trim();
        return str === '' ? null : str;
    }, z.string().max(maxLen).nullable().optional());

export const updateProfileSchema = z.object({
    body: z.object({
        fullName: z.string().trim().min(2, "Full name must be at least 2 characters").max(120).optional(),
        name: z.string().trim().min(2, "Full name must be at least 2 characters").max(120).optional(),
        email: z.string().trim().email("Invalid email format").nullable().optional(),
        phone: z.string().trim().min(8).max(20).optional(),
        dateOfBirth: optionalDob,
        gender: optionalGender,
        bloodGroup: optionalNullableString(30),
        allergies: optionalNullableString(1000),
        medicalNotes: optionalNullableString(2000),
        avatarUrl: z.string().trim().nullable().optional(),
    })
});
