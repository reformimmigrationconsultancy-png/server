const axios = require('axios');
const fs = require('fs');
const path = require('path');
const IntegrationSettings = require('../models/IntegrationSettings');

const DEFAULT_PAGE_ID = '104743795363403';
const DEFAULT_AD_ACCOUNT_ID = 'act_836740425703894';
const DEFAULT_VERIFY_TOKEN = 'manpreet';
const GRAPH_API_BASE = 'https://graph.facebook.com/v18.0';

function createValidationError(message, extra = {}) {
  const err = new Error(message);
  err.statusCode = 400;
  Object.assign(err, extra);
  return err;
}

/**
 * Meta Token Manager - Handles Long-Lived / Permanent Token Generation & MongoDB Persistence
 */
class MetaTokenManager {
  constructor() {
    this.envPath = path.resolve(__dirname, '../../.env');
    this._cachedConfig = null;
  }

  get appId() {
    return (this._cachedConfig?.appId || process.env.META_APP_ID || '').trim();
  }
  set appId(val) {
    if (this._cachedConfig) this._cachedConfig.appId = (val || '').trim();
    if (val) process.env.META_APP_ID = String(val).trim();
  }

  get appSecret() {
    return (this._cachedConfig?.appSecret || process.env.META_APP_SECRET || '').trim();
  }
  set appSecret(val) {
    if (this._cachedConfig) this._cachedConfig.appSecret = (val || '').trim();
    if (val) process.env.META_APP_SECRET = String(val).trim();
  }

  get pageId() {
    return (
      this._cachedConfig?.pageId ||
      process.env.FB_PAGE_ID ||
      process.env.META_PAGE_ID ||
      DEFAULT_PAGE_ID
    ).trim();
  }
  set pageId(val) {
    if (this._cachedConfig) this._cachedConfig.pageId = (val || '').trim();
    if (val) process.env.FB_PAGE_ID = String(val).trim();
  }

  /**
   * Helper to write keys into local .env file if it exists (Render uses DB persistence)
   */
  writeEnv(key, value) {
    try {
      if (!fs.existsSync(this.envPath)) {
        return; // Don't create stray .env files in ephemeral cloud containers
      }

      let content = fs.readFileSync(this.envPath, 'utf-8');
      const regex = new RegExp(`^(${key}=).*$`, 'm');

      if (regex.test(content)) {
        content = content.replace(regex, `$1${value}`);
      } else {
        if (content.length > 0 && !content.endsWith('\n')) {
          content += '\n';
        }
        content += `${key}=${value}\n`;
      }

      fs.writeFileSync(this.envPath, content, 'utf-8');
    } catch (error) {
      console.warn(`⚠️ [MetaTokenManager] Could not write key ${key} to .env:`, error.message);
    }
  }

  /**
   * Load persisted Meta config & tokens from MongoDB, merged with process.env and safe defaults
   */
  async getConfig() {
    let doc = null;
    try {
      doc = await IntegrationSettings.findOne({ key: 'meta_facebook' }).lean();
    } catch (err) {
      console.warn('⚠️ [MetaTokenManager] Could not read IntegrationSettings from DB:', err.message);
    }

    const config = {
      pageId: (doc?.pageId || process.env.FB_PAGE_ID || process.env.META_PAGE_ID || DEFAULT_PAGE_ID).trim(),
      pageName: (doc?.pageName || '').trim(),
      adAccountId: (doc?.adAccountId || process.env.FB_AD_ACCOUNT_ID || DEFAULT_AD_ACCOUNT_ID).trim(),
      appId: (doc?.appId || process.env.META_APP_ID || '').trim(),
      appSecret: (doc?.appSecret || process.env.META_APP_SECRET || '').trim(),
      verifyToken: (doc?.verifyToken || process.env.META_VERIFY_TOKEN || DEFAULT_VERIFY_TOKEN).trim(),
      pageAccessToken: (doc?.pageAccessToken || process.env.META_PAGE_ACCESS_TOKEN || '').trim(),
      userAccessToken: (doc?.userAccessToken || process.env.META_ACCESS_TOKEN || '').trim(),
      tokenType: (doc?.tokenType || '').trim(),
      scopes: Array.isArray(doc?.scopes) ? doc.scopes : [],
      expiresAt: doc?.expiresAt || null,
      neverExpires: Boolean(doc?.neverExpires),
      lastSyncedAt: doc?.lastSyncedAt || null
    };

    this._cachedConfig = config;
    this.hydrateProcessEnv(config);
    return config;
  }

