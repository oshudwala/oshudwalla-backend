import http from 'http';
import app from './app';
import './modules/notification/notification.worker';
import dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';
import { initSocket } from './config/socket';
import { startPrescriptionRetentionScheduler } from './modules/prescription/prescription.cleanup';

dotenv.config();

const PORT = process.env.PORT || 5000;
export const prisma = new PrismaClient();

const server = http.createServer(app);

// Initialize centralized Socket.IO (used by notification.queue.ts -> emitToUser)
export const io = initSocket(server);
   
const startServer = async () => {
    try {
        await prisma.$connect();
        console.log('📦 Connected to Supabase PostgreSQL');

        try {
            await prisma.$executeRawUnsafe('ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "secondaryButtonText" TEXT;');
            await prisma.$executeRawUnsafe('ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "secondaryButtonLink" TEXT;');
            console.log('✅ Promotions table schema verified');
        } catch (dbErr: any) {
            console.warn('Notice checking promotions columns:', dbErr?.message || dbErr);
        }

        server.listen(PORT, () => {
            console.log(`🚀 Oshud Wala Server running on http://localhost:${PORT}`);
        });
        startPrescriptionRetentionScheduler();
    } catch (error) {
        console.error('❌ Database connection failed:', error);
        process.exit(1);
    }
};

startServer();