'use strict';

const { getSession } = require('../whatsapp/client');
const { getDevice } = require('../services/deviceRegistry');
const GroupMessage = require('../models/GroupMessage');
const socketManager = require('../services/socketManager');
const gcsService = require('../services/gcsService');
const { buildTenantFilter } = require('../utils/tenantHelpers');
const logger = require('../utils/logger');

async function serializeGroupMessage(doc) {
  if (!doc) return doc;
  const { mediaRef, gcsObjectPath, ...rest } = doc;
  let gcsUrl = rest.gcsUrl || '';
  if (gcsObjectPath && rest.gcsUploadStatus === 'uploaded' && gcsService.isConfigured()) {
    try {
      gcsUrl = await gcsService.getSignedReadUrl(gcsObjectPath);
    } catch (_) {}
  }
  return {
    ...rest,
    gcsUrl,
    hasGcsFile: Boolean(gcsObjectPath),
    mediaReady: Boolean(rest.hasMedia || gcsUrl),
  };
}

async function getAuthorizedDevice(req) {
  const tenantFilter = buildTenantFilter(req);
  const device = await getDevice(req.params.token, tenantFilter);
  if (!device) {
    const err = new Error('Device not found or insufficient permissions.');
    err.status = 404;
    throw err;
  }
  return device;
}

async function listDeviceGroups(req, res) {
  try {
    const device = await getAuthorizedDevice(req);
    const session = getSession(device.sessionName);
    const forceRefresh = req.query.refresh === 'true';

    const stats = await GroupMessage.aggregate([
      { $match: { sessionName: device.sessionName, deviceToken: device.token } },
      { $sort: { timestamp: -1 } },
      {
        $group: {
          _id: '$groupJid',
          messageCount: { $sum: 1 },
          lastMessage: { $first: '$body' },
          lastMessageAt: { $first: '$timestamp' },
          lastSender: { $first: '$senderName' },
          lastFromMe: { $first: '$fromMe' },
        },
      },
    ]);

    const statsMap = new Map(stats.map((s) => [s._id, s]));

    let groups = [];
    let rateLimited = false;
    let retryAfterSeconds = 0;

    if (session?.isReady && session?.sock) {
      try {
        const liveGroups = await session.getGroups(forceRefresh);
        groups = liveGroups.map((g) => {
          const stat = statsMap.get(g.id);
          return {
            ...g,
            messageCount: stat?.messageCount || 0,
            lastMessage: stat?.lastMessage || '',
            lastMessageAt: stat?.lastMessageAt || null,
            lastSender: stat?.lastSender || '',
            lastFromMe: stat?.lastFromMe || false,
          };
        });
      } catch (err) {
        if (err.code === 'RATE_OVERLIMIT' || err.status === 429 || String(err.message).toLowerCase().includes('rate-overlimit')) {
          rateLimited = true;
          retryAfterSeconds = err.retryAfterSeconds || 60;
          groups = stats.map((stat) => ({
            id: stat._id,
            subject: stat._id,
            description: '',
            owner: null,
            creation: null,
            participantCount: 0,
            announce: false,
            restrict: false,
            messageCount: stat.messageCount,
            lastMessage: stat.lastMessage,
            lastMessageAt: stat.lastMessageAt,
            lastSender: stat.lastSender,
            lastFromMe: stat.lastFromMe,
          }));
        } else {
          throw err;
        }
      }
    } else {
      groups = stats.map((stat) => ({
        id: stat._id,
        subject: stat._id,
        description: '',
        owner: null,
        creation: null,
        participantCount: 0,
        announce: false,
        restrict: false,
        messageCount: stat.messageCount,
        lastMessage: stat.lastMessage,
        lastMessageAt: stat.lastMessageAt,
        lastSender: stat.lastSender,
        lastFromMe: stat.lastFromMe,
      }));
    }

    groups.sort((a, b) => {
      const timeA = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
      const timeB = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
      if (timeA !== timeB) return timeB - timeA;
      return (a.subject || '').localeCompare(b.subject || '');
    });

    const info = session?.getDeviceInfo ? session.getDeviceInfo() : {};

    return res.json({
      success: true,
      device: {
        token: device.token,
        label: device.label,
        session: device.sessionName,
        customerId: device.customerId,
        subCustomerId: device.subCustomerId,
        createdAt: device.createdAt,
        status: session?.status || 'unknown',
        isReady: Boolean(session?.isReady),
        phoneNumber: info.phoneNumber || null,
        pushName: info.pushName || null,
      },
      count: groups.length,
      groups,
      ...(rateLimited
        ? {
            rateLimited: true,
            retryAfterSeconds,
            warning: 'WhatsApp rate limit active — showing stored groups. Retry shortly.',
          }
        : {}),
    });
  } catch (err) {
    logger.error(`[Groups] listDeviceGroups error: ${err.message}`);
    return res.status(err.status || 500).json({ success: false, error: err.message });
  }
}

