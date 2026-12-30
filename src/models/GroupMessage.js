'use strict';

const mongoose = require('mongoose');

const groupMessageSchema = new mongoose.Schema(
  {
    sessionName: { type: String, required: true, index: true },
    deviceToken: { type: String, required: true, index: true },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    subCustomerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    groupJid:   { type: String, required: true, index: true },
    messageId:  { type: String, required: true },
    senderJid:  { type: String, default: '' },
    senderName: { type: String, default: '' },
    fromMe:     { type: Boolean, default: false },
    body:          { type: String, default: '' },
    type:          { type: String, default: 'text' },
    hasMedia:      { type: Boolean, default: false },
    mediaMimeType: { type: String, default: '' },
    mediaFileName: { type: String, default: '' },
    mediaSize:     { type: Number, default: 0 },
    mediaDuration:   { type: Number, default: 0 },
    mediaRef:        { type: String, default: '', select: false },
    gcsObjectPath:   { type: String, default: '' },
    gcsUrl:          { type: String, default: '' },
    gcsUploadStatus: {
      type: String,
      enum: ['none', 'pending', 'uploading', 'uploaded', 'deleted', 'revoked', 'failed'],
      default: 'none',
      index: true,
    },
    gcsUploadAt:     { type: Date, default: null, index: true },
    gcsUploadedAt:   { type: Date, default: null },
    gcsError:        { type: String, default: '' },
    timestamp:       { type: Date, default: Date.now, index: true },
  },
  {
    versionKey: false,
    timestamps: false,
  }
);

groupMessageSchema.index({ sessionName: 1, groupJid: 1, messageId: 1 }, { unique: true });
groupMessageSchema.index({ deviceToken: 1, groupJid: 1, timestamp: -1 });
groupMessageSchema.index({ customerId: 1, deviceToken: 1, groupJid: 1, timestamp: -1 });
groupMessageSchema.index({ gcsUploadStatus: 1, gcsUploadAt: 1 });

module.exports = mongoose.model('GroupMessage', groupMessageSchema);
