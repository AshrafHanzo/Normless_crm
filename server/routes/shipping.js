/**
 * /api/shipping — Delhivery shipments, run from the CRM.
 *
 * `can_view_shipping` opens the pages; `can_manage_shipping` creates, re-creates, cancels, books
 * pickups and answers failed deliveries (each of these spends from the Delhivery wallet or changes
 * a live shipment). Settings are for owners, admins and anyone who can manage Shipping.
 */

const express = require('express');
const db = require('../db/connection');
const { hasPermission } = require('../utils/permissions');
const { tableParams, pagination } = require('../utils/table');
const { toCsv } = require('../utils/csv');
const shipping = require('../services/shipping');
const dlv = require('../services/delhivery');

const router = express.Router();
const me = (req) => req.user?.username || null;
const isAdmin = (req) => ['owner', 'admin'].includes(req.user?.role);

const view = async (req, res, next) => ((await hasPermission(req, 'can_view_shipping')) ? next() : res.status(403).json({ error: 'Access denied' }));
const manage = async (req, res, next) => ((await hasPermission(req, 'can_manage_shipping')) ? next() : res.status(403).json({ error: 'You can see shipments but not act on them' }));
const admin = async (req, res, next) => ((isAdmin(req) || await hasPermission(req, 'can_manage_shipping')) ? next() : res.status(403).json({ error: 'You need Shipping manage access to change shipping settings' }));

const fail = (res, err, what) => {
    console.error(`shipping ${what}:`, err.message);
    res.status(err.status && err.status < 600 ? err.status : 500).json({ error: err.message || `Failed to ${what}` });
};
const ids = (v) => (Array.isArray(v) ? v : [v]).map(Number).filter(Number.isFinite);

/**
 * GET /track-status?awbs=a,b&orders=#1,#2 — where these parcels are, from the CRM's last tracking.
 * Open to anyone signed in: the scanner, support tickets and marketing orders show it to people who
 * may not have Shipping access, and it says nothing beyond the status.
 */
router.get('/track-status', async (req, res) => {
    try {
        const list = (v) => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
        res.json(await shipping.statusOf({ awbs: list(req.query.awbs), orders: list(req.query.orders) }));
    } catch (err) { fail(res, err, 'look up shipment status'); }
});

/**
 * POST /bulk-check { codes: [awb or order…], live } — status of many parcels at once, for the
 * packing bench (Scan Order → Status check). Read-only; open to anyone signed in, like /track-status.
 */
router.post('/bulk-check', async (req, res) => {
    try {
        const codes = Array.isArray(req.body?.codes) ? req.body.codes : String(req.body?.codes || '').split(/[\s,;]+/);
        res.json(await shipping.bulkCheck(codes.slice(0, 1000), { live: req.body?.live !== false }));
    } catch (err) { fail(res, err, 'check the parcels'); }
});

/**
 * POST /customer-change { order_number, name, phone, address, city, state, pincode, products_desc }
 * A customer's change of delivery details, from a support ticket. Open to Shipping managers and to
 * support editors; before pickup only (the service refuses after).
 */
router.post('/customer-change', async (req, res) => {
    try {
        const ok = isAdmin(req) || await hasPermission(req, 'can_manage_shipping') || await hasPermission(req, 'can_edit_support');
        if (!ok) return res.status(403).json({ error: 'You can\'t change delivery details' });
        const { order_number: num, ...fields } = req.body || {};
        const out = await shipping.changeForCustomer(num, fields, me(req));
        // A new size: the order's Size Change ticket follows, and the customer is told.
        if (fields.products_desc) out.ticket = await require('../services/ticket-actions').syncSizeTicket(num, fields.products_desc, me(req)).catch(() => null);
        res.json(out);
    } catch (err) { fail(res, err, 'change the delivery details'); }
});

/**
 * POST /hold { order_numbers, reason } and /release { order_numbers } — the team holds orders a
 * customer or the AI agent asked to stop (from a support ticket), and releases them. Shipping
 * managers and support editors.
 */
const holder = async (req, res, next) => ((isAdmin(req) || await hasPermission(req, 'can_manage_shipping') || await hasPermission(req, 'can_edit_support'))
    ? next() : res.status(403).json({ error: 'You can\'t hold orders' }));
const orderList = (v) => (Array.isArray(v) ? v : [v]).map(x => String(x || '').trim()).filter(Boolean).map(x => (x.startsWith('#') ? x : `#${x}`));
router.post('/hold', holder, async (req, res) => {
    try { res.json(await shipping.holdOrders(orderList(req.body?.order_numbers), req.body?.reason, me(req))); }
    catch (err) { fail(res, err, 'hold orders'); }
});
router.post('/release', holder, async (req, res) => {
    try { res.json(await shipping.releaseOrders(orderList(req.body?.order_numbers))); }
    catch (err) { fail(res, err, 'release orders'); }
});

router.use(view);

// The orders that still need an AWB: unfulfilled and not cancelled in Shopify, however old, with
// no live shipment. An order on hold in Shopify is usually a return waiting for the team's decision;
// it is listed apart and can't be shipped until Shopify releases it back to unfulfilled.
const PENDING_BASE = `
    o.cancelled_at IS NULL
    AND UPPER(COALESCE(o.fulfillment_status, 'UNFULFILLED')) NOT IN ('FULFILLED', 'RESTOCKED')
    AND NOT EXISTS (SELECT 1 FROM shiprocket_orders sx WHERE sx.order_number = o.order_number AND sx.state = 'shipped')
    AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_number = o.order_number
                      AND COALESCE(s.direction, 'forward') = 'forward'
                      AND (s.bucket <> 'cancelled' OR s.cancel_handled = 'not_shipping' OR s.cancel_handled IS NULL))`;
const PENDING_WHERE = `${PENDING_BASE} AND COALESCE(o.on_hold, false) = false`;
const ON_HOLD_WHERE = `${PENDING_BASE} AND COALESCE(o.on_hold, false) = true`;

const BUCKETS = ['waiting_pickup', 'in_transit', 'out_for_delivery', 'ndr', 'rto_transit', 'rto_returned', 'delivered', 'cancelled', 'lost'];
const RETURNS = shipping.RETURN_BUCKETS;
// As the portal splits them: an AWB with no pickup scheduled yet is "ready to ship"; once a pickup
// is scheduled (or attempted) it is "ready for pickup".
// Before pickup: Ready to ship (AWB made, label to print and pack), Packed (scanned at the packing
// bench), Ready for pickup (a pickup booked: Delhivery's status moves on from Manifest uploaded).
const AWB_MADE = `s.bucket = 'waiting_pickup' AND (COALESCE(s.status_code, 'X-UCI') = 'X-UCI' OR s.back_to_ready_at IS NOT NULL)`;
const READY_TO_SHIP = `${AWB_MADE} AND s.packed_at IS NULL`;
const PACKED = `${AWB_MADE} AND s.packed_at IS NOT NULL`;
const READY_FOR_PICKUP = `s.bucket = 'waiting_pickup' AND NOT (${AWB_MADE})`;
// Shipments to customers only; return pickups are listed on their own.
const FORWARD = `s.bucket <> ALL('{${RETURNS.join(',')}}')`;

/* ── filters shared by the lists and their CSV downloads ── */

// An order's line items, from the JSON the order sync keeps: [{ title, quantity, variant: "Green / XL" }].
const LINES = `jsonb_array_elements(CASE WHEN o.line_items_json LIKE '[%' THEN o.line_items_json::jsonb ELSE '[]'::jsonb END)`;
// Shopify calls a product without options "Default Title"; that is no variant at all.
const VARIANT = `NULLIF(COALESCE(li->>'variant', li->>'variant_title', ''), 'Default Title')`;
const SIZE_OF = `NULLIF(TRIM(regexp_replace(COALESCE(${VARIANT}, ''), '^.*/', '')), '')`;
const COLOR_OF = `CASE WHEN ${VARIANT} LIKE '%/%' THEN NULLIF(TRIM(split_part(${VARIANT}, '/', 1)), '') END`;
const isDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

