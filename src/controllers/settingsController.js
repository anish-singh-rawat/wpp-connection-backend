'use strict';

const User = require('../models/User');
const { ROLES } = require('../models/User');
const gcsService = require('../services/gcsService');
const logger = require('../utils/logger');

async function getSettings(req, res) {
  try {
    const gcs = gcsService.getStatusInfo();

    if (req.user.role === ROLES.SUPER_ADMIN) {
      const customers = await User.find({
        role: ROLES.CUSTOMER,
        status: { $ne: 'deleted' },
      })
        .select('name email status groupImageUploadDelayMinutes createdAt')
        .sort({ name: 1 })
        .lean();

      return res.json({
        success: true,
        data: {
          gcs,
          customers: customers.map((c) => ({
            _id: c._id,
            name: c.name,
            email: c.email,
            status: c.status,
            groupImageUploadDelayMinutes:
              typeof c.groupImageUploadDelayMinutes === 'number'
                ? c.groupImageUploadDelayMinutes
                : 5,
          })),
        },
      });
    }

    const user = await User.findById(req.user.userId)
      .select('name email groupImageUploadDelayMinutes')
      .lean();

    if (!user) {
      return res.status(404).json({ success: false, error: 'Account not found.' });
    }

    return res.json({
      success: true,
      data: {
        gcs,
        setting: {
          customerId: user._id,
          name: user.name,
          email: user.email,
          groupImageUploadDelayMinutes:
            typeof user.groupImageUploadDelayMinutes === 'number'
              ? user.groupImageUploadDelayMinutes
              : 5,
        },
      },
    });
  } catch (err) {
    logger.error(`[Settings] getSettings error: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Failed to load settings.' });
  }
}

async function updateSettings(req, res) {
  try {
    const rawDelay = req.body.groupImageUploadDelayMinutes;
    const delay = Number(rawDelay);

    if (!Number.isInteger(delay) || delay < 0 || delay > 1440) {
      return res.status(400).json({
        success: false,
        error: 'groupImageUploadDelayMinutes must be a whole number between 0 and 1440.',
      });
    }

    let targetCustomerId = req.user.userId;
    if (req.user.role === ROLES.SUPER_ADMIN) {
      if (!req.body.customerId) {
        return res.status(400).json({
          success: false,
          error: 'customerId is required for SUPER_ADMIN.',
        });
      }
      targetCustomerId = req.body.customerId;
    }

    const customer = await User.findOneAndUpdate(
      { _id: targetCustomerId, role: ROLES.CUSTOMER, status: { $ne: 'deleted' } },
      { $set: { groupImageUploadDelayMinutes: delay } },
      { returnDocument: 'after', runValidators: true }
    )
      .select('name email status groupImageUploadDelayMinutes')
      .lean();

    if (!customer) {
      return res.status(404).json({ success: false, error: 'Customer not found.' });
    }

    logger.info(
      `[Settings] Updated groupImageUploadDelayMinutes=${delay} for customer ${customer.email} by ${req.user.email}`
    );

    return res.json({
      success: true,
      message: 'Settings saved successfully.',
      data: {
        setting: {
          customerId: customer._id,
          name: customer.name,
          email: customer.email,
          status: customer.status,
          groupImageUploadDelayMinutes: customer.groupImageUploadDelayMinutes,
        },
      },
    });
  } catch (err) {
    logger.error(`[Settings] updateSettings error: ${err.message}`);
    return res.status(500).json({ success: false, error: 'Failed to update settings.' });
  }
}

module.exports = {
  getSettings,
  updateSettings,
};
