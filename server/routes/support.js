/**
 * Customer support — the returns, replacements and refunds arranged by hand.
 *
 * Most of this work arrives on WhatsApp: the size is wrong, the parcel came damaged, the address
 * was mistyped. Somebody then arranges a return, charges for a replacement or refunds, and days
 * later it is finished. None of that is in Shopify, which is why it was a spreadsheet — and the
 * spreadsheet's vocabulary is kept here deliberately, so the desk that filled it recognises every
 * word on the page.
 *
 * Two statuses rather than one, also from the sheet, because they answer different questions:
 * `status` is whether anyone still has to look at this, and `progress` is how far the work got.
 *
 * Marketing's seeding orders are not here. They were in the same workbook, but they are raised and
 * tracked on the Marketing page, and mixing the two would mean one list answering to two desks.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const db = require('../db/connection');
const { hasPermission } = require('../utils/permissions');
const { tableParams, pagination } = require('../utils/table');

const router = express.Router();

/* ── Vocabulary ──────────────────────────────────────────────────────────────────────────────
   Served to the client as well, so the dropdowns and whatever the server will accept can never
   drift apart. Free text is still allowed through for anything imported — a ticket from the sheet
   that says something we no longer offer should still read as it did. */
const SOURCES = ['WhatsApp', 'Email', 'Instagram', 'Phone', 'Other'];
const NATURES = [
    'Order Edits (Pre-fulfilment)', 'Return & Replacement', 'Return & Refund', 'Refund', 'Cancel & Refund', 'Reship',
    'Priority Request', 'Store Pickup', 'Other',
];
const REASONS = [
    'Size Change', 'Address update', 'Initiate Return', 'Initiate Replacement', 'Initiate Refund',
    'Failed Shipment', 'Damaged product', 'Wrong product', 'Order Cancelled', 'Cancel & Refund', 'Hold order', 'Legal complaint', 'Store pickup', 'Return QC', 'Amount dispute', 'Priority order', 'Other',
];
const PAYMENTS = ['Paid', 'Pending', 'Not applicable'];
// Cancelled: the customer no longer wants it (the AI agent cancels a ticket when they say so).
const STATUSES = ['Open', 'Closed', 'Cancelled'];
const FINISHED = `status IN ('Closed','Cancelled')`;
// Top priority is for faster shipping: a delayed dispatch, an angry customer. A ticket nobody has
// started lives in that tab only. Reships, returns, replacements and refunds are work for the team
// whatever their priority, so they stay with the open tickets.
const TEAM_WORK = `('Reship', 'Return & Replacement', 'Return & Refund', 'Refund')`;
const TOP_WAITING = `(priority = 'Top' AND COALESCE(progress, 'Pending') <> 'In Progress' AND COALESCE(nature, '') NOT IN ${TEAM_WORK})`;
const PROGRESS = ['Pending', 'In Progress', 'Completed'];
const ACTIONS = [
    'Return Initiated', 'Replacement Initiated', 'Reshipped', 'Size Updated', 'Address Changed',
    'Shipped', 'Refunded', 'Manual return required', 'Cancelled',
];
// What an action means for where the ticket stands, so nobody has to set the status by hand:
// starting a return or replacement is work in progress; a refund, a reship or a shipped
// replacement finishes it (owner's rule, 7 Dec 2026).
const ACTION_STAGE = {
    'Return Initiated': 'In Progress', 'Replacement Initiated': 'In Progress', 'Manual return required': 'In Progress',
    'Reshipped': 'Completed', 'Shipped': 'Completed', 'Refunded': 'Completed', 'Size Updated': 'Completed',
    'Address Changed': 'Completed', 'Cancelled': 'Completed',
};

/** Everyone who can open the page; the write gate is separate. */
router.use(async (req, res, next) => {
    try {
        if (!await hasPermission(req, 'can_view_support')) return res.status(403).json({ error: 'Access denied' });
        next();
    } catch (err) { next(err); }
});

const canEdit = async (req, res, next) => {
    try {
        if (!await hasPermission(req, 'can_edit_support')) {
            return res.status(403).json({ error: 'You have read-only access to support tickets' });
        }
        next();
    } catch (err) { next(err); }
};

/* ── Proof photographs ───────────────────────────────────────────────────────────────────────
   A support request is usually an argument about a physical thing — a torn seam, the wrong colour
   in the parcel, a screenshot of what the customer sent on WhatsApp. The words are an account of
   it; the photograph is the thing itself, and it has to live on the ticket rather than in
   somebody's phone. Stored beside the Crewfit order images and served the same way. */
const UPLOAD_ROOT = path.join(__dirname, '..', 'uploads', 'support');
const MAX_UPLOAD_MB = 10;
const MAX_IMAGES = 8;

const upload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => {
            const dir = path.join(UPLOAD_ROOT, String(req.params.id));
            fs.mkdirSync(dir, { recursive: true });
            cb(null, dir);
        },
        filename: (req, file, cb) => {
            const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '');
            cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
        },
    }),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: MAX_IMAGES },
    fileFilter: (req, file, cb) => {
        if (/^image\/(jpeg|png|webp|heic|heif)$/.test(file.mimetype)) cb(null, true);
        else cb(new Error('Only JPG, PNG or WEBP images can be attached'));
    },
});

// multer's own errors arrive through next(err) and would surface as a 500; they are things the
// person uploading can fix, so they are answered as 400s that name the limit.
const uploadImages = (req, res, next) => upload.array('images', MAX_IMAGES)(req, res, (err) => {
    if (!err) return next();
    const known = {
        LIMIT_FILE_SIZE: `Each image must be under ${MAX_UPLOAD_MB}MB`,
        LIMIT_FILE_COUNT: `Up to ${MAX_IMAGES} images per ticket`,
    };
    res.status(400).json({ error: known[err.code] || err.message || 'Could not read those images' });
});

