'use strict';

const mime = require('mime-types');
const GroupMessage = require('../models/GroupMessage');
const gcsService = require('./gcsService');
const { getSession } = require('../whatsapp/client');
const logger = require('../utils/logger');

const POLL_INTERVAL_MS = 15_000;
const BATCH_SIZE = 10;

let pollTimer = null;
let processing = false;

function sanitizeSegment(value = '') {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
}

function getExtension(mimeType = '', fileName = '') {
  if (fileName && fileName.includes('.')) {
    const ext = fileName.split('.').pop().toLowerCase();
    if (/^[a-z0-9]{1,10}$/.test(ext)) return ext;
  }
  const cleanMime = String(mimeType).split(';')[0].trim();
  return (cleanMime && mime.extension(cleanMime)) || 'jpg';
}

async function processSingleDoc(docId) {
  const doc = await GroupMessage.findOneAndUpdate(
    { _id: docId, gcsUploadStatus: 'pending' },
    { $set: { gcsUploadStatus: 'uploading', gcsError: '' } },
    { returnDocument: 'after' }
  )
    .select('+mediaRef')
    .lean();

  if (!doc) return;

  const socketManager = require('./socketManager');

  if (!doc.mediaRef) {
    await GroupMessage.updateOne(
      { _id: doc._id },
      { $set: { gcsUploadStatus: 'failed', gcsError: 'Missing media reference.' } }
    );
    socketManager.emitGroupMedia(doc.deviceToken, {
      groupJid: doc.groupJid,
      messageId: doc.messageId,
      gcsUploadStatus: 'failed',
      gcsError: 'Missing media reference.',
    });
    return;
  }

  const session = getSession(doc.sessionName);
  if (!session?.isReady || !session?.sock) {
    await GroupMessage.updateOne(
      { _id: doc._id },
      { $set: { gcsUploadStatus: 'pending', gcsUploadAt: new Date(Date.now() + 60_000) } }
    );
    return;
  }

  try {
    socketManager.emitGroupMedia(doc.deviceToken, {
      groupJid: doc.groupJid,
      messageId: doc.messageId,
      gcsUploadStatus: 'uploading',
    });

    const buffer = await session.downloadGroupMediaBuffer(doc.mediaRef);
    if (!buffer || buffer.length === 0) {
      throw new Error('Empty media buffer from WhatsApp.');
    }

    const latest = await GroupMessage.findById(doc._id).select('gcsUploadStatus').lean();
    if (!latest || latest.gcsUploadStatus !== 'uploading') {
      return;
    }

    const ext = getExtension(doc.mediaMimeType, doc.mediaFileName);
    const ownerPart = sanitizeSegment(doc.customerId || 'unassigned');
    const objectPath = [
      'groups',
      ownerPart,
      sanitizeSegment(doc.sessionName),
      sanitizeSegment(doc.groupJid),
      `${sanitizeSegment(doc.messageId)}.${ext}`,
    ].join('/');

    const { url } = await gcsService.uploadBuffer({
      objectPath,
      buffer,
      contentType: doc.mediaMimeType || 'image/jpeg',
    });

    const finalCheck = await GroupMessage.findOneAndUpdate(
      { _id: doc._id, gcsUploadStatus: 'uploading' },
      {
        $set: {
          gcsObjectPath: objectPath,
          gcsUrl: url,
          gcsUploadStatus: 'uploaded',
          gcsUploadedAt: new Date(),
          gcsError: '',
          mediaSize: buffer.length,
        },
      },
      { returnDocument: 'after' }
    ).lean();

    if (!finalCheck) {
      await gcsService.deleteObject(objectPath).catch(() => {});
      return;
    }

    logger.info(`[GCS] Uploaded group image: ${objectPath}`);

    socketManager.emitGroupMedia(doc.deviceToken, {
      groupJid: doc.groupJid,
      messageId: doc.messageId,
      gcsUrl: url,
      gcsUploadStatus: 'uploaded',
      gcsUploadedAt: finalCheck.gcsUploadedAt,
      mediaSize: buffer.length,
      mediaReady: true,
      hasMedia: true,
    });
  } catch (err) {
    logger.error(`[GCS] Upload failed for ${doc.messageId}: ${err.message}`);
    await GroupMessage.updateOne(
      { _id: doc._id, gcsUploadStatus: 'uploading' },
      { $set: { gcsUploadStatus: 'failed', gcsError: err.message } }
    );
    socketManager.emitGroupMedia(doc.deviceToken, {
      groupJid: doc.groupJid,
      messageId: doc.messageId,
      gcsUploadStatus: 'failed',
      gcsError: err.message,
    });
  }
}

async function runTick() {
  if (processing) return;
  if (!gcsService.isConfigured()) return;

  processing = true;
  try {
    const dueDocs = await GroupMessage.find({
      gcsUploadStatus: 'pending',
      gcsUploadAt: { $lte: new Date() },
    })
      .sort({ gcsUploadAt: 1 })
      .limit(BATCH_SIZE)
      .select('_id')
      .lean();

    for (const item of dueDocs) {
      await processSingleDoc(item._id);
    }
  } catch (err) {
    logger.error(`[GCS] Scheduler tick error: ${err.message}`);
  } finally {
    processing = false;
  }
}

function startScheduler() {
  if (pollTimer) return;
  pollTimer = setInterval(runTick, POLL_INTERVAL_MS);
  setTimeout(runTick, 3_000);
  logger.info('[GCS] Group image upload scheduler started.');
}

function stopScheduler() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function triggerNow() {
  setImmediate(runTick);
}

module.exports = {
  startScheduler,
  stopScheduler,
  triggerNow,
};