async function getGroupMessages(req, res) {
  try {
    const device = await getAuthorizedDevice(req);
    const groupId = decodeURIComponent(req.params.groupId || '');

    if (!groupId || !groupId.endsWith('@g.us')) {
      return res.status(400).json({ success: false, error: 'Invalid group ID.' });
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
    const filter = {
      sessionName: device.sessionName,
      deviceToken: device.token,
      groupJid: groupId,
    };

    if (req.query.before) {
      const beforeDate = new Date(req.query.before);
      if (!Number.isNaN(beforeDate.getTime())) {
        filter.timestamp = { $lt: beforeDate };
      }
    }

    const rawMessages = await GroupMessage.find(filter)
      .sort({ timestamp: -1 })
      .limit(limit + 1)
      .lean();

    const hasMore = rawMessages.length > limit;
    const sliced = hasMore ? rawMessages.slice(0, limit) : rawMessages;
    const messages = await Promise.all(sliced.reverse().map(serializeGroupMessage));

    const session = getSession(device.sessionName);
    let group = null;
    if (session?.isReady && session?.sock) {
      try {
        group = await session.getGroupMetadata(groupId);
      } catch (_) {}
    }

    return res.json({
      success: true,
      device: {
        token: device.token,
        label: device.label,
        session: device.sessionName,
        status: session?.status || 'unknown',
        isReady: Boolean(session?.isReady),
      },
      group: group || {
        id: groupId,
        subject: groupId,
        description: '',
        participantCount: 0,
        announce: false,
      },
      hasMore,
      count: messages.length,
      messages,
    });
  } catch (err) {
    logger.error(`[Groups] getGroupMessages error: ${err.message}`);
    return res.status(err.status || 500).json({ success: false, error: err.message });
  }
}

async function sendGroupMessageHandler(req, res) {
  try {
    const device = await getAuthorizedDevice(req);
    const groupId = decodeURIComponent(req.params.groupId || '');
    const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';

    if (!groupId || !groupId.endsWith('@g.us')) {
      return res.status(400).json({ success: false, error: 'Invalid group ID.' });
    }
    if (!message) {
      return res.status(400).json({ success: false, error: '"message" is required.' });
    }

    const session = getSession(device.sessionName);
    if (!session?.isReady || !session?.sock) {
      return res.status(400).json({
        success: false,
        error: 'Device is not connected. Connect WhatsApp first.',
      });
    }

    const sent = await session.sendGroupMessage(groupId, message);
    const messageId = sent?.key?.id || `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const info = session.getDeviceInfo ? session.getDeviceInfo() : {};
    const timestamp = new Date();

    const result = await GroupMessage.findOneAndUpdate(
      { sessionName: device.sessionName, groupJid: groupId, messageId },
      {
        $setOnInsert: {
          sessionName: device.sessionName,
          deviceToken: device.token,
          customerId: device.customerId || null,
          subCustomerId: device.subCustomerId || null,
          groupJid: groupId,
          messageId,
          senderJid: session.sock?.user?.id || '',
          senderName: info.pushName || 'You',
          fromMe: true,
          body: message,
          type: 'text',
          timestamp,
        },
      },
      { upsert: true, returnDocument: 'after', includeResultMetadata: true, lean: true }
    );

    const saved = result?.value || result;
    const isNew = !result?.lastErrorObject?.updatedExisting;

    if (isNew && saved) {
      socketManager.emitGroupMessage(device.token, saved);
    }

    return res.status(201).json({
      success: true,
      message: await serializeGroupMessage(saved),
    });
  } catch (err) {
    logger.error(`[Groups] sendGroupMessageHandler error: ${err.message}`);
    return res.status(err.status || 500).json({ success: false, error: err.message });
  }
}

async function getGroupMessageMedia(req, res) {
  try {
    const device = await getAuthorizedDevice(req);
    const groupId = decodeURIComponent(req.params.groupId || '');
    const messageId = decodeURIComponent(req.params.messageId || '');

    if (!groupId || !groupId.endsWith('@g.us') || !messageId) {
      return res.status(400).json({ success: false, error: 'Invalid media parameters.' });
    }

    const doc = await GroupMessage.findOne({
      sessionName: device.sessionName,
      deviceToken: device.token,
      groupJid: groupId,
      messageId,
    })
      .select('+mediaRef mediaMimeType mediaFileName mediaSize hasMedia type')
      .lean();

    if (!doc || !doc.hasMedia || !doc.mediaRef) {
      return res.status(404).json({ success: false, error: 'Media reference not available.' });
    }

    const session = getSession(device.sessionName);
    if (!session?.isReady || !session?.sock) {
      return res.status(400).json({
        success: false,
        error: 'Device is offline. Connect WhatsApp to load this media.',
      });
    }

    const buffer = await session.downloadGroupMediaBuffer(doc.mediaRef);
    if (!buffer || buffer.length === 0) {
      return res.status(404).json({ success: false, error: 'Media could not be loaded.' });
    }

    const mimeType = doc.mediaMimeType || 'application/octet-stream';
    const fileName = (doc.mediaFileName || 'file').replace(/["\r\n]/g, '_');
    const forceDownload = req.query.download === '1';
    const isInlineType =
      mimeType.startsWith('image/') ||
      mimeType.startsWith('audio/') ||
      mimeType.startsWith('video/') ||
      mimeType === 'application/pdf';

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader(
      'Content-Disposition',
      `${!forceDownload && isInlineType ? 'inline' : 'attachment'}; filename="${fileName}"`
    );
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (isInlineType && !forceDownload) {
      res.removeHeader('X-Frame-Options');
      res.setHeader(
        'Content-Security-Policy',
        "frame-ancestors 'self' http://localhost:5173 http://localhost:5174 https://digiwppconnect-frontend.digibysr.in https://www.digiwppconnect-frontend.digibysr.in"
      );
    }

    const range = req.headers.range;
    if (range && !forceDownload) {
      const match = /bytes=(\d*)-(\d*)/.exec(range);
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? parseInt(match[2], 10) : buffer.length - 1;
        if (start >= 0 && start < buffer.length && end >= start) {
          const clampedEnd = Math.min(end, buffer.length - 1);
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${clampedEnd}/${buffer.length}`);
          res.setHeader('Content-Length', clampedEnd - start + 1);
          return res.send(buffer.subarray(start, clampedEnd + 1));
        }
      }
    }

    res.setHeader('Content-Length', buffer.length);
    return res.send(buffer);
  } catch (err) {
    logger.error(`[Groups] getGroupMessageMedia error: ${err.message}`);
    return res.status(err.status || 500).json({ success: false, error: err.message });
  }
}