const trim = (v) => { const t = String(v ?? '').trim(); return t || null; };
const safeJson = (v, fallback) => { try { return typeof v === 'string' ? (JSON.parse(v || 'null') ?? fallback) : (v || fallback); } catch { return fallback; } };
const isoDate = (v) => { const t = trim(v); return t ? t.slice(0, 10) : null; };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

/** "#11553" and "11553" are the same order; orders are stored with the hash. */
const orderKey = (v) => {
    const raw = String(v ?? '').trim();
    if (!raw) return null;
    const digits = raw.match(/\d{3,}/);
    return digits ? `#${digits[0]}` : raw;
};

const SORTS = {
    ref_no: 'ref_no', order_number: 'order_number', customer_name: 'LOWER(customer_name)',
    nature: 'nature', status: 'status', progress: 'progress', assigned_to: 'LOWER(assigned_to)',
    raised_on: 'raised_on', resolved_on: 'resolved_on', aging: 'aging',
};

// How long this has been somebody's problem: open tickets count to today, finished ones stop at
// the day they were resolved. SQL rather than the browser so it can be sorted on.
const AGING = `(COALESCE(resolved_on, CURRENT_DATE) - raised_on)`;
// Put away with "Later" by the person asking ($n = their username). A customer message newer
// than the moment it was put away brings it back: something new has happened on it.
const LATER = (n) => `EXISTS (SELECT 1 FROM support_ticket_later l
     WHERE l.ticket_id = support_tickets.id AND l.username = $${n}
       AND (support_tickets.customer_message_at IS NULL OR support_tickets.customer_message_at <= l.hidden_at))`;
const FIELDS = `id, ref_no, order_number, shopify_order_id, customer_name, customer_phone,
                customer_email, source, nature, reason, payment_status, request, status, progress, priority,
                action, ops_note, forward_awb, return_awb, assigned_to, images, wa_conversation_id, email_thread_id,
                customer_message, customer_message_at, customer_message_by,
                refund_kind, refund_amount, refund_basis, refund_payment_id, refund_status, refund_proposed_at, refund_id, refund_by, refund_at, refund_error, order_cancelled_at, order_cancelled_by, order_cancel_shopify, no_repeat, replacement_status, qc_at, waiting_for, ready_at,
                courier_status, courier_issue, courier_awb, courier_ref, courier_details, courier_raised_at, courier_raised_by, courier_reply, courier_reply_at, return_mode, replacement_order,
                TO_CHAR(raised_on,'YYYY-MM-DD') AS raised_on,
                TO_CHAR(resolved_on,'YYYY-MM-DD') AS resolved_on,
                created_by, created_at, updated_at, ${AGING} AS aging`;

const hydrate = (row) => (row ? { ...row, images: safeJson(row.images, []) } : row);

/** The vocabulary, for the drawer's dropdowns. */
router.get('/options', (req, res) => {
    res.json({
        sources: SOURCES, natures: NATURES, reasons: REASONS, payments: PAYMENTS,
        statuses: STATUSES, progress: PROGRESS, actions: ACTIONS,
        courier_issues: require('../services/ticket-desk').COURIER_ISSUES,
    });
});

/**
 * GET /api/support/tickets — the list, filtered the way the page is read.
 *
 * `view` is the tab: open tickets are what the desk works from, so that is the default.
 */