  /**
   * Synchronous getter from last hydrated DB config or environment variables
   */
  getCachedConfig() {
    const c = this._cachedConfig || {};
    return {
      pageId: (c.pageId || process.env.FB_PAGE_ID || process.env.META_PAGE_ID || DEFAULT_PAGE_ID).trim(),
      pageName: (c.pageName || '').trim(),
      adAccountId: (c.adAccountId || process.env.FB_AD_ACCOUNT_ID || DEFAULT_AD_ACCOUNT_ID).trim(),
      appId: (c.appId || process.env.META_APP_ID || '').trim(),
      appSecret: (c.appSecret || process.env.META_APP_SECRET || '').trim(),
      verifyToken: (c.verifyToken || process.env.META_VERIFY_TOKEN || DEFAULT_VERIFY_TOKEN).trim(),
      pageAccessToken: (c.pageAccessToken || process.env.META_PAGE_ACCESS_TOKEN || '').trim(),
      userAccessToken: (c.userAccessToken || process.env.META_ACCESS_TOKEN || '').trim()
    };
  }

  hydrateProcessEnv(config) {
    if (!config) return;
    if (config.pageId) process.env.FB_PAGE_ID = config.pageId;
    if (config.adAccountId) process.env.FB_AD_ACCOUNT_ID = config.adAccountId;
    if (config.appId) process.env.META_APP_ID = config.appId;
    if (config.appSecret) process.env.META_APP_SECRET = config.appSecret;
    if (config.verifyToken) process.env.META_VERIFY_TOKEN = config.verifyToken;
    if (config.pageAccessToken) process.env.META_PAGE_ACCESS_TOKEN = config.pageAccessToken;
    if (config.userAccessToken) process.env.META_ACCESS_TOKEN = config.userAccessToken;
  }

