import { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { ApiError } from '../utils/apiError';
import { uploadBufferToCloudinary } from '../modules/upload/upload.service';

const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (!ALLOWED_MIMES.has(file.mimetype)) {
            return cb(new ApiError(400, 'Only JPG, PNG, WEBP, and PDF files are allowed'));
        }
        cb(null, true);
    },
});

interface AutoUploadOptions {
    folder: string;
    targetBodyKey: string;
    nameFromBody?: string;
}


const resolveUploadFolder = (baseFolder: string, req: Request): string => {
    if (baseFolder === 'role-profile') {
        const userRole = String((req as any).user?.role || '').toUpperCase();
        if (userRole === 'DOCTOR') return 'doctor';
        if (userRole === 'DELIVERY_PARTNER' || userRole === 'RIDER') return 'rider';
        if (userRole === 'PHARMACY') return 'pharmacy';
        if (userRole === 'RECEPTIONIST' || userRole === 'CLINIC') return 'clinic';
        return 'profile';
    }
    if (baseFolder === 'pharmacy') {
        const isClinicOnly =
            (req.body?.hasClinicService === true || req.body?.hasClinicService === 'true') &&
            (req.body?.hasMedicineService === false || req.body?.hasMedicineService === 'false');
        if (isClinicOnly) return 'clinic';
    }
    return baseFolder;
};

const uploadBase64IfPresent = async (req: Request, options: AutoUploadOptions) => {
    if (!req.body || typeof req.body !== 'object') return;
    const candidateKeys = Array.from(new Set([options.targetBodyKey, 'avatarUrl', 'photoUrl', 'imageUrl', 'logoUrl']));
    for (const key of candidateKeys) {
        const val = req.body[key];
        if (typeof val === 'string' && val.startsWith('data:image/') && val.includes(';base64,')) {
            const match = val.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
            if (!match) continue;
            const mimeType = match[1];
            const buffer = Buffer.from(match[2], 'base64');
            const fakeFile = {
                buffer,
                mimetype: mimeType,
                size: buffer.length,
                originalname: `upload.${mimeType.split('/')[1] || 'jpg'}`,
            } as Express.Multer.File;

            const fileName = options.nameFromBody ? req.body?.[options.nameFromBody] : undefined;
            const oldStorageKey = req.body?.oldStorageKey as string | undefined;
            const resolvedFolder = resolveUploadFolder(options.folder, req);

            const uploaded = await uploadBufferToCloudinary(fakeFile, {
                folder: resolvedFolder,
                fileName,
                oldStorageKey,
            });

            req.body[key] = uploaded.url;
            if (key !== options.targetBodyKey && !req.body[options.targetBodyKey]) {
                req.body[options.targetBodyKey] = uploaded.url;
            }
        }
    }
};

