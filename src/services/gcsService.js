'use strict';

const fs = require('fs');
const config = require('../config');
const logger = require('../utils/logger');

let storageClient = null;
let loadErrorLogged = false;
const signedUrlCache = new Map();

function getStorage() {
  if (storageClient) return storageClient;
  try {
    const { Storage } = require('@google-cloud/storage');
    if (!fs.existsSync(config.gcs.keyFile)) {
      if (!loadErrorLogged) {
        logger.warn(`[GCS] Key file not found at ${config.gcs.keyFile}`);
        loadErrorLogged = true;
      }
      return null;
    }
    const credentials = JSON.parse(fs.readFileSync(config.gcs.keyFile, 'utf8'));
    const opts = { credentials };
    if (config.gcs.projectId) opts.projectId = config.gcs.projectId;
    storageClient = new Storage(opts);
    return storageClient;
  } catch (err) {
    if (!loadErrorLogged) {
      logger.warn(`[GCS] @google-cloud/storage not available: ${err.message}`);
      loadErrorLogged = true;
    }
    return null;
  }
}

function isConfigured() {
  if (!config.gcs.bucketName) return false;
  if (!fs.existsSync(config.gcs.keyFile)) return false;
  return Boolean(getStorage());
}

function getStatusInfo() {
  return {
    configured: isConfigured(),
    hasBucketName: Boolean(config.gcs.bucketName),
    hasKeyFile: fs.existsSync(config.gcs.keyFile),
    bucketName: config.gcs.bucketName || '',
  };
}

function getBucket() {
  const storage = getStorage();
  if (!storage || !config.gcs.bucketName) {
    throw new Error('Google Cloud Storage is not configured. Set GCS_BUCKET_NAME and install @google-cloud/storage.');
  }
  return storage.bucket(config.gcs.bucketName);
}

async function getSignedReadUrl(objectPath) {
  if (!objectPath) return '';
  const cached = signedUrlCache.get(objectPath);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.url;
  }

  const bucket = getBucket();
  const days = Math.min(Math.max(config.gcs.signedUrlExpiresDays || 7, 1), 7);
  const expires = Date.now() + days * 24 * 60 * 60 * 1000;
  const [url] = await bucket.file(objectPath).getSignedUrl({
    version: 'v4',
    action: 'read',
    expires,
  });

  signedUrlCache.set(objectPath, {
    url,
    expiresAt: Date.now() + 60 * 60 * 1000,
  });
  return url;
}

async function uploadBuffer({ objectPath, buffer, contentType }) {
  const bucket = getBucket();
  const file = bucket.file(objectPath);
  await file.save(buffer, {
    resumable: false,
    metadata: {
      contentType: contentType || 'application/octet-stream',
      cacheControl: 'private, max-age=31536000',
    },
  });
  signedUrlCache.delete(objectPath);
  const url = await getSignedReadUrl(objectPath);
  return { objectPath, url };
}

async function deleteObject(objectPath) {
  if (!objectPath) return;
  const bucket = getBucket();
  await bucket.file(objectPath).delete({ ignoreNotFound: true });
  signedUrlCache.delete(objectPath);
}

module.exports = {
  isConfigured,
  getStatusInfo,
  getSignedReadUrl,
  uploadBuffer,
  deleteObject,
};
