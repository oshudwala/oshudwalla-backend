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

  io.on('connection', (socket: Socket) => {
    const userId = socket.handshake.auth?.userId || socket.handshake.query?.userId;
    const role = socket.handshake.auth?.role || socket.handshake.query?.role;

    if (userId && typeof userId === 'string') {
      socket.join(`user:${userId}`);
    }
    if (role && typeof role === 'string') {
      socket.join(`role:${role.trim().toUpperCase()}`);
    }

    console.log(`⚡ Socket connected: ${socket.id} | user: ${userId || 'GUEST'} | role: ${role || 'GUEST'}`);

    socket.on('join_user_room', (uid: string) => {
      if (uid) {
        socket.join(`user:${uid}`);
        console.log(`⚡ Socket ${socket.id} joined room user:${uid}`);
      }
    });

    socket.on('join_role_room', (r: string) => {
      if (r) socket.join(`role:${String(r).trim().toUpperCase()}`);
    });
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