router.get('/tickets', async (req, res) => {
    try {
        const where = [];
        const vals = [req.user?.username || ''];   // $1: whose "Later" list applies
        const view = String(req.query.view || 'open').toLowerCase();
        const search = trim(req.query.search);
        // Put-away tickets live in their own tab; a search still finds them.
        if (view === 'later') where.push(`NOT ${FINISHED} AND ${LATER(1)}`);
        else if (!search) where.push(`(${FINISHED} OR NOT ${LATER(1)})`);
        // Keeps $1 typed in the count query when nothing else uses it.
        else where.push(`$1::text IS NOT NULL`);
        if (view === 'open') where.push(`NOT ${FINISHED} AND NOT ${TOP_WAITING}`);
        else if (view === 'closed') where.push(FINISHED);
        else if (view === 'pending') where.push(`NOT ${FINISHED} AND COALESCE(progress, 'Pending') <> 'In Progress' AND NOT ${TOP_WAITING}`);
        else if (view === 'in_progress') where.push(`NOT ${FINISHED} AND progress = 'In Progress'`);
        // Top priority is what nobody has started yet: once a ticket is In progress it leaves the tab.
        else if (view === 'top') where.push(`NOT ${FINISHED} AND ${TOP_WAITING}`);
        // Only open tickets: a closed or cancelled one is in Closed & cancelled, whatever its refund says.
        else if (view === 'refunds') where.push(`NOT ${FINISHED} AND (refund_status = 'proposed' OR ready_at IS NOT NULL)`);
        else if (view === 'courier') where.push(`NOT ${FINISHED} AND courier_status = 'open'`);
        else if (view === 'mine') where.push(`NOT ${FINISHED} AND assigned_to = $1`);

        for (const [col, q] of [['nature', req.query.nature], ['source', req.query.source], ['action', req.query.action]]) {
            const v = trim(q);
            if (v) { vals.push(v); where.push(`${col} = $${vals.length}`); }
        }
        if (trim(req.query.from)) { vals.push(isoDate(req.query.from)); where.push(`raised_on >= $${vals.length}`); }
        if (trim(req.query.to)) { vals.push(isoDate(req.query.to)); where.push(`raised_on <= $${vals.length}`); }

        if (search) {
            vals.push(`%${search.replace(/^#/, '')}%`);
            const i = vals.length;
            where.push(`(order_number ILIKE $${i} OR customer_name ILIKE $${i} OR customer_phone ILIKE $${i}
                      OR customer_email ILIKE $${i} OR request ILIKE $${i} OR ops_note ILIKE $${i}
                      OR forward_awb ILIKE $${i} OR return_awb ILIKE $${i} OR CAST(ref_no AS TEXT) ILIKE $${i})`);
        }
        const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

        const t = tableParams(req.query, { sortable: SORTS, defaultSort: 'raised_on', defaultDir: 'desc' });
        // Top-priority tickets still open come first, whatever the sort.
        const rows = (await db.query(
            `SELECT ${FIELDS}, ${LATER(1)} AS later FROM support_tickets ${clause}
              ORDER BY (NOT ${FINISHED} AND priority = 'Top' AND COALESCE(progress, 'Pending') <> 'In Progress') DESC${t.orderBy.replace(/^\s*ORDER BY/i, ',')}
              LIMIT ${t.limit} OFFSET ${t.offset}`, vals)).rows;
        const total = (await db.query(`SELECT COUNT(*)::int AS n FROM support_tickets ${clause}`, vals)).rows[0].n;

        // The whole desk at a glance, not just the page being looked at.
        const s = (await db.query(
            `SELECT COUNT(*) FILTER (WHERE NOT ${FINISHED} AND NOT ${TOP_WAITING})::int AS open,
                    COUNT(*) FILTER (WHERE ${FINISHED})::int AS closed,
                    COUNT(*) FILTER (WHERE NOT ${FINISHED} AND ${AGING} > 7)::int AS stale,
                    COUNT(*) FILTER (WHERE raised_on = CURRENT_DATE)::int AS today,
                    COUNT(*) FILTER (WHERE NOT ${FINISHED} AND NOT ${LATER(1)} AND ${TOP_WAITING})::int AS top,
                    COUNT(*) FILTER (WHERE NOT ${FINISHED} AND NOT ${LATER(1)} AND (refund_status = 'proposed' OR ready_at IS NOT NULL))::int AS refunds,
                    COUNT(*) FILTER (WHERE NOT ${FINISHED} AND NOT ${LATER(1)} AND assigned_to = $1)::int AS mine,
                    COUNT(*) FILTER (WHERE NOT ${FINISHED} AND NOT ${LATER(1)} AND courier_status = 'open')::int AS courier,
                    COUNT(*) FILTER (WHERE NOT ${FINISHED} AND NOT ${LATER(1)} AND COALESCE(progress, 'Pending') <> 'In Progress' AND NOT ${TOP_WAITING})::int AS pending,
                    COUNT(*) FILTER (WHERE NOT ${FINISHED} AND NOT ${LATER(1)} AND progress = 'In Progress')::int AS in_progress,
                    COUNT(*) FILTER (WHERE NOT ${FINISHED} AND ${LATER(1)})::int AS later,
                    COUNT(*)::int AS total
               FROM support_tickets`, [req.user?.username || ''])).rows[0];

        res.json({ tickets: rows.map(hydrate), summary: s, pagination: pagination(total, t) });
    } catch (err) {
        console.error('support list error:', err);
        res.status(500).json({ error: 'Could not read the support tickets' });
    }
});

/** The sidebar badge: tickets nobody has started. Top priority and in-progress ones have their own tabs. */
router.get('/open-count', async (req, res) => {
    try {
        const r = await db.query(
            `SELECT COUNT(*)::int AS open,
                    COUNT(*) FILTER (WHERE ${AGING} > 7)::int AS stale
               FROM support_tickets
              WHERE NOT ${FINISHED} AND NOT ${LATER(1)}
                AND COALESCE(progress, 'Pending') <> 'In Progress'
                AND NOT ${TOP_WAITING}`);
        res.json({ open: r.rows[0].open, stale: r.rows[0].stale });
    } catch (err) {
        console.error('support open-count error:', err);
        res.json({ open: 0, stale: 0 });
    }
});

/**
 * GET /api/support/order/:number — what we know about the order a ticket is being raised against.
 *
 * Only Shopify customer orders: a seeding order is marketing's, and nobody should be able to open
 * a support ticket against one from here by typing its number.
 */