export const autoUpload = (options: AutoUploadOptions) => {
    const multerMiddleware = upload.fields([
        { name: 'photo', maxCount: 1 },
        { name: 'image', maxCount: 1 },
        { name: 'file', maxCount: 1 },
    ]);

    return async (req: Request, res: Response, next: NextFunction) => {
        if (!req.is('multipart/form-data')) {
            try {
                await uploadBase64IfPresent(req, options);
                return next();
            } catch (uploadErr) {
                return next(uploadErr);
            }
        }

        multerMiddleware(req, res, async (err: any) => {
            if (err) return next(err);

            try {
                if (req.body && typeof req.body === 'object') {
                    for (const key of Object.keys(req.body)) {
                        const val = req.body[key];
                        if (typeof val === 'string') {
                            if (val === 'true') req.body[key] = true;
                            else if (val === 'false') req.body[key] = false;
                            else if ((val.startsWith('[') && val.endsWith(']')) || (val.startsWith('{') && val.endsWith('}'))) {
                                try { req.body[key] = JSON.parse(val); } catch {}
                            }
                        }
                    }
                }

                const filesObj = req.files as Record<string, Express.Multer.File[]> | undefined;
                const file = filesObj?.photo?.[0] || filesObj?.image?.[0] || filesObj?.file?.[0];

                if (file) {
                    const fileName = options.nameFromBody ? req.body?.[options.nameFromBody] : undefined;
                    const oldStorageKey = req.body?.oldStorageKey as string | undefined;

                    let resolvedFolder = options.folder;
                    if (resolvedFolder === 'role-profile') {
                        const userRole = String((req as any).user?.role || '').toUpperCase();
                        if (userRole === 'DOCTOR') resolvedFolder = 'doctor';
                        else if (userRole === 'DELIVERY_PARTNER' || userRole === 'RIDER') resolvedFolder = 'rider';
                        else if (userRole === 'PHARMACY') resolvedFolder = 'pharmacy';
                        else if (userRole === 'RECEPTIONIST' || userRole === 'CLINIC') resolvedFolder = 'clinic';
                        else resolvedFolder = 'profile';
                    } else if (resolvedFolder === 'pharmacy') {
                        const isClinicOnly =
                            (req.body?.hasClinicService === true || req.body?.hasClinicService === 'true') &&
                            (req.body?.hasMedicineService === false || req.body?.hasMedicineService === 'false');
                        if (isClinicOnly) resolvedFolder = 'clinic';
                    }

                    const uploaded = await uploadBufferToCloudinary(file, {
                        folder: resolvedFolder,
                        fileName,
                        oldStorageKey,
                    });

                    req.body[options.targetBodyKey] = uploaded.url;
                }

                next();
            } catch (uploadErr) {
                next(uploadErr);
            }
        });
    };
};

export const autoUploadPrescriptionFiles = () => {
    const multerMiddleware = upload.fields([
        { name: 'files', maxCount: 10 },
        { name: 'file', maxCount: 10 },
        { name: 'photo', maxCount: 10 },
    ]);

    return (req: Request, res: Response, next: NextFunction) => {
        if (!req.is('multipart/form-data')) {
            return next();
        }

        multerMiddleware(req, res, async (err: any) => {
            if (err) return next(err);

            try {
                const filesObj = req.files as Record<string, Express.Multer.File[]> | undefined;
                const incomingFiles = [
                    ...(filesObj?.files || []),
                    ...(filesObj?.file || []),
                    ...(filesObj?.photo || []),
                ];

                if (req.body && typeof req.body === 'object') {
                    if (req.body.pharmacyId === '' || req.body.pharmacyId === 'null' || req.body.pharmacyId === 'undefined') {
                        delete req.body.pharmacyId;
                    }
                    if (req.body.doctorName === '' || req.body.doctorName === 'null') {
                        req.body.doctorName = null;
                    }
                    if (req.body.patientNote === '' || req.body.patientNote === 'null') {
                        req.body.patientNote = null;
                    }
                    if (typeof req.body.deliveryAddress === 'string') {
                        const rawAddr = req.body.deliveryAddress.trim();
                        if (!rawAddr || rawAddr === 'null' || rawAddr === 'undefined') {
                            delete req.body.deliveryAddress;
                        } else if (rawAddr.startsWith('{') && rawAddr.endsWith('}')) {
                            try {
                                req.body.deliveryAddress = JSON.parse(rawAddr);
                            } catch {}
                        }
                    }
                }

                if (incomingFiles.length > 0) {
                    const uploadedFiles = await Promise.all(
                        incomingFiles.map((f) =>
                            uploadBufferToCloudinary(f, { folder: 'prescription' })
                        )
                    );

                    req.body.files = uploadedFiles.map((u) => ({
                        storageKey: u.storageKey,
                        mimeType: u.mimeType,
                        sizeBytes: u.sizeBytes,
                        checksumSha256: u.checksumSha256,
                    }));
                } else if (typeof req.body?.files === 'string') {
                    try { req.body.files = JSON.parse(req.body.files); } catch {}
                }

                next();
            } catch (uploadErr) {
                next(uploadErr);
            }
        });
    };
};
