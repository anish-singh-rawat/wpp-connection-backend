'use strict';

const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const config = require('../config');
const logger = require('../utils/logger');
const User = require('../models/User');
const { getDevice } = require('./deviceRegistry');
const { getSession } = require('../whatsapp/client');
const { buildTenantFilter } = require('../utils/tenantHelpers');

let io = null;
const deviceMetaByToken = new Map();
const tokenBySession = new Map();

const extraOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const allowedOrigins = [
  'https://digiwppconnect-frontend.digibysr.in',
  'https://www.digiwppconnect-frontend.digibysr.in',
  'https://digiwppconnect-backend.digibysr.in',
  'https://visualeye.digibysr.in',
  'https://www.visualeye.digibysr.in',
  'http://visualeye.digibysr.in',
  'http://www.visualeye.digibysr.in',
  'https://visualeyeye.netlify.app',
  'https://www.visualeyeye.netlify.app',
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://139.59.65.108',
  'http://139.59.65.108:3006',
  'http://139.59.65.108:8086',
  'http://168.144.144.141:3000',
  'http://168.144.144.141:3001',
  'http://168.144.144.141:8086',
  'http://168.144.144.141:8080',
  ...extraOrigins,
];

function registerDeviceMeta(device) {
  if (!device?.token || !device?.sessionName) return;
  const meta = {
    token: device.token,
    sessionName: device.sessionName,
    customerId: device.customerId ? device.customerId.toString() : null,
    subCustomerId: device.subCustomerId ? device.subCustomerId.toString() : null,
  };
  deviceMetaByToken.set(meta.token, meta);
  tokenBySession.set(meta.sessionName, meta.token);
}

function unregisterDeviceMeta(token, sessionName) {
  if (token) deviceMetaByToken.delete(token);
  if (sessionName) tokenBySession.delete(sessionName);
}

function getScopedRooms(token, ownership = null) {
  const rooms = new Set(['role:SUPER_ADMIN']);
  if (token) rooms.add(`device:${token}`);
  const meta = ownership || (token ? deviceMetaByToken.get(token) : null);
  if (meta?.customerId) rooms.add(`customer:${meta.customerId.toString()}`);
  if (meta?.subCustomerId) rooms.add(`sub:${meta.subCustomerId.toString()}`);
  return Array.from(rooms);
}

function emitToRooms(rooms, event, data) {
  if (!io || !rooms.length) return;
  let target = io;
  for (const room of rooms) {
    target = target.to(room);
  }
  target.emit(event, data);
}