/** Product, colour and size: an order line has to match all that are chosen. */
function itemFilter(q, vals, fallbackDesc = null) {
    const conds = [];
    // Products: one or several, separated by "|"; a line matching any of them counts.
    const products = String(q.product || '').split('|').map(x => x.trim()).filter(Boolean);
    if (products.length) { vals.push(products); conds.push(`li->>'title' = ANY($${vals.length})`); }
    if (q.color) { vals.push(String(q.color).toLowerCase()); conds.push(`LOWER(${COLOR_OF}) = $${vals.length}`); }
    // "variant_size", not "size": size is also the old page-size parameter.
    if (q.variant_size) { vals.push(String(q.variant_size).toLowerCase()); conds.push(`LOWER(${SIZE_OF}) = $${vals.length}`); }
    if (!conds.length) return null;
    const inOrder = `EXISTS (SELECT 1 FROM ${LINES} li WHERE ${conds.join(' AND ')})`;
    // A manual shipment has no order behind it; its product text is all there is to match.
    if (fallbackDesc && products.length) { vals.push(products.map(p => `%${p}%`)); return `(${inOrder} OR (o.id IS NULL AND ${fallbackDesc} ILIKE ANY($${vals.length})))`; }
    return inOrder;
}
// Shopify order tags, any of several ("magic|upi"), compared without case.
const TAGS_OF = `regexp_split_to_table(COALESCE(o.tags, ''), '\\s*,\\s*')`;
function tagFilter(q, vals) {
    const tags = String(q.tags || '').split('|').map(x => x.trim().toLowerCase()).filter(Boolean);
    if (!tags.length) return null;
    vals.push(tags);
    return `EXISTS (SELECT 1 FROM ${TAGS_OF} tg WHERE LOWER(tg) = ANY($${vals.length}))`;
}
function dateRange(col, from, to, vals, where) {
    if (isDay(from)) { vals.push(from); where.push(`${col} >= $${vals.length}::date`); }
    if (isDay(to)) { vals.push(to); where.push(`${col} < $${vals.length}::date + 1`); }
}

/** WHERE for the shipments list (s = shipments, o = the order behind it, if any). */
function shipmentFilter(q) {
    const vals = [];
    const where = [];
    const bucket = String(q.bucket || '');
    if (bucket === 'cancelled_open') where.push(`s.bucket = 'cancelled' AND s.cancel_kind = 'auto' AND s.cancel_handled IS NULL`);
    else if (bucket === 'ready_to_ship') where.push(READY_TO_SHIP);
    else if (bucket === 'packed') where.push(PACKED);
    else if (bucket === 'ready_for_pickup') where.push(READY_FOR_PICKUP);
    else if (bucket === 'not_ready') where.push(`s.bucket = 'waiting_pickup' AND s.status_code IN ('FMEOD-152','X-PNP')`);
    else if (bucket === 'returns') where.push(`s.bucket = ANY('{${RETURNS.join(',')}}')`);
    else if (bucket === 'manual') where.push(`s.source = 'manual'`);
    // Re-made parcels (from the CRM or cloned in the portal): the new labels to print and swap.
    else if (bucket === 'recreated') where.push(`s.recreated_from IS NOT NULL AND s.bucket = 'waiting_pickup'`);
    else if (bucket === 'recreated_all') where.push(`s.recreated_from IS NOT NULL`);
    else if (bucket === 'everything') { /* the top search: every shipment, returns too */ }
    else if (BUCKETS.includes(bucket) || RETURNS.includes(bucket)) { vals.push(bucket); where.push(`s.bucket = $${vals.length}`); }
    else where.push(FORWARD);
    if (q.payment === 'COD' || q.payment === 'Prepaid') { vals.push(q.payment); where.push(`s.payment_mode = $${vals.length}`); }
    if (q.priority === '1') where.push(PRIORITY('s.order_number'));
    if (q.via === 'crm' || q.via === 'portal') { vals.push(q.via); where.push(`s.created_via = $${vals.length}`); }
    if (q.source === 'manual' || q.source === 'shopify') { vals.push(q.source); where.push(`COALESCE(s.source, 'shopify') = $${vals.length}`); }
    dateRange(`COALESCE(s.manifested_at, s.created_at)`, q.manifested_from, q.manifested_to, vals, where);
    dateRange('o.created_at', q.ordered_from, q.ordered_to, vals, where);
    const tagged = tagFilter(q, vals);
    if (tagged) where.push(tagged);
    const items = itemFilter(q, vals, 's.products_desc');
    if (items) where.push(items);
    const term = String(q.q || '').trim();
    if (term) {
        const list = term.split(/[\s,]+/).filter(Boolean);
        if (list.length > 1) {
            vals.push(list); vals.push(list.map(x => (x.startsWith('#') ? x : `#${x}`)));
            where.push(`(s.awb = ANY($${vals.length - 1}) OR s.order_number = ANY($${vals.length})
                         OR UPPER('#' || LTRIM(s.delhivery_order, '#')) = ANY(SELECT UPPER(x) FROM unnest($${vals.length}::text[]) x))`);
        } else {
            vals.push(`%${term}%`);
            where.push(`(s.awb ILIKE $${vals.length} OR s.order_number ILIKE $${vals.length} OR s.delhivery_order ILIKE $${vals.length}
                         OR s.consignee_name ILIKE $${vals.length} OR s.consignee_city ILIKE $${vals.length} OR s.consignee_phone ILIKE $${vals.length})`);
        }
    }
    return { vals, where: where.length ? `WHERE ${where.join(' AND ')}` : '' };
}

/** WHERE for the orders waiting for an AWB (o = orders, c = customer, p = packing record). */
function pendingFilter(q) {
    const vals = [];
    let where = q.hold === 'only' ? ON_HOLD_WHERE : PENDING_WHERE;
    const term = String(q.q || '').trim();
    if (term) {
        const list = term.split(/[\s,]+/).filter(Boolean).map(x => (x.startsWith('#') ? x : `#${x}`));
        if (list.length > 1) { vals.push(list); where += ` AND o.order_number = ANY($${vals.length})`; }
        else { vals.push(`%${term}%`); where += ` AND (o.order_number ILIKE $${vals.length} OR c.first_name ILIKE $${vals.length} OR c.last_name ILIKE $${vals.length} OR c.phone ILIKE $${vals.length} OR p.customer_name ILIKE $${vals.length})`; }
    }
    if (q.packed === 'yes') where += ' AND p.id IS NOT NULL';
    if (q.packed === 'no') where += ' AND p.id IS NULL';
    if (q.priority === '1') where += ` AND ${PRIORITY('o.order_number')}`;
    const extra = [];
    dateRange('o.created_at', q.ordered_from, q.ordered_to, vals, extra);
    const items = itemFilter(q, vals);
    if (items) extra.push(items);
    const tagged = tagFilter(q, vals);
    if (tagged) extra.push(tagged);
    if (extra.length) where += ` AND ${extra.join(' AND ')}`;
    return { vals, where };
}
// Priority: the order has a support ticket marked Top priority that is open (or closed in the last
// three days, so a ticket closed when its parcel was made still marks the parcel), raised in the last 60 days.
const PRIORITY = (col) => `EXISTS (SELECT 1 FROM support_tickets pt WHERE pt.order_number = ${col} AND (pt.priority = 'Top' OR pt.reason = 'Priority order')
    AND pt.raised_on > CURRENT_DATE - 60 AND (pt.status NOT IN ('Closed', 'Cancelled') OR pt.resolved_on >= CURRENT_DATE - 3))`;
const PENDING_FROM = (where) => `FROM orders o
    LEFT JOIN customers c ON c.shopify_id = o.customer_shopify_id
    LEFT JOIN packed_orders p ON p.order_number = o.order_number
    LEFT JOIN shipping_overrides ov ON ov.order_number = o.order_number
    WHERE ${where}`;
const SHIPMENTS_FROM = (where) => `FROM shipments s LEFT JOIN orders o ON o.order_number = s.order_number ${where}`;

const parseLines = (j) => { try { const a = JSON.parse(j || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const variantOf = (li) => { const v = li.variant || li.variant_title || ''; return v === 'Default Title' ? '' : v; };
const lineText = (li) => `${li.title || li.name || ''}${variantOf(li) ? ` / ${variantOf(li)}` : ''}${(li.quantity || 1) > 1 ? ` ×${li.quantity}` : ''}`;
const itemsOf = (json, fallback) => { const l = parseLines(json); return l.length ? l.map(lineText).filter(Boolean) : (fallback ? [fallback] : []); };

const csvOut = (res, name, rows, columns) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(toCsv(rows, columns));
};
const stamp = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 16).replace('T', '-').replace(':', '');
const ist = (v) => (v ? new Date(new Date(v).getTime() + 5.5 * 3600000).toISOString().slice(0, 16).replace('T', ' ') : '');

async function counts() {
    const r = (await db.query(`SELECT bucket, COUNT(*)::int AS n FROM shipments GROUP BY bucket`)).rows;
    const out = Object.fromEntries([...BUCKETS, ...RETURNS].map(b => [b, 0]));
    for (const x of r) out[x.bucket] = x.n;
    out.all = r.filter(x => !RETURNS.includes(x.bucket)).reduce((n, x) => n + x.n, 0);
    out.returns = RETURNS.reduce((n, b) => n + out[b], 0);
    out.returns_open = out.return_pickup + out.return_transit;
    out.pending_awb = (await db.query(`SELECT COUNT(*)::int AS n FROM orders o WHERE ${PENDING_WHERE}`)).rows[0].n;
    out.on_hold = (await db.query(`SELECT COUNT(*)::int AS n FROM orders o WHERE ${ON_HOLD_WHERE}`)).rows[0].n;
    out.cancelled_open = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments WHERE bucket = 'cancelled' AND cancel_kind = 'auto' AND cancel_handled IS NULL`)).rows[0].n;
    out.ndr_open = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments WHERE bucket = 'ndr' AND (ndr_action_at IS NULL OR ndr_action_at < status_at)`)).rows[0].n;
    out.not_ready = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments WHERE bucket = 'waiting_pickup' AND status_code IN ('FMEOD-152','X-PNP')`)).rows[0].n;
    out.ready_to_ship = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments s WHERE ${READY_TO_SHIP}`)).rows[0].n;
    out.packed = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments s WHERE ${PACKED}`)).rows[0].n;
    out.ready_for_pickup = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments s WHERE ${READY_FOR_PICKUP}`)).rows[0].n;
    out.manual = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments WHERE source = 'manual'`)).rows[0].n;
    out.recreated = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments WHERE recreated_from IS NOT NULL AND bucket = 'waiting_pickup'`)).rows[0].n;
    out.unserviceable = await shipping.unserviceableCount();
    return out;
}

