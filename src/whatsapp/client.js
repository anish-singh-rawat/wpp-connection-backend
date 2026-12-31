'use strict';

const path   = require('path');
const fs     = require('fs');
const QRCode = require('qrcode');
const mime   = require('mime-types');

const {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  Browsers,
} = require('@whiskeysockets/baileys');

const config = require('../config');
const logger = require('../utils/logger');
const GroupMessage = require('../models/GroupMessage');
const Device = require('../models/Device');
const User = require('../models/User');

function toJid(chatId) {
  if (!chatId) return chatId;
  return chatId.replace('@c.us', '@s.whatsapp.net');
}

function extractPhoneNumber(jid) {
  if (!jid || typeof jid !== 'string') return null;
  const userPart = jid.split('@')[0] || '';
  return userPart.split(':')[0] || null;
}

function toTimestampDate(raw) {
  if (!raw) return new Date();
  if (raw instanceof Date) return raw;
  if (typeof raw === 'number') return new Date(raw * 1000);
  if (typeof raw === 'string') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? new Date(parsed * 1000) : new Date(raw);
  }
  if (typeof raw.toNumber === 'function') return new Date(raw.toNumber() * 1000);
  if (typeof raw.low === 'number') return new Date(raw.low * 1000);
  return new Date();
}

function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 4 && current; i++) {
    if (current.ephemeralMessage?.message) current = current.ephemeralMessage.message;
    else if (current.viewOnceMessage?.message) current = current.viewOnceMessage.message;
    else if (current.viewOnceMessageV2?.message) current = current.viewOnceMessageV2.message;
    else if (current.viewOnceMessageV2Extension?.message) current = current.viewOnceMessageV2Extension.message;
    else if (current.documentWithCaptionMessage?.message) current = current.documentWithCaptionMessage.message;
    else break;
  }
  return current;
}

function toNumberSafe(raw) {
  if (!raw) return 0;
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') return Number(raw) || 0;
  if (typeof raw.toNumber === 'function') return raw.toNumber();
  if (typeof raw.low === 'number') return raw.low;
  return 0;
}

function pickExtension(mimeType = '', fileName = '', type = '') {
  if (fileName && fileName.includes('.')) {
    const ext = path.extname(fileName).replace('.', '').toLowerCase();
    if (/^[a-z0-9]{1,10}$/.test(ext)) return ext;
  }
  const cleanMime = String(mimeType).split(';')[0].trim();
  const fromMime = cleanMime ? mime.extension(cleanMime) : '';
  if (fromMime) return fromMime;
  if (type === 'audio' || type === 'voice') return 'ogg';
  if (type === 'image') return 'jpg';
  if (type === 'sticker') return 'webp';
  if (type === 'video') return 'mp4';
  if (type === 'document') return 'bin';
  return 'bin';
}

function serializeMediaRef(rawMsg) {
  const unwrapped = unwrapMessage(rawMsg?.message);
  if (!unwrapped) return '';
  const mediaKeyName = ['imageMessage', 'stickerMessage', 'videoMessage', 'audioMessage', 'documentMessage']
    .find((k) => unwrapped[k]);
  if (!mediaKeyName) return '';
  const payload = {
    key: {
      remoteJid: rawMsg.key?.remoteJid || '',
      id: rawMsg.key?.id || '',
      fromMe: Boolean(rawMsg.key?.fromMe),
    },
    message: {
      [mediaKeyName]: unwrapped[mediaKeyName],
    },
  };
  return JSON.stringify(payload, (_k, v) => {
    if (v && (Buffer.isBuffer(v) || v instanceof Uint8Array)) {
      return { __b64: Buffer.from(v).toString('base64') };
    }
    if (v && v.type === 'Buffer' && Array.isArray(v.data)) {
      return { __b64: Buffer.from(v.data).toString('base64') };
    }
    return v;
  });
}

function deserializeMediaRef(refStr) {
  if (!refStr) return null;
  return JSON.parse(refStr, (_k, v) => {
    if (v && typeof v === 'object' && typeof v.__b64 === 'string' && Object.keys(v).length === 1) {
      return Buffer.from(v.__b64, 'base64');
    }
    return v;
  });
}

