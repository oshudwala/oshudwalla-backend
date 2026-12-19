import { RoleName } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/apiError';

type Actor = { id: string; role: RoleName };

const doctorInclude = {
    user: { select: { id: true, status: true } },
    specializations: { include: { specialization: true } },
    pharmacies: {
        where: { isActive: true },
        select: {
            id: true,
            pharmacyId: true,
            consultationFeePaise: true,
            isActive: true,
            pharmacy: {
                select: {
                    id: true,
                    name: true,
                    city: true,
                    line1: true,
                    line2: true,
                    state: true,
                    pincode: true,
                    phone: true,
                    email: true,
                    logoUrl: true,
                    hasClinicService: true,
                },
            },
            schedules: {
                where: { isActive: true },
                orderBy: { dayOfWeek: 'asc' as const },
                select: {
                    id: true,
                    dayOfWeek: true,
                    weekOfMonth: true,
                    specificDate: true,
                    startMinute: true,
                    endMinute: true,
                    slotDurationMinutes: true,
                    slotCapacity: true,
                    recurrenceType: true,
                    validFrom: true,
                    validTo: true,
                },
            },
        },
    },
};

export const onboardDoctorToPharmacy = async (pharmacyId: string, doctorData: any) => {
    return await prisma.$transaction(async (tx) => {
        const searchConditions: any[] = [];
        if (doctorData.phone) searchConditions.push({ phone: doctorData.phone });
        if (doctorData.email) searchConditions.push({ email: doctorData.email });

        const user = await tx.user.findFirst({
            where: { OR: searchConditions },
            include: { role: true },
        });

        let doctor = null;

        const regNo = doctorData.registrationNumber ? String(doctorData.registrationNumber).trim() : null;

        if (user) {
            doctor = await tx.doctor.findUnique({ where: { userId: user.id } });
            if (!doctor) {
                if (user.role.name !== 'PATIENT') {
                    throw new ApiError(409, `This phone/email already belongs to a ${user.role.name} account and cannot be converted to a Doctor.`);
                }
                let doctorRole = await tx.role.findUnique({ where: { name: 'DOCTOR' } });
                if (!doctorRole) {
                    doctorRole = await tx.role.create({ data: { name: 'DOCTOR', description: 'Medical Doctor' } });
                }
                await tx.user.update({ where: { id: user.id }, data: { roleId: doctorRole.id } });

                doctor = await tx.doctor.create({
                    data: {
                        userId: user.id,
                        fullName: doctorData.fullName,
                        phone: user.phone,
                        email: user.email,
                        registrationNumber: regNo,
                        qualifications: doctorData.qualifications ?? null,
                        experienceYears: doctorData.experienceYears ?? null,
                        bio: doctorData.bio,
                    },
                });
            }
        } else {
            doctor = searchConditions.length > 0 ? await tx.doctor.findFirst({ where: { OR: searchConditions } }) : null;
            if (!doctor) {
                doctor = await tx.doctor.create({
                    data: {
                        fullName: doctorData.fullName,
                        phone: doctorData.phone || null,
                        email: doctorData.email || null,
                        registrationNumber: regNo,
                        qualifications: doctorData.qualifications ?? null,
                        experienceYears: doctorData.experienceYears ?? null,
                        bio: doctorData.bio,
                    },
                });
            }
        }

        // Resolve all specialization IDs (from IDs array/single + optional names array/comma-separated string)
        const resolvedSpecIds = new Set<string>();
        if (Array.isArray(doctorData.specializationIds)) {
            doctorData.specializationIds.filter(Boolean).forEach((id: string) => resolvedSpecIds.add(id));
        }
        if (doctorData.specializationId) {
            resolvedSpecIds.add(doctorData.specializationId);
        }
        const rawSpecNames: string[] = [];
        if (Array.isArray(doctorData.specializations)) {
            doctorData.specializations.forEach((s: any) => {
                if (typeof s === 'string' && s.trim()) rawSpecNames.push(s.trim());
            });
        }
        if (typeof doctorData.specialization === 'string' && doctorData.specialization.trim()) {
            doctorData.specialization
                .split(',')
                .map((s: string) => s.trim())
                .filter(Boolean)
                .forEach((s: string) => rawSpecNames.push(s));
        }
        for (const specName of rawSpecNames) {
            let specRecord = await tx.specialization.findFirst({
                where: { name: { equals: specName, mode: 'insensitive' } },
            });
            if (!specRecord) {
                specRecord = await tx.specialization.create({ data: { name: specName } });
            }
            resolvedSpecIds.add(specRecord.id);
        }

        for (const specId of resolvedSpecIds) {
            const existingSpec = await tx.doctorSpecialization.findFirst({
                where: { doctorId: doctor.id, specializationId: specId },
            });
            if (!existingSpec) {
                await tx.doctorSpecialization.create({
                    data: { doctorId: doctor.id, specializationId: specId },
                });
            }
        }

        const existingPharmacyLink = await tx.pharmacyDoctor.findFirst({
            where: { pharmacyId, doctorId: doctor.id },
        });
        if (!existingPharmacyLink) {
            await tx.pharmacyDoctor.create({
                data: {
                    pharmacyId,
                    doctorId: doctor.id,
                    consultationFeePaise: doctorData.consultationFeePaise || 0,
                    isActive: true,
                },
            });
        } else {
            await tx.pharmacyDoctor.update({
                where: { id: existingPharmacyLink.id },
                data: { consultationFeePaise: doctorData.consultationFeePaise || existingPharmacyLink.consultationFeePaise },
            });
        }

        return await tx.doctor.findUnique({
            where: { id: doctor.id },
            include: {
                user: { select: { id: true, status: true } },
                specializations: { include: { specialization: true } },
                pharmacies: { where: { pharmacyId }, select: { consultationFeePaise: true, isActive: true } },
            },
        });
    });
};

