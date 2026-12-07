const express = require('express');
const axios = require('axios');
const { protect, adminOnly } = require('../middleware/auth');
const messenger = require('../services/messenger');
const metaTokenManager = require('../utils/metaTokenManager');

const router = express.Router();

function buildSafeConfig(config) {
  return {
    pageId: config.pageId || '104743795363403',
    pageName: config.pageName || '',
    adAccountId: config.adAccountId || 'act_836740425703894',
    appId: config.appId || '',
    hasAppSecret: Boolean(config.appSecret),
    appSecretPreview: config.appSecret ? `••••${config.appSecret.slice(-4)}` : '',
    verifyToken: config.verifyToken || 'manpreet',
    lastSyncedAt: config.lastSyncedAt || null
  };
}

/**
 * GET /api/settings/facebook/config
 * Returns safe (non-secret) Meta configuration for the Settings panel
 */
router.get('/facebook/config', protect, async (req, res) => {
  try {
    const config = await metaTokenManager.getConfig();
    return res.json({ success: true, config: buildSafeConfig(config) });
  } catch (err) {
    console.error('❌ [Settings] Failed to read Facebook config:', err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * PUT /api/settings/facebook/config
 * Saves Meta App ID, App Secret, Page ID, Verify Token, Ad Account ID in MongoDB
 */
router.put('/facebook/config', protect, adminOnly, async (req, res) => {
  try {
    const { pageId, appId, appSecret, verifyToken, adAccountId } = req.body || {};

    if (pageId !== undefined && !String(pageId).trim()) {
      return res.status(400).json({ success: false, message: 'Facebook Page ID cannot be empty' });
    }

    const updates = {};
    if (pageId !== undefined) updates.pageId = String(pageId).trim();
    if (appId !== undefined) updates.appId = String(appId).trim();
    if (appSecret !== undefined && String(appSecret).trim() !== '') {
      updates.appSecret = String(appSecret).trim();
    }
    if (verifyToken !== undefined && String(verifyToken).trim() !== '') {
      updates.verifyToken = String(verifyToken).trim();
    }
    if (adAccountId !== undefined) updates.adAccountId = String(adAccountId).trim();

    const updatedConfig = await metaTokenManager.saveConfig(updates);
    messenger.invalidateCache();

    return res.json({
      success: true,
      message: 'Meta configuration saved to database successfully!',
      config: buildSafeConfig(updatedConfig)
    });
  } catch (err) {
    console.error('❌ [Settings] Failed to save Facebook config:', err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/settings/facebook/token-status
 * Validates current stored Meta token live against Graph API and returns status + safe config
 */
router.get('/facebook/token-status', protect, async (req, res) => {
  try {
    const config = await metaTokenManager.getConfig();
    const safeConfig = buildSafeConfig(config);
    const token = config.pageAccessToken || config.userAccessToken;

    if (!token) {
      return res.json({
        success: true,
        status: 'missing',
        message: 'META_ACCESS_TOKEN not set',
        config: safeConfig
      });
    }

    const { appId, appSecret, pageId } = config;

    // 1. Live validation check against Graph API (even if App Secret is not set)
    let livePageInfo = null;
    try {
      const pageRes = await axios.get(`https://graph.facebook.com/v18.0/${pageId}`, {
        params: { access_token: token, fields: 'id,name' }
      });
      livePageInfo = pageRes.data;
    } catch (liveErr) {
      const metaErr = liveErr.response?.data?.error;
      const errMsg = metaErr?.message || liveErr.message;
      const isExpiredErr =
        metaErr?.code === 190 ||
        /expired|invalidating|session has expired/i.test(errMsg);

      return res.json({
        success: true,
        status: isExpiredErr ? 'expired' : 'error',
        isValid: false,
        isExpired: isExpiredErr,
        message: errMsg,
        config: safeConfig
      });
    }

    // 2. If App ID & App Secret are configured, inspect exact token metadata via /debug_token
    if (appId && appSecret) {
      try {
        const debugRes = await axios.get('https://graph.facebook.com/debug_token', {
          params: {
            input_token: token,
            access_token: `${appId}|${appSecret}`
          }
        });

        const data = debugRes.data.data || {};
        const expiresAt = data.expires_at ? new Date(data.expires_at * 1000) : null;
        const isExpired = expiresAt ? expiresAt < new Date() : !data.is_valid;
        const neverExpires = Boolean(data.is_valid && (!expiresAt || data.expires_at === 0));
        const daysLeft = expiresAt
          ? Math.ceil((expiresAt - new Date()) / (1000 * 60 * 60 * 24))
          : null;

        return res.json({
          success: true,
          status: isExpired
            ? 'expired'
            : (neverExpires ? 'valid' : (daysLeft !== null && daysLeft <= 7 ? 'expiring_soon' : 'valid')),
          isValid: data.is_valid,
          isExpired,
          neverExpires,
          expiresAt: neverExpires ? 'Never Expires' : (expiresAt?.toISOString() || null),
          daysLeft,
          appId: data.app_id,
          type: data.type,
          scopes: (data.scopes && data.scopes.length > 0) ? data.scopes : (config.scopes || []),
          userId: data.user_id,
          pageName: livePageInfo?.name || config.pageName,
          config: safeConfig
        });
      } catch (debugErr) {
        console.warn('⚠️ [Settings] /debug_token fallback after live Page verification:', debugErr.response?.data?.error?.message || debugErr.message);
      }
    }

    // 3. Fallback when App Secret isn't set or /debug_token failed, but live Page call SUCCEEDED
    const liveScopes = (config.scopes && config.scopes.length > 0)
      ? config.scopes
      : await metaTokenManager.fetchTokenPermissions(token);

    const storedExpiresAt = config.expiresAt ? new Date(config.expiresAt) : null;
    const daysLeft = storedExpiresAt
      ? Math.ceil((storedExpiresAt - new Date()) / (1000 * 60 * 60 * 24))
      : null;

    return res.json({
      success: true,
      status: daysLeft !== null && daysLeft <= 7 ? 'expiring_soon' : 'valid',
      isValid: true,
      isExpired: false,
      neverExpires: Boolean(config.neverExpires),
      expiresAt: config.neverExpires ? 'Never Expires' : (storedExpiresAt ? storedExpiresAt.toISOString() : null),
      daysLeft,
      type: config.tokenType || 'PAGE',
      scopes: liveScopes,
      pageName: livePageInfo?.name || config.pageName || 'Reform Immigration Consultancy',
      message: livePageInfo?.name
        ? `Connected to Page: ${livePageInfo.name}`
        : 'Active Meta Access Token verified',
      config: safeConfig
    });
  } catch (err) {
    const errorMsg = err.response?.data?.error?.message || err.message;
    console.error('❌ Token status check error:', errorMsg);
    return res.json({ success: false, status: 'error', message: errorMsg });
  }
});

/**
 * POST /api/settings/facebook/refresh-token
 * Exchanges stored token for Permanent Page Token & persists in DB
 */
router.post('/facebook/refresh-token', protect, async (req, res) => {
  try {
    const config = await metaTokenManager.getConfig();
    const currentToken = config.userAccessToken || config.pageAccessToken;

    if (!currentToken) {
      return res.status(400).json({
        success: false,
        message: 'No Meta token is currently set. Please use "Paste Token" to add a fresh token from Meta Graph Explorer.'
      });
    }

    const result = await metaTokenManager.convertAndSave(currentToken);

    messenger.invalidateCache();
    messenger.metaAccessToken = result.token;
    messenger._pageToken = result.token;
    messenger._pageName = result.pageName;

    const subResult = await messenger.subscribePageToWebhooks(result.token).catch(() => null);

    console.log('✅ [Settings] Facebook Page Access Token refreshed and saved to DB.');

    return res.json({
      success: true,
      message: `Connected to Page "${result.pageName}". ${result.neverExpires ? 'Permanent Page Token saved (never expires)!' : 'Page Token updated & saved to database!'}${subResult?.success ? ' Webhooks subscribed.' : ''}`,
      expiresAt: result.expiresAt,
      neverExpires: result.neverExpires,
      pageName: result.pageName,
      subscribed: Boolean(subResult?.success)
    });
  } catch (err) {
    const status = err.statusCode || 400;
    const errorMsg = err.response?.data?.error?.message || err.message;
    console.error('❌ Token refresh error:', errorMsg);
    return res.status(status).json({
      success: false,
      message: errorMsg,
      verifiedAccounts: err.verifiedAccounts,
      missingPermissions: err.missingPermissions
    });
  }
});

/**
 * POST /api/settings/facebook/update-token
 * Manually paste a new token (User Token or Page Token), resolve to Permanent Page Token & persist in DB
 */
router.post('/facebook/update-token', protect, async (req, res) => {
  try {
    const { token, pageId, appId, appSecret } = req.body || {};
    if (!token || String(token).trim().length < 20) {
      return res.status(400).json({
        success: false,
        message: 'Invalid token provided. Please paste the full access token from Meta Graph Explorer.'
      });
    }

    const result = await metaTokenManager.convertAndSave(token, { pageId, appId, appSecret });

    messenger.invalidateCache();
    messenger.metaAccessToken = result.token;
    messenger._pageToken = result.token;
    messenger._pageName = result.pageName;

    // Try subscribing the Page to leadgen webhooks immediately
    const subResult = await messenger.subscribePageToWebhooks(result.token).catch(() => null);

    console.log('✅ [Settings] Meta Access Token updated and saved in DB for Page:', result.pageName);

    return res.json({
      success: true,
      message: `Token saved! Connected to Page: "${result.pageName}". ${result.neverExpires ? 'Resolved to a Permanent Page Access Token (never expires).' : 'Page Access Token saved persistently in database.'}${subResult?.success ? ' Page subscribed to leadgen webhooks.' : ''}`,
      pageName: result.pageName,
      expiresAt: result.expiresAt,
      neverExpires: result.neverExpires,
      subscribed: Boolean(subResult?.success),
      subscriptionWarning: subResult && !subResult.success ? subResult.error : null
    });
  } catch (err) {
    const status = err.statusCode || (err.response?.status >= 400 && err.response?.status < 500 ? 400 : 400);
    console.error('❌ Token update error:', err.message);
    return res.status(status).json({
      success: false,
      message: err.message,
      verifiedAccounts: err.verifiedAccounts,
      missingPermissions: err.missingPermissions
    });
  }
});

/**
 * GET /api/settings/facebook/subscription-status
 * Checks GET /{pageId}/subscribed_apps to see if the CRM Meta App is subscribed to leadgen webhooks
 */
router.get('/facebook/subscription-status', protect, async (req, res) => {
  try {
    const result = await messenger.getSubscribedApps();
    if (!result.success) {
      return res.status(400).json({ success: false, message: result.error, pageId: result.pageId });
    }
    return res.json({
      success: true,
      pageId: result.pageId,
      subscribedApps: result.apps
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/settings/facebook/subscribe-page
 * Subscribes the Facebook Page to Leadgen Webhooks & verifies subscribed_apps
 */
router.post('/facebook/subscribe-page', protect, async (req, res) => {
  try {
    const result = await messenger.subscribePageToWebhooks();
    if (result && result.success) {
      const check = await messenger.getSubscribedApps().catch(() => ({ apps: [] }));
      return res.json({
        success: true,
        message: 'Facebook Page successfully subscribed to Leadgen Webhooks!',
        subscribedApps: check.apps || []
      });
    } else {
      return res.status(400).json({
        success: false,
        message: result?.error || 'Failed to subscribe page to webhooks'
      });
    }
  } catch (err) {
    console.error('❌ [Settings] Subscribe Page Error:', err.message);
    return res.status(400).json({ success: false, message: err.message });
  }
});

/**
 * GET /api/settings/facebook/webhook-logs
 * Returns the last 20 webhook processing logs for the Webhook Real-Time Monitor
 */
router.get('/facebook/webhook-logs', protect, async (req, res) => {
  try {
    const WebhookLog = require('../models/WebhookLog');
    const logs = await WebhookLog.find()
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();
    return res.json({ success: true, logs });
  } catch (err) {
    console.error('❌ [Settings] Error fetching webhook logs:', err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * POST /api/settings/test-lead
 * Dispatches a simulated live lead and records it in WebhookLog to verify real-time pipeline reception
 */
router.post('/test-lead', protect, async (req, res) => {
  try {
    const Client = require('../models/Client');
    const WebhookLog = require('../models/WebhookLog');
    const { source = 'facebook', fullName, email, phone, loanAmount, propertyValue } = req.body;

    const allowedSource = ['whatsapp', 'facebook', 'instagram', 'email', 'website', 'call', 'manual', 'google'].includes(source)
      ? source
      : 'facebook';

    const dummyLead = {
      fullName: fullName || `Test ${allowedSource.toUpperCase()} Lead ${Math.floor(1000 + Math.random() * 9000)}`,
      email: email || `test.lead.${Date.now()}@example.com`,
      phone: phone || '+1 (555) 019-' + Math.floor(1000 + Math.random() * 9000),
      source: allowedSource,
      stage: 'new_lead',
      loanAmount: loanAmount || 550000,
      propertyValue: propertyValue || 750000,
      metaData: {
        campaignName: 'Test Diagnostic Campaign',
        formName: 'Test Lead Verification Form',
        webhookTimestamp: new Date()
      },
      notes: [{ content: `🧪 Diagnostic Test Lead generated from CRM Settings to verify pipeline flow.` }]
    };

    const client = await Client.create(dummyLead);

    // Log event in WebhookLog so Webhook Real-Time Monitor reflects it right away
    try {
      await WebhookLog.create({
        eventId: `test_${allowedSource}_${Date.now()}`,
        eventType: 'leadgen',
        platform: ['facebook', 'instagram', 'whatsapp', 'google', 'website'].includes(allowedSource) ? allowedSource : 'facebook',
        payload: {
          simulated: true,
          clientId: client._id,
          fullName: client.fullName,
          email: client.email,
          phone: client.phone,
          source: allowedSource
        },
        status: 'success'
      });
    } catch (logErr) {
      console.warn('⚠️ [Settings] Failed to log simulated test lead to WebhookLog:', logErr.message);
    }

    // Broadcast via socket.io
    const io = req.app.get('io');
    if (io) {
      io.emit('new_lead', client);
      io.emit('new_client', client);
    }

    return res.json({
      success: true,
      message: 'Test lead successfully created and broadcast to pipeline!',
      client
    });
  } catch (err) {
    console.error('❌ [Settings] Test Lead Error:', err.message);
    return res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