function extractMessageContent(rawMessage) {
  const message = unwrapMessage(rawMessage);
  if (!message) return { body: '', type: 'system', hasMedia: false };
  if (message.conversation) return { body: message.conversation, type: 'text', hasMedia: false };
  if (message.extendedTextMessage?.text) return { body: message.extendedTextMessage.text, type: 'text', hasMedia: false };
  if (message.imageMessage) {
    const m = message.imageMessage;
    return {
      body: m.caption || '[Image]',
      type: 'image',
      hasMedia: true,
      mediaMimeType: m.mimetype || 'image/jpeg',
      mediaFileName: `image.${pickExtension(m.mimetype || 'image/jpeg', '', 'image')}`,
      mediaSize: toNumberSafe(m.fileLength),
    };
  }
  if (message.stickerMessage) {
    const m = message.stickerMessage;
    return {
      body: '[Sticker]',
      type: 'sticker',
      hasMedia: true,
      mediaMimeType: m.mimetype || 'image/webp',
      mediaFileName: 'sticker.webp',
      mediaSize: toNumberSafe(m.fileLength),
    };
  }
  if (message.videoMessage) {
    const m = message.videoMessage;
    return {
      body: m.caption || '[Video]',
      type: 'video',
      hasMedia: true,
      mediaMimeType: m.mimetype || 'video/mp4',
      mediaFileName: `video.${pickExtension(m.mimetype || 'video/mp4', '', 'video')}`,
      mediaSize: toNumberSafe(m.fileLength),
      mediaDuration: toNumberSafe(m.seconds),
    };
  }
  if (message.audioMessage) {
    const m = message.audioMessage;
    const isVoice = Boolean(m.ptt);
    const mimeType = m.mimetype || 'audio/ogg; codecs=opus';
    return {
      body: isVoice ? '[Voice message]' : '[Audio]',
      type: isVoice ? 'voice' : 'audio',
      hasMedia: true,
      mediaMimeType: mimeType,
      mediaFileName: `${isVoice ? 'voice' : 'audio'}.${pickExtension(mimeType, '', 'audio')}`,
      mediaSize: toNumberSafe(m.fileLength),
      mediaDuration: toNumberSafe(m.seconds),
    };
  }
  if (message.documentMessage) {
    const m = message.documentMessage;
    const mimeType = m.mimetype || 'application/octet-stream';
    const fileName = m.fileName || `document.${pickExtension(mimeType, '', 'document')}`;
    return {
      body: m.caption || fileName,
      type: mimeType === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf') ? 'pdf' : 'document',
      hasMedia: true,
      mediaMimeType: mimeType,
      mediaFileName: fileName,
      mediaSize: toNumberSafe(m.fileLength),
    };
  }
  if (message.contactMessage) return { body: message.contactMessage.displayName || '[Contact]', type: 'contact', hasMedia: false };
  if (message.locationMessage) return { body: message.locationMessage.name || '[Location]', type: 'location', hasMedia: false };
  if (message.pollCreationMessage?.name) return { body: `[Poll] ${message.pollCreationMessage.name}`, type: 'poll', hasMedia: false };
  if (message.pollCreationMessageV3?.name) return { body: `[Poll] ${message.pollCreationMessageV3.name}`, type: 'poll', hasMedia: false };
  if (
    message.protocolMessage ||
    message.senderKeyDistributionMessage ||
    message.reactionMessage ||
    (message.messageContextInfo && Object.keys(message).length === 1)
  ) {
    return { body: '', type: 'system', hasMedia: false };
  }
  return { body: '', type: 'other', hasMedia: false };
}

function formatGroup(g) {
  return {
    id: g.id,
    subject: g.subject || g.id,
    description: g.desc || '',
    owner: g.owner || null,
    creation: g.creation ? new Date(g.creation * 1000).toISOString() : null,
    participantCount: Array.isArray(g.participants) ? g.participants.length : 0,
    announce: Boolean(g.announce),
    restrict: Boolean(g.restrict),
  };
}


const P = require('pino');
const baileysLogger = P({ level: 'silent' });

const FALLBACK_WA_VERSION = [2, 3000, 1043857760];
const VERSION_TTL_MS = 6 * 60 * 60 * 1000;
let cachedVersion = null;
let cachedVersionAt = 0;
let versionFetchPromise = null;

async function getLatestVersionCached() {
  if (cachedVersion && Date.now() - cachedVersionAt < VERSION_TTL_MS) {
    return cachedVersion;
  }
  if (!versionFetchPromise) {
    versionFetchPromise = Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Version fetch timeout')), 1500)),
    ])
      .then(({ version }) => {
        cachedVersion = version || FALLBACK_WA_VERSION;
        cachedVersionAt = Date.now();
        return cachedVersion;
      })
      .catch(() => {
        if (!cachedVersion) cachedVersion = FALLBACK_WA_VERSION;
        return cachedVersion;
      })
      .finally(() => {
        versionFetchPromise = null;
      });
  }
  return versionFetchPromise;
}

