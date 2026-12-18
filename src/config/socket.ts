import { verifyAccessToken } from '../utils/jwt.util';
import { assertAccountActive } from '../utils/accountStatus';
import { Server as HttpServer } from 'http';
import { Server as SocketIOServer, Socket } from 'socket.io';

let io: SocketIOServer | null = null;

export const initSocket = (httpServer: HttpServer) => {
  const envOrigins = process.env.FRONTEND_URL
    ? process.env.FRONTEND_URL.split(',').map((o) => o.trim()).filter(Boolean)
    : [];

  const allowedOrigins = Array.from(
    new Set([
      ...envOrigins,
      'https://oshudwala.in',
      'https://www.oshudwala.in',
      'http://localhost:5173',
      'http://localhost:3000',
    ])
  );

  io = new SocketIOServer(httpServer, {
    cors: {
      origin: allowedOrigins.length > 0 ? allowedOrigins : true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      credentials: true,
    },
    transports: ['polling', 'websocket'],
  });

  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    // Guests can receive public broadcasts only.
    if (!token) return next();
    try {
      const { userId, exp, sessionId } = verifyAccessToken(token);
      if (!sessionId || typeof userId !== 'string' || !userId || !Number.isFinite(exp)) {
        return next(new Error('Unauthorized'));
      }
      const role = await assertAccountActive(userId, sessionId);
      socket.data.identity = { userId, role, sessionId, expiresAt: exp * 1000 };
      next();
    } catch {
      next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket: Socket) => {
    const identity = socket.data.identity;
    if (!identity) return;
    const { userId, role, sessionId, expiresAt } = identity;
    socket.join(['user:' + userId, 'role:' + role, 'session:' + sessionId]);
    const timer = setTimeout(() => socket.disconnect(true), Math.max(0, expiresAt - Date.now()));
    socket.once('disconnect', () => clearTimeout(timer));
  });

  console.log('⚡ Socket.io initialized for real-time notifications & announcements');
  return io;
};

export const getIO = (): SocketIOServer | null => io;

export const emitToUser = (userId: string, event: string, payload: any) => {
  if (!io || !userId) return;
  const room = `user:${userId}`;
  const clientsCount = io.sockets.adapter.rooms.get(room)?.size || 0;
  console.log(`⚡ [Socket] Emitting "${event}" -> ${room} (active sockets: ${clientsCount})`);
  io.to(room).emit(event, payload);
};

export const emitToRoles = (roles: string[], event: string, payload: any) => {
  if (!io) {
    console.warn('⚠️ Socket.io not initialized! Check server.ts -> initSocket(server)');
    return;
  }

  const normalized = (roles || []).map((r) => String(r).trim().toUpperCase());
  console.log(`📢 Emitting "${event}" to roles:`, normalized);

  if (normalized.length === 0 || normalized.includes('ALL')) {
    io.emit(event, payload);
    return;
  }

  let emitter: any = io;
  for (const r of normalized) {
    emitter = emitter.to(`role:${r}`);
  }
  emitter.emit(event, payload);
};