/** GET /status — is Delhivery connected, and when did tracking last run. */
router.get('/status', async (req, res) => {
    try {
        const last = (await db.query(`SELECT started_at, status, summary FROM shipping_jobs WHERE kind = 'sync' ORDER BY id DESC LIMIT 1`)).rows[0] || null;
        res.json({ configured: dlv.configured(), last_sync: last, can_manage: await hasPermission(req, 'can_manage_shipping'), is_admin: isAdmin(req) });
    } catch (err) { fail(res, err, 'load status'); }
});

/** GET /alert-count — the sidebar badge: auto-cancels nobody has dealt with. */
router.get('/alert-count', async (req, res) => {
    try {
        const r = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments WHERE bucket = 'cancelled' AND cancel_kind = 'auto' AND cancel_handled IS NULL`)).rows[0];
        res.json({ count: r.n });
    } catch (err) { fail(res, err, 'count alerts'); }
});

router.get('/counts', async (req, res) => {
    try { res.json(await counts()); } catch (err) { fail(res, err, 'count shipments'); }
});

/** GET /overview — the dashboard: counts, the oldest waiting parcel, and delivery performance. */
router.get('/overview', async (req, res) => {
    try {
        const days = [7, 14, 30].includes(parseInt(req.query.days, 10)) ? parseInt(req.query.days, 10) : 7;
        const c = await counts();
        const oldest = (await db.query(`SELECT MIN(COALESCE(manifested_at, created_at)) AS at FROM shipments WHERE bucket = 'waiting_pickup'`)).rows[0].at;
        // Performance over parcels picked up in the window, leaving out the last three days (too
        // early to have been delivered).
        const p = (await db.query(`
            SELECT COUNT(*)::int AS picked,
                   COUNT(*) FILTER (WHERE bucket = 'delivered')::int AS delivered,
                   COUNT(*) FILTER (WHERE bucket IN ('rto_transit','rto_returned'))::int AS rto,
                   COUNT(*) FILTER (WHERE bucket = 'delivered' AND COALESCE(ndr_attempts, 0) <= 1)::int AS first_attempt,
                   COUNT(*) FILTER (WHERE first_attempt_at IS NOT NULL AND expected_delivery IS NOT NULL)::int AS attempted,
                   COUNT(*) FILTER (WHERE first_attempt_at IS NOT NULL AND first_attempt_at <= expected_delivery)::int AS on_time,
                   AVG(EXTRACT(EPOCH FROM (first_attempt_at - picked_up_at)) / 86400) FILTER (WHERE first_attempt_at IS NOT NULL) AS avg_days
              FROM shipments s
             WHERE ${FORWARD} AND picked_up_at > NOW() - ($1 || ' days')::interval - INTERVAL '3 days'
               AND picked_up_at < NOW() - INTERVAL '3 days'`, [String(days)])).rows[0];
        const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
        const spend = (await db.query(`
            SELECT COALESCE(SUM(charge_estimate) FILTER (WHERE COALESCE(manifested_at, created_at) > NOW() - INTERVAL '7 days'), 0) AS week,
                   COALESCE(SUM(charge_estimate) FILTER (WHERE COALESCE(manifested_at, created_at) > NOW() - INTERVAL '30 days'), 0) AS month,
                   COUNT(*) FILTER (WHERE COALESCE(manifested_at, created_at) > NOW() - INTERVAL '30 days' AND charge_estimate IS NULL)::int AS unpriced
              FROM shipments WHERE COALESCE(direction, 'forward') = 'forward' AND bucket <> 'cancelled'`)).rows[0];
        res.json({
            counts: c,
            spend: { week: Number(spend.week), month: Number(spend.month), unpriced: spend.unpriced },
            oldest_waiting: oldest,
            performance: {
                days,
                picked: p.picked,
                on_time_first_attempt: pct(p.on_time, p.attempted),
                avg_days_to_attempt: p.avg_days != null ? Math.round(Number(p.avg_days) * 10) / 10 : null,
                delivered_first_attempt: pct(p.first_attempt, p.delivered),
                rto_rate: pct(p.rto, p.picked),
            },
        });
    } catch (err) { fail(res, err, 'load the overview'); }
});

/** GET /filters — what the product, colour and size filters can offer (orders of the last 6 months). */
/**
 * GET /filters?list=pending|shipments&… — the products, colours, sizes and order tags found in the
 * list being looked at (its tab, search, dates and payment), not the whole catalogue. The list's
 * own product, colour, size and tag choices are left out, so ticking one doesn't hide the others.
 */
router.get('/filters', async (req, res) => {
    try {
        const q = { ...req.query };
        for (const k of ['product', 'color', 'variant_size', 'tags']) delete q[k];
        let from, vals;
        if (q.list === 'shiprocket') {
            const f = await shiprocketFilter(q);
            from = SR_FROM(f.where); vals = f.vals;
        } else if (q.list === 'pending' || q.list === 'on_hold') {
            const f = pendingFilter({ ...q, hold: q.list === 'on_hold' ? 'only' : '' });
            from = PENDING_FROM(f.where); vals = f.vals;
        } else if (q.list === 'shipments') {
            const f = shipmentFilter(q);
            from = SHIPMENTS_FROM(f.where); vals = f.vals;
        } else {
            from = `FROM orders o WHERE o.created_at > NOW() - INTERVAL '180 days'`; vals = [];
        }
        const base = `SELECT DISTINCT o.id, o.line_items_json, o.tags ${from}`;
        const r = (await db.query(
            `SELECT DISTINCT li->>'title' AS product, ${COLOR_OF} AS color, ${SIZE_OF} AS size
               FROM (${base}) o, ${LINES} li`, vals)).rows;
        const tags = (await db.query(
            `SELECT tg AS tag, COUNT(*)::int AS n FROM (${base}) o, ${TAGS_OF} tg WHERE tg <> '' GROUP BY tg ORDER BY n DESC, tg`, vals)).rows;
        const uniq = (k) => [...new Set(r.map(x => x[k]).filter(Boolean))];
        const SIZE_ORDER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', '2XL', 'XXL', '3XL', 'XXXL', '4XL', '5XL'];
        const sizes = uniq('size').sort((a, b) => {
            const ia = SIZE_ORDER.indexOf(a.toUpperCase()), ib = SIZE_ORDER.indexOf(b.toUpperCase());
            return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
        });
        res.json({
            products: uniq('product').sort((a, b) => a.localeCompare(b)), colors: uniq('color').sort((a, b) => a.localeCompare(b)), sizes,
            tags: tags.map(t => ({ tag: t.tag, count: t.n })),
        });
    } catch (err) { fail(res, err, 'load the filters'); }
});

const PENDING_SORT = { sortable: { ordered: 'o.created_at', order: 'o.order_number' }, defaultSort: 'ordered', tiebreak: 'o.id' };

/** GET /pending — orders that still need an AWB (or, with hold=only, the ones on hold). */
router.get('/pending', async (req, res) => {
    try {
        const t = tableParams(req.query, PENDING_SORT);
        const { vals, where } = pendingFilter(req.query);
        const total = (await db.query(`SELECT COUNT(*)::int AS n ${PENDING_FROM(where)}`, vals)).rows[0].n;
        vals.push(t.limit, t.offset);
        const rows = (await db.query(
            `SELECT o.order_number, o.shopify_id, o.total_price, o.financial_status, o.created_at, o.line_items_json, COALESCE(o.on_hold, false) AS on_hold, o.tags,
                    o.held_at, o.held_by, o.hold_reason, COALESCE(o.shopify_hold, false) AS shopify_hold,
                    COALESCE(NULLIF(p.customer_name, ''), TRIM(CONCAT(c.first_name, ' ', c.last_name))) AS customer_name,
                    COALESCE(ov.city, o.ship_city, p.ship_city) AS ship_city, COALESCE(ov.pincode, o.ship_pincode, p.ship_pincode) AS ship_pincode, p.packed_at, p.packed_by,
                    (SELECT u.error FROM shipping_unserviceable u WHERE u.order_number = o.order_number AND u.resolved_at IS NULL) AS unserviceable,
                    ${PRIORITY('o.order_number')} AS priority,
                    ov.products_desc AS edited_products,
                    CASE WHEN COALESCE(ov.name, ov.phone, ov.address, ov.city, ov.state, ov.pincode, ov.products_desc) IS NOT NULL THEN ov.updated_at END AS edited_at,
                    CASE WHEN COALESCE(ov.name, ov.phone, ov.address, ov.city, ov.state, ov.pincode, ov.products_desc) IS NOT NULL THEN ov.updated_by END AS edited_by,
                    (SELECT s.awb FROM shipments s WHERE s.order_number = o.order_number AND s.bucket = 'cancelled' AND s.cancel_kind = 'auto' ORDER BY s.id DESC LIMIT 1) AS cancelled_awb
             ${PENDING_FROM(where)} ${t.orderBy} LIMIT $${vals.length - 1} OFFSET $${vals.length}`, vals)).rows;
        res.json({
            total, pagination: pagination(total, t),
            orders: (await (async () => {
                // Surface or Express for each order: set on it, else the Express rules.
                const modes = await shipping.modesForOrders(rows).catch(() => new Map());
                return rows.map(r => ({ ...r, mode: modes.get(r.order_number) || null }));
            })()).map(r => {
                const items = parseLines(r.line_items_json);
                return {
                    mode: r.mode?.mode || null, mode_why: r.mode?.why || null, mode_source: r.mode?.source || null,
                    order_number: r.order_number, created_at: r.created_at, total_price: r.total_price,
                    financial_status: r.financial_status, on_hold: r.on_hold,
                    held_at: r.held_at, held_by: r.held_by, hold_reason: r.hold_reason, shopify_hold: r.shopify_hold,
                    cod: String(r.financial_status || '').toLowerCase() === 'pending',
                    customer_name: r.customer_name || '', city: r.ship_city || '', pincode: r.ship_pincode || '',
                    packed_at: r.packed_at, packed_by: r.packed_by, cancelled_awb: r.cancelled_awb, unserviceable: r.unserviceable || null, priority: !!r.priority,
                    edited_at: r.edited_at, edited_by: r.edited_by,
                    // Products changed in the shipment details (a new size) are what ships, so they show instead.
                    items: r.edited_products ? r.edited_products.split(/,\s*(?=[^,]+ x\d+\s*(?:,|$))/).map(x => x.trim().replace(/\s+-\s+/, ' / ').replace(/\s+x1$/, '').replace(/\s+x(\d+)$/, ' ×$1')) : items.map(lineText).filter(Boolean),
                    products_edited: !!r.edited_products,
                    qty: items.reduce((n, li) => n + (Number(li.quantity) || 1), 0),
                };
            }),
        });
    } catch (err) { fail(res, err, 'list orders waiting for an AWB'); }
});

/** GET /pending.csv — the same list, every row, as a spreadsheet. */
router.get('/pending.csv', async (req, res) => {
    try {
        const { vals, where } = pendingFilter(req.query);
        const rows = (await db.query(
            `SELECT o.order_number, o.created_at, o.total_price, o.financial_status, o.line_items_json, COALESCE(o.on_hold, false) AS on_hold, o.held_by, o.hold_reason,
                    COALESCE(NULLIF(p.customer_name, ''), TRIM(CONCAT(c.first_name, ' ', c.last_name))) AS customer_name, c.phone,
                    p.ship_city, p.ship_pincode, p.packed_at
             ${PENDING_FROM(where)} ORDER BY o.created_at DESC LIMIT 20000`, vals)).rows;
        csvOut(res, `${req.query.hold === 'only' ? 'on-hold' : 'pending-awb'}-${stamp()}.csv`, rows.map(r => ({
            order: r.order_number, date: ist(r.created_at), customer: r.customer_name, phone: r.phone || '',
            city: r.ship_city || '', pincode: r.ship_pincode || '', total: r.total_price,
            payment: String(r.financial_status || '').toLowerCase() === 'pending' ? 'COD' : 'Prepaid',
            items: itemsOf(r.line_items_json).join('; '), packed: r.packed_at ? ist(r.packed_at) : '', hold: !r.on_hold ? '' : r.held_by || r.hold_reason ? `On hold: ${r.hold_reason || ''}${r.held_by ? ` (${r.held_by})` : ''}` : 'On hold in Shopify',
        })), [{ key: 'order', label: 'Order' }, { key: 'date', label: 'Ordered' }, { key: 'customer', label: 'Customer' },
            { key: 'phone', label: 'Phone' }, { key: 'city', label: 'City' }, { key: 'pincode', label: 'Pincode' },
            { key: 'total', label: 'Total' }, { key: 'payment', label: 'Payment' }, { key: 'items', label: 'Items' },
            { key: 'packed', label: 'Packed' }, { key: 'hold', label: 'On hold' }]);
    } catch (err) { fail(res, err, 'export orders'); }
});

const SHIP_SORT = {
    sortable: {
        updated: 'COALESCE(s.status_at, s.created_at)', manifested: 'COALESCE(s.manifested_at, s.created_at)',
        ordered: 'o.created_at', order: 's.order_number', status: 's.status',
    },
    defaultSort: 'updated', tiebreak: 's.id',
};
// Oldest first where somebody has to act (waiting, failed, cancelled); newest first elsewhere.
const ACT_ON = ['waiting_pickup', 'ready_to_ship', 'packed', 'ready_for_pickup', 'ndr', 'cancelled', 'cancelled_open', 'not_ready', 'return_pickup'];

/** GET /shipments?bucket=&q=&payment=&manifested_from=&ordered_from=&product=&color=&size=&sort=&page=&limit= */
router.get('/shipments', async (req, res) => {
    try {
        const q = { ...req.query };
        if (!q.dir && !q.sort) q.dir = ACT_ON.includes(String(q.bucket || '')) ? 'asc' : 'desc';
        // The old page-size parameter.
        if (!q.limit && /^\d+$/.test(String(q.size || ''))) q.limit = q.size;
        const t = tableParams(q, { ...SHIP_SORT, maxLimit: 300 });
        const { vals, where } = shipmentFilter(q);
        const total = (await db.query(`SELECT COUNT(*)::int AS n ${SHIPMENTS_FROM(where)}`, vals)).rows[0].n;
        vals.push(t.limit, t.offset);
        const rows = (await db.query(
            `SELECT s.id, s.awb, s.order_number, s.delhivery_order, s.created_via, s.source, s.source_ref, s.direction, s.bucket, s.status_type, s.status,
                    s.status_code, s.instructions, s.status_location, s.status_at, s.payment_mode, s.cod_amount, s.total_amount, s.box, s.weight_g,
                    s.shipping_mode, s.consignee_name, s.consignee_city, s.consignee_pincode, s.destination, s.manifested_at, s.picked_up_at,
                    s.expected_delivery, s.delivered_at, s.ndr_attempts, s.ndr_reason, s.ndr_action, s.ndr_action_at,
                    s.cancelled_at, s.cancel_kind, s.cancel_handled, s.recreated_from, s.recreated_as, s.shopify_fulfilled, s.shopify_error,
                    s.label_url, s.created_by, s.created_at, s.products_desc, o.created_at AS ordered_at, o.line_items_json, o.tags, s.packed_at, s.packed_by, s.back_to_ready_at,
                    ${PRIORITY('s.order_number')} AS priority,
                    s.charge_estimate, s.charge_zone, s.charge_cod, s.pieces, s.charged_weight_g,
                    s.consignee_state, s.consignee_address, s.consignee_phone,
                    (o.id IS NULL OR o.created_at < NOW() - INTERVAL '58 days') AS outside_shopify,
                    (SELECT row_to_json(ov) FROM shipping_overrides ov WHERE ov.order_number = s.order_number) AS details,
                    (SELECT json_build_object('kind', u.kind, 'error', u.error, 'pincode', u.pincode) FROM shipping_unserviceable u
                      WHERE u.order_number = s.order_number AND u.resolved_at IS NULL) AS refused
             ${SHIPMENTS_FROM(where)} ${t.orderBy} LIMIT $${vals.length - 1} OFFSET $${vals.length}`, vals)).rows;
        res.json({
            total, pagination: pagination(total, t),
            shipments: rows.map(({ line_items_json: j, ...r }) => ({ ...r, items: itemsOf(j, r.products_desc) })),
        });
    } catch (err) { fail(res, err, 'list shipments'); }
});

/**
 * GET /pick-list.csv and /pick-list.pdf — the pick list for the shipments list as it is filtered
 * (Ready to ship, Packed, Ready for pickup…): what is on those parcels, grouped by type, design,
 * colour and size, like the orders pick list, with the parcels each line is for.
 */
const PICK_LISTS = { ready_to_ship: 'Ready to ship', packed: 'Packed', ready_for_pickup: 'Ready for pickup', waiting_pickup: 'Awaiting pickup' };
async function shipmentPickList(q) {
    const { vals, where } = shipmentFilter(q);
    const rows = (await db.query(
        `SELECT s.awb, s.order_number, s.products_desc, o.line_items_json,
                (SELECT ov.products_desc FROM shipping_overrides ov WHERE ov.order_number = s.order_number) AS edited
           ${SHIPMENTS_FROM(where)} ORDER BY COALESCE(s.manifested_at, s.created_at) LIMIT 5000`, vals)).rows;
    const what = PICK_LISTS[q.bucket] || 'Shipments';
    const filtered = ['q', 'payment', 'manifested_from', 'manifested_to', 'ordered_from', 'ordered_to', 'product', 'color', 'variant_size', 'tags'].some(k => String(q[k] || '').trim());
    const span = [q.manifested_from || q.manifested_to ? `AWB ${q.manifested_from || '…'} to ${q.manifested_to || '…'}` : '', q.payment || ''].filter(Boolean).join(' · ');
    return require('../services/pick-list').buildForShipments(rows, {
        label: `${what}${span ? ` · ${span}` : ''} · ${rows.length} parcel${rows.length === 1 ? '' : 's'}`,
        note: `Parcels in Shipping > ${what}${filtered ? ', as filtered' : ''}. Items as on each parcel (edited sizes and quantities included).`,
    });
}
router.get('/pick-list.csv', async (req, res) => {
    try {
        const { rows } = await shipmentPickList(req.query);
        csvOut(res, `pick-list-${req.query.bucket || 'shipments'}-${stamp()}.csv`, rows.map(r => ({
            type: r.type, edition: r.edition, color: r.color, size: r.size, qty: r.qty, rto: r.rto, print: r.qty - r.rto, orders: r.orders.join(' '),
        })), [{ key: 'type', label: 'Product type' }, { key: 'edition', label: 'Edition' }, { key: 'color', label: 'Colour' }, { key: 'size', label: 'Size' }, { key: 'qty', label: 'Qty' }, { key: 'rto', label: 'From RTO shelf' }, { key: 'print', label: 'To print' }, { key: 'orders', label: 'Orders' }]);
    } catch (err) { fail(res, err, 'make the pick list'); }
});
router.get('/pick-list.pdf', async (req, res) => {
    try {
        const { rows, summary, period } = await shipmentPickList(req.query);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="pick-list-${String(req.query.bucket || 'shipments').replace(/[^a-z_]/gi, '')}-${stamp()}.pdf"`);
        require('../services/pick-list-pdf')({ rows, summary, period }).pipe(res);
    } catch (err) { if (!res.headersSent) fail(res, err, 'make the pick list'); }
});