function prewarmVersion() {
  getLatestVersionCached().catch(() => {});
}

const GROUPS_CACHE_TTL_MS = 5 * 60_000;
const GROUPS_FORCE_REFRESH_MIN_INTERVAL_MS = 15_000;
const GROUPS_RATE_LIMIT_BASE_MS = 60_000;
const GROUPS_RATE_LIMIT_MAX_MS = 5 * 60_000;

function isRateLimitError(err) {
  if (!err) return false;
  const msg = String(err.message || err).toLowerCase();
  const status = err.output?.statusCode || err.data || err.statusCode;
  return msg.includes('rate-overlimit') || status === 429;
}

class WhatsAppClient {
  constructor(sessionName) {
    this.sessionName     = sessionName;
    this.sock            = null;
    this.isReady         = false;
    this.latestQR        = null;
    this.status          = 'initialising';
    this.destroyed       = false;

    this._state      = null;
    this._saveCreds  = null;
    this._version    = null;
    this._qrExpireTimer = null;
    this._qrListeners = new Set();
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._groupsCache = null;
    this._groupsCacheAt = 0;
    this._groupsFetchPromise = null;
    this._groupsCooldownUntil = 0;
    this._groupsRateLimitHits = 0;
    this._deviceMeta = null;

    this.authDir = path.resolve(config.whatsapp.sessionPath, this.sessionName);
  }

  async downloadGroupMediaBuffer(mediaRefStr) {
    this._assertReady();
    const rawMsg = deserializeMediaRef(mediaRefStr);
    if (!rawMsg?.message) return null;
    return downloadMediaMessage(
      rawMsg,
      'buffer',
      {},
      {
        logger: baileysLogger,
        reuploadRequest: this.sock.updateMediaMessage,
      }
    );
  }

  async _getDeviceMeta() {
    if (this._deviceMeta) return this._deviceMeta;
    const device = await Device.findOne({ sessionName: this.sessionName })
      .select('token customerId subCustomerId')
      .lean();
    if (device) {
      this._deviceMeta = device;
    }
    return this._deviceMeta;
  }

  _mapGroupMessage(msg, meta) {
    const groupJid = msg?.key?.remoteJid;
    const messageId = msg?.key?.id;
    if (!groupJid || !groupJid.endsWith('@g.us') || !messageId) return null;

    const content = extractMessageContent(msg.message);
    if (!content.body || content.type === 'system') return null;

    const fromMe = Boolean(msg.key.fromMe);
    const senderJid = fromMe
      ? (this.sock?.user?.id || '')
      : (msg.key.participant || msg.participant || msg.key.participantAlt || '');
    const senderName = fromMe
      ? (this.sock?.user?.name || 'You')
      : (msg.pushName || extractPhoneNumber(senderJid) || 'Member');

    return {
      sessionName: this.sessionName,
      deviceToken: meta.token,
      customerId: meta.customerId || null,
      subCustomerId: meta.subCustomerId || null,
      groupJid,
      messageId,
      senderJid,
      senderName,
      fromMe,
      body: content.body,
      type: content.type,
      hasMedia: Boolean(content.hasMedia),
      mediaMimeType: content.mediaMimeType || '',
      mediaFileName: content.mediaFileName || '',
      mediaSize: content.mediaSize || 0,
      mediaDuration: content.mediaDuration || 0,
      mediaRef: content.hasMedia ? serializeMediaRef(msg) : '',
      timestamp: toTimestampDate(msg.messageTimestamp),
    };
  }

  async _getCustomerUploadDelayMinutes(customerId) {
    if (!customerId) return 5;
    try {
      const customer = await User.findById(customerId)
        .select('groupImageUploadDelayMinutes')
        .lean();
      if (typeof customer?.groupImageUploadDelayMinutes === 'number') {
        return Math.max(0, Math.min(1440, customer.groupImageUploadDelayMinutes));
      }
    } catch (_) {}
    return 5;
  }

