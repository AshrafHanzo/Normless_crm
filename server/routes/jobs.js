/**
 * The Jobs page: background work as it happens (GET /), how many are running for the menu badge
 * (GET /count), and starting the AI ticket jobs by hand (POST /run/:kind, owners and admins).
 */

const express = require('express');
const { hasPermission } = require('../utils/permissions');
const jobs = require('../services/jobs');

const router = express.Router();

const canView = async (req, res, next) => {
    try {
        if (['owner', 'admin'].includes(req.user?.role) || await hasPermission(req, 'can_view_jobs')) return next();
        return res.status(403).json({ error: 'You don\'t have access to Jobs' });
    } catch (err) { return next(err); }
};

router.get('/', canView, async (req, res) => {
    try { res.json(await jobs.list({ hours: Math.min(24 * 14, Math.max(1, parseInt(req.query.hours, 10) || 48)) })); } catch (err) {
        console.error('jobs list error:', err);
        res.status(500).json({ error: 'Could not load the jobs' });
    }
});

router.get('/count', canView, async (req, res) => {
    try { res.json({ running: await jobs.runningCount() }); } catch { res.json({ running: 0 }); }
});

// What can be started by hand, and what runs it.
const RUNNERS = {
    ticket_review: { label: 'Run AI ticket review', run: (by) => require('../services/ticket-review').review({ by }) },
    chat_cleanup: { label: 'Close quiet WhatsApp chats', run: (by) => require('../services/nl-agent').closeQuiet({ limit: 100000, by }) },
    ticket_resolver: { label: 'Close shipped tickets now', run: (by) => require('../services/ticket-resolver').sweep({ by }) },
    pincode_check: { label: 'Check Pending AWB pincodes', run: (by) => require('../services/shipping').checkPendingPincodes({ by }) },
};

router.get('/runnable', canView, (req, res) => res.json({ runnable: Object.entries(RUNNERS).map(([kind, r]) => ({ kind, label: r.label })) }));

router.post('/run/:kind', canView, async (req, res) => {
    if (!['owner', 'admin'].includes(req.user?.role)) return res.status(403).json({ error: 'Only owners and admins can start jobs' });
    const r = RUNNERS[req.params.kind];
    if (!r) return res.status(404).json({ error: 'No such job' });
    // It runs in the background; the page follows it live.
    r.run(req.user?.username || null).then(out => { if (out?.busy) console.log(`${req.params.kind}: already running`); })
        .catch(err => console.error(`${req.params.kind} (manual):`, err.message));
    res.json({ started: true });
});

module.exports = router;