/**
 * GET /label-check — every parcel waiting for Delhivery (Ready to ship, Packed, Ready for pickup),
 * for checking the labels in hand against: the scanner page marks the ones scanned and lists the
 * rest as missing labels to print. Light rows; everything waiting, not a page.
 */
router.get('/label-check', async (req, res) => {
    try {
        const rows = (await db.query(
            `SELECT s.id, s.awb, s.order_number, s.delhivery_order, s.consignee_name, s.consignee_city, s.products_desc, s.pieces,
                    s.payment_mode, s.status_code, s.packed_at, s.back_to_ready_at, COALESCE(s.manifested_at, s.created_at) AS made_at,
                    CASE WHEN ${PACKED} THEN 'packed' WHEN ${READY_TO_SHIP} THEN 'ready_to_ship' ELSE 'ready_for_pickup' END AS stage,
                    ${PRIORITY('s.order_number')} AS priority,
                    -- In the packed log for THIS label: by its AWB, or a row with no AWB under its own id.
                    -- A row for an older, dead label of the same order doesn't count (a re-made parcel).
                    (SELECT p.packed_at FROM packed_orders p
                      WHERE p.awb = s.awb OR (p.awb IS NULL AND p.order_number IN (s.order_number, s.delhivery_order, '#' || s.delhivery_order))
                      ORDER BY p.packed_at DESC LIMIT 1) AS logged_at
               FROM shipments s
              WHERE s.bucket = 'waiting_pickup' AND COALESCE(s.direction, 'forward') = 'forward'
              ORDER BY COALESCE(s.manifested_at, s.created_at)`)).rows;
        for (const r of rows) r.logged = !!r.logged_at;
        // Parcels Shiprocket has shipped and not yet picked up: their labels are in hand too. They are
        // packed here the same way (scanned by AWB, or by "SR" + the order number).
        const prefix = String((await shipping.getSettings()).shiprocket_order_prefix ?? 'SR');
        const sr = (await db.query(
            `SELECT x.order_number, x.awb, x.status, x.courier, x.seen_at, COALESCE(o.ship_name, '') AS name, COALESCE(o.ship_city, '') AS city, o.line_items_json,
                    (SELECT p.packed_at FROM packed_orders p WHERE p.order_number = x.order_number
                        AND (p.awb IS NULL OR x.awb IS NULL OR p.awb = x.awb) LIMIT 1) AS packed_at
               FROM shiprocket_orders x LEFT JOIN orders o ON o.order_number = x.order_number
              WHERE x.state = 'shipped' AND COALESCE(x.status, '') !~* 'picked|transit|deliver|rto|out for|undeliver|lost|cancel'
                AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_number = x.order_number AND COALESCE(s.direction, 'forward') = 'forward' AND s.bucket NOT IN ('cancelled'))
              ORDER BY x.seen_at`)).rows;
        for (const x of sr) {
            let items = [];
            try { items = typeof x.line_items_json === 'string' ? JSON.parse(x.line_items_json || '[]') : (x.line_items_json || []); } catch { items = []; }
            rows.push({
                id: `sr:${x.order_number}`, awb: x.awb || `${prefix}${String(x.order_number).replace(/\D/g, '')}`, order_number: x.order_number,
                delhivery_order: `${prefix}${String(x.order_number).replace(/\D/g, '')}`, consignee_name: x.name, consignee_city: x.city,
                products_desc: items.map(li => `${li.title}${li.variant ? ` - ${li.variant}` : ''} x${li.quantity}`).join(', '),
                pieces: items.reduce((n, li) => n + (Number(li.quantity) || 0), 0), payment_mode: null, made_at: x.seen_at,
                stage: x.packed_at ? 'packed' : 'shiprocket', logged: !!x.packed_at, logged_at: x.packed_at, priority: false, shiprocket: x.courier || true,
            });
        }
        res.json({ parcels: rows });
    } catch (err) { fail(res, err, 'list the parcels waiting for pickup'); }
});

