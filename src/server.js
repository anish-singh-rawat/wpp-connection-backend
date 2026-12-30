'use strict';
require('dotenv').config();

const cors = require('cors');
const helmet = require('helmet');
const hpp = require('hpp');
const compression = require('compression');
const morgan = require('morgan');
const express = require('express');
const mongoose = require('mongoose');

const config = require('./config');
const logger = require('./utils/logger');
const queue = require('./services/messageQueue');
const { bootAllDevices, shutdownAll } = require('./services/sessionManager');
const { startScheduler, stopScheduler } = require('./services/groupImageScheduler');
const routes = require('./routes');
const socketManager = require('./services/socketManager');

const app = express();

const extraOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const allowedOrigins = [
  "https://digiwppconnect-frontend.digibysr.in",
  "https://www.digiwppconnect-frontend.digibysr.in",
  "https://digiwppconnect-backend.digibysr.in",
  "https://visualeye.digibysr.in",
  "https://www.visualeye.digibysr.in",
  "http://visualeye.digibysr.in",
  "http://www.visualeye.digibysr.in",
  "https://visualeyeye.netlify.app",
  "https://www.visualeyeye.netlify.app",
  "http://localhost:5173",
  "http://localhost:3000",
  "http://localhost:3001",
  "http://localhost:5174",
  "http://139.59.65.108",
  "http://139.59.65.108:3006",
  "http://139.59.65.108:8086",
  "http://168.144.144.141:3000",
  "http://168.144.144.141:3001",
  "http://168.144.144.141:8086",
  "http://168.144.144.141:8080",
  ...extraOrigins
];

const corsOptions = {
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error(`CORS blocked: ${origin}`));
  },
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
  exposedHeaders: ['x-api-key'],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
};

app.options('*', cors(corsOptions));
app.use(cors(corsOptions));

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !allowedOrigins.includes(origin)) {
    return res.status(403).json({ success: false, error: 'CORS blocked.' });
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,x-api-key');
  }
  next();
});

app.use(helmet({
  crossOriginResourcePolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: [
        "'self'",
        "ws://localhost:8086", "wss://localhost:8086", "http://localhost:8086",
        "ws://139.59.65.108:8086", "wss://139.59.65.108:8086",
        "https://digiwppconnect-backend.digibysr.in",
        "wss://digiwppconnect-backend.digibysr.in",
        "https://digiwppconnect-frontend.digibysr.in",
      ],
    },
  },
}));


app.use(compression({
  filter(req, res) {
    if (req.path.endsWith('/events')) return false;
    return compression.filter(req, res);
  },
}));
app.use(morgan('combined'));
app.use(hpp());

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

app.use((req, _res, next) => {
  logger.info(`[HTTP] ${req.method} ${req.path}`);
  next();
});

app.use('/', routes);

const { globalErrorHandler } = require('./middleware/errorHandler');
app.use(globalErrorHandler);


async function bootstrap() {
  try {
    logger.info(`[Server] Environment: ${config.server.env}`);

    logger.info('[Server] Connecting to MongoDB...');
    await mongoose.connect(config.mongodb.uri);
    logger.info('[Server] MongoDB connected.');

    await queue.recoverPendingJobs();

    const server = app.listen(config.server.port, '0.0.0.0', () => {
      logger.info(`[Server] Listening on 0.0.0.0:${config.server.port}`);
    });

    // headersTimeout must exceed the longest possible request lifecycle.
    // sendMedia to WhatsApp for a 16MB file on slow network can take ~120s.
    // headersTimeout < that causes Express to close the socket mid-response,
    // which strips CORS headers and the browser reports a CORS error.
    server.headersTimeout    = 180_000; // 3 minutes
    server.requestTimeout    = 180_000;
    server.keepAliveTimeout  = 65_000;

    socketManager.init(server);

    startScheduler();

    bootAllDevices();

  } catch (err) {
    logger.error(`[Server] Bootstrap failed: ${err.message}`);
    process.exit(1);
  }
}


async function shutdown(signal) {
  logger.info(`[Server] ${signal} received. Shutting down...`);
  stopScheduler();
  await shutdownAll();
  await mongoose.disconnect();
  logger.info('[Server] MongoDB disconnected.');
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.error(`[Server] Unhandled rejection: ${reason}`);
});

process.on('uncaughtException', (err) => {
  logger.error(`[Server] Uncaught exception: ${err.message}`);
  process.exit(1);
});

bootstrap();