async function deleteGroupMessageMedia(req, res) {
  try {
    const device = await getAuthorizedDevice(req);
    const groupId = decodeURIComponent(req.params.groupId || '');
    const messageId = decodeURIComponent(req.params.messageId || '');

    if (!groupId || !groupId.endsWith('@g.us') || !messageId) {
      return res.status(400).json({ success: false, error: 'Invalid media parameters.' });
    }

    const doc = await GroupMessage.findOne({
      sessionName: device.sessionName,
      deviceToken: device.token,
      groupJid: groupId,
      messageId,
    })
      .select('gcsObjectPath gcsUrl gcsUploadStatus hasMedia')
      .lean();

    if (!doc) {
      return res.status(404).json({ success: false, error: 'Message not found.' });
    }

    if (doc.gcsObjectPath) {
      await gcsService.deleteObject(doc.gcsObjectPath);
    }

    const updated = await GroupMessage.findOneAndUpdate(
      { _id: doc._id },
      {
        $set: {
          gcsObjectPath: '',
          gcsUrl: '',
          gcsUploadStatus: 'deleted',
          gcsUploadAt: null,
          gcsUploadedAt: null,
          gcsError: '',
          mediaRef: '',
          hasMedia: false,
          body: '[Image deleted]',
        },
      },
      { returnDocument: 'after' }
    ).lean();

    socketManager.emitGroupMedia(device.token, {
      groupJid: groupId,
      messageId,
      gcsUrl: '',
      gcsUploadStatus: 'deleted',
      gcsUploadAt: null,
      gcsUploadedAt: null,
      hasMedia: false,
      hasGcsFile: false,
      mediaReady: false,
      body: '[Image deleted]',
    });

    logger.info(`[Groups] Deleted media from GCS & DB: ${messageId}`);

    return res.json({
      success: true,
      message: 'Image deleted from Google Bucket and database.',
      data: await serializeGroupMessage(updated),
    });
  } catch (err) {
    logger.error(`[Groups] deleteGroupMessageMedia error: ${err.message}`);
    return res.status(err.status || 500).json({ success: false, error: err.message });
  }
}

module.exports = {
  listDeviceGroups,
  getGroupMessages,
  sendGroupMessageHandler,
  getGroupMessageMedia,
  deleteGroupMessageMedia,
};