  async _handleRevokedMessage(groupJid, revokedMessageId) {
    if (!groupJid || !groupJid.endsWith('@g.us') || !revokedMessageId) return;
    try {
      const meta = await this._getDeviceMeta();
      const updated = await GroupMessage.findOneAndUpdate(
        {
          sessionName: this.sessionName,
          groupJid,
          messageId: revokedMessageId,
          gcsUploadStatus: { $in: ['none', 'pending', 'uploading'] },
        },
        {
          $set: {
            gcsUploadStatus: 'revoked',
            gcsUploadAt: null,
            mediaRef: '',
            hasMedia: false,
            body: '[Deleted by sender]',
          },
        },
        { returnDocument: 'after' }
      ).lean();

      if (updated && meta?.token) {
        logger.info(`[WhatsApp:${this.sessionName}] Group message revoked before upload: ${revokedMessageId}`);
        const socketManager = require('../services/socketManager');
        socketManager.emitGroupMedia(meta.token, {
          groupJid,
          messageId: revokedMessageId,
          gcsUploadStatus: 'revoked',
          gcsUploadAt: null,
          gcsUrl: '',
          hasMedia: false,
          body: '[Deleted by sender]',
        });
      }
    } catch (err) {
      logger.warn(`[WhatsApp:${this.sessionName}] Revoke handling error: ${err.message}`);
    }
  }

  async _persistGroupMessages(messages, emitLive = false) {
    if (!Array.isArray(messages) || messages.length === 0) return;
    const meta = await this._getDeviceMeta();
    if (!meta?.token) return;

    const delayMinutes = emitLive
      ? await this._getCustomerUploadDelayMinutes(meta.customerId)
      : null;

    const docs = [];
    let shouldTriggerImmediateUpload = false;

    for (const msg of messages) {
      const proto = unwrapMessage(msg?.message)?.protocolMessage;
      if (proto && (proto.type === 0 || proto.type === 'REVOKE') && proto.key?.id) {
        await this._handleRevokedMessage(msg.key?.remoteJid || proto.key.remoteJid, proto.key.id);
        continue;
      }

      const mapped = this._mapGroupMessage(msg, meta);
      if (!mapped) continue;

      if (emitLive && mapped.type === 'image' && mapped.hasMedia && mapped.mediaRef) {
        mapped.gcsUploadStatus = 'pending';
        mapped.gcsUploadAt = new Date(Date.now() + delayMinutes * 60_000);
        if (delayMinutes === 0) {
          shouldTriggerImmediateUpload = true;
        }
      }

      docs.push(mapped);
    }
    if (docs.length === 0) return;

    const ops = docs.map((doc) => ({
      updateOne: {
        filter: {
          sessionName: doc.sessionName,
          groupJid: doc.groupJid,
          messageId: doc.messageId,
        },
        update: { $setOnInsert: doc },
        upsert: true,
      },
    }));

    try {
      const socketManager = require('../services/socketManager');
      const chunkSize = 250;
      let totalUpserted = 0;
      let insertedImageCount = 0;

      for (let start = 0; start < ops.length; start += chunkSize) {
        const opChunk = ops.slice(start, start + chunkSize);
        const docChunk = docs.slice(start, start + chunkSize);
        const result = await GroupMessage.bulkWrite(opChunk, { ordered: false });
        const upsertedIds = result?.upsertedIds || {};
        const upsertedIndices = Object.keys(upsertedIds);
        totalUpserted += upsertedIndices.length;

        if (emitLive && upsertedIndices.length > 0) {
          for (const idx of upsertedIndices) {
            const doc = docChunk[Number(idx)];
            if (doc) {
              if (doc.gcsUploadStatus === 'pending') insertedImageCount++;
              const { mediaRef, ...publicDoc } = doc;
              socketManager.emitGroupMessage(meta.token, {
                ...publicDoc,
                mediaReady: Boolean(publicDoc.hasMedia),
              });
            }
          }
        }
      }

      if (!emitLive && totalUpserted > 0) {
        socketManager.emitGroupsSynced(meta.token, totalUpserted);
      }

      if (shouldTriggerImmediateUpload && insertedImageCount > 0) {
        require('../services/groupImageScheduler').triggerNow();
      }
    } catch (err) {
      logger.warn(`[WhatsApp:${this.sessionName}] GroupMessage persist warning: ${err.message}`);
    }
  }

  // Check if there is a valid registered session on disk
  _hasValidSession() {
    try {
      const credsPath = path.join(this.authDir, 'creds.json');
      if (!fs.existsSync(credsPath)) return false;
      const data = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      // A session is valid if explicitly marked registered, or has account/me data
      return Boolean(data && (data.registered === true || data.me?.id || data.account));
    } catch (_) {
      return false;
    }
  }

  async _ensureVersion() {
    if (!this._version) {
      this._version = await getLatestVersionCached();
      logger.info(`[WhatsApp:${this.sessionName}] WA version: ${this._version.join('.')}`);
    }
    return this._version;
  }

