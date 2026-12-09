const express = require('express');
const Client = require('../models/Client');
const Call = require('../models/Call');
const PipelineStage = require('../models/PipelineStage');
const { Conversation } = require('../models/Conversation');
const { protect } = require('../middleware/auth');

const router = express.Router();
const ALLOWED_LEAD_SOURCES = ['facebook', 'instagram', 'manual', 'portal', 'website', 'google', 'whatsapp', 'call'];

// GET /api/dashboard/stats
router.get('/stats', protect, async (req, res) => {
  try {
    const Reminder = require('../models/Reminder');
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    const isScoped = req.user.role !== 'admin' && !req.user.permissions?.viewAllLeads;
    const baseClientFilter = {
      isArchived: { $ne: true },
      source: { $in: ALLOWED_LEAD_SOURCES },
      platformContactId: { $exists: false },
      ...(isScoped ? { assignedTo: req.user._id } : {})
    };
    const baseReminderFilter = isScoped ? { assignedTo: req.user._id } : {};

    const [
      totalLeads,
      stageAgg,
      stagesList,
      bySource,
      recentCalls,
      openConversations,
      overdueFollowUps,
      dueTodayFollowUps,
    ] = await Promise.all([
      Client.countDocuments(baseClientFilter),
      Client.aggregate([
        { $match: baseClientFilter },
        { $group: { _id: '$stage', count: { $sum: 1 } } },
      ]),
      PipelineStage.find().sort({ order: 1, createdAt: 1 }).lean(),
      Client.aggregate([
        { $match: baseClientFilter },
        { $group: { _id: '$source', count: { $sum: 1 } } },
      ]),
      Call.find({}).populate('client', 'fullName').sort({ callTime: -1 }).limit(5),
      Conversation.countDocuments({ status: 'open' }),
      Reminder.countDocuments({
        ...baseReminderFilter,
        isCompleted: false,
        status: { $ne: 'completed' },
        dueDate: { $lt: startOfToday },
        $or: [{ snoozedUntil: { $exists: false } }, { snoozedUntil: null }, { snoozedUntil: { $lte: now } }]
      }),
      Reminder.countDocuments({
        ...baseReminderFilter,
        isCompleted: false,
        status: { $ne: 'completed' },
        dueDate: { $gte: startOfToday, $lte: endOfToday }
      })
    ]);

    const stageCountMap = {};
    for (const row of stageAgg) {
      stageCountMap[row._id || 'new_lead'] = row.count;
    }

    const newLeads = stageCountMap.new_lead || 0;
    const contacted = stageCountMap.contacted || 0;
    const interested = stageCountMap.interested || 0;
    const docsReceived = stageCountMap.documents_received || 0;
    const approved = stageCountMap.approved || 0;
    const closed = stageCountMap.closed || 0;

    const pipelineStages = stagesList.map((st) => ({
      key: st.key,
      title: st.title,
      color: st.color || 'blue',
      count: stageCountMap[st.key] || 0
    }));

    const conversionRate = totalLeads > 0 ? ((closed / totalLeads) * 100).toFixed(1) : 0;

    res.json({
      success: true,
      stats: {
        totalLeads,
        activeLeads: totalLeads - closed,
        closedDeals: closed,
        conversionRate: parseFloat(conversionRate),
        pipeline: { newLeads, contacted, interested, docsReceived, approved, closed },
        pipelineStages,
        bySource,
        recentCalls,
        openConversations,
        overdueFollowUps,
        dueTodayFollowUps,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