router.get('/order/:number', async (req, res) => {
    try {
        const orderNumber = orderKey(req.params.number);
        if (!orderNumber) return res.status(400).json({ error: 'Which order?' });
        const r = await db.query(
            `SELECT o.shopify_id, o.order_number, o.total_price, o.line_items_json, o.created_at,
                    o.financial_status, o.fulfillment_status, o.cancelled_at, o.on_hold,
                    o.held_at, o.held_by, o.hold_reason, COALESCE(o.shopify_hold, false) AS shopify_hold,
                    c.first_name, c.last_name, c.email AS customer_email, c.phone AS customer_phone
               FROM orders o
               LEFT JOIN customers c ON c.shopify_id = o.customer_shopify_id
              WHERE o.order_number = $1`, [orderNumber]);
        const o = r.rows[0];
        // The dispatch log knows where the parcel went and under which waybill — which is exactly
        // what a return is arranged against, and it outlives the order in Shopify.
        const packed = (await db.query(
            `SELECT awb, courier, tracking_url, customer_name, customer_phone, customer_email, ship_city, ship_state, packed_at
               FROM packed_orders WHERE order_number = $1`, [orderNumber])).rows[0] || null;

        if (!o && !packed) {
            return res.status(404).json({ error: `${orderNumber} is not in the CRM — raise the ticket anyway, or check the number` });
        }
        res.json({
            order: o ? {
                order_number: o.order_number,
                shopify_order_id: o.shopify_id,
                customer_name: trim([o.first_name, o.last_name].filter(Boolean).join(' ')) || packed?.customer_name || null,
                customer_phone: trim(o.customer_phone) || packed?.customer_phone || null,
                customer_email: trim(o.customer_email) || packed?.customer_email || null,
                total_price: o.total_price,
                financial_status: o.financial_status,
                fulfillment_status: o.cancelled_at ? 'CANCELLED' : o.on_hold ? 'ON HOLD' : o.fulfillment_status,
                hold: o.on_hold ? { by_team: !!o.held_at, held_at: o.held_at, held_by: o.held_by, reason: o.hold_reason, shopify: o.shopify_hold } : null,
                created_at: o.created_at,
                items: safeJson(o.line_items_json, []).map(i => ({ title: i.title, variant: i.variant, quantity: i.quantity, price: Number(i.price) || 0 })),
                cancelled: !!o.cancelled_at,
            } : {
                order_number: orderNumber,
                customer_name: packed.customer_name, customer_phone: packed.customer_phone,
                customer_email: packed.customer_email, items: [],
            },
            dispatch: packed,
            // The order's latest parcel to the customer, from the CRM's Delhivery tracking.
            parcel: (await db.query(
                `SELECT awb, bucket, status, status_code, payment_mode, cod_amount, consignee_name, consignee_phone, consignee_address, consignee_city,
                        consignee_state, consignee_pincode, delivered_at, COALESCE(manifested_at, created_at) AS made_at
                   FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward'
                  ORDER BY (bucket = 'cancelled'), COALESCE(manifested_at, created_at) DESC NULLS LAST LIMIT 1`, [orderNumber])).rows[0]
                || await require('../services/sr-parcel').srParcel(orderNumber),
            // Everything this customer has asked for before — the context that makes a third
            // replacement request read differently from a first.
            history: (await db.query(
                `SELECT ${FIELDS} FROM support_tickets WHERE order_number = $1 ORDER BY raised_on DESC, id DESC`,
                [orderNumber])).rows.map(hydrate),
        });
    } catch (err) {
        console.error('support order lookup error:', err);
        res.status(500).json({ error: 'Could not read that order' });
    }
});

/**
 * GET /tickets/:id/history — what happened to the ticket, newest first: raised, every change of
 * stage, action, owner or parcel (from support_ticket_history, written by a trigger whoever made
 * the change), and the customer messages sent.
 */
router.get('/tickets/:id/history', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10) || 0;
        const t = (await db.query('SELECT id, ref_no, created_at, created_by, source, nature, reason FROM support_tickets WHERE id = $1', [id])).rows[0];
        if (!t) return res.status(404).json({ error: 'That ticket is gone' });
        const changes = (await db.query(
            `SELECT field, old_value, new_value, changed_by, changed_at FROM support_ticket_history WHERE ticket_id = $1 ORDER BY changed_at, id`, [id])).rows;
        // One entry per save: the changes made together by the same person.
        const events = [];
        for (const c of changes) {
            const last = events[events.length - 1];
            if (last && last.by === (c.changed_by || null) && Math.abs(new Date(c.changed_at) - new Date(last.at)) < 5000) last.changes.push(c);
            else events.push({ kind: 'change', at: c.changed_at, by: c.changed_by || null, changes: [c] });
        }
        events.push({ kind: 'raised', at: t.created_at, by: t.created_by, text: [t.source, t.nature, t.reason].filter(Boolean).join(' · ') });
        res.json({ events: events.sort((a, b) => new Date(b.at) - new Date(a.at)) });
    } catch (err) {
        console.error('support history error:', err);
        res.status(500).json({ error: 'Could not read the history' });
    }
});

router.get('/tickets/:id', async (req, res) => {
    try {
        const r = await db.query(`SELECT ${FIELDS}, ${LATER(2)} AS later FROM support_tickets WHERE id = $1`, [parseInt(req.params.id, 10) || 0, req.user?.username || '']);
        if (!r.rows[0]) return res.status(404).json({ error: 'That ticket is gone' });
        res.json({ ticket: hydrate(r.rows[0]) });
    } catch (err) {
        console.error('support get error:', err);
        res.status(500).json({ error: 'Could not read that ticket' });
    }
});

/** The columns a ticket's body is made of, and how each is cleaned. */
const WRITABLE = {
    order_number: orderKey,
    shopify_order_id: trim, customer_name: trim, customer_phone: trim, customer_email: trim,
    source: trim, nature: trim, reason: trim, payment_status: trim, request: trim,
    status: trim, progress: trim, action: trim, ops_note: trim,
    forward_awb: trim, return_awb: trim, assigned_to: trim,
    raised_on: isoDate, resolved_on: isoDate,
    // Only "Top" means anything; anything else clears it.
    priority: (v) => (String(v ?? '').trim().toLowerCase() === 'top' ? 'Top' : null),
    no_repeat: (v) => v === true || v === 'true' || v === 1,
};

/**
 * POST /api/support/tickets — raise one.
 *
 * The reference number is handed out under a lock rather than read-then-written: two people
 * raising a ticket at the same moment would otherwise both be told they are CS-0043.
 */