  // Wait up to timeoutMs for a QR to appear (or for the session to become connected)
  _waitForQR(timeoutMs = 5000) {
    if (this.latestQR) return Promise.resolve(this.latestQR);
    if (this.isReady || this.status === 'connected') return Promise.resolve(null);

    return new Promise((resolve) => {
      let cleanup;
      const timer = setTimeout(() => {
        if (cleanup) cleanup();
        resolve(this.latestQR);
      }, timeoutMs);

      const listener = (event, qr) => {
        if (event === 'qr' || qr) {
          clearTimeout(timer);
          if (cleanup) cleanup();
          resolve(qr || this.latestQR);
        } else if (event === 'connected' || event === 'closed') {
          clearTimeout(timer);
          if (cleanup) cleanup();
          resolve(null);
        }
      };
      this._qrListeners.add(listener);
      cleanup = () => this._qrListeners.delete(listener);
    });
  }

  _notifyQRListeners(event, qr) {
    for (const listener of this._qrListeners) {
      try { listener(event, qr); } catch (_) {}
    }
  }

  async init() {
    logger.info(`[WhatsApp:${this.sessionName}] Initialising (Baileys)...`);
    this.status = 'launching';

    const hasSession = this._hasValidSession();

    // If there is no valid authenticated session on disk, clear any stale incomplete files
    // so Baileys emits QR immediately instead of hanging
    if (!hasSession) {
      this._clearAuth();
    }

    fs.mkdirSync(this.authDir, { recursive: true });

    await this._ensureVersion();

    await this._openSocket();

    // If there was no existing session, wait up to 5 seconds for the QR so callers get it immediately
    if (!hasSession) {
      await this._waitForQR(5000);
    }
  }