export const getPharmacyDoctors = async (pharmacyId: string) => {
    return await prisma.pharmacyDoctor.findMany({
        where: { pharmacyId, isActive: true },
        include: {
            doctor: {
                include: {
                    user: { select: { id: true, status: true } },
                    specializations: { include: { specialization: true } },
                },
            },
        },
    });
};

// ---------------- Step 4: Global Doctor Profile & PharmacyDoctor Assignment ----------------

export const findDoctorById = (id: string) =>
    prisma.doctor.findUnique({ where: { id }, include: doctorInclude });

export const findDoctorByUserId = (userId: string) =>
    prisma.doctor.findUnique({ where: { userId }, include: doctorInclude });

export const findPharmacyById = (id: string) =>
    prisma.pharmacy.findUnique({ where: { id } });

export const findActiveOwnerLink = (userId: string, pharmacyId: string) =>
    prisma.pharmacyStaff.findFirst({
        where: { userId, pharmacyId, staffRole: 'OWNER', isActive: true },
    });

export const findActiveStaffLink = (userId: string, pharmacyId: string) =>
    prisma.pharmacyStaff.findFirst({
        where: { userId, pharmacyId, isActive: true },
    });

export const findStaffAccessToDoctor = (userId: string, doctorId: string) =>
    prisma.pharmacyStaff.findFirst({
        where: {
            userId,
            isActive: true,
            pharmacy: {
                doctors: {
                    some: { doctorId, isActive: true },
                },
            },
        },
    });

export const countSpecializations = (ids: string[]) =>
    prisma.specialization.count({ where: { id: { in: ids } } });

export const listGlobalDoctors = (q?: string, specializationId?: string) => {
    const where: any = {};
    if (q) {
        where.OR = [
            { fullName: { contains: q, mode: 'insensitive' } },
            { registrationNumber: { contains: q, mode: 'insensitive' } },
        ];
    }
    if (specializationId) {
        where.specializations = { some: { specializationId } };
    }
    return prisma.doctor.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        include: doctorInclude,
    });
};

export const createGlobalDoctorWithAudit = (data: any, specializationIds: string[], actor: Actor) =>
    prisma.$transaction(
        async (tx) => {
            const doctor = await tx.doctor.create({
                data: {
                    fullName: data.fullName,
                    phone: data.phone ?? null,
                    email: data.email ?? null,
                    registrationNumber: data.registrationNumber ?? null,
                    qualifications: data.qualifications ?? null,
                    experienceYears: data.experienceYears ?? null,
                    bio: data.bio ?? null,
                    languages: data.languages ?? [],
                    isVerified: data.isVerified ?? false,
                    isFeatured: data.isFeatured ?? false,
                    specializations: {
                        create: specializationIds.map((specializationId) => ({ specializationId })),
                    },
                },
                include: doctorInclude,
            });

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'DOCTOR_CREATED',
                    entityType: 'Doctor',
                    entityId: doctor.id,
                    after: doctor as any,
                },
            });

            return doctor;
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const updateGlobalDoctorWithAudit = (id: string, before: any, data: any, specializationIds: string[] | undefined, actor: Actor, consultationFeePaise?: number | null) =>
    prisma.$transaction(
        async (tx) => {
            if (specializationIds !== undefined) {
                await tx.doctorSpecialization.deleteMany({ where: { doctorId: id } });
                await tx.doctorSpecialization.createMany({
                    data: specializationIds.map((specializationId) => ({ doctorId: id, specializationId })),
                });
            }

            if (consultationFeePaise !== undefined) {
                await tx.pharmacyDoctor.updateMany({
                    where: { doctorId: id },
                    data: { consultationFeePaise: consultationFeePaise ?? 0 },
                });
            }

            const updated = await tx.doctor.update({
                where: { id },
                data,
                include: doctorInclude,
            });

            if (before.userId) {
                const userUpdate: any = {};
                if (data.fullName) userUpdate.fullName = data.fullName;
                if (data.phone) userUpdate.phone = data.phone;
                if (data.email !== undefined) userUpdate.email = data.email;
                if (Object.keys(userUpdate).length > 0) {
                    await tx.user.update({
                        where: { id: before.userId },
                        data: userUpdate,
                    });
                }
            }

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'DOCTOR_UPDATED',
                    entityType: 'Doctor',
                    entityId: id,
                    before: before as any,
                    after: updated as any,
                },
            });

            return updated;
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const upsertPharmacyDoctorWithAudit = (pharmacyId: string, doctorId: string, consultationFeePaise: number, actor: Actor) =>
    prisma.$transaction(
        async (tx) => {
            const existing = await tx.pharmacyDoctor.findUnique({
                where: { pharmacyId_doctorId: { pharmacyId, doctorId } },
            });

            const assignment = existing
                ? await tx.pharmacyDoctor.update({
                      where: { id: existing.id },
                      data: { consultationFeePaise, isActive: true },
                      include: {
                          doctor: { select: { id: true, fullName: true, registrationNumber: true } },
                          pharmacy: { select: { id: true, name: true } },
                      },
                  })
                : await tx.pharmacyDoctor.create({
                      data: { pharmacyId, doctorId, consultationFeePaise, isActive: true },
                      include: {
                          doctor: { select: { id: true, fullName: true, registrationNumber: true } },
                          pharmacy: { select: { id: true, name: true } },
                      },
                  });

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'DOCTOR_ASSIGNED_TO_PHARMACY',
                    entityType: 'PharmacyDoctor',
                    entityId: assignment.id,
                    before: existing ? (existing as any) : undefined,
                    after: assignment as any,
                },
            });

            return assignment;
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const findAssignmentById = (id: string) =>
    prisma.pharmacyDoctor.findUnique({ where: { id } });

