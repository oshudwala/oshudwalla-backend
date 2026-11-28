import { Server as HttpServer } from 'http';
import { Server as SocketIOServer, Socket } from 'socket.io';

let io: SocketIOServer | null = null;

export const initSocket = (httpServer: HttpServer) => {
  io = new SocketIOServer(httpServer, {
    cors: {
      origin: process.env.FRONTEND_URL || '*',
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      credentials: true,
    },
  });

  io.on('connection', (socket: Socket) => {
    const userId = socket.handshake.auth?.userId || socket.handshake.query?.userId;
    const role = socket.handshake.auth?.role || socket.handshake.query?.role;

    if (userId && typeof userId === 'string') {
      socket.join(`user:${userId}`);
    }
    if (role && typeof role === 'string') {
      socket.join(`role:${role.trim().toUpperCase()}`);
    }

    console.log('[socket] client connected | userId:', userId, '| role:', role, '| total clients:', io?.engine.clientsCount);

    socket.on('join_user_room', (uid: string) => {
      if (uid) socket.join(`user:${uid}`);
    });

    socket.on('join_role_room', (r: string) => {
      if (r) socket.join(`role:${String(r).trim().toUpperCase()}`);
    });

    socket.on('disconnect', () => {
      console.log('[socket] client disconnected | userId:', userId);
    });
  });

  console.log('⚡ Socket.io initialized for real-time notifications & announcements');
  return io;
};

export const getIO = (): SocketIOServer | null => io;

export const emitToUser = (userId: string, event: string, payload: any) => {
  if (!io || !userId) return;
  console.log('[socket] emitToUser', event, '-> user:', userId);
  io.to(`user:${userId}`).emit(event, payload);
};

export const emitToRoles = (roles: string[], event: string, payload: any) => {
  if (!io) return;
  const normalized = (roles || []).map((r) => String(r).trim().toUpperCase());
  console.log('[socket] emitToRoles', event, '-> roles:', normalized, '| connected clients:', io.engine.clientsCount);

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