/** GET /shipments.csv — the list as it is filtered, every row. */
router.get('/shipments.csv', async (req, res) => {
    try {
        const { vals, where } = shipmentFilter(req.query);
        const rows = (await db.query(
            `SELECT s.*, o.created_at AS ordered_at, o.line_items_json ${SHIPMENTS_FROM(where)}
              ORDER BY COALESCE(s.manifested_at, s.created_at) DESC LIMIT 20000`, vals)).rows;
        csvOut(res, `shipments-${req.query.bucket || 'all'}-${stamp()}.csv`, rows.map(r => ({
            order: r.order_number || '', ref: r.delhivery_order || '', awb: r.awb, status: r.status || '', bucket: r.bucket,
            detail: r.instructions || '', payment: r.payment_mode || '', cod: r.payment_mode === 'COD' ? r.cod_amount : '',
            customer: r.consignee_name || '', phone: r.consignee_phone || '', city: r.consignee_city || r.destination || '',
            pincode: r.consignee_pincode || '', items: itemsOf(r.line_items_json, r.products_desc).join('; '),
            box: r.box || '', weight: r.weight_g || '', ordered: ist(r.ordered_at), manifested: ist(r.manifested_at || r.created_at),
            picked: ist(r.picked_up_at), delivered: ist(r.delivered_at), source: r.source === 'manual' ? `Manual${r.source_ref ? ` (${r.source_ref})` : ''}` : (r.created_via === 'crm' ? 'CRM' : 'Delhivery portal'),
            replaces: r.recreated_from || '', replaced_by: r.recreated_as || '',
            charge: r.charge_estimate ?? '', per_item: r.charge_estimate != null ? Math.round((Number(r.charge_estimate) / (r.pieces || 1)) * 100) / 100 : '',
            zone: r.charge_zone || '', charged_weight: r.charged_weight_g || '',
        })), [{ key: 'order', label: 'Order' }, { key: 'ref', label: 'Delhivery order id' }, { key: 'awb', label: 'AWB' },
            { key: 'status', label: 'Status' }, { key: 'bucket', label: 'CRM status' }, { key: 'detail', label: 'Delhivery says' },
            { key: 'payment', label: 'Payment' }, { key: 'cod', label: 'COD amount' }, { key: 'customer', label: 'Customer' },
            { key: 'phone', label: 'Phone' }, { key: 'city', label: 'City' }, { key: 'pincode', label: 'Pincode' },
            { key: 'items', label: 'Items' }, { key: 'box', label: 'Packaging' }, { key: 'weight', label: 'Weight g' },
            { key: 'ordered', label: 'Ordered' }, { key: 'manifested', label: 'Manifested' }, { key: 'picked', label: 'Picked up' },
            { key: 'delivered', label: 'Delivered' }, { key: 'source', label: 'Made in' },
            { key: 'replaces', label: 'Replaces AWB' }, { key: 'replaced_by', label: 'Replaced by AWB' },
            { key: 'charge', label: 'Freight estimate (₹)' }, { key: 'per_item', label: 'Per item (₹)' }, { key: 'zone', label: 'Zone' },
            { key: 'charged_weight', label: 'Weight Delhivery charged (g)' }]);
    } catch (err) { fail(res, err, 'export shipments'); }
});