router.post('/tickets', canEdit, async (req, res) => {
    try {
        const body = {};
        for (const [col, clean] of Object.entries(WRITABLE)) {
            if (req.body[col] !== undefined) body[col] = clean(req.body[col]);
        }
        if (!body.order_number && !body.customer_name && !body.customer_phone) {
            return res.status(400).json({ error: 'Say which order, or at least who the customer is' });
        }
        body.raised_on = body.raised_on || today();
        body.status = STATUSES.includes(body.status) ? body.status : 'Open';
        body.progress = PROGRESS.includes(body.progress) ? body.progress : 'Pending';
        // Work finished is the ticket finished. Closing was a second step nobody took, which is
        // how the spreadsheet ended up with settled requests sitting in the open list for weeks.
        if (body.progress === 'Completed' && !STATUSES.includes(trim(req.body.status))) body.status = 'Closed';
        if (['Closed', 'Cancelled'].includes(body.status) && !body.resolved_on) body.resolved_on = today();

        const cols = Object.keys(body);
        const ticket = await db.transaction(async (tx) => {
            await tx.query(`SELECT pg_advisory_xact_lock(hashtext('support_ticket_ref'))`);
            const next = (await tx.query('SELECT COALESCE(MAX(ref_no), 0) + 1 AS n FROM support_tickets')).rows[0].n;
            const values = cols.map(c => body[c]);
            const r = await tx.query(
                `INSERT INTO support_tickets (ref_no, created_by, ${cols.join(', ')})
                 VALUES ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(', ')})
                 RETURNING id`,
                [next, req.user?.username || null, ...values]);
            return r.rows[0].id;
        });
        const row = (await db.query(`SELECT ${FIELDS} FROM support_tickets WHERE id = $1`, [ticket])).rows[0];
        // A cancellation or a hold stops the order shipping while the team works on it.
        let held = null;
        if (['Cancel & Refund', 'Hold order'].includes(row.reason) && row.order_number) {
            const ref = `CS-${String(row.ref_no).padStart(4, '0')}`;
            held = await require('../services/shipping').holdOrders([row.order_number], `${ref}: ${row.reason}`, req.user?.username || null)
                .catch(err => ({ held: [], errors: [{ error: err.message }] }));
        }
        // The customer is told the ticket number on WhatsApp, whichever page raised it. A failed
        // message never fails the ticket: it is on the Automations page, and said to whoever raised it.
        let notified = null;
        try {
            notified = await require('../services/nl-automations').ticketRaised(row);
        } catch (err) {
            console.error('support ticket message error:', err.message);
            notified = { status: 'failed', error: 'Could not message the customer' };
        }
        res.status(201).json({ ticket: hydrate(row), notified, held });
    } catch (err) {
        console.error('support create error:', err);
        res.status(500).json({ error: 'Could not raise the ticket' });
    }
});

/**
 * PATCH /api/support/tickets/:id — change one.
 *
 * Closing stamps the day it was resolved and reopening clears it, so the aging on a reopened
 * ticket starts counting again instead of staying frozen at the day somebody closed it early.
 */
/**
 * POST /tickets/:id/customer-message { text } — the team writes an update for the customer in
 * plain words; it reaches them professionally worded on WhatsApp (and by email for a ticket raised
 * by email). Waits for the sends, so the team sees how it went.
 */
router.post('/tickets/:id/customer-message', canEdit, async (req, res) => {
    try {
        const text = String(req.body?.text || '').trim();
        if (text.length < 3) return res.status(400).json({ error: 'Write the message first' });
        if (text.length > 1000) return res.status(400).json({ error: 'Keep it under 1000 characters' });
        const row = (await db.query(
            `UPDATE support_tickets SET customer_message = $2, customer_message_at = CURRENT_TIMESTAMP, customer_message_by = $3, updated_at = CURRENT_TIMESTAMP
              WHERE id = $1 RETURNING ${FIELDS}`, [req.params.id, text, req.user?.username || null])).rows[0];
        if (!row) return res.status(404).json({ error: 'Ticket not found' });
        const sent = await require('../services/nl-agent').ticketUpdated(row, row, { message: text });
        res.json({ ticket: hydrate(row), sent });
    } catch (err) {
        console.error('support customer message error:', err);
        res.status(500).json({ error: 'Could not send the message' });
    }
});

router.patch('/tickets/:id', canEdit, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10) || 0;
        const before = (await db.query('SELECT id, status, progress, action, resolved_on FROM support_tickets WHERE id = $1', [id])).rows[0];
        if (!before) return res.status(404).json({ error: 'That ticket is gone' });

        const patch = {};
        for (const [col, clean] of Object.entries(WRITABLE)) {
            if (req.body[col] !== undefined) patch[col] = clean(req.body[col]);
        }
        // A new action sets the stage (unless the same save also changed the stage by hand).
        if (patch.action && patch.action !== before.action && ACTION_STAGE[patch.action]
            && (patch.progress === undefined || patch.progress === before.progress)
            && (patch.status === undefined || patch.status === before.status)) {
            patch.progress = ACTION_STAGE[patch.action];
            patch.status = patch.progress === 'Completed' ? 'Closed' : 'Open';
        }
        // Marking the work Completed closes the ticket — that is what finishing it means, and
        // the Closed tab is where anyone then looks for it.
        if (patch.progress === 'Completed' && before.progress !== 'Completed' && (patch.status === undefined || patch.status === before.status)) {
            patch.status = 'Closed';
        }
        if (['Closed', 'Cancelled'].includes(patch.status) && !['Closed', 'Cancelled'].includes(before.status) && patch.resolved_on === undefined && !before.resolved_on) {
            patch.resolved_on = today();
        }
        if (patch.status === 'Open' && ['Closed', 'Cancelled'].includes(before.status) && patch.resolved_on === undefined) {
            patch.resolved_on = null;
        }
        if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to change' });

        patch.changed_by = req.user?.username || null;   // for the ticket's history
        const cols = Object.keys(patch);
        await db.query(
            `UPDATE support_tickets SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = CURRENT_TIMESTAMP
              WHERE id = $1`,
            [id, ...cols.map(c => patch[c])]);
        const row = (await db.query(`SELECT ${FIELDS} FROM support_tickets WHERE id = $1`, [id])).rows[0];
        // News the customer should hear (address changed, replacement started, resolved) goes to
        // them on WhatsApp — after the response, so saving never waits on it.
        res.json({ ticket: hydrate(row) });
        require('../services/nl-agent').ticketUpdated(before, row).catch(() => {});
        return;
    } catch (err) {
        console.error('support update error:', err);
        res.status(500).json({ error: 'Could not save that change' });
    }
});

