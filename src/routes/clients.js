const express = require('express');
const Client = require('../models/Client');
const { protect } = require('../middleware/auth');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { enrollLead } = require('../services/automationEngine');

const router = express.Router();

// Setup multer for document uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = `uploads/documents/${req.params.id}`;
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  },
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } }); // 10MB

let lastLeadSyncTime = 0;
const SYNC_COOLDOWN = 2 * 60 * 1000; // 2 minutes

function triggerBackgroundLeadSync(app) {
  const now = Date.now();
  if (now - lastLeadSyncTime < SYNC_COOLDOWN) {
    return;
  }
  lastLeadSyncTime = now;

  console.log('🔄 [Auto-Sync] Triggering background Meta Lead Sync on clients request...');
  const messenger = require('../services/messenger');
  messenger.syncHistoricalLeads(app)
    .then(count => {
      if (count > 0) {
        console.log(`✅ [Auto-Sync] Background Meta Lead Sync finished. Synced ${count} new leads.`);
      }
    })
    .catch(err => {
      console.error('❌ [Auto-Sync] Background Meta Lead Sync failed:', err.message);
    });
}

const ALLOWED_LEAD_SOURCES = ['facebook', 'instagram', 'manual', 'portal', 'website', 'google', 'whatsapp', 'call'];

const isStaffScoped = (user) => user.role !== 'admin' && !user.permissions?.viewAllLeads;

const canAccessClient = (user, client) => {
  if (!isStaffScoped(user)) return true;
  const assignedId = client.assignedTo?._id || client.assignedTo;
  return Boolean(assignedId && String(assignedId) === String(user._id));
};

function sanitizeClientPayload(body, isCreate = false) {
  const payload = { ...body };
  if ('fullName' in payload && typeof payload.fullName === 'string') {
    payload.fullName = payload.fullName.trim();
  }
  if ('assignedTo' in payload) {
    if (!payload.assignedTo || payload.assignedTo === 'unassigned') {
      if (isCreate) delete payload.assignedTo;
      else payload.assignedTo = null;
    }
  }
  return payload;
}