router.get('/shipments/:id', async (req, res) => {
    try {
        const row = (await db.query('SELECT * FROM shipments WHERE id = $1', [req.params.id])).rows[0];
        if (!row) return res.status(404).json({ error: 'Shipment not found' });
        const ticket = (await db.query(
            `SELECT id, ref_no, status FROM support_tickets WHERE order_number = $1 ORDER BY id DESC LIMIT 1`, [row.order_number])).rows[0] || null;
        const priority = row.order_number ? (await db.query(
            `SELECT pt.id, pt.ref_no, pt.reason FROM support_tickets pt WHERE ${PRIORITY('$1')} AND pt.order_number = $1 AND (pt.priority = 'Top' OR pt.reason = 'Priority order')
              ORDER BY pt.id DESC LIMIT 1`, [row.order_number])).rows[0] || null : null;
        res.json({ shipment: { ...row, priority: !!priority }, ticket, priority, tracking_url: shipping.trackingUrl(row.awb) });
    } catch (err) { fail(res, err, 'load the shipment'); }
});

/** POST /orders/mode { order_numbers, mode: 'Express' | 'Surface' | 'auto' } — set the mode on orders before their AWB. */
router.post('/orders/mode', manage, async (req, res) => {
    try {
        const list = Array.isArray(req.body?.order_numbers) ? req.body.order_numbers : [];
        res.json(await shipping.setModes(list, String(req.body?.mode || 'auto'), me(req)));
    } catch (err) { fail(res, err, 'set the shipping mode'); }
});

/** POST /quote { order_number, box?, weight_g?, payment_mode?, shipping_mode? } — the drawer's preview. */
router.post('/quote', async (req, res) => {
    try { res.json(await shipping.quote(String(req.body?.order_number || '').trim(), req.body || {})); }
    catch (err) { fail(res, err, 'check the order'); }
});

/* ── actions ── */

/** What these AWBs will cost, to compare with the Delhivery wallet before making them. Reads only. */
router.post('/estimate', manage, async (req, res) => {
    try { res.json(await shipping.estimate(req.body || {})); }
    catch (err) { fail(res, err, 'estimate the charges'); }
});

router.post('/create', manage, async (req, res) => {
    try {
        const items = (Array.isArray(req.body?.items) ? req.body.items : []).filter(x => x?.order_number).slice(0, 200);
        if (!items.length) return res.status(400).json({ error: 'Choose at least one order' });
        res.json(await shipping.createMany(items, { actor: me(req) }));
    } catch (err) { fail(res, err, 'create shipments'); }
});

/** GET/PUT /orders/:num/details — delivery details for an order with no AWB yet. */
router.get('/orders/:num/details', async (req, res) => {
    try { res.json({ override: await shipping.overrideFor(req.params.num) }); }
    catch (err) { fail(res, err, 'load the details'); }
});
router.put('/orders/:num/details', manage, async (req, res) => {
    try {
        const override = await shipping.saveOverride(req.params.num, req.body || {}, me(req));
        const ticket = override?.products_desc ? await require('../services/ticket-actions').syncSizeTicket(req.params.num, override.products_desc, me(req)).catch(() => null) : null;
        res.json({ override, ticket });
    }
    catch (err) { fail(res, err, 'save the details'); }
});

/** GET /errors — what Delhivery refused in the last two days and nobody has dismissed. */
router.get('/errors', async (req, res) => {
    try {
        const rows = (await db.query(
            `SELECT id, kind, title, actor, summary, errors, failed, started_at FROM shipping_jobs
              WHERE failed > 0 AND kind <> 'sync' AND dismissed_at IS NULL AND started_at > NOW() - INTERVAL '2 days'
              ORDER BY id DESC LIMIT 10`)).rows;
        res.json({ errors: rows });
    } catch (err) { fail(res, err, 'load errors'); }
});
router.post('/errors/:id/dismiss', async (req, res) => {
    try { await db.query('UPDATE shipping_jobs SET dismissed_at = CURRENT_TIMESTAMP WHERE id = $1', [req.params.id]); res.json({ ok: true }); }
    catch (err) { fail(res, err, 'dismiss'); }
});

/** POST /manual — a shipment typed in: a replacement, a marketing parcel, a support re-send. */
router.post('/manual', manage, async (req, res) => {
    try { res.json(await shipping.createManual(req.body || {}, { actor: me(req) })); }
    catch (err) { fail(res, err, 'create the shipment'); }
});

router.post('/recreate', manage, async (req, res) => {
    try { res.json(await shipping.recreate(ids(req.body?.ids || []), { box: req.body?.box }, { actor: me(req) })); }
    catch (err) { fail(res, err, 're-create shipments'); }
});

/** Orders Delhivery won't deliver to (pincode not serviceable), open or sorted (?done=1). */
/**
 * GET /api/shipping/shiprocket?q=&state=&limit= - orders sent through Shiprocket (from its imported
 * export): search by order number, Shiprocket order id (SR13737), AWB, customer, phone or city.
 */