/**
 * POST /api/support/tickets/:id/refund { approve, amount?, note? } — approve (send through Razorpay)
 * or turn down a refund the AI agent proposed. Money moves, so owners and admins only.
 */
router.post('/tickets/:id/refund', canEdit, async (req, res) => {
    try {
        if (!['owner', 'admin'].includes(req.user?.role)) return res.status(403).json({ error: 'Only owners and admins can approve refunds' });
        const out = await require('../services/ticket-actions').decideRefund(parseInt(req.params.id, 10) || 0, {
            approve: req.body?.approve === true, amount: req.body?.amount ?? null, note: req.body?.note || '',
        }, req.user?.username || null);
        const row = (await db.query(`SELECT ${FIELDS} FROM support_tickets WHERE id = $1`, [req.params.id])).rows[0];
        res.json({ ...out, ticket: hydrate(row) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('support refund error:', err);
        res.status(500).json({ error: 'Could not do that refund' });
    }
});

/**
 * POST /api/support/tickets/:id/cancel-order — after a cancellation refund: cancel the order in
 * Shopify (or hold it in the CRM when the app can't) and cancel an AWB not yet picked up.
 */
router.post('/tickets/:id/cancel-order', canEdit, async (req, res) => {
    try {
        if (!['owner', 'admin'].includes(req.user?.role)) return res.status(403).json({ error: 'Only owners and admins can cancel orders' });
        const out = await require('../services/ticket-actions').cancelOrderForTicket(parseInt(req.params.id, 10) || 0, req.user?.username || null);
        const row = (await db.query(`SELECT ${FIELDS} FROM support_tickets WHERE id = $1`, [req.params.id])).rows[0];
        res.json({ ...out, ticket: hydrate(row) });
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error('support cancel-order error:', err);
        res.status(500).json({ error: 'Could not cancel that order' });
    }
});

/* ── The ticket desk: act on the order from the ticket ─────────────────────────────────────── */
const desk = () => require('../services/ticket-desk');
const ownerOnly = (req, res, next) => (['owner', 'admin'].includes(req.user?.role) ? next()
    : res.status(403).json({ error: 'Only owners and admins can do this from a ticket' }));
const deskReply = (res, err, what) => {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error(`support desk ${what} error:`, err);
    res.status(500).json({ error: `Could not ${what}` });
};
const withTicket = async (out) => {
    if (out?.ticket) out.ticket = hydrate((await db.query(`SELECT ${FIELDS} FROM support_tickets WHERE id = $1`, [out.ticket.id])).rows[0]);
    return out;
};
const actor = (req) => req.user?.username || null;
const tid = (req) => parseInt(req.params.id, 10) || 0;

/** GET /tickets/:id/related — the customer's other tickets (same order, phone or email). */
/**
 * POST /api/support/tickets/:id/later — put a ticket away for yourself, or bring it back.
 *
 * Anyone who can see the page may do it: it changes nothing on the ticket, only what this one
 * person's tabs show. `{ later: false }` brings it back.
 */
router.post('/tickets/:id/later', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10) || 0;
        const who = req.user?.username;
        if (!who) return res.status(401).json({ error: 'Sign in again' });
        const t = await db.query('SELECT id FROM support_tickets WHERE id = $1', [id]);
        if (!t.rows[0]) return res.status(404).json({ error: 'That ticket is gone' });
        if (req.body?.later === false) {
            await db.query('DELETE FROM support_ticket_later WHERE ticket_id = $1 AND username = $2', [id, who]);
        } else {
            await db.query(`INSERT INTO support_ticket_later (ticket_id, username) VALUES ($1, $2)
                            ON CONFLICT (ticket_id, username) DO UPDATE SET hidden_at = now()`, [id, who]);
        }
        res.json({ ok: true, later: req.body?.later !== false });
    } catch (err) {
        console.error('support later error:', err);
        res.status(500).json({ error: 'Could not move that ticket' });
    }
});

router.get('/tickets/:id/related', async (req, res) => {
    try { res.json(await desk().related(tid(req))); } catch (err) { deskReply(res, err, 'list the related tickets'); }
});
/** POST /tickets/:id/stage { stage } — Pending, In progress, Closed or Cancelled, from a list. */
router.post('/tickets/:id/stage', canEdit, async (req, res) => {
    try { res.json(await withTicket(await desk().setStage(tid(req), String(req.body?.stage || ''), actor(req)))); } catch (err) { deskReply(res, err, 'change the ticket'); }
});
/** POST /tickets/:id/duplicate { of } — close this ticket as a duplicate of `of`; the customer is told. */
router.post('/tickets/:id/duplicate', canEdit, async (req, res) => {
    try { res.json(await withTicket(await desk().closeDuplicate(tid(req), parseInt(req.body?.of, 10) || 0, actor(req)))); } catch (err) { deskReply(res, err, 'close the duplicate'); }
});