  /**
   * Persist updated Meta configuration or tokens in MongoDB so Render redeploys never wipe settings
   */
  async saveConfig(updates = {}) {
    const cleanUpdates = {};
    const stringFields = [
      'pageId',
      'pageName',
      'adAccountId',
      'appId',
      'appSecret',
      'verifyToken',
      'userAccessToken',
      'pageAccessToken',
      'tokenType'
    ];
    for (const field of stringFields) {
      if (updates[field] !== undefined && updates[field] !== null) {
        cleanUpdates[field] = String(updates[field]).trim();
      }
    }
    if (Array.isArray(updates.scopes)) {
      cleanUpdates.scopes = updates.scopes;
    }
    if (updates.expiresAt !== undefined) {
      cleanUpdates.expiresAt = updates.expiresAt;
    }
    if (typeof updates.neverExpires === 'boolean') {
      cleanUpdates.neverExpires = updates.neverExpires;
    }
    if (updates.lastSyncedAt !== undefined) {
      cleanUpdates.lastSyncedAt = updates.lastSyncedAt;
    }

    const doc = await IntegrationSettings.findOneAndUpdate(
      { key: 'meta_facebook' },
      { $set: { key: 'meta_facebook', ...cleanUpdates } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    return this.getConfig();
  }

  /**
   * Step 1: Exchange Short-Lived User Token for Long-Lived User Token (60 days)
   */
  async getLongLivedUserToken(shortLivedToken, appId, appSecret) {
    if (!appId || !appSecret) {
      throw createValidationError('META_APP_ID or META_APP_SECRET is missing');
    }
    try {
      console.log('📡 [MetaTokenManager] Exchanging Short-Lived User Token for Long-Lived Token...');
      const response = await axios.get(`${GRAPH_API_BASE}/oauth/access_token`, {
        params: {
          grant_type: 'fb_exchange_token',
          client_id: appId,
          client_secret: appSecret,
          fb_exchange_token: shortLivedToken
        }
      });
      return response.data.access_token;
    } catch (error) {
      const msg = error.response?.data?.error?.message || error.message;
      console.error('❌ [MetaTokenManager] Error exchanging User Token:', error.response?.data || msg);
      throw createValidationError(`User Token Exchange Failed: ${msg}`);
    }
  }

  /**
   * Fetch granted permission scopes using /me/permissions (works without appSecret)
   */
  async fetchTokenPermissions(token) {
    try {
      const permRes = await axios.get(`${GRAPH_API_BASE}/me/permissions`, {
        params: { access_token: token }
      });
      const list = permRes.data?.data || [];
      return list.filter(p => p.status === 'granted').map(p => p.permission);
    } catch {
      return [];
    }
  }

  /**
   * Inspect token via Meta /debug_token if appId & appSecret are available
   */
  async debugTokenWithApp(token, appId, appSecret) {
    if (!appId || !appSecret) return null;
    try {
      const debugRes = await axios.get('https://graph.facebook.com/debug_token', {
        params: {
          input_token: token,
          access_token: `${appId}|${appSecret}`
        }
      });
      return debugRes.data?.data || null;
    } catch (err) {
      console.warn('⚠️ [MetaTokenManager] /debug_token failed:', err.response?.data?.error?.message || err.message);
      return null;
    }
  }

  /**
   * Fetch all pages managed by this User token (with pagination) and resolve target Page ID
   */
  async getPermanentPageToken(userToken, targetPageId, extraContext = {}) {
    if (!targetPageId) {
      throw createValidationError(
        'Facebook Page ID is not configured (missing FB_PAGE_ID / META_PAGE_ID). Please set Page ID to 104743795363403 in Meta Settings or Render Environment.'
      );
    }

    const pages = [];
    let nextUrl = `${GRAPH_API_BASE}/me/accounts`;
    let nextParams = {
      access_token: userToken,
      fields: 'id,name,access_token,tasks',
      limit: 100
    };

    try {
      while (nextUrl) {
        const response = await axios.get(nextUrl, {
          params: nextUrl.includes('?') ? {} : nextParams
        });
        if (Array.isArray(response.data?.data)) {
          pages.push(...response.data.data);
        }
        nextUrl = response.data?.paging?.next || null;
        nextParams = {};
      }
    } catch (error) {
      const metaErr = error.response?.data?.error?.message || error.message;
      throw createValidationError(`Failed to fetch Facebook Pages (/me/accounts): ${metaErr}`);
    }

    const matchedPage = pages.find(p => String(p.id) === String(targetPageId));
    if (matchedPage && matchedPage.access_token) {
      console.log(`✅ [MetaTokenManager] Found Page Token for: ${matchedPage.name} (${matchedPage.id})`);
      return {
        pageToken: matchedPage.access_token,
        pageName: matchedPage.name
      };
    }

    // Fallback: direct Page node access token query (helps for Business System Users or direct Page permissions)
    try {
      const directRes = await axios.get(`${GRAPH_API_BASE}/${targetPageId}`, {
        params: {
          access_token: userToken,
          fields: 'id,name,access_token'
        }
      });
      if (directRes.data?.access_token) {
        console.log(`✅ [MetaTokenManager] Resolved Page Token via direct node lookup: ${directRes.data.name}`);
        return {
          pageToken: directRes.data.access_token,
          pageName: directRes.data.name || 'Facebook Page'
        };
      }
    } catch {
      // Ignore fallback error and raise comprehensive diagnostic below
    }

    const verifiedAccountsText = pages.length > 0
      ? pages.map(p => `${p.name} (${p.id})`).join(', ')
      : 'None returned by Meta /me/accounts';

    const requiredScopes = ['leads_retrieval', 'pages_show_list', 'pages_read_engagement', 'pages_manage_metadata'];
    const granted = extraContext.grantedScopes || [];
    const missingScopes = granted.length > 0
      ? requiredScopes.filter(s => !granted.includes(s))
      : [];

    const hints = [];
    if (extraContext.meName) {
      hints.push(`Token User: ${extraContext.meName} (${extraContext.meId})`);
    }
    if (extraContext.appMismatch) {
      hints.push(extraContext.appMismatch);
    }
    if (extraContext.exchangeWarning) {
      hints.push(extraContext.exchangeWarning);
    }
    if (missingScopes.length > 0) {
      hints.push(`Missing permissions: ${missingScopes.join(', ')}`);
    }
    if (pages.length === 0) {
      hints.push('In Meta Graph Explorer popup ("Edit settings"), explicitly select the Facebook Page and verify Leads Access in Meta Business Settings.');
    }

    throw createValidationError(
      `Page with ID ${targetPageId} not found in this user's accounts. Verified accounts: ${verifiedAccountsText}.${hints.length ? ' ' + hints.join(' | ') : ''}`,
      {
        verifiedAccounts: pages.map(p => ({ id: p.id, name: p.name })),
        missingPermissions: missingScopes
      }
    );
  }

  /**
   * Determine token type (USER or PAGE)
   */
  async getTokenType(token) {
    const config = await this.getConfig();
    if (config.appId && config.appSecret) {
      const debugData = await this.debugTokenWithApp(token, config.appId, config.appSecret);
      if (debugData?.type) {
        return debugData.type.toUpperCase();
      }
    }

    try {
      const meRes = await axios.get(`${GRAPH_API_BASE}/me`, {
        params: { access_token: token, fields: 'id,name' }
      });
      if (meRes.data?.id && String(meRes.data.id) === String(config.pageId)) {
        return 'PAGE';
      }
      return 'USER';
    } catch {
      return 'USER';
    }
  }

  /**
   * Full Workflow: Validate Token, Convert User Token to Permanent Page Token, and Persist in DB
   */
  async convertAndSave(suppliedToken, overrides = {}) {
    try {
      const cleanToken = String(suppliedToken || '').trim();
      if (cleanToken.length < 20) {
        throw createValidationError('Please paste a valid Meta access token (too short).');
      }

      const config = await this.getConfig();
      const targetPageId = (overrides.pageId || config.pageId || '').trim();
      const appId = (overrides.appId || config.appId || '').trim();
      const appSecret = (overrides.appSecret || config.appSecret || '').trim();

      if (!targetPageId) {
        throw createValidationError(
          'Facebook Page ID is missing. Configure Page ID (104743795363403) before saving token.'
        );
      }

      // Step 1: Verify the token works at all against /me
      let meData;
      try {
        const meRes = await axios.get(`${GRAPH_API_BASE}/me`, {
          params: { access_token: cleanToken, fields: 'id,name' }
        });
        meData = meRes.data;
      } catch (meErr) {
        const metaMsg = meErr.response?.data?.error?.message || meErr.message;
        throw createValidationError(`Invalid or expired Meta token: ${metaMsg}`);
      }

      // Step 2: Check /debug_token if appId & appSecret exist, and fetch permissions
      const [debugData, grantedScopes] = await Promise.all([
        this.debugTokenWithApp(cleanToken, appId, appSecret),
        this.fetchTokenPermissions(cleanToken)
      ]);

      if (debugData && debugData.is_valid === false) {
        throw createValidationError(
          `Token rejected by Meta: ${debugData.error?.message || 'Token is invalid or expired'}`
        );
      }

      let appMismatch = '';
      if (debugData?.app_id && appId && String(debugData.app_id) !== String(appId)) {
        appMismatch = `Token was generated by Meta App ID ${debugData.app_id}, which differs from configured App ID ${appId}`;
      }

      // Detect whether supplied token is already a Page Access Token
      const isDirectPageToken =
        String(meData?.id) === String(targetPageId) ||
        debugData?.type?.toUpperCase() === 'PAGE';

      let permanentPageToken = '';
      let longLivedUserToken = '';
      let pageName = 'Facebook Page';

      if (isDirectPageToken) {
        if (String(meData?.id) !== String(targetPageId)) {
          throw createValidationError(
            `This Page Access Token belongs to Page "${meData?.name || 'Unknown'}" (${meData?.id}), not configured Page ID ${targetPageId}.`
          );
        }
        permanentPageToken = cleanToken;
        pageName = meData?.name || 'Facebook Page';
        console.log(`ℹ️ [MetaTokenManager] Supplied token is already a Page Access Token for "${pageName}".`);
      } else {
        longLivedUserToken = cleanToken;
        let exchangeWarning = '';

        if (appId && appSecret) {
          try {
            longLivedUserToken = await this.getLongLivedUserToken(cleanToken, appId, appSecret);
          } catch (exchangeError) {
            exchangeWarning = exchangeError.message;
            console.warn(`⚠️ [MetaTokenManager] ${exchangeWarning}. Proceeding with supplied token to inspect Page accounts.`);
          }
        } else {
          exchangeWarning = 'META_APP_ID / META_APP_SECRET not set on server (skipping long-lived user exchange; configure both for non-expiring permanent page tokens).';
        }

        const pageResult = await this.getPermanentPageToken(longLivedUserToken, targetPageId, {
          meId: meData?.id,
          meName: meData?.name,
          grantedScopes,
          appMismatch,
          exchangeWarning
        });

        permanentPageToken = pageResult.pageToken;
        pageName = pageResult.pageName;
      }

      // Step 3: Verify the resolved Page token works on the Page node & inspect final expiry/scopes
      try {
        const verifyPageRes = await axios.get(`${GRAPH_API_BASE}/${targetPageId}`, {
          params: { access_token: permanentPageToken, fields: 'id,name' }
        });
        if (verifyPageRes.data?.name) {
          pageName = verifyPageRes.data.name;
        }
      } catch (verifyErr) {
        const verifyMsg = verifyErr.response?.data?.error?.message || verifyErr.message;
        throw createValidationError(`Resolved Page token could not access Page ${targetPageId}: ${verifyMsg}`);
      }

      const finalDebug = await this.debugTokenWithApp(permanentPageToken, appId, appSecret);
      const finalExpiresAt = finalDebug?.expires_at && finalDebug.expires_at > 0
        ? new Date(finalDebug.expires_at * 1000)
        : null;
      const neverExpires = finalDebug
        ? Boolean(finalDebug.is_valid && (!finalDebug.expires_at || finalDebug.expires_at === 0))
        : false;
      const finalScopes = (finalDebug?.scopes && finalDebug.scopes.length > 0)
        ? finalDebug.scopes
        : (grantedScopes.length > 0 ? grantedScopes : (debugData?.scopes || []));

      // Step 4: Persist in MongoDB & hydrate process.env
      await this.saveConfig({
        pageId: targetPageId,
        pageName,
        ...(appId ? { appId } : {}),
        ...(appSecret ? { appSecret } : {}),
        pageAccessToken: permanentPageToken,
        ...(longLivedUserToken ? { userAccessToken: longLivedUserToken } : {}),
        tokenType: finalDebug?.type || 'PAGE',
        scopes: finalScopes,
        expiresAt: finalExpiresAt,
        neverExpires
      });

      this.writeEnv('FB_PAGE_ID', targetPageId);
      this.writeEnv('META_PAGE_ACCESS_TOKEN', permanentPageToken);
      if (longLivedUserToken) {
        this.writeEnv('META_ACCESS_TOKEN', longLivedUserToken);
      } else {
        this.writeEnv('META_ACCESS_TOKEN', permanentPageToken);
      }

      return {
        token: permanentPageToken,
        userToken: longLivedUserToken || undefined,
        pageId: targetPageId,
        pageName,
        expiresAt: neverExpires ? 'Never Expires' : (finalExpiresAt ? finalExpiresAt.toISOString() : null),
        neverExpires,
        scopes: finalScopes
      };
    } catch (error) {
      console.error('❌ [MetaTokenManager] Conversion failed:', error.message);
      throw error;
    }
  }
}

module.exports = new MetaTokenManager();