  async _openSocket() {
    if (this.destroyed) return;

    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners();
        this.sock.end(undefined);
      } catch (_) {}
      this.sock = null;
    }

    // Refresh auth state from disk
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    this._state     = state;
    this._saveCreds = saveCreds;

    await this._ensureVersion();

    const sock = makeWASocket({
      version:                      this._version,
      logger:                       baileysLogger,
      auth: {
        creds: this._state.creds,
        keys:  makeCacheableSignalKeyStore(this._state.keys, baileysLogger),
      },
      browser:                      Browsers.ubuntu('Chrome'),
      printQRInTerminal:            false,
      keepAliveIntervalMs:          30_000,
      retryRequestDelayMs:          2_000,
      markOnlineOnConnect:          true,
      generateHighQualityLinkPreview: false,
      syncFullHistory:              true,
      fireInitQueries:              true,
      maxMsgRetryCount:             5,
      emitOwnEvents:                true,
    });

    this.sock = sock;

    sock.ev.on('creds.update', async () => {
      if (this.destroyed || this.sock !== sock) return;
      try {
        await this._saveCreds();
      } catch (err) {
        logger.error(`[WhatsApp:${this.sessionName}] Error saving creds: ${err.message}`);
      }
    });

    sock.ev.on('messaging-history.set', async ({ messages }) => {
      if (this.destroyed || this.sock !== sock) return;
      if (!Array.isArray(messages) || messages.length === 0) return;
      try {
        await this._persistGroupMessages(messages, false);
        logger.info(`[WhatsApp:${this.sessionName}] Synced group history batch (${messages.length} msgs)`);
      } catch (err) {
        logger.warn(`[WhatsApp:${this.sessionName}] History sync error: ${err.message}`);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (this.destroyed || this.sock !== sock) return;
      if (!Array.isArray(messages) || messages.length === 0) return;
      try {
        await this._persistGroupMessages(messages, type === 'notify');
      } catch (err) {
        logger.warn(`[WhatsApp:${this.sessionName}] messages.upsert error: ${err.message}`);
      }
    });

    sock.ev.on('messages.update', async (updates) => {
      if (this.destroyed || this.sock !== sock) return;
      if (!Array.isArray(updates) || updates.length === 0) return;
      for (const item of updates) {
        const stubType = item?.update?.messageStubType;
        const isRevoke = stubType === 1 || stubType === 'REVOKE' || item?.update?.message === null;
        if (isRevoke && item?.key?.remoteJid && item?.key?.id) {
          await this._handleRevokedMessage(item.key.remoteJid, item.key.id);
        }
      }
    });

    sock.ev.on('groups.update', (updates) => {
      if (this.destroyed || this.sock !== sock) return;
      if (Array.isArray(updates) && this._groupsCache) {
        const byId = new Map(this._groupsCache.map((g) => [g.id, g]));
        for (const u of updates) {
          if (!u?.id) continue;
          const existing = byId.get(u.id);
          if (existing) {
            if (u.subject !== undefined) existing.subject = u.subject;
            if (u.desc !== undefined) existing.description = u.desc;
            if (u.announce !== undefined) existing.announce = Boolean(u.announce);
            if (u.restrict !== undefined) existing.restrict = Boolean(u.restrict);
          }
        }
      }
    });

    sock.ev.on('group-participants.update', ({ id, participants, action }) => {
      if (this.destroyed || this.sock !== sock || !this._groupsCache || !id) return;
      const existing = this._groupsCache.find((g) => g.id === id);
      if (existing && Array.isArray(participants)) {
        if (action === 'add') {
          existing.participantCount = (existing.participantCount || 0) + participants.length;
        } else if (action === 'remove') {
          existing.participantCount = Math.max(0, (existing.participantCount || 0) - participants.length);
        }
      }
    });

    sock.ev.on('connection.update', async (update) => {
      if (this.destroyed || this.sock !== sock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          const base64Png   = await QRCode.toDataURL(qr, { scale: 6 });
          if (this.destroyed || this.sock !== sock) return;
          this.latestQR     = base64Png;
          this.status       = 'qr_ready';
          this.isReady      = false;
          if (this._qrExpireTimer) clearTimeout(this._qrExpireTimer);
          this._qrExpireTimer = setTimeout(() => {
            if (this.destroyed || this.sock !== sock) return;
            if (this.latestQR === base64Png) {
              this.latestQR = null;
              if (!this.isReady && this.status === 'qr_ready') {
                this.status = 'qr_pending';
                try {
                  require('../controllers/qrController')
                    .notifyStatusForSession(this.sessionName, 'qr_pending');
                } catch (_) {}
              }
            }
          }, 60_000);
          logger.info(`[WhatsApp:${this.sessionName}] QR ready — scan now`);
          this._notifyQRListeners('qr', base64Png);
          try {
            require('../controllers/qrController')
              .notifyQRUpdateForSession(this.sessionName, base64Png);
          } catch (_) {}
        } catch (err) {
          logger.error(`[WhatsApp:${this.sessionName}] QR generation failed: ${err.message}`);
        }
      }

      if (connection === 'connecting') {
        const nextStatus = this._hasValidSession() ? 'connecting' : 'qr_pending';
        this.status = nextStatus;
        logger.info(`[WhatsApp:${this.sessionName}] Connecting...`);
        try {
          require('../controllers/qrController')
            .notifyStatusForSession(this.sessionName, nextStatus);
        } catch (_) {}
      }

      if (connection === 'open') {
        if (this._qrExpireTimer) {
          clearTimeout(this._qrExpireTimer);
          this._qrExpireTimer = null;
        }
        this.isReady            = true;
        this.latestQR           = null;
        this.status             = 'connected';
        this._groupsCacheAt     = 0;
        this._groupsCooldownUntil = 0;
        this._groupsRateLimitHits = 0;
        this._reconnectAttempts = 0;
        if (this._reconnectTimer) {
          clearTimeout(this._reconnectTimer);
          this._reconnectTimer = null;
        }
        logger.info(`[WhatsApp:${this.sessionName}] Connected ✓`);

        if (this._state?.creds && !this._state.creds.registered) {
          this._state.creds.registered = true;
          try {
            await this._saveCreds();
          } catch (_) {}
        }

        this._notifyQRListeners('connected', null);
        try {
          require('../controllers/qrController')
            .notifyConnectedForSession(this.sessionName);
        } catch (_) {}
        try {
          require('../services/sessionManager')._onSessionReady(this.sessionName);
        } catch (_) {}
      }

      if (connection === 'close') {
        if (this._qrExpireTimer) {
          clearTimeout(this._qrExpireTimer);
          this._qrExpireTimer = null;
        }
        this.isReady  = false;
        this.latestQR = null;

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason     = lastDisconnect?.error?.message || 'unknown';
        logger.warn(
          `[WhatsApp:${this.sessionName}] Closed — code: ${statusCode}, reason: ${reason}`
        );

        if (this.destroyed) {
          this.status = 'disconnected';
          return;
        }

        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        if (isLoggedOut) {
          logger.warn(`[WhatsApp:${this.sessionName}] Logged out by WhatsApp/user — clearing auth & restarting.`);
          this.status = 'qr_pending';
          this._clearAuth();
          try {
            require('../controllers/qrController')
              .notifyStatusForSession(this.sessionName, 'qr_pending');
          } catch (_) {}
          try {
            require('../services/sessionManager').restartSession(this.sessionName);
          } catch (_) {}
          return;
        }

        const hasSession = this._hasValidSession();
        const isQrRefresh = !hasSession && statusCode !== DisconnectReason.restartRequired;
        const nextStatus = isQrRefresh ? 'qr_pending' : 'connecting';
        this.status = nextStatus;

        if (isQrRefresh && reason.toLowerCase().includes('qr refs')) {
          this._reconnectAttempts = 0;
        } else {
          this._reconnectAttempts++;
        }

        const delay = statusCode === DisconnectReason.restartRequired || isQrRefresh
          ? 1_000
          : Math.min(1_500 * Math.pow(2, Math.min(this._reconnectAttempts - 1, 4)), 30_000);

        logger.info(
          `[WhatsApp:${this.sessionName}] Reconnecting socket in ${delay}ms (attempt #${this._reconnectAttempts})...`
        );

        try {
          require('../controllers/qrController')
            .notifyStatusForSession(this.sessionName, nextStatus);
        } catch (_) {}

        if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
        this._reconnectTimer = setTimeout(async () => {
          if (!this.destroyed) {
            try {
              await this._openSocket();
            } catch (err) {
              logger.error(`[WhatsApp:${this.sessionName}] _openSocket reconnect error: ${err.message}`);
            }
          }
        }, delay);
      }
    });

  }

  async sendText(chatId, message) {
    this._assertReady();
    const jid = toJid(chatId);
    try {
      return await this.sock.sendMessage(jid, { text: message });
    } catch (err) {
      logger.error(`[WhatsApp:${this.sessionName}] sendText failed: ${err.message}`);
      throw err;
    }
  }

  async sendMedia(chatId, fileBuffer, mimeType, filename, caption) {
    this._assertReady();
    const jid     = toJid(chatId);
    const content = this._buildMediaMessage(fileBuffer, mimeType, filename, caption || '');
    try {
      return await this.sock.sendMessage(jid, content);
    } catch (err) {
      logger.error(`[WhatsApp:${this.sessionName}] sendMedia failed: ${err.message}`);
      throw err;
    }
  }

  getDeviceInfo() {
    const user = this.sock?.user || null;
    return {
      phoneNumber: extractPhoneNumber(user?.id),
      pushName: user?.name || null,
    };
  }

  async getGroups(forceRefresh = false) {
    this._assertReady();

    const now = Date.now();
    const hasCache = Array.isArray(this._groupsCache);
    const cacheAge = now - this._groupsCacheAt;

    if (now < this._groupsCooldownUntil) {
      if (hasCache) return this._groupsCache;
      const err = new Error('WhatsApp rate limit active. Please retry shortly.');
      err.code = 'RATE_OVERLIMIT';
      err.status = 429;
      err.retryAfterSeconds = Math.ceil((this._groupsCooldownUntil - now) / 1000);
      throw err;
    }

    if (hasCache && !forceRefresh && cacheAge < GROUPS_CACHE_TTL_MS) {
      return this._groupsCache;
    }

    if (hasCache && forceRefresh && cacheAge < GROUPS_FORCE_REFRESH_MIN_INTERVAL_MS) {
      return this._groupsCache;
    }

    if (this._groupsFetchPromise) {
      return this._groupsFetchPromise;
    }

    this._groupsFetchPromise = (async () => {
      try {
        const participating = await this.sock.groupFetchAllParticipating();
        const groups = Object.values(participating || {}).map(formatGroup);
        this._groupsCache = groups;
        this._groupsCacheAt = Date.now();
        this._groupsRateLimitHits = 0;
        this._groupsCooldownUntil = 0;
        return groups;
      } catch (err) {
        if (isRateLimitError(err)) {
          this._groupsRateLimitHits = Math.min(this._groupsRateLimitHits + 1, 4);
          const cooldownMs = Math.min(
            GROUPS_RATE_LIMIT_BASE_MS * Math.pow(2, this._groupsRateLimitHits - 1),
            GROUPS_RATE_LIMIT_MAX_MS
          );
          this._groupsCooldownUntil = Date.now() + cooldownMs;
          logger.warn(
            `[WhatsApp:${this.sessionName}] groupFetchAllParticipating rate-overlimit — cooling down for ${Math.round(cooldownMs / 1000)}s`
          );
          if (Array.isArray(this._groupsCache)) {
            return this._groupsCache;
          }
          const wrapped = new Error('WhatsApp rate limit active. Please retry shortly.');
          wrapped.code = 'RATE_OVERLIMIT';
          wrapped.status = 429;
          wrapped.retryAfterSeconds = Math.ceil(cooldownMs / 1000);
          throw wrapped;
        }
        throw err;
      } finally {
        this._groupsFetchPromise = null;
      }
    })();

    return this._groupsFetchPromise;
  }

  async getGroupMetadata(groupJid) {
    this._assertReady();
    if (Array.isArray(this._groupsCache)) {
      const cached = this._groupsCache.find((g) => g.id === groupJid);
      if (cached && (Date.now() - this._groupsCacheAt < GROUPS_CACHE_TTL_MS || Date.now() < this._groupsCooldownUntil)) {
        return cached;
      }
    }
    try {
      const metadata = await this.sock.groupMetadata(groupJid);
      const formatted = formatGroup(metadata);
      if (Array.isArray(this._groupsCache)) {
        const idx = this._groupsCache.findIndex((g) => g.id === groupJid);
        if (idx >= 0) this._groupsCache[idx] = formatted;
        else this._groupsCache.push(formatted);
      }
      return formatted;
    } catch (err) {
      if (Array.isArray(this._groupsCache)) {
        const cached = this._groupsCache.find((g) => g.id === groupJid);
        if (cached) return cached;
      }
      throw err;
    }
  }

  async sendGroupMessage(groupJid, text) {
    this._assertReady();
    return this.sock.sendMessage(groupJid, { text });
  }

  onMessage(handler) {}

  async logout() {
    if (this.sock && this.isReady) {
      try {
        logger.info(`[WhatsApp:${this.sessionName}] Logging out from WhatsApp...`);
        await this.sock.logout();
        logger.info(`[WhatsApp:${this.sessionName}] Logged out from WhatsApp.`);
      } catch (err) {
        logger.warn(`[WhatsApp:${this.sessionName}] Logout error (ignored): ${err.message}`);
      }
    }
  }

  async close(logoutFromWhatsApp = false) {
    if (logoutFromWhatsApp) {
      await this.logout();
    }
    this.destroyed = true;
    this.isReady   = false;
    this.status    = 'disconnected';
    this._notifyQRListeners('closed', null);
    this._qrListeners.clear();
    if (this._qrExpireTimer) {
      clearTimeout(this._qrExpireTimer);
      this._qrExpireTimer = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this.latestQR = null;
    this._groupsCache = null;
    this._groupsCacheAt = 0;
    if (this.sock) {
      try {
        this.sock.ev.removeAllListeners();
        this.sock.end(undefined);
      } catch (_) {}
      this.sock = null;
    }
    logger.info(`[WhatsApp:${this.sessionName}] Closed.`);
  }

  _buildMediaMessage(buffer, mimeType, filename, caption) {
    if (mimeType === 'image/gif') {
      return { video: buffer, gifPlayback: true, caption, mimetype: mimeType, fileName: filename };
    }
    if (mimeType.startsWith('image/')) {
      return { image: buffer, caption, mimetype: mimeType, fileName: filename };
    }
    if (mimeType.startsWith('video/')) {
      return { video: buffer, caption, mimetype: mimeType, fileName: filename };
    }
    if (mimeType.startsWith('audio/')) {
      return { audio: buffer, mimetype: mimeType, ptt: false };
    }
    return { document: buffer, mimetype: mimeType, fileName: filename, caption };
  }

  _clearAuth() {
    try {
      if (fs.existsSync(this.authDir)) {
        fs.rmSync(this.authDir, { recursive: true, force: true });
        logger.info(`[WhatsApp:${this.sessionName}] Auth cleared.`);
      }
    } catch (err) {
      logger.warn(`[WhatsApp:${this.sessionName}] Could not clear auth: ${err.message}`);
    }
  }

  _assertReady() {
    if (!this.isReady || !this.sock) {
      throw new Error(
        `Session "${this.sessionName}" is not ready. Scan QR at /devices/{token}/qrcode`
      );
    }
  }
}


const sessions = new Map();

function getSession(name) {
  if (!sessions.has(name)) {
    sessions.set(name, new WhatsAppClient(name));
  }
  return sessions.get(name);
}

function removeSession(name) {
  sessions.delete(name);
}

module.exports = { WhatsAppClient, getSession, removeSession, sessions, prewarmVersion };
