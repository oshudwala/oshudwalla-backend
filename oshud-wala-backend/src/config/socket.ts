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
    if (userId && typeof userId === 'string') {
      socket.join(`user:${userId}`);
    }

    socket.on('join_user_room', (uid: string) => {
      if (uid) socket.join(`user:${uid}`);
    });

    socket.on('disconnect', () => {
      // Cleanup handled automatically by Socket.io
    });
  });

  console.log('⚡ Socket.io initialized for real-time notifications');
  return io;
};

export const getIO = (): SocketIOServer | null => io;

export const emitToUser = (userId: string, event: string, payload: any) => {
  if (!io || !userId) return;
  io.to(`user:${userId}`).emit(event, payload);
};