// Shiprocket parcels split the way Delhivery's are: Ready to ship (AWB, not packed, no pickup),
// Packed, Ready for pickup (pickup booked, not packed), then on its way.
const SR_BEFORE = `COALESCE(x.status, '') !~* 'picked up|transit|deliver|rto|reached|shipped|lost|cancel|return|misrouted|destination'`;
const SR_BOOKED = `COALESCE(x.status, '') ~* 'pickup'`;
const SR_PACKED = `EXISTS (SELECT 1 FROM packed_orders p WHERE p.order_number = x.order_number)`;
const SR_STAGES = {
    ready_to_ship: `${SR_BEFORE} AND NOT (${SR_BOOKED}) AND NOT ${SR_PACKED}`,
    packed: `${SR_BEFORE} AND ${SR_PACKED}`,
    ready_for_pickup: `${SR_BEFORE} AND ${SR_BOOKED} AND NOT ${SR_PACKED}`,
    in_transit: `NOT (${SR_BEFORE}) AND COALESCE(x.status, '') !~* 'delivered|rto|return|lost|cancel|undeliver'`,
    delivered: `x.status ~* '^delivered'`,
    problem: `x.status ~* 'rto|return|undeliver|lost|cancel'`,
};
const SR_FROM = (where) => `FROM shiprocket_orders x LEFT JOIN orders o ON o.order_number = x.order_number ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;

/** WHERE for the Shiprocket list: search, stage, payment, order dates, tags, product/colour/size. */
async function shiprocketFilter(q) {
    const prefix = String((await shipping.getSettings()).shiprocket_order_prefix ?? 'SR');
    const lead = prefix.replace(/[^A-Za-z0-9]/g, '');
    const vals = [], where = [];
    const list = String(q.q || '').trim().split(/[\s,]+/).filter(Boolean).map(x => x.replace(/^#/, ''))
        .map(x => (lead && x.toUpperCase().startsWith(lead.toUpperCase()) && /^\d/.test(x.slice(lead.length)) ? x.slice(lead.length) : x));
    if (list.length) {
        where.push(`(${list.map(x => {
            vals.push(`%${x}%`);
            const i = vals.length;
            return `x.order_number ILIKE $${i} OR x.awb ILIKE $${i} OR x.courier ILIKE $${i} OR o.ship_name ILIKE $${i}
                    OR o.ship_city ILIKE $${i} OR o.ship_phone ILIKE $${i} OR array_to_string(o.phones, ',') ILIKE $${i} OR o.ship_pincode ILIKE $${i}`;
        }).join(' OR ')})`);
    }
    if (SR_STAGES[q.stage]) where.push(SR_STAGES[q.stage]);
    if (q.payment === 'COD') where.push(`LOWER(COALESCE(o.financial_status, '')) = 'pending'`);
    if (q.payment === 'Prepaid') where.push(`LOWER(COALESCE(o.financial_status, '')) <> 'pending'`);
    dateRange('o.created_at', q.ordered_from, q.ordered_to, vals, where);
    const tagged = tagFilter(q, vals);
    if (tagged) where.push(tagged);
    const items = itemFilter(q, vals);
    if (items) where.push(items);
    return { vals, where, prefix };
}

const srItems = (j) => {
    let items = [];
    try { items = typeof j === 'string' ? JSON.parse(j || '[]') : (j || []); } catch { items = []; }
    return items.map(li => `${li.title}${li.variant ? ` - ${li.variant}` : ''} x${li.quantity}`);
};
const shiprocketRows = async (vals, where, limit) => (await db.query(
    `SELECT x.order_number, x.state, x.status, x.courier, x.awb, x.seen_at, x.shipment_id,
            o.ship_name, o.ship_city, o.ship_pincode, COALESCE(o.ship_phone, o.phones[1]) AS customer_phone, o.total_price, o.financial_status, o.line_items_json,
            (SELECT p.packed_at FROM packed_orders p WHERE p.order_number = x.order_number LIMIT 1) AS packed_at,
            (SELECT ov.products_desc FROM shipping_overrides ov WHERE ov.order_number = x.order_number) AS edited
       ${SR_FROM(where)} ORDER BY x.seen_at DESC NULLS LAST, x.order_number DESC LIMIT ${limit}`, vals)).rows;

router.get('/shiprocket', async (req, res) => {
    try {
        const { vals, where, prefix } = await shiprocketFilter(req.query);
        const rows = await shiprocketRows(vals, where, Math.min(Number(req.query.limit) || 200, 1000));
        const total = (await db.query(`SELECT count(*)::int n ${SR_FROM(where)}`, vals)).rows[0].n;
        // The stage chips count with the other filters applied.
        const rest = await shiprocketFilter({ ...req.query, stage: '' });
        const counts = (await db.query(
            `SELECT count(*)::int AS "", ${Object.entries(SR_STAGES).map(([k, c]) => `count(*) FILTER (WHERE ${c})::int AS ${k}`).join(', ')}
               ${SR_FROM(rest.where)}`.replace('AS ""', 'AS everything'), rest.vals)).rows[0];
        res.json({
            total, prefix, counts,
            orders: rows.map(r => ({
                order_number: r.order_number, sr_id: `${prefix}${String(r.order_number).replace(/\D/g, '')}`, state: r.state, status: r.status,
                courier: r.courier, awb: r.awb, imported_at: r.seen_at, name: r.ship_name, city: r.ship_city, pincode: r.ship_pincode,
                phone: r.customer_phone, total: r.total_price, payment: r.financial_status, packed_at: r.packed_at, has_label: !!r.shipment_id,
                items: srItems(r.line_items_json),
            })),
        });
    } catch (err) { fail(res, err, 'list Shiprocket orders'); }
});

router.get('/shiprocket.csv', async (req, res) => {
    try {
        const { vals, where, prefix } = await shiprocketFilter(req.query);
        const rows = await shiprocketRows(vals, where, 5000);
        csvOut(res, `shiprocket-${req.query.stage || 'orders'}-${stamp()}.csv`, rows.map(r => ({
            order: r.order_number, sr: `${prefix}${String(r.order_number).replace(/\D/g, '')}`, awb: r.awb, courier: r.courier, status: r.status,
            name: r.ship_name, phone: r.customer_phone, city: r.ship_city, pincode: r.ship_pincode, payment: r.financial_status, total: r.total_price,
            items: srItems(r.line_items_json).join('; '), packed: r.packed_at ? new Date(r.packed_at).toISOString() : '',
        })), [['order', 'Order'], ['sr', 'Shiprocket id'], ['awb', 'AWB'], ['courier', 'Courier'], ['status', 'Status'], ['name', 'Customer'], ['phone', 'Phone'],
            ['city', 'City'], ['pincode', 'Pincode'], ['payment', 'Payment'], ['total', 'Total'], ['items', 'Items'], ['packed', 'Packed at']].map(([key, label]) => ({ key, label })));
    } catch (err) { fail(res, err, 'make the CSV'); }
});

const SR_NAMES = { ready_to_ship: 'Ready to ship', packed: 'Packed', ready_for_pickup: 'Ready for pickup', in_transit: 'In transit', delivered: 'Delivered', problem: 'RTO / problems' };
async function shiprocketPickList(q) {
    const { vals, where } = await shiprocketFilter(q);
    const rows = await shiprocketRows(vals, where, 5000);
    const what = SR_NAMES[q.stage] || 'All';
    return require('../services/pick-list').buildForShipments(rows, {
        label: `Shiprocket · ${what} · ${rows.length} parcel${rows.length === 1 ? '' : 's'}`,
        note: `Parcels in Shipping > Shiprocket orders > ${what}, as filtered.`,
    });
}
router.get('/shiprocket-pick-list.csv', async (req, res) => {
    try {
        const { rows } = await shiprocketPickList(req.query);
        csvOut(res, `pick-list-shiprocket-${stamp()}.csv`, rows.map(r => ({
            type: r.type, edition: r.edition, color: r.color, size: r.size, qty: r.qty, rto: r.rto, print: r.qty - r.rto, orders: r.orders.join(' '),
        })), [{ key: 'type', label: 'Product type' }, { key: 'edition', label: 'Edition' }, { key: 'color', label: 'Colour' }, { key: 'size', label: 'Size' }, { key: 'qty', label: 'Qty' }, { key: 'rto', label: 'From RTO shelf' }, { key: 'print', label: 'To print' }, { key: 'orders', label: 'Orders' }]);
    } catch (err) { fail(res, err, 'make the pick list'); }
});
router.get('/shiprocket-pick-list.pdf', async (req, res) => {
    try {
        const { rows, summary, period } = await shiprocketPickList(req.query);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="pick-list-shiprocket-${stamp()}.pdf"`);
        require('../services/pick-list-pdf')({ rows, summary, period }).pipe(res);
    } catch (err) { if (!res.headersSent) fail(res, err, 'make the pick list'); }
});


router.get('/unserviceable', async (req, res) => {
    try { res.json({ orders: await shipping.unserviceableList({ done: req.query.done === '1' }) }); }
    catch (err) { fail(res, err, 'load non-serviceable orders'); }
});
router.post('/unserviceable/:num/resolve', manage, async (req, res) => {
    try { res.json({ ok: await shipping.resolveUnserviceable(req.params.num, req.body?.note, me(req)) }); }
    catch (err) { fail(res, err, 'update the order'); }
});
/** POST /unserviceable/check-pending — ask Delhivery about every Pending AWB pincode now (follow it on Jobs). */
router.post('/unserviceable/check-pending', manage, async (req, res) => {
    shipping.checkPendingPincodes({ by: me(req) }).catch(err => console.error('pincode check:', err.message));
    res.json({ started: true });
});

/**
 * POST /unserviceable/shiprocket { orders: [order numbers] } — Shiprocket's bulk-upload sheet for
 * these orders, filled in. Answers { name, file (base64 .xlsx), count, skipped: [{ order_number, why }] }.
 */
router.post('/unserviceable/shiprocket', manage, async (req, res) => {
    try {
        const list = (Array.isArray(req.body?.orders) ? req.body.orders : []).map(String).slice(0, 500);
        const out = await require('../services/shiprocket').sheetFor(list, me(req));
        const d = new Date();
        res.json({ name: `shiprocket-orders-${d.toISOString().slice(0, 10)}.xlsx`, file: out.buffer.toString('base64'), count: out.count, skipped: out.skipped });
    } catch (err) { fail(res, err, 'make the Shiprocket sheet'); }
});

/** POST /unserviceable/shiprocket-import (file: Shiprocket's All orders export, CSV) — note where each order stands there. */
const srUpload = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
router.post('/unserviceable/shiprocket-import', manage, srUpload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'Choose the CSV exported from Shiprocket' });
        res.json(await require('../services/shiprocket').importExport(req.file.buffer.toString('utf8'), me(req)));
    } catch (err) { fail(res, err, 'read the Shiprocket export'); }
});

/** Shiprocket by API: quote (reads only), ship (spends wallet money), labels, and sync of where orders stand. */
const srShip = () => require('../services/shiprocket-ship');
router.post('/unserviceable/shiprocket-quote', manage, async (req, res) => {
    try { res.json(await srShip().quote(req.body?.orders)); }
    catch (err) { fail(res, err, 'get Shiprocket rates'); }
});
router.post('/unserviceable/shiprocket-ship', manage, async (req, res) => {
    try { res.json(await srShip().ship(Array.isArray(req.body?.picks) ? req.body.picks : [], me(req))); }
    catch (err) { fail(res, err, 'ship with Shiprocket'); }
});
router.post('/unserviceable/shiprocket-label', manage, async (req, res) => {
    try { res.json(await srShip().labels(req.body?.orders)); }
    catch (err) { fail(res, err, 'make the Shiprocket label'); }
});
router.post('/unserviceable/shiprocket-sync', manage, async (req, res) => {
    try { res.json(await srShip().sync(me(req))); }
    catch (err) { fail(res, err, 'sync from Shiprocket'); }
});

