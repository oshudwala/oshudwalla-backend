import { z } from 'zod';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD");

const optionalAge = z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : Number(v)),
    z.number().int().min(0).max(120).optional().nullable()
);

export const bookAppointmentSchema = z.object({
    body: z.object({
        slotId: z.string().uuid("Valid slotId is required").optional().nullable(),
        pharmacyDoctorId: z.string().uuid("Valid pharmacyDoctorId is required").optional().nullable(),
        date: isoDate.optional().nullable(),
        slotDate: isoDate.optional().nullable(),
        startMinute: z.coerce.number().int().min(0).max(1440).optional().nullable(),
        endMinute: z.coerce.number().int().min(0).max(1440).optional().nullable(),
        slotTime: z.string().optional().nullable(),
        reason: z.string().trim().max(500).optional().nullable(),
        notes: z.string().trim().max(2000).optional().nullable(),
        visitNotes: z.string().trim().max(2000).optional().nullable(),
        patientAge: optionalAge,
        age: optionalAge,
        patientGender: z.string().trim().max(20).optional().nullable(),
        gender: z.string().trim().max(20).optional().nullable(),
        patientName: z.string().trim().max(120).optional().nullable(),
        patientPhone: z.string().trim().max(20).optional().nullable(),
        idempotencyKey: z.string().trim().min(4).max(100).optional().nullable(),
    }).refine((d) => Boolean(d.slotId || (d.pharmacyDoctorId && (d.date || d.slotDate))), {
        message: "Either slotId or pharmacyDoctorId with date is required",
    }),
});

export const appointmentIdParamSchema = z.object({
    params: z.object({ id: z.string().uuid("Invalid appointment id") }),
});

export const cancelAppointmentSchema = z.object({
    params: z.object({ id: z.string().uuid("Invalid appointment id") }),
    body: z.object({
        cancelReason: z.string().trim().max(300).optional().nullable(),
    }),
});

export const updateAppointmentStatusSchema = z.object({
    params: z.object({ id: z.string().uuid("Invalid appointment id") }),
    body: z.object({
        status: z.enum(['CHECKED_IN', 'IN_CONSULTATION', 'COMPLETED', 'NO_SHOW']),
        doctorNotes: z.string().trim().max(1000).optional().nullable(),
    }),
});

export const listPharmacyDoctorAppointmentsSchema = z.object({
    params: z.object({ pharmacyDoctorId: z.string().uuid("Invalid pharmacyDoctorId") }),
    query: z.object({
        date: isoDate.optional(),
    }),
});

export const getQueueSchema = z.object({
    params: z.object({ pharmacyDoctorId: z.string().uuid("Invalid pharmacyDoctorId") }),
    query: z.object({
        date: isoDate.optional(),
    }),
});

export const updateQueueStatusSchema = z.object({
    params: z.object({ pharmacyDoctorId: z.string().uuid("Invalid pharmacyDoctorId") }),
    body: z.object({
        queueDate: isoDate,
        status: z.enum(['OPEN', 'PAUSED', 'CLOSED']),
    }),
});
