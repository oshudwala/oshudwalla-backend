import { ApiError } from '../../utils/apiError';
import * as addressRepo from './address.repository';

const textOrNull = (v: any) => {
    if (v === undefined) return undefined;
    if (v === null) return null;
    const s = String(v).trim();
    return s === '' ? null : s;
};

const numOrNull = (v: any) => {
    if (v === undefined) return undefined;
    if (v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

// Shudhu allowed field gulo nibe. id, userId, createdAt, orders ityadi bad.
const pickAddressFields = (raw: any) => {
    const d = raw || {};
    const out: any = {};
    if (d.fullName !== undefined) out.fullName = String(d.fullName).trim();
    if (d.phone !== undefined) out.phone = String(d.phone).trim();
    if (d.line1 !== undefined) out.line1 = String(d.line1).trim();
    if (d.city !== undefined) out.city = String(d.city).trim();
    if (d.state !== undefined) out.state = String(d.state).trim();
    if (d.pincode !== undefined) out.pincode = String(d.pincode).trim();
    if (d.label !== undefined) out.label = textOrNull(d.label);
    if (d.line2 !== undefined) out.line2 = textOrNull(d.line2);
    if (d.landmark !== undefined) out.landmark = textOrNull(d.landmark);
    if (d.latitude !== undefined) out.latitude = numOrNull(d.latitude);
    if (d.longitude !== undefined) out.longitude = numOrNull(d.longitude);
    if (d.isDefault !== undefined) out.isDefault = d.isDefault === true || d.isDefault === 'true';
    return out;
};

export const addAddress = async (userId: string, data: any) => {
    if (!userId) throw new ApiError(401, 'Unauthorized access');
    return await addressRepo.createAddress(userId, pickAddressFields(data));
};

export const fetchAddresses = async (userId: string) => {
    if (!userId) throw new ApiError(401, 'Unauthorized access');
    return await addressRepo.getAddresses(userId);
};

export const modifyAddress = async (addressId: string, userId: string, data: any) => {
    if (!userId) throw new ApiError(401, 'Unauthorized access');
    const updated = await addressRepo.updateAddress(addressId, userId, pickAddressFields(data));
    if (!updated) throw new ApiError(404, 'Address not found');
    return updated;
};

export const removeAddress = async (addressId: string, userId: string) => {
    if (!userId) throw new ApiError(401, 'Unauthorized access');
    const deleted = await addressRepo.softDeleteAddress(addressId, userId);
    if (!deleted) throw new ApiError(404, 'Address not found');
    return { success: true };
};