// GET /api/clients
router.get('/', protect, async (req, res) => {
  try {
    const { stage, source, search, assignedTo, page = 1, limit = 20 } = req.query;
    // Exclude direct message contacts; allow all CRM lead intake sources
    const filter = { 
      isArchived: { $ne: true }, 
      source: { $in: ALLOWED_LEAD_SOURCES },
      platformContactId: { $exists: false }
    };

    // Scoping for Staff: if staff doesn't have viewAllLeads permission, restrict strictly to assigned leads
    if (isStaffScoped(req.user)) {
      filter.assignedTo = req.user._id;
    } else if (assignedTo) {
      if (assignedTo === 'unassigned') {
        filter.$or = [{ assignedTo: { $exists: false } }, { assignedTo: null }];
      } else if (assignedTo !== 'all') {
        filter.assignedTo = assignedTo;
      }
    }

    if (stage) filter.stage = stage;
    if (source && ALLOWED_LEAD_SOURCES.includes(source)) filter.source = source;
    if (search) {
      const searchRegex = { $regex: search, $options: 'i' };
      const searchConditions = [
        { fullName: searchRegex },
        { email: searchRegex },
        { phone: searchRegex },
      ];
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchConditions }];
        delete filter.$or;
      } else {
        filter.$or = searchConditions;
      }
    }
    const total = await Client.countDocuments(filter);
    const clients = await Client.find(filter)
      .populate('assignedTo', 'name email')
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(Number(limit));
    res.json({ success: true, clients, total, page: Number(page) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/clients
router.post('/', protect, async (req, res) => {
  try {
    if (req.body.source === 'email') {
      return res.status(400).json({ success: false, message: 'Email leads are disabled. Only Ads are supported.' });
    }
    const payload = sanitizeClientPayload(req.body, true);
    if (!payload.fullName) {
      return res.status(400).json({ success: false, message: 'Lead full name is required' });
    }
    if (isStaffScoped(req.user)) {
      payload.assignedTo = req.user._id;
    }

    const created = await Client.create(payload);
    const client = await Client.findById(created._id).populate('assignedTo', 'name email');

    const io = req.app.get('io');
    if (io) {
      io.emit('new_lead', client);
      io.emit('new_client', client);
    }

    try {
      await enrollLead(client);
    } catch (enrollErr) {
      console.error('⚠️ [Automation] Lead enrollment skipped:', enrollErr.message);
    }

    res.status(201).json({ success: true, client });
  } catch (err) {
    if (err.name === 'CastError' || err.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/clients/:id
router.get('/:id', protect, async (req, res) => {
  try {
    const client = await Client.findById(req.params.id)
      .populate('assignedTo', 'name email')
      .populate('notes.createdBy', 'name');
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });

    if (!canAccessClient(req.user, client)) {
      return res.status(403).json({ success: false, message: 'Access denied: You can only view leads assigned to you.' });
    }

    res.json({ success: true, client });
  } catch (err) {
    if (err.name === 'CastError') {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }
    res.status(500).json({ success: false, message: err.message });
  }
});

/**
 * Shared handler for full lead updates (PUT) and partial updates such as Kanban stage moves (PATCH).
 */
async function updateClientHandler(req, res) {
  try {
    if (req.user.role !== 'admin' && !req.user.permissions?.editLeads) {
      return res.status(403).json({ success: false, message: 'Permission denied: You do not have permission to edit leads.' });
    }

    const existing = await Client.findById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, message: 'Client not found' });

    if (!canAccessClient(req.user, existing)) {
      return res.status(403).json({ success: false, message: 'Access denied: You can only edit leads assigned to you.' });
    }

    const updates = sanitizeClientPayload(req.body, false);
    if ('fullName' in updates && !updates.fullName) {
      return res.status(400).json({ success: false, message: 'Lead full name cannot be empty.' });
    }
    if (isStaffScoped(req.user)) {
      delete updates.assignedTo;
    }

    const client = await Client.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true })
      .populate('assignedTo', 'name email');

    const io = req.app.get('io');
    if (io) {
      io.emit('update_lead', client);
      io.emit('update_client', client);
    }
    res.json({ success: true, client });
  } catch (err) {
    if (err.name === 'CastError' || err.name === 'ValidationError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(500).json({ success: false, message: err.message });
  }
}

router.put('/:id', protect, updateClientHandler);
router.patch('/:id', protect, updateClientHandler);

// DELETE /api/clients/:id (Permanent Delete with cascade cleanup)
router.delete('/:id', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin' && !req.user.permissions?.deleteLeads) {
      return res.status(403).json({ success: false, message: 'Permission denied: You do not have permission to delete leads.' });
    }

    const clientId = req.params.id;
    const client = await Client.findById(clientId);
    if (!client) {
      return res.status(404).json({ success: false, message: 'Lead not found' });
    }

    if (!canAccessClient(req.user, client)) {
      return res.status(403).json({ success: false, message: 'Access denied: You can only delete leads assigned to you.' });
    }

    const { Conversation, Message } = require('../models/Conversation');
    const Reminder = require('../models/Reminder');
    const AutomationExecution = require('../models/AutomationExecution');

    // 1. Delete associated messages & conversations
    const conversations = await Conversation.find({ client: clientId });
    const convIds = conversations.map(c => c._id);
    if (convIds.length > 0) {
      await Message.deleteMany({ conversationId: { $in: convIds } });
      await Conversation.deleteMany({ _id: { $in: convIds } });
    }

    // 2. Delete associated follow-ups/reminders
    await Reminder.deleteMany({ client: clientId });

    // 3. Delete automation executions
    await AutomationExecution.deleteMany({ client: clientId });

    // 4. Delete the client record
    await Client.findByIdAndDelete(clientId);

    // Broadcast socket update
    const io = req.app.get('io');
    if (io) {
      io.emit('update_lead', null);
    }

    res.json({ success: true, message: `Lead '${client.fullName}' deleted successfully` });
  } catch (err) {
    console.error('❌ Lead delete error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/clients/bulk-delete (Bulk Delete multiple selected leads)
router.post('/bulk-delete', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin' && !req.user.permissions?.deleteLeads) {
      return res.status(403).json({ success: false, message: 'Permission denied: You do not have permission to delete leads.' });
    }

    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'No lead IDs provided for deletion' });
    }

    const { Conversation, Message } = require('../models/Conversation');
    const Reminder = require('../models/Reminder');
    const AutomationExecution = require('../models/AutomationExecution');

    // Enforce ownership scoping for restricted staff
    const targetQuery = isStaffScoped(req.user)
      ? { _id: { $in: ids }, assignedTo: req.user._id }
      : { _id: { $in: ids } };
    const allowedClients = await Client.find(targetQuery).select('_id');
    const allowedIds = allowedClients.map(c => c._id);
    if (allowedIds.length === 0) {
      return res.status(403).json({ success: false, message: 'Access denied: No matching accessible leads found to delete.' });
    }

    // 1. Delete conversations & messages
    const conversations = await Conversation.find({ client: { $in: allowedIds } });
    const convIds = conversations.map(c => c._id);
    if (convIds.length > 0) {
      await Message.deleteMany({ conversationId: { $in: convIds } });
      await Conversation.deleteMany({ _id: { $in: convIds } });
    }

    // 2. Delete follow-ups & automation executions
    await Reminder.deleteMany({ client: { $in: allowedIds } });
    await AutomationExecution.deleteMany({ client: { $in: allowedIds } });

    // 3. Delete clients
    const result = await Client.deleteMany({ _id: { $in: allowedIds } });

    // Broadcast socket update
    const io = req.app.get('io');
    if (io) {
      io.emit('update_lead', null);
    }

    res.json({
      success: true,
      message: `Successfully deleted ${result.deletedCount} selected lead(s)`,
      count: result.deletedCount
    });
  } catch (err) {
    console.error('❌ Bulk lead delete error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/clients/bulk-assign (Assign multiple leads to an employee)
router.post('/bulk-assign', protect, async (req, res) => {
  try {
    if ((req.user.role !== 'admin' && !req.user.permissions?.editLeads) || isStaffScoped(req.user)) {
      return res.status(403).json({ success: false, message: 'Permission denied: You do not have permission to bulk assign leads.' });
    }

    const { ids, assignedTo } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'No lead IDs provided for assignment' });
    }

    if (assignedTo && assignedTo !== 'unassigned') {
      await Client.updateMany({ _id: { $in: ids } }, { $set: { assignedTo } });
    } else {
      await Client.updateMany({ _id: { $in: ids } }, { $unset: { assignedTo: 1 } });
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('update_lead', null);
    }

    res.json({
      success: true,
      message: `Successfully updated assignment for ${ids.length} lead(s)`
    });
  } catch (err) {
    console.error('❌ Bulk assign error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/clients/:id/notes
router.post('/:id/notes', protect, async (req, res) => {
  try {
    const content = String(req.body.content || '').trim();
    if (!content) {
      return res.status(400).json({ success: false, message: 'Note content is required' });
    }
    const client = await Client.findById(req.params.id);
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });
    if (!canAccessClient(req.user, client)) {
      return res.status(403).json({ success: false, message: 'Access denied: You can only add notes to your assigned leads.' });
    }
    client.notes.push({ content, createdBy: req.user._id });
    await client.save();
    const updated = await Client.findById(req.params.id).populate('notes.createdBy', 'name');
    res.json({ success: true, notes: updated.notes });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/clients/:id/documents
router.post('/:id/documents', protect, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No document file uploaded' });
    }
    const client = await Client.findById(req.params.id);
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });
    if (!canAccessClient(req.user, client)) {
      return res.status(403).json({ success: false, message: 'Access denied: You can only upload documents to your assigned leads.' });
    }
    client.documents.push({
      filename: req.file.filename,
      originalName: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size,
    });
    await client.save();
    res.json({ success: true, documents: client.documents });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/clients/sync-meta-leads
router.post('/sync-meta-leads', protect, async (req, res) => {
  try {
    const messenger = require('../services/messenger');
    const syncedCount = await messenger.syncHistoricalLeads(req.app);
    res.json({ success: true, count: syncedCount });
  } catch (err) {
    console.error('❌ Meta Sync Endpoint Error:', err);
    res.status(500).json({ success: false, message: err.message || 'Internal Server Error during Meta Sync' });
  }
});

// POST /api/clients/clear-all-leads (Wipes all old leads, conversations, messages, and logs)
router.post('/clear-all-leads', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Admin access required to clear leads.' });
    }

    const { Conversation, Message } = require('../models/Conversation');
    const WebhookLog = require('../models/WebhookLog');

    const clientCount = await Client.countDocuments();
    
    // 1. Delete all messages
    await Message.deleteMany({});
    // 2. Delete all conversations
    await Conversation.deleteMany({});
    // 3. Delete all clients
    await Client.deleteMany({});
    // 4. Clear webhook logs
    await WebhookLog.deleteMany({});

    console.log(`🧹 [Pipeline Reset] Wiped ${clientCount} old leads, conversations, and webhook logs.`);

    // Broadcast clear event via socket.io
    const io = req.app.get('io');
    if (io) {
      io.emit('new_lead', null);
      io.emit('new_client', null);
      io.emit('update_lead', null);
    }

    res.json({
      success: true,
      message: `Successfully wiped ${clientCount} old leads and conversations. Your CRM is now brand new and fresh!`,
      deletedCount: clientCount
    });
  } catch (err) {
    console.error('❌ Error clearing all leads:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
