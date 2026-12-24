'use strict';
const { Server } = require('socket.io');
const config = require('../config');
const logger = require('../utils/logger');
const { resolveSession } = require('./deviceRegistry');
const { getSession } = require('../whatsapp/client');
const { buildTenantFilter } = require('../utils/tenantHelpers');

let io = null;

const allowedOrigins = [
  // Production
  'https://digiwppconnect-frontend.digibysr.in',
  'https://digiwppconnect-backend.digibysr.in',
  // Legacy / other projects
  'https://visualeye.digibysr.in',
  'https://www.visualeye.digibysr.in',
  'http://visualeye.digibysr.in',
  'http://www.visualeye.digibysr.in',
  'https://visualeyeye.netlify.app',
  'https://www.visualeyeye.netlify.app',
  // Local dev
  'http://localhost:5173',
  'http://localhost:5174',
  'http://139.59.65.108',
  'http://139.59.65.108:3006',
  'http://139.59.65.108:8086',
];

function init(httpServer) {
  io = new Server(httpServer, {
    cors: {
      origin(origin, cb) {
        if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
        return cb(new Error('Not allowed by CORS'));
      },
      methods: ['GET', 'POST'],
      credentials: true,
    },
    transports: ['websocket', 'polling'],
  });

  io.use((socket, next) => {
    const jwt = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (jwt && config.auth.jwtSecret) {
      try {
        socket.data.user = require('jsonwebtoken').verify(jwt, config.auth.jwtSecret);
        return next();
      } catch (_) {}
    }

    const key =
      socket.handshake.auth?.apiKey ||
      socket.handshake.headers?.['x-api-key'] ||
      socket.handshake.query?.api_key;
    if (config.auth.apiKey && key && key === config.auth.apiKey) {
      socket.data.isApiKey = true;
      return next();
    }

    if (!config.auth.apiKey && !jwt) return next();

    logger.warn(`[Socket] Rejected connection from ${socket.handshake.address} — bad credentials`);
    return next(new Error('Unauthorized'));
  });

  io.on('connection', (socket) => {
    logger.info(`[Socket] Client connected: ${socket.id}`);
    socket.on('join:device', async (token) => {
      if (typeof token !== 'string' || token.length === 0) return;
      if (!socket.data.user && !socket.data.isApiKey) return;
      try {
        const tenantFilter = socket.data.user ? buildTenantFilter({ user: socket.data.user }) : null;
        const sessionName = await resolveSession(token, tenantFilter);
        if (!sessionName) return;

        socket.join(`device:${token}`);
        logger.info(`[Socket] ${socket.id} joined room device:${token}`);

        const session = getSession(sessionName);
        if (!session) return;
        if (session.status === 'connected' || session.isReady) {
          socket.emit('device:connected', { token, sessionName });
        } else if (session.latestQR) {
          socket.emit('device:qr', { token, sessionName, qr: session.latestQR });
          socket.emit('device:status', { token, sessionName, status: 'qr_ready', isReady: false });
        } else {
          socket.emit('device:status', { token, sessionName, status: session.status, isReady: false });
        }
      } catch (err) {
        logger.warn(`[Socket] join:device failed for ${token}: ${err.message}`);
      }
    });

    socket.on('leave:device', (token) => {
      socket.leave(`device:${token}`);
    });

    socket.on('disconnect', (reason) => {
      logger.info(`[Socket] Client disconnected: ${socket.id} (${reason})`);
    });
  });

  logger.info('[Socket] Socket.IO initialised.');
  return io;
}

function getIO() {
  if (!io) throw new Error('[Socket] Not initialised. Call socketManager.init(httpServer) first.');
  return io;
}

function broadcast(event, data) {
  if (!io) return;
  io.emit(event, data);
}

function emitToDevice(token, event, data) {
  if (!io) return;
  io.to(`device:${token}`).emit(event, data);
}

function emitDeviceStatus(token, sessionName, status, isReady) {
  broadcast('device:status', { token, sessionName, status, isReady });
}

function emitDeviceQR(token, sessionName, qr) {
  emitToDevice(token, 'device:qr', { token, sessionName, qr });
}

function emitDeviceConnected(token, sessionName) {
  broadcast('device:connected', { token, sessionName });
}

function emitDevicesUpdate() {
  broadcast('devices:update', {});
}

function emitHealth(data) {
  broadcast('health', data);
}

function emitQueueJob(sessionName, job) {
  broadcast('queue:job', { sessionName, job });
}

function emitQueueUpdate(sessionName, jobs) {
  broadcast('queue:update', { sessionName, jobs });
}

function emitInboxMessage(sessionName, message) {
  broadcast('inbox:message', { sessionName, message });
}

module.exports = {
  init,
  getIO,
  broadcast,
  emitToDevice,
  emitDeviceStatus,
  emitDeviceQR,
  emitDeviceConnected,
  emitDevicesUpdate,
  emitHealth,
  emitQueueJob,
  emitQueueUpdate,
  emitInboxMessage,
};
