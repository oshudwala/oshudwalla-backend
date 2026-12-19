import { z } from 'zod';

const emptyToNull = (val: unknown) =>
    typeof val === 'string' && val.trim() === '' ? null : val;

const optionalNullableString = (max: number) =>
    z.preprocess(emptyToNull, z.string().trim().max(max).optional().nullable());

const optionalNullablePhone = z.preprocess(
    emptyToNull,
    z.string().trim().regex(/^[0-9]{10,15}$/, "Valid phone number is required").optional().nullable()
);

const optionalNullableEmail = z.preprocess(
    emptyToNull,
    z.string().trim().email("Invalid email").optional().nullable()
);

const optionalNullableExperience = z.preprocess(
    (val) => (val === '' ? null : val === null || val === undefined ? val : Number(val)),
    z.number().int().min(0, "Experience years cannot be negative").max(80).optional().nullable()
);

const optionalNullableFeePaise = z.preprocess(
    (val) => (val === '' ? null : val === null || val === undefined ? val : Number(val)),
    z.number().int().min(0).max(10000000).optional().nullable()
);

export const addDoctorSchema = z.object({
    body: z.object({
        pharmacyId: z.string().uuid("Valid Pharmacy ID is required"),
        phone: z.preprocess(emptyToNull, z.string().min(10, "Valid phone number is required").optional().nullable()),
        email: optionalNullableEmail,
        fullName: z.string().min(2, "Doctor's full name is required"),
        specializationId: z.string().uuid("Valid Specialization ID is required").optional(),
        specializationIds: z.array(z.string().uuid("Invalid specializationId")).min(1).max(10).optional(),
        specialization: z.string().trim().min(1).max(500).optional(),
        specializations: z.array(z.string().trim().min(1).max(120)).min(1).max(10).optional(),
        registrationNumber: optionalNullableString(80),
        qualifications: optionalNullableString(200),
        experienceYears: optionalNullableExperience,
        consultationFeePaise: z.preprocess(
            (val) => (val === '' || val === null || val === undefined ? 0 : Number(val)),
            z.number().min(0).default(0)
        ),
        imageUrl: optionalNullableString(1000),
        bio: optionalNullableString(1000),
    }).refine((data) => data.phone || data.email, {
        message: "Either a valid phone number or an email must be provided",
        path: ["phone"],
    }).refine(
        (data) => Boolean(
            (data.specializationIds && data.specializationIds.length > 0) ||
            data.specializationId ||
            (data.specializations && data.specializations.length > 0) ||
            data.specialization
        ),
        {
            message: "At least one specialization is required",
            path: ["specializationIds"],
        }
    ),
});

export const createGlobalDoctorSchema = z.object({
    body: z.object({
        fullName: z.string().trim().min(2, "Doctor full name is required").max(120),
        phone: optionalNullablePhone,
        email: optionalNullableEmail,
        registrationNumber: optionalNullableString(80),
        qualifications: optionalNullableString(200),
        experienceYears: optionalNullableExperience,
        bio: optionalNullableString(1000),
        languages: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
        specializationIds: z.array(z.string().uuid("Invalid specializationId")).min(1, "At least one specialization is required").max(10),
        isVerified: z.boolean().optional(),
        isFeatured: z.boolean().optional(),
    }).refine((d) => Boolean(d.phone || d.email), {
        message: "Either phone or email must be provided",
        path: ["phone"],
    }),
});

export const updateGlobalDoctorSchema = z.object({
    params: z.object({ id: z.string().uuid("Invalid doctor id") }),
    body: z.object({
        fullName: z.string().trim().min(2).max(120).optional(),
        phone: optionalNullablePhone,
        email: optionalNullableEmail,
        registrationNumber: optionalNullableString(80),
        qualifications: optionalNullableString(200),
        experienceYears: optionalNullableExperience,
        consultationFeePaise: optionalNullableFeePaise,
        imageUrl: optionalNullableString(1000),
        bio: optionalNullableString(1000),
        languages: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
        specializationIds: z.array(z.string().uuid()).min(1).max(10).optional(),
        isVerified: z.boolean().optional(),
        isFeatured: z.boolean().optional(),
    }).refine((d) => Object.keys(d).length > 0, {
        message: "At least one field is required",
    }),
});

export const getDoctorByIdSchema = z.object({
    params: z.object({ id: z.string().uuid("Invalid doctor id") }),
});

export const assignDoctorSchema = z.object({
    body: z.object({
        pharmacyId: z.string().uuid("Valid pharmacyId is required"),
        doctorId: z.string().uuid("Valid doctorId is required"),
        consultationFeePaise: z.number().int().min(0).max(10000000).default(0),
    }),
});

export const updateAssignmentStatusSchema = z.object({
    params: z.object({ assignmentId: z.string().uuid("Invalid assignmentId") }),
    body: z.object({
        isActive: z.boolean(),
    }),
});