function joinUserRooms(socket) {
  const user = socket.data.user;
  if (!user) return;
  const userId = user.userId ? user.userId.toString() : null;
  if (user.role === 'SUPER_ADMIN') {
    socket.join('role:SUPER_ADMIN');
  } else if (user.role === 'CUSTOMER' && userId) {
    socket.join(`customer:${userId}`);
  } else if (user.role === 'SUB_CUSTOMER' && userId) {
    socket.join(`sub:${userId}`);
  }
}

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
    pingInterval: 25_000,
    pingTimeout: 20_000,
    maxHttpBufferSize: 1e6,
    connectionStateRecovery: {
      maxDisconnectionDuration: 2 * 60 * 1000,
      skipMiddlewares: true,
    },
  });

  io.use(async (socket, next) => {
    const rawJwt = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (rawJwt && rawJwt.startsWith('wpp_')) {
      try {
        const customers = await User.find({
          role: 'CUSTOMER',
          apiTokenStatus: 'enabled',
          isActive: true,
          status: 'active',
        }).select('+apiTokenHash role email parentCustomerId');
        for (const customer of customers) {
          if (customer.apiTokenHash && await customer.compareApiToken(rawJwt)) {
            socket.data.user = {
              userId: customer._id.toString(),
              email: customer.email,
              role: customer.role,
              parentCustomerId: null,
            };
            return next();
          }
        }
        return next(new Error('Unauthorized'));
      } catch (_) {
        return next(new Error('Unauthorized'));
      }
    }

    if (rawJwt && config.auth.jwtSecret) {
      try {
        const decoded = jwt.verify(rawJwt, config.auth.jwtSecret);
        const user = await User.findById(decoded.userId)
          .select('role parentCustomerId isActive status email')
          .lean();
        if (!user || !user.isActive || user.status !== 'active') {
          return next(new Error('Unauthorized'));
        }
        socket.data.user = {
          userId: user._id.toString(),
          email: user.email,
          role: user.role,
          parentCustomerId: user.parentCustomerId ? user.parentCustomerId.toString() : null,
        };
        return next();
      } catch (_) {
        return next(new Error('Unauthorized'));
      }
    }

    const key =
      socket.handshake.auth?.apiKey ||
      socket.handshake.headers?.['x-api-key'] ||
      socket.handshake.query?.api_key;
    if (key && key.startsWith('wpp_')) {
      try {
        const customers = await User.find({
          role: 'CUSTOMER',
          apiTokenStatus: 'enabled',
          isActive: true,
          status: 'active',
        }).select('+apiTokenHash role email parentCustomerId');
        for (const customer of customers) {
          if (customer.apiTokenHash && await customer.compareApiToken(key)) {
            socket.data.user = {
              userId: customer._id.toString(),
              email: customer.email,
              role: customer.role,
              parentCustomerId: null,
            };
            return next();
          }
        }
        return next(new Error('Unauthorized'));
      } catch (_) {
        return next(new Error('Unauthorized'));
      }
    }

    if (config.auth.apiKey && key && key === config.auth.apiKey) {
      socket.data.isApiKey = true;
      return next();
    }

    if (!config.auth.apiKey && !rawJwt) {
      return next();
    }

    logger.warn(`[Socket] Rejected connection from ${socket.handshake.address} — bad credentials`);
    return next(new Error('Unauthorized'));
  });

  io.on('connection', (socket) => {
    joinUserRooms(socket);
    logger.info(`[Socket] Client connected: ${socket.id} (${socket.data.user?.role || (socket.data.isApiKey ? 'API_KEY' : 'ANON')})`);

    socket.on('join:device', async (token, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (typeof token !== 'string' || !token.trim()) {
        return reply({ ok: false, error: 'Invalid device token.' });
      }
      if (!socket.data.user && !socket.data.isApiKey) {
        return reply({ ok: false, error: 'Unauthorized.' });
      }

      try {
        const tenantFilter = socket.data.user ? buildTenantFilter({ user: socket.data.user }) : null;
        const device = await getDevice(token, tenantFilter);
        if (!device) {
          return reply({ ok: false, error: 'Device not found or forbidden.' });
        }

        registerDeviceMeta(device);
        socket.join(`device:${token}`);
        logger.info(`[Socket] ${socket.id} joined room device:${token}`);

        const session = getSession(device.sessionName);
        const status = session?.status || 'unknown';
        const isReady = Boolean(session?.isReady);
        const hasQR = Boolean(session?.latestQR);

        if (status === 'connected' || isReady) {
          socket.emit('device:connected', { token, sessionName: device.sessionName });
        } else if (hasQR) {
          socket.emit('device:qr', { token, sessionName: device.sessionName, qr: session.latestQR });
          socket.emit('device:status', { token, sessionName: device.sessionName, status: 'qr_ready', isReady: false });
        } else {
          socket.emit('device:status', { token, sessionName: device.sessionName, status, isReady: false });
        }

        return reply({ ok: true, token, sessionName: device.sessionName, status, isReady, hasQR });
      } catch (err) {
        logger.warn(`[Socket] join:device failed for ${token}: ${err.message}`);
        return reply({ ok: false, error: 'Failed to join device room.' });
      }
    });

    socket.on('leave:device', (token, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (typeof token !== 'string' || !token.trim()) {
        return reply({ ok: false });
      }
      socket.leave(`device:${token}`);
      return reply({ ok: true });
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
  if (!io || !token) return;
  io.to(`device:${token}`).emit(event, data);
}

function emitDeviceStatus(token, sessionName, status, isReady) {
  const rooms = getScopedRooms(token);
  emitToRooms(rooms, 'device:status', { token, sessionName, status, isReady: Boolean(isReady) });
}

function emitDeviceQR(token, sessionName, qr) {
  emitToDevice(token, 'device:qr', { token, sessionName, qr });
}

function emitDeviceConnected(token, sessionName) {
  const rooms = getScopedRooms(token);
  emitToRooms(rooms, 'device:connected', { token, sessionName });
}

function emitDevicesUpdate(ownership = null) {
  if (ownership) {
    emitToRooms(getScopedRooms(ownership.token || null, ownership), 'devices:update', {});
    return;
  }
  broadcast('devices:update', {});
}

function emitHealth(data) {
  broadcast('health', data);
}

function emitQueueJob(sessionName, job) {
  const token = tokenBySession.get(sessionName);
  if (token) {
    emitToRooms(getScopedRooms(token), 'queue:job', { sessionName, job });
    return;
  }
  broadcast('queue:job', { sessionName, job });
}

function emitQueueUpdate(sessionName, jobs) {
  const token = tokenBySession.get(sessionName);
  if (token) {
    emitToRooms(getScopedRooms(token), 'queue:update', { sessionName, jobs });
    return;
  }
  broadcast('queue:update', { sessionName, jobs });
}

function emitInboxMessage(sessionName, message) {
  const token = tokenBySession.get(sessionName);
  if (token) {
    emitToRooms(getScopedRooms(token), 'inbox:message', { sessionName, message });
    return;
  }
  broadcast('inbox:message', { sessionName, message });
}

function emitGroupMessage(token, message) {
  emitToDevice(token, 'group:message', { token, message });
}

function emitGroupMedia(token, media) {
  emitToDevice(token, 'group:media', { token, media });
}

function emitGroupsSynced(token, count) {
  emitToDevice(token, 'groups:synced', { token, count });
}

module.exports = {
  init,
  getIO,
  broadcast,
  emitToDevice,
  registerDeviceMeta,
  unregisterDeviceMeta,
  emitDeviceStatus,
  emitDeviceQR,
  emitDeviceConnected,
  emitDevicesUpdate,
  emitHealth,
  emitQueueJob,
  emitQueueUpdate,
  emitInboxMessage,
  emitGroupMessage,
  emitGroupMedia,
  emitGroupsSynced,
};