/** GET /team — who a ticket can be moved to. */
router.get('/team', async (req, res) => {
    try { res.json({ team: await desk().team() }); } catch (err) { deskReply(res, err, 'list the team'); }
});
/** POST /tickets/:id/assign { to, note } — move the ticket to someone (they are notified). */
router.post('/tickets/:id/assign', canEdit, async (req, res) => {
    try { res.json(await withTicket(await desk().assign(tid(req), req.body?.to, req.body?.note, actor(req)))); } catch (err) { deskReply(res, err, 'move the ticket'); }
});

/** POST /tickets/:id/courier { awb, issue, details, ref, tell_customer } — raise it with Delhivery. */
router.post('/tickets/:id/courier', canEdit, async (req, res) => {
    try { res.json(await withTicket(await desk().courierRaise(tid(req), req.body || {}, actor(req)))); } catch (err) { deskReply(res, err, 'raise it with Delhivery'); }
});
/** POST /tickets/:id/courier/update { ref, reply, send_to_customer, resolve, reopen } — Delhivery's answer. */
router.post('/tickets/:id/courier/update', canEdit, async (req, res) => {
    try { res.json(await withTicket(await desk().courierUpdate(tid(req), req.body || {}, actor(req)))); } catch (err) { deskReply(res, err, 'save Delhivery\'s reply'); }
});

/** GET /tickets/:id/desk — the order, its money and parcels, and which actions fit now. */
router.get('/tickets/:id/desk', async (req, res) => {
    try { res.json(await desk().state(tid(req))); } catch (err) { deskReply(res, err, 'read the order'); }
});
/** GET /tickets/:id/track?live=1 — the ticket's parcels with their scans. */
router.get('/tickets/:id/track', async (req, res) => {
    try { res.json(await desk().track(tid(req), { live: req.query.live === '1' })); } catch (err) { deskReply(res, err, 'track the parcels'); }
});
/** POST /tickets/:id/desk/refund-upi { amount, mode: 'paid'|'link', upi, utr, phone, email, kind, cancel_order, note } */
router.post('/tickets/:id/desk/refund-upi', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await withTicket(await desk().refundUpi(tid(req), req.body || {}, actor(req)))); } catch (err) { deskReply(res, err, 'refund by UPI'); }
});

/** POST /tickets/:id/desk/refund { amount, kind, cancel_order, note } */
router.post('/tickets/:id/desk/refund', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await withTicket(await desk().refund(tid(req), req.body || {}, actor(req)))); } catch (err) { deskReply(res, err, 'refund'); }
});
/** POST /tickets/:id/desk/return { pickup, return_items, quantity, value, replacement } */
router.post('/tickets/:id/desk/return', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await withTicket(await desk().arrangeReturn(tid(req), req.body || {}, actor(req)))); } catch (err) { deskReply(res, err, 'book the return'); }
});
router.post('/tickets/:id/desk/collectable', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await withTicket(await desk().setCollectable(tid(req), req.body || {}, actor(req)))); } catch (err) { deskReply(res, err, 'change the amount to collect'); }
});
router.post('/tickets/:id/desk/qc-passed', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await withTicket(await desk().qcPassed(tid(req), actor(req)))); } catch (err) { deskReply(res, err, 'send the replacement'); }
});
router.post('/tickets/:id/desk/drop-replacement', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await withTicket(await desk().dropReplacement(tid(req), req.body?.note, actor(req)))); } catch (err) { deskReply(res, err, 'drop the replacement'); }
});
/** POST /tickets/:id/desk/shiprocket-shipped — the reship or replacement went out through Shiprocket: close it and tell the customer. */
router.post('/tickets/:id/desk/shiprocket-shipped', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await withTicket(await desk().shippedViaShiprocket(tid(req), actor(req)))); } catch (err) { deskReply(res, err, 'close the ticket'); }
});

router.post('/tickets/:id/desk/reship', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await withTicket(await desk().reship(tid(req), req.body || {}, actor(req)))); } catch (err) { deskReply(res, err, 'reship'); }
});

/**
 * POST /api/support/tickets/:id/images — attach proof photographs.
 *
 * Uploaded against a saved ticket, because the files are stored in a folder named after it. A
 * ticket being raised holds its pictures in the browser and sends them the moment it has an id.
 */
router.post('/tickets/:id/images', canEdit, uploadImages, async (req, res) => {
    const scrap = () => (req.files || []).forEach(f => fs.unlink(f.path, () => {}));
    try {
        const id = parseInt(req.params.id, 10) || 0;
        const row = (await db.query('SELECT id, images FROM support_tickets WHERE id = $1', [id])).rows[0];
        if (!row) { scrap(); return res.status(404).json({ error: 'That ticket is gone' }); }
        if (!req.files?.length) return res.status(400).json({ error: 'No images were attached' });

        const existing = safeJson(row.images, []);
        const incoming = req.files.map(f => `/uploads/support/${id}/${f.filename}`);
        if (existing.length + incoming.length > MAX_IMAGES) {
            scrap();
            return res.status(400).json({ error: `Up to ${MAX_IMAGES} images per ticket — ${existing.length} already attached` });
        }
        const images = [...existing, ...incoming];
        await db.query('UPDATE support_tickets SET images = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
            [JSON.stringify(images), id]);
        res.json({ images, added: incoming.length });
    } catch (err) {
        console.error('support image upload error:', err);
        scrap();
        res.status(500).json({ error: 'Could not attach those images' });
    }
});

/**
 * Proof for the customer — GET / POST (images + note) / DELETE /api/support/tickets/:id/proof.
 * Uploading sends them to the customer straight away (WhatsApp, or the template and then the photos
 * when they reply; email when the ticket came by email).
 */
