const mongoose = require('mongoose');

const integrationSettingsSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true,
    default: 'meta_facebook'
  },
  pageId: {
    type: String,
    trim: true,
    default: ''
  },
  pageName: {
    type: String,
    trim: true,
    default: ''
  },
  adAccountId: {
    type: String,
    trim: true,
    default: ''
  },
  appId: {
    type: String,
    trim: true,
    default: ''
  },
  appSecret: {
    type: String,
    trim: true,
    default: ''
  },
  verifyToken: {
    type: String,
    trim: true,
    default: ''
  },
  userAccessToken: {
    type: String,
    trim: true,
    default: ''
  },
  pageAccessToken: {
    type: String,
    trim: true,
    default: ''
  },
  tokenType: {
    type: String,
    default: ''
  },
  scopes: [{
    type: String
  }],
  expiresAt: {
    type: Date,
    default: null
  },
  neverExpires: {
    type: Boolean,
    default: false
  },
  lastSyncedAt: {
    type: Date,
    default: null
  }
}, { timestamps: true });

module.exports = mongoose.model('IntegrationSettings', integrationSettingsSchema);