export const updateAssignmentStatusWithAudit = (assignment: any, isActive: boolean, actor: Actor) =>
    prisma.$transaction(
        async (tx) => {
            const updated = await tx.pharmacyDoctor.update({
                where: { id: assignment.id },
                data: { isActive },
            });
            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'DOCTOR_ASSIGNMENT_STATUS_UPDATED',
                    entityType: 'PharmacyDoctor',
                    entityId: assignment.id,
                    before: { isActive: assignment.isActive } as any,
                    after: { isActive: updated.isActive } as any,
                },
            });
            return updated;
        },
        { maxWait: 10000, timeout: 30000 }
    );

export const deleteGlobalDoctorWithAudit = (doctor: any, actor: Actor) =>
    prisma.$transaction(
        async (tx) => {
            const pdRows = await tx.pharmacyDoctor.findMany({
                where: { doctorId: doctor.id },
                select: { id: true },
            });
            for (const pd of pdRows) {
                await tx.appointmentSlot.deleteMany({ where: { pharmacyDoctorId: pd.id } });
                await tx.appointment.deleteMany({ where: { pharmacyDoctorId: pd.id } });
                await tx.queueDay.deleteMany({ where: { pharmacyDoctorId: pd.id } });
                await tx.doctorSchedule.deleteMany({ where: { pharmacyDoctorId: pd.id } });
                await tx.scheduleException.deleteMany({ where: { pharmacyDoctorId: pd.id } });
                await tx.receptionistDoctor.deleteMany({ where: { pharmacyDoctorId: pd.id } });
            }
            await tx.pharmacyDoctor.deleteMany({ where: { doctorId: doctor.id } });
            await tx.doctorSpecialization.deleteMany({ where: { doctorId: doctor.id } });
            await tx.review.deleteMany({ where: { doctorId: doctor.id } });

            await tx.doctor.delete({ where: { id: doctor.id } });

            if (doctor.userId) {
                const linkedUser = await tx.user.findUnique({
                    where: { id: doctor.userId },
                    include: { role: true },
                });
                if (linkedUser && linkedUser.role?.name === 'DOCTOR') {
                    const uWallets = await tx.wallet.findMany({ where: { userId: doctor.userId } });
                    for (const uw of uWallets) {
                        await tx.ledgerEntry.deleteMany({ where: { walletId: uw.id } });
                        await tx.withdrawalRequest.deleteMany({ where: { walletId: uw.id } });
                        await tx.wallet.delete({ where: { id: uw.id } });
                    }
                    await tx.session.deleteMany({ where: { userId: doctor.userId } });
                    await tx.passwordResetToken.deleteMany({ where: { userId: doctor.userId } });
                    await tx.address.deleteMany({ where: { userId: doctor.userId } });
                    await tx.notification.deleteMany({ where: { userId: doctor.userId } });
                    await tx.notificationSetting.deleteMany({ where: { userId: doctor.userId } });
                    await tx.notificationPreference.deleteMany({ where: { userId: doctor.userId } });
                    await tx.deviceToken.deleteMany({ where: { userId: doctor.userId } });
                    await tx.auditLog.updateMany({ where: { actorId: doctor.userId }, data: { actorId: null } });
                    await tx.user.delete({ where: { id: doctor.userId } });
                }
            }

            await tx.auditLog.create({
                data: {
                    actorId: actor.id,
                    actorRole: actor.role,
                    action: 'DOCTOR_DELETED',
                    entityType: 'Doctor',
                    entityId: doctor.id,
                    before: {
                        id: doctor.id,
                        fullName: doctor.fullName,
                        userId: doctor.userId || null,
                    } as any,
                },
            });

            return { id: doctor.id, deleted: true };
        },
        { maxWait: 10000, timeout: 30000 }
    );