router.get('/tickets/:id/proof', async (req, res) => {
    try { res.json({ proofs: await require('../services/support-proof').list(parseInt(req.params.id, 10) || 0) }); }
    catch (err) { console.error('support proof list:', err); res.status(500).json({ error: 'Could not read the proof' }); }
});
router.post('/tickets/:id/proof', canEdit, uploadImages, async (req, res) => {
    const scrap = () => (req.files || []).forEach(f => fs.unlink(f.path, () => {}));
    try {
        const id = parseInt(req.params.id, 10) || 0;
        const row = (await db.query('SELECT id FROM support_tickets WHERE id = $1', [id])).rows[0];
        if (!row) { scrap(); return res.status(404).json({ error: 'That ticket is gone' }); }
        if (!req.files?.length) return res.status(400).json({ error: 'No images were attached' });
        // WhatsApp shows only JPG and PNG as photos.
        if (req.files.some(f => !/^image\/(jpeg|png)$/.test(f.mimetype))) {
            scrap();
            return res.status(400).json({ error: 'Proof must be JPG or PNG (WhatsApp can’t show HEIC or WEBP photos). A screenshot works.' });
        }
        const proof = require('../services/support-proof');
        await proof.add(id, req.files, { note: req.body?.note, by: req.user?.username });
        const sent = await proof.deliver(id);
        res.json({ proofs: await proof.list(id), sent });
    } catch (err) {
        console.error('support proof upload:', err);
        scrap();
        res.status(500).json({ error: 'Could not attach the proof' });
    }
});
router.post('/tickets/:id/proof/resend', canEdit, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10) || 0;
        const proof = require('../services/support-proof');
        const sent = await proof.deliver(id);
        res.json({ proofs: await proof.list(id), sent });
    } catch (err) { res.status(500).json({ error: err.message }); }
});
router.delete('/tickets/:id/proof/:proofId', canEdit, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10) || 0;
        const proof = require('../services/support-proof');
        await proof.remove(id, parseInt(req.params.proofId, 10) || 0);
        res.json({ proofs: await proof.list(id) });
    } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

/**
 * DELETE /api/support/tickets/:id/images — body { url }.
 *
 * The file goes with the record. Only paths this ticket actually holds are touched, so a crafted
 * url cannot reach anything else on disk.
 */
router.delete('/tickets/:id/images', canEdit, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10) || 0;
        const url = trim(req.body?.url);
        if (!url) return res.status(400).json({ error: 'Which image?' });

        const row = (await db.query('SELECT id, images FROM support_tickets WHERE id = $1', [id])).rows[0];
        if (!row) return res.status(404).json({ error: 'That ticket is gone' });
        const existing = safeJson(row.images, []);
        if (!existing.includes(url)) return res.status(404).json({ error: 'That image is not on this ticket' });

        const images = existing.filter(u => u !== url);
        await db.query('UPDATE support_tickets SET images = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
            [JSON.stringify(images), id]);
        fs.unlink(path.join(UPLOAD_ROOT, String(id), path.basename(url)), () => { /* the record is what matters */ });
        res.json({ images });
    } catch (err) {
        console.error('support image delete error:', err);
        res.status(500).json({ error: 'Could not remove that image' });
    }
});

/** Only the owner deletes a ticket — everyone else closes it, which keeps the record. */
router.delete('/tickets/:id', canEdit, async (req, res) => {
    try {
        if (req.user?.role !== 'owner') {
            return res.status(403).json({ error: 'Only the owner can delete a ticket — close it instead' });
        }
        const id = parseInt(req.params.id, 10) || 0;
        const r = await db.query('DELETE FROM support_tickets WHERE id = $1 RETURNING ref_no', [id]);
        if (!r.rows[0]) return res.status(404).json({ error: 'That ticket is already gone' });
        await db.query(`DELETE FROM comments WHERE entity = 'support_ticket' AND entity_id = $1`, [id]);
        fs.rm(path.join(UPLOAD_ROOT, String(id)), { recursive: true, force: true }, () => { /* best effort */ });
        res.json({ deleted: true, ref_no: r.rows[0].ref_no });
    } catch (err) {
        console.error('support delete error:', err);
        res.status(500).json({ error: 'Could not delete that ticket' });
    }
});

module.exports = router;
/* ── The AI agent: preview, approve, and what it has been doing ──────────────────────────── */

const aiDesk = () => require('../services/ai-desk');
router.get('/ai/overview', async (req, res) => {
    try { res.json(await aiDesk().overview()); } catch (err) { deskReply(res, err, 'read the AI agent\'s work'); }
});
router.post('/ai/preview', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await aiDesk().preview(actor(req))); } catch (err) { deskReply(res, err, 'start the preview'); }
});
router.get('/ai/plan', async (req, res) => {
    try { res.json({ plan: await aiDesk().latest() }); } catch (err) { deskReply(res, err, 'read the preview'); }
});
router.post('/ai/plan/:id/apply', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await aiDesk().apply(tid(req), req.body?.keys, actor(req))); } catch (err) { deskReply(res, err, 'apply the preview'); }
});
router.post('/ai/plan/:id/discard', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await aiDesk().discard(tid(req))); } catch (err) { deskReply(res, err, 'discard the preview'); }
});
router.put('/ai/auto', canEdit, ownerOnly, async (req, res) => {
    try { res.json(await aiDesk().setAuto(!!req.body?.auto, actor(req))); } catch (err) { deskReply(res, err, 'change the setting'); }
});

module.exports.VOCAB = { SOURCES, NATURES, REASONS, PAYMENTS, STATUSES, PROGRESS, ACTIONS };