/** Cancel and refund an order no courier can deliver: what it would do, then do it, or tell the customer again. */
router.get('/unserviceable/:num/cancel-preview', manage, async (req, res) => {
    try { res.json(await require('../services/unserviceable-cancel').preview(req.params.num)); }
    catch (err) { fail(res, err, 'check the order'); }
});
router.post('/unserviceable/:num/cancel-refund', manage, async (req, res) => {
    try { res.json(await require('../services/unserviceable-cancel').cancelAndRefund(req.params.num, me(req))); }
    catch (err) { fail(res, err, 'cancel and refund the order'); }
});
router.post('/unserviceable/:num/resend-notice', manage, async (req, res) => {
    try { res.json(await require('../services/unserviceable-cancel').resendNotice(req.params.num)); }
    catch (err) { fail(res, err, 'send the notice'); }
});

router.get('/unserviceable/:num/check', async (req, res) => {
    try { res.json(await shipping.recheckUnserviceable(req.params.num)); }
    catch (err) { fail(res, err, 'check the pincode'); }
});

/** POST /api/shipping/to-unserviceable { ids } — auto-cancelled parcels Delhivery won't take: to Non-serviceable. */
router.post('/to-unserviceable', manage, async (req, res) => {
    try { res.json(await shipping.moveToUnserviceable(ids(req.body?.ids || []), me(req))); }
    catch (err) { fail(res, err, 'move to Non-serviceable'); }
});

router.post('/not-shipping', manage, async (req, res) => {
    try { res.json({ updated: await shipping.markNotShipping(ids(req.body?.ids || []), me(req)) }); }
    catch (err) { fail(res, err, 'update shipments'); }
});

router.post('/shipments/:id/cancel', manage, async (req, res) => {
    try { res.json(await shipping.cancelOne(Number(req.params.id), me(req))); }
    catch (err) { fail(res, err, 'cancel the shipment'); }
});

router.post('/shipments/:id/edit', manage, async (req, res) => {
    try { res.json(await shipping.editOne(Number(req.params.id), req.body || {}, me(req))); }
    catch (err) { fail(res, err, 'update the shipment'); }
});

/** POST /shipments/:id/remake { products_desc, quantity } — new items on an unpicked AWB: cancel and make it again. */
router.post('/shipments/:id/remake', manage, async (req, res) => {
    try { res.json(await shipping.remakeWithItems(Number(req.params.id), req.body || {}, me(req))); }
    catch (err) { fail(res, err, 'make the new AWB'); }
});

/**
 * POST /shipments/back-to-ready { ids } — take parcels out of Ready for pickup and back to Ready to
 * ship (not packed). Only in the CRM: Delhivery's API can't cancel a booked pickup, so tell them in
 * the portal if they shouldn't come. Booking a pickup for them again moves them on.
 */
router.post('/shipments/back-to-ready', manage, async (req, res) => {
    try {
        const list = ids(req.body?.ids || []);
        if (!list.length) return res.status(400).json({ error: 'Pick the parcels to move back' });
        const r = await db.query(
            `UPDATE shipments SET back_to_ready_at = now(), back_to_ready_by = $2, packed_at = NULL, packed_by = NULL, updated_at = CURRENT_TIMESTAMP
              WHERE id = ANY($1) AND bucket = 'waiting_pickup' RETURNING awb`, [list, me(req)]);
        res.json({ moved: r.rows.length, awbs: r.rows.map(x => x.awb) });
    } catch (err) { fail(res, err, 'move the parcels back'); }
});

router.post('/reattempt', manage, async (req, res) => {
    try { res.json(await shipping.reattempt(ids(req.body?.ids || []), me(req))); }
    catch (err) { fail(res, err, 'ask for a re-attempt'); }
});

/**
 * POST /labels/print { ids } or { awbs } — the labels as the Delhivery portal prints them (4 × 6 in),
 * as one printable page.
 */
router.post('/labels/print', async (req, res) => {
    try {
        let awbs = (Array.isArray(req.body?.awbs) ? req.body.awbs : []).map(String).filter(a => /^\d{6,20}$/.test(a));
        const idList = ids(req.body?.ids || []);
        if (idList.length) {
            const rows = (await db.query('SELECT id, awb FROM shipments WHERE id = ANY($1)', [idList])).rows;
            const byId = new Map(rows.map(r => [r.id, r.awb]));
            awbs = [...awbs, ...idList.map(i => byId.get(i)).filter(Boolean)];
        }
        const { html, missing } = await require('../services/shipping-label').labelsHtml(awbs.slice(0, 300), (list) => dlv.slips(list));
        if (missing.length) res.set('X-Labels-Missing', missing.join(','));
        res.type('html').send(html);
    } catch (err) { fail(res, err, 'make the labels'); }
});

/** POST /labels { ids } — fresh label links (Delhivery's links expire). */
router.post('/labels', async (req, res) => {
    try {
        const rows = (await db.query('SELECT awb FROM shipments WHERE id = ANY($1)', [ids(req.body?.ids || [])])).rows;
        if (!rows.length) return res.status(400).json({ error: 'Choose at least one shipment' });
        res.json({ labels: await shipping.labelsFor(rows.map(r => r.awb)) });
    } catch (err) { fail(res, err, 'fetch labels'); }
});

/* ── pickups ── */

router.get('/pickups', async (req, res) => {
    try {
        const s = await shipping.getSettings();
        const rows = (await db.query(`SELECT * FROM shipping_pickups ORDER BY pickup_date DESC, id DESC LIMIT 30`)).rows;
        const out = [];
        for (const p of rows) {
            const st = p.awbs?.length ? (await db.query(
                `SELECT COUNT(*) FILTER (WHERE picked_up_at IS NOT NULL)::int AS picked,
                        COUNT(*) FILTER (WHERE bucket = 'waiting_pickup')::int AS waiting,
                        COUNT(*) FILTER (WHERE bucket = 'cancelled')::int AS cancelled
                   FROM shipments WHERE awb = ANY($1)`, [p.awbs])).rows[0] : { picked: 0, waiting: 0, cancelled: 0 };
            out.push({ ...p, awbs: undefined, awb_count: p.awbs?.length || 0, ...st });
        }
        // Everything still waiting at our location, oldest first, with Delhivery's last word on it.
        const waiting = (await db.query(
            `SELECT id, awb, order_number, consignee_name, consignee_city, payment_mode, cod_amount, status, status_code, instructions,
                    status_at, COALESCE(manifested_at, created_at) AS since, created_via
               FROM shipments WHERE bucket = 'waiting_pickup' AND COALESCE(pickup_location, $1) = $1
              ORDER BY COALESCE(manifested_at, created_at) ASC LIMIT 500`, [s.pickup_location])).rows;
        res.json({ pickups: out, waiting, pickup_location: s.pickup_location, pickup_time: s.pickup_time, risk_days: s.alert_risk_days });
    } catch (err) { fail(res, err, 'list pickups'); }
});

router.post('/pickups', manage, async (req, res) => {
    try { res.json(await shipping.bookPickup(req.body || {}, me(req))); }
    catch (err) { fail(res, err, 'book the pickup'); }
});

/* ── activity, sync, settings ── */

router.get('/jobs', async (req, res) => {
    try {
        const vals = [];
        const where = [];
        if (req.query.kind) { vals.push(String(req.query.kind)); where.push(`kind = $${vals.length}`); }
        if (req.query.failed === '1') where.push(`failed > 0`);
        if (req.query.hide_sync === '1') where.push(`NOT (kind = 'sync' AND failed = 0)`);
        const rows = (await db.query(
            `SELECT * FROM shipping_jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 100`, vals)).rows;
        res.json({ jobs: rows });
    } catch (err) { fail(res, err, 'list activity'); }
});

router.post('/sync', manage, async (req, res) => {
    try { res.json(await shipping.sync({ actor: me(req) })); }
    catch (err) { fail(res, err, 'sync tracking'); }
});

router.get('/settings', async (req, res) => {
    try { res.json({ settings: await shipping.getSettings(), configured: dlv.configured() }); }
    catch (err) { fail(res, err, 'load settings'); }
});

router.put('/settings', admin, async (req, res) => {
    try { res.json({ settings: await shipping.saveSettings(req.body || {}, me(req)) }); }
    catch (err) { fail(res, err, 'save settings'); }
});

/** GET /catalog — Shopify products and product types, for the packing rules. */
router.get('/catalog', admin, async (req, res) => {
    try {
        const c = await shipping.catalog({ fresh: req.query.fresh === '1' });
        res.json({ products: c.products, types: c.types });
    } catch (err) { fail(res, err, 'load products from Shopify'); }
});

/** POST /settings/test — a harmless call (pincode lookup) to prove the token works. */
router.post('/settings/test', admin, async (req, res) => {
    try {
        const s = await shipping.getSettings();
        const r = await dlv.pincode(s.origin_pincode || '110001');
        res.json({ ok: true, serviceable: r.serviceable });
    } catch (err) { fail(res, err, 'reach Delhivery'); }
});

module.exports = router;
