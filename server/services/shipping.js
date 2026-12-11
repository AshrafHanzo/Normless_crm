/**
 * Shipping with Delhivery from the CRM.
 *
 * Three jobs:
 *  - Ship: create Delhivery shipments for packed orders, fetch their labels, and mark the order
 *    fulfilled in Shopify with the AWB (which is what sends the customer the "shipped" WhatsApp).
 *  - Watch: pull tracking for every live waybill, and find the waybills made in the Delhivery
 *    portal by order number, so the CRM sees everything whichever way it was shipped.
 *  - Warn: an auto-cancelled shipment, or a parcel that has waited too long for pickup, reaches the
 *    CRM bell (and the ops WhatsApp number, when that is switched on) as soon as a sync finds it.
 *
 * Nothing here creates, cancels or books anything on its own except the daily pickup, and that
 * only when it is switched on in settings.
 */

const db = require('../db/connection');
const dlv = require('./delhivery');
const { DEFAULT_SETTINGS } = require('./shipping-schema');
const { notify } = require('./notify');

const trackingUrl = (awb) => `https://www.delhivery.com/track-v2/package/${encodeURIComponent(awb)}`;
const restId = (gid) => (String(gid || '').match(/(\d+)\s*$/) || [])[1] || null;
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const digits = (v) => String(v ?? '').replace(/\D/g, '');
// Delhivery's timestamps are Indian time with no zone on them ("2026-11-21T20:43:31").
const toDate = (v) => {
    if (!v) return null;
    const s = String(v);
    const d = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s.replace(' ', 'T')}+05:30`);
    return Number.isNaN(d.getTime()) ? null : d;
};
const FINAL = ['delivered', 'rto_returned', 'cancelled', 'lost', 'return_done', 'return_closed'];
// Return and exchange pickups from customers have buckets of their own, so they never count as
// shipments, failed deliveries or auto-cancels.
const RETURN_BUCKETS = ['return_pickup', 'return_transit', 'return_done', 'return_closed'];

/* ───────────────────────────── settings ───────────────────────────── */

async function getSettings() {
    const row = (await db.query('SELECT data FROM shipping_settings WHERE id = 1')).rows[0];
    const s = { ...DEFAULT_SETTINGS, ...(row?.data || {}) };
    s.return_address = { ...DEFAULT_SETTINGS.return_address, ...(s.return_address || {}) };
    // Boxes saved before packaging had a kind were the untouched first defaults.
    if (!Array.isArray(s.boxes) || !s.boxes.length || s.boxes.every(b => !b.kind)) s.boxes = DEFAULT_SETTINGS.boxes;
    if (!s.boxes.some(b => b.key === s.default_box)) s.default_box = s.boxes[0].key;
    if (!Array.isArray(s.pack_rules)) s.pack_rules = [];
    if (!Array.isArray(s.combo_rules)) s.combo_rules = [];
    if (!Array.isArray(s.mode_rules)) s.mode_rules = [];
    // The warehouse name as Delhivery has it: whatever recent shipments were picked up from.
    const seen = (await db.query(
        `SELECT pickup_location FROM shipments WHERE pickup_location IS NOT NULL AND created_at > NOW() - INTERVAL '60 days'
          GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1`)).rows[0];
    if (seen) { s.pickup_location = seen.pickup_location; s.pickup_location_from = 'delhivery'; }
    return s;
}

async function saveSettings(patch, by) {
    const cur = await getSettings();
    const next = { ...cur };
    const str = (v, n = 200) => clean(v).slice(0, n);
    if ('origin_pincode' in patch) next.origin_pincode = digits(patch.origin_pincode).slice(0, 6);
    if ('seller_name' in patch) next.seller_name = str(patch.seller_name, 120);
    if ('default_mode' in patch) next.default_mode = patch.default_mode === 'Express' ? 'Express' : 'Surface';
    if (patch.return_address) {
        const r = patch.return_address;
        next.return_address = { name: str(r.name, 120), address: str(r.address, 300), city: str(r.city, 80), state: str(r.state, 80), pincode: digits(r.pincode).slice(0, 6), phone: digits(r.phone).slice(-10) };
    }
    if (Array.isArray(patch.boxes) && patch.boxes.length) {
        next.boxes = patch.boxes.slice(0, 20).map((b, i) => ({
            key: clean(b.key) || `box${i + 1}`, name: str(b.name, 60) || `Packaging ${i + 1}`,
            kind: b.kind === 'polybag' ? 'polybag' : 'box',
            l: Math.max(1, Number(b.l) || 1), b: Math.max(1, Number(b.b) || 1), h: Math.max(1, Number(b.h) || 1),
            pack_g: Math.max(0, Math.round(Number(b.pack_g) || 0)),
            max_items: Math.max(1, Math.round(Number(b.max_items) || 1)),
        }));
    }
    if ('default_box' in patch) next.default_box = clean(patch.default_box);
    if (!next.boxes.some(b => b.key === next.default_box)) next.default_box = next.boxes[0].key;
    if ('default_item_g' in patch) next.default_item_g = Math.min(20000, Math.max(10, Math.round(Number(patch.default_item_g) || 300)));
    if (Array.isArray(patch.pack_rules)) {
        const keys = new Set(next.boxes.map(b => b.key));
        const seen = new Set();
        next.pack_rules = patch.pack_rules.slice(0, 300)
            .map(r => ({
                match: r.match === 'product' ? 'product' : 'type',
                value: clean(r.value).slice(0, 120), label: str(r.label, 160),
                box: keys.has(clean(r.box)) ? clean(r.box) : '',
                item_g: Number(r.item_g) > 0 ? Math.round(Number(r.item_g)) : null,
            }))
            .filter(r => r.value && (r.box || r.item_g) && !seen.has(`${r.match}:${r.value}`) && seen.add(`${r.match}:${r.value}`));
    }
    if (Array.isArray(patch.mode_rules)) {
        const seen = new Set();
        next.mode_rules = patch.mode_rules.slice(0, 300)
            .map(r => ({ match: r.match === 'product' ? 'product' : 'type', value: clean(r.value).slice(0, 120), label: str(r.label, 160) }))
            .filter(r => r.value && !seen.has(`${r.match}:${r.value}`) && seen.add(`${r.match}:${r.value}`));
    }
    if (Array.isArray(patch.combo_rules)) {
        const keys = new Set(next.boxes.map(b => b.key));
        const n = (v) => (Number(v) > 0 ? Math.round(Number(v)) : null);
        next.combo_rules = patch.combo_rules.slice(0, 100).map(r => ({
            label: str(r.label, 80),
            when: (Array.isArray(r.when) ? r.when : []).slice(0, 10)
                .map(w => ({ match: w.match === 'product' ? 'product' : 'type', value: clean(w.value).slice(0, 120), label: str(w.label, 160), min_qty: n(w.min_qty) || 1 }))
                .filter(w => w.value),
            items_min: n(r.items_min), items_max: n(r.items_max),
            box: keys.has(clean(r.box)) ? clean(r.box) : '',
            weight_g: n(r.weight_g),
        })).filter(r => r.box && (r.when.length || r.items_min || r.items_max));
    }
    for (const k of ['shopify_fulfil', 'sync_enabled', 'auto_pickup', 'alert_whatsapp']) if (k in patch) next[k] = !!patch[k];
    if ('sync_days' in patch) next.sync_days = Math.min(365, Math.max(7, parseInt(patch.sync_days, 10) || 120));
    if ('alert_risk_days' in patch) next.alert_risk_days = Math.min(10, Math.max(1, parseInt(patch.alert_risk_days, 10) || 2));
    if ('pickup_time' in patch) next.pickup_time = /^\d{2}:\d{2}(:\d{2})?$/.test(patch.pickup_time) ? (patch.pickup_time.length === 5 ? `${patch.pickup_time}:00` : patch.pickup_time) : cur.pickup_time;
    if ('ops_phone' in patch) next.ops_phone = digits(patch.ops_phone).slice(-10);
    if ('shiprocket_order_prefix' in patch) next.shiprocket_order_prefix = String(patch.shiprocket_order_prefix || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
    if ('shiprocket_order_tag' in patch) next.shiprocket_order_tag = String(patch.shiprocket_order_tag || '').replace(/[^A-Za-z0-9 _-]/g, '').trim().slice(0, 40);
    if ('shiprocket_pickup_id' in patch) next.shiprocket_pickup_id = digits(patch.shiprocket_pickup_id).slice(0, 12);
    const { pickup_location_from: _from, ...stored } = next;
    await db.query('UPDATE shipping_settings SET data = $1, updated_by = $2, updated_at = CURRENT_TIMESTAMP WHERE id = 1', [JSON.stringify(stored), by || null]);
    return getSettings();
}

/* ───────────────────────────── jobs ───────────────────────────── */

async function startJob(kind, title, actor, total = 0) {
    return (await db.query(`INSERT INTO shipping_jobs (kind, title, actor, total) VALUES ($1,$2,$3,$4) RETURNING id`, [kind, title, actor || 'Automatic', total])).rows[0].id;
}

async function finishJob(id, { ok = 0, failed = 0, summary = '', errors = [] }) {
    const status = failed && !ok ? 'failed' : failed ? 'done_with_errors' : 'done';
    const job = (await db.query(`UPDATE shipping_jobs SET status = $2, ok = $3, failed = $4, summary = $5, errors = $6, finished_at = CURRENT_TIMESTAMP
                                  WHERE id = $1 RETURNING kind, title, actor`,
        [id, status, ok, failed, summary, JSON.stringify(errors)])).rows[0];
    try { await noteUnserviceable(id, errors, job?.actor); } catch (err) { console.error('unserviceable note error:', err.message); }
    // What Delhivery refused reaches the bell of everyone on Shipping, with its own words. The
    // tracking sync is left out: it retries by itself every half hour.
    const hard = (errors || []).filter(e => !e.soft && e.error);
    if (job && failed && hard.length && job.kind !== 'sync') {
        try {
            const first = hard[0];
            await notify({ usernames: await shippingUsers(), kind: 'shipping', actor: 'Delhivery', link: '/shipping?tab=activity',
                title: `Delhivery: ${job.title || job.kind} — ${failed} failed`,
                body: `${first.order_number ? `${first.order_number}: ` : ''}${first.error}${hard.length > 1 ? ` (and ${hard.length - 1} more)` : ''}` });
        } catch { /* the job row still has it */ }
    }
}

/* ───────────────────────────── tracking → our buckets ───────────────────────────── */

/**
 * Where a parcel is, in the CRM's words. Delhivery's status type (UD/DL/RT/CN/PP/PU) and status
 * come first; the NSL code tells a failed delivery (EOD-…) from a parcel merely sitting at a hub.
 *
 * Cancelled is what the Delhivery portal shows as CANCELLED. The API reports those as "Not
 * Picked" (X-PNP, "Shipment not received from client"); checked on 2026-11-23, all 196 Not
 * Picked shipments in the portal carry the CANCELLED badge. A status type CN, or a status that
 * says cancel, counts too. EOD-6O is the customer cancelling at the door: a failed delivery, not
 * a cancelled shipment. If a cancelled parcel is picked up after all, tracking moves it on and
 * the cancel mark comes off.
 */
function bucketOf(st = {}, direction = 'forward') {
    const type = String(st.StatusType || '').toUpperCase();
    const s = String(st.Status || '').toLowerCase();
    const code = String(st.StatusCode || '').toUpperCase();
    const ins = String(st.Instructions || '');
    if (direction === 'return') {
        // A pickup from the customer: waiting to be collected (PP), on its way back (PU), back
        // with us (DL, "DTO"), or closed without a pickup (CN).
        if (type === 'DL') return 'return_done';
        if (type === 'CN' || /cancel|closed/.test(s)) return 'return_closed';
        if (type === 'PU') return 'return_transit';
        return 'return_pickup';
    }
    if (type === 'DL') return /rto|dto/.test(s) ? 'rto_returned' : 'delivered';
    if (type === 'CN' || /cancel/.test(s)) return 'cancelled';
    if (type === 'RT') return 'rto_transit';
    if (s === 'lost') return 'lost';
    if (s === 'not picked' || code === 'X-PNP') return 'cancelled';
    if (s === 'manifested' || s === 'not picked' || s === 'open' || s === 'scheduled') {
        if (/cancel/i.test(ins) && code !== 'EOD-6O') return 'cancelled';
        return 'waiting_pickup';
    }
    if (s === 'dispatched') return 'out_for_delivery';
    if (s === 'pending' && /^EOD-/.test(code)) return 'ndr';
    return 'in_transit';
}

/** What a tracking answer says about one shipment, as columns. */
function fromTracking(S) {
    const st = S.Status || {};
    const scans = (S.Scans || []).map(x => x.ScanDetail || x).filter(Boolean);
    const c = S.Consignee || {};
    const attempts = scans.filter(x => String(x.Scan).toLowerCase() === 'dispatched' && String(x.ScanType).toUpperCase() === 'UD').length;
    // Delhivery's OrderType is "Pickup" for a return or exchange pickup; COD / Pre-paid otherwise.
    const direction = /pickup/i.test(S.OrderType || '') ? 'return' : 'forward';
    const bucket = bucketOf(st, direction);
    // PickUpDate is filled in at manifest time, picked up or not; the pickup scan is the truth.
    const pickScan = scans.find(x => String(x.StatusCode).toUpperCase() === 'X-PPOM' || /picked up/i.test(x.Instructions || ''))
        || scans.find(x => String(x.ScanType).toUpperCase() === 'UD' && String(x.Scan).toLowerCase() === 'in transit');
    return {
        awb: String(S.AWB || ''),
        delhivery_order: clean(S.ReferenceNo) || null,
        direction,
        bucket,
        status_type: st.StatusType || null,
        status: st.Status || null,
        status_code: st.StatusCode || null,
        instructions: st.Instructions || null,
        status_location: st.StatusLocation || null,
        status_at: toDate(st.StatusDateTime),
        scans: JSON.stringify(scans.slice(-60).map(x => ({ at: x.ScanDateTime, scan: x.Scan, type: x.ScanType, code: x.StatusCode, text: x.Instructions, place: x.ScannedLocation }))),
        payment_mode: direction === 'return' ? 'Return' : S.OrderType ? (/cod/i.test(S.OrderType) ? 'COD' : 'Prepaid') : null,
        cod_amount: Number(S.CODAmount) || 0,
        total_amount: Number(S.InvoiceAmount) || null,
        consignee_name: clean(c.Name) || null,
        consignee_city: clean(c.City) || null,
        consignee_state: clean(c.State) || null,
        consignee_pincode: c.PinCode ? String(c.PinCode) : null,
        destination: clean(S.Destination) || null,
        pickup_location: clean(S.PickupLocation) || null,
        manifested_at: toDate(scans[0]?.ScanDateTime),
        picked_up_at: toDate(pickScan?.ScanDateTime),
        expected_delivery: toDate(S.ExpectedDeliveryDate || S.PromisedDeliveryDate),
        delivered_at: bucket === 'delivered' ? toDate(S.DeliveryDate || st.StatusDateTime) : null,
        rto_started_at: toDate(S.RTOStartedDate),
        first_attempt_at: toDate(S.FirstAttemptDate),
        ndr_attempts: direction === 'return' ? 0 : attempts,
        charged_weight_g: Number(S.ChargedWeight) > 0 ? Math.round(Number(S.ChargedWeight)) : null,
        ndr_reason: bucket === 'ndr' ? (st.Instructions || null) : null,
    };
}

/** Order number as the CRM stores it, from Delhivery's reference ("#13584-R1" → "#13584"). */
const orderOf = (ref) => {
    const r = clean(ref);
    if (!r) return null;
    // A re-made order carries a suffix: "12654A" when cloned in the portal (the team's way, and
    // now the CRM's too), "#13584-R1" from the CRM's first version.
    // A support ticket's parcel is "13584S", "13584S2"…
    const base = r.replace(/-R\d+$/i, '').replace(/^(#?\d+)(?:S\d+|[A-Z])$/i, '$1');
    return base.startsWith('#') ? base : `#${base}`;
};
const digitsOf = (orderNumber) => String(orderNumber || '').replace(/\D/g, '');
/** Delhivery reference for the n-th re-make of an order: 12654A, 12654B… */
const remakeRef = (orderNumber, n) => `${digitsOf(orderNumber)}${String.fromCharCode(64 + Math.min(Math.max(n, 1), 26))}`;

/**
 * A shipment found under a re-make reference replaces the order's earlier one that was never
 * picked up (or was cancelled): link the two, and take the old one off the to-do lists.
 */
async function linkRemake(row) {
    if (!row?.order_number || !/^#?\d+(?:[A-Z]|-R\d+)$/i.test(clean(row.delhivery_order))) return;
    const old = (await db.query(
        `SELECT id, awb, bucket FROM shipments
          WHERE order_number = $1 AND id <> $2 AND recreated_as IS NULL AND COALESCE(direction, 'forward') = 'forward'
            AND (status_code = 'X-PNP' OR bucket = 'cancelled')
          ORDER BY id DESC LIMIT 1`, [row.order_number, row.id])).rows[0];
    if (!old) return;
    await db.query(`UPDATE shipments SET recreated_as = $2,
                           cancel_handled = CASE WHEN bucket = 'cancelled' THEN COALESCE(cancel_handled, 'recreated') ELSE cancel_handled END,
                           updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [old.id, row.awb]);
    await db.query(`UPDATE shipments SET recreated_from = COALESCE(recreated_from, $2) WHERE id = $1`, [row.id, old.awb]);
    // Made in the portal in the last two days: Shopify still has the old number, and so does the
    // customer. Older links are history (they were dealt with before the CRM was watching).
    const fresh = row.manifested_at && Date.now() - new Date(row.manifested_at).getTime() < 2 * 86400000;
    if (!fresh || row.created_via !== 'portal') return;
    try {
        const s = await getSettings();
        const o = (await db.query('SELECT shopify_id FROM orders WHERE order_number = $1', [row.order_number])).rows[0];
        if (!s.shopify_fulfil || !o?.shopify_id) return;
        const done = await shopifyFulfil(o.shopify_id, row.awb, { replacingAwb: old.awb });
        await db.query('UPDATE shipments SET shopify_fulfilled = true, shopify_error = NULL WHERE id = $1', [row.id]);
        if (done === 'updated') await notifyNewTracking(o.shopify_id, row.awb);
    } catch (err) {
        await db.query('UPDATE shipments SET shopify_error = $2 WHERE id = $1', [row.id, err.message.slice(0, 300)]);
    }
}

/**
 * Write what tracking says onto the row. Returns { row, was } so callers can see what changed.
 * A shipment cancelled from the CRM stays cancelled however Delhivery describes it afterwards
 * (a cancel before pickup still tracks as "Manifested"), unless it moves on to a return or a
 * delivery.
 */
async function applyTracking(S, { createdVia = 'portal' } = {}) {
    const t = fromTracking(S);
    if (!t.awb) return null;
    const prev = (await db.query('SELECT * FROM shipments WHERE awb = $1', [t.awb])).rows[0];
    if (t.direction === 'forward' && prev?.cancel_kind === 'manual' && !['rto_transit', 'rto_returned', 'delivered'].includes(t.bucket)) t.bucket = 'cancelled';

    // Only a shipment to the customer can be auto-cancelled. A closed return pickup is not news,
    // and one marked before returns were told apart loses the mark.
    let cancelKind = t.direction === 'return' ? null : (prev?.cancel_kind || null);
    let cancelledAt = t.direction === 'return' ? null : (prev?.cancelled_at || null);
    if (t.bucket === 'cancelled' && !cancelKind) { cancelKind = 'auto'; cancelledAt = t.status_at || new Date(); }
    // Picked up after all: no longer an auto-cancel (unless someone already re-created it).
    if (t.bucket !== 'cancelled' && cancelKind === 'auto' && !prev?.cancel_handled) { cancelKind = null; cancelledAt = null; }

    const cols = ['direction', 'bucket', 'status_type', 'status', 'status_code', 'instructions', 'status_location', 'status_at', 'scans',
        'consignee_name', 'consignee_city', 'consignee_state', 'consignee_pincode', 'destination', 'pickup_location',
        'manifested_at', 'picked_up_at', 'expected_delivery', 'delivered_at', 'rto_started_at', 'first_attempt_at', 'ndr_attempts', 'ndr_reason',
        'charged_weight_g'];
    if (prev) {
        const sets = cols.map((c, i) => `${c} = COALESCE($${i + 2}, ${c})`);
        // The bucket, status and NDR reason are always today's answer, never yesterday's.
        sets[cols.indexOf('bucket')] = `bucket = $${cols.indexOf('bucket') + 2}`;
        sets[cols.indexOf('ndr_reason')] = `ndr_reason = $${cols.indexOf('ndr_reason') + 2}`;
        const vals = cols.map(c => t[c]);
        const r = await db.query(
            `UPDATE shipments SET ${sets.join(', ')},
                    cancel_kind = $${cols.length + 2}, cancelled_at = $${cols.length + 3},
                    cancel_alerted_at = CASE WHEN $${cols.length + 2}::text IS NULL THEN NULL ELSE cancel_alerted_at END,
                    payment_mode = CASE WHEN $${cols.length + 4} = 'Return' THEN 'Return' ELSE COALESCE(payment_mode, $${cols.length + 4}) END,
                    last_tracked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
              WHERE awb = $1 RETURNING *`,
            [t.awb, ...vals, cancelKind, cancelledAt, t.payment_mode]);
        pickupNews(r.rows[0], prev);
        return { row: r.rows[0], was: prev };
    }
    const orderNumber = orderOf(t.delhivery_order);
    const shop = orderNumber ? (await db.query('SELECT shopify_id FROM orders WHERE order_number = $1', [orderNumber])).rows[0] : null;
    const ins = ['awb', 'order_number', 'delhivery_order', 'shopify_order_id', 'created_via', ...cols, 'payment_mode', 'cod_amount', 'total_amount', 'cancel_kind', 'cancelled_at', 'last_tracked_at'];
    const vals = [t.awb, orderNumber, t.delhivery_order, shop?.shopify_id || null, createdVia, ...cols.map(c => t[c]), t.payment_mode, t.cod_amount, t.total_amount, cancelKind, cancelledAt, new Date()];
    const r = await db.query(
        `INSERT INTO shipments (${ins.join(', ')}) VALUES (${ins.map((_, i) => `$${i + 1}`).join(', ')})
         ON CONFLICT (awb) DO NOTHING RETURNING *`, vals);
    if (r.rows[0]) await linkRemake(r.rows[0]);
    pickupNews(r.rows[0], null);
    return { row: r.rows[0], was: null };
}

/**
 * A parcel to a customer that tracking shows picked up for the first time: they get the "picked up
 * from our warehouse" WhatsApp (if that automation is on). Only pickups from the last two days, so
 * catching up on old parcels never messages anyone. Not awaited; never throws.
 */
function pickupNews(row, prev) {
    if (!row?.picked_up_at || prev?.picked_up_at) return;
    if ((row.direction || 'forward') !== 'forward' || (row.source || 'shopify') === 'manual' || !row.order_number) return;
    if (Date.now() - new Date(row.picked_up_at).getTime() > 2 * 86400000) return;
    require('./nl-automations').pickedUp(row).catch(err => console.error('picked-up message:', err.message));
}

/* ───────────────────────────── alerts ───────────────────────────── */

async function shippingUsers() {
    const r = await db.query(`SELECT username FROM admin_users
                               WHERE COALESCE(is_active, true) = true
                                 AND (role IN ('owner','admin') OR COALESCE(can_view_shipping, false) = true)`);
    return r.rows.map(x => x.username);
}

/** The bell for everyone on Shipping, and the ops WhatsApp number when that is switched on. */
async function alert({ title, body, link = '/shipping', whatsapp }, settings) {
    await notify({ usernames: await shippingUsers(), kind: 'shipping', title, body, link, actor: 'Delhivery' });
    const s = settings || await getSettings();
    if (!s.alert_whatsapp || !s.ops_phone || !whatsapp) return null;
    try {
        const wa = require('./whatsapp');
        const waLine = require('./wa-line');
        await waLine.ready();
        await waLine.run('normless', () => wa.sendText(`91${s.ops_phone}`, whatsapp));
        return null;
    } catch (err) {
        // A text outside WhatsApp's 24-hour window is refused; the bell already has it.
        return `WhatsApp alert not sent: ${err.message}`;
    }
}

const listOrders = (rows, n = 3) => rows.slice(0, n).map(r => r.order_number || r.awb).join(', ') + (rows.length > n ? ` and ${rows.length - n} more` : '');

/* ───────────────────────────── sync ───────────────────────────── */

const lookedUp = new Map();     // order number → when we last asked Delhivery about it
let syncing = null;

/**
 * One pass: track every live waybill, look up recent orders not yet seen (shipped from the
 * portal), then raise alerts for new auto-cancels and parcels stuck waiting for pickup.
 */
async function sync({ actor } = {}) {
    if (syncing) return syncing;
    syncing = (async () => {
        const s = await getSettings();
        const jobId = await startJob('sync', 'Tracking sync', actor);
        const errors = [];
        let checked = 0, moved = 0, found = 0;
        const newlyCancelled = [];
        try {
            // 1. Every waybill still on its way, plus cancelled ones nobody has dealt with (an
            //    auto-cancel can be undone on Delhivery's side).
            const live = (await db.query(
                `SELECT awb FROM shipments WHERE bucket <> ALL($1) OR last_tracked_at IS NULL OR direction IS NULL
                    OR (bucket = 'cancelled' AND cancel_kind = 'auto' AND cancel_handled IS NULL)`, [FINAL])).rows.map(r => r.awb);
            for (const S of await dlv.track(live)) {
                const r = await applyTracking(S);
                if (!r) continue;
                checked++;
                if (r.was && r.was.bucket !== r.row.bucket) moved++;
            }

            // 2. Orders from the last few weeks that we hold no shipment for: shipped from the
            //    portal or its Shopify channel. Each asked about at most every six hours.
            const recent = (await db.query(
                `SELECT o.order_number, o.created_at > NOW() - INTERVAL '14 days' AS fresh FROM orders o
                  WHERE o.created_at > NOW() - ($1 || ' days')::interval
                    AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_number = o.order_number)
                  ORDER BY o.created_at DESC LIMIT 5000`, [String(s.sync_days)])).rows;
            // Orders from the last two weeks are asked about on every sync, so one manifested in the
            // portal shows up within half an hour; older ones every six hours.
            const due = recent.filter(r => r.fresh || !lookedUp.has(r.order_number) || Date.now() - lookedUp.get(r.order_number) > 6 * 3600 * 1000)
                .map(r => r.order_number);
            for (const S of await dlv.trackByOrder(due)) {
                const r = await applyTracking(S, { createdVia: 'portal' });
                if (r?.row && !r.was) found++;
            }
            for (const n of due) lookedUp.set(n, Date.now());

            // 2b. Parcels Delhivery never picked up (or cancelled) are usually re-made in the
            //     portal by cloning the order, which gives it "12654A". Look for those.
            const stuck = (await db.query(
                `SELECT DISTINCT order_number, (SELECT COUNT(*) FROM shipments t WHERE t.order_number = s.order_number
                                                  AND COALESCE(t.direction, 'forward') = 'forward')::int AS n
                   FROM shipments s
                  WHERE recreated_as IS NULL AND cancel_handled IS NULL AND order_number IS NOT NULL
                    AND COALESCE(direction, 'forward') = 'forward' AND bucket = 'cancelled'`)).rows;
            const refs = stuck.flatMap(x => [remakeRef(x.order_number, x.n), remakeRef(x.order_number, x.n + 1)]);
            for (const S of await dlv.trackByOrder(refs)) {
                const r = await applyTracking(S, { createdVia: 'portal' });
                if (r?.row && !r.was) found++;
                else if (r?.row) await linkRemake(r.row);
            }

            // 2f. Return pickups written on support tickets (made in the portal or the Returns
            //     centre, so not found by order number): tracked so a replacement waits until the
            //     returned piece is back with us.
            try {
                const returns = (await db.query(
                    `SELECT DISTINCT TRIM(t.return_awb) AS awb FROM support_tickets t
                      WHERE t.status NOT IN ('Closed', 'Cancelled') AND TRIM(COALESCE(t.return_awb, '')) ~ '^[0-9]{6,20}$'
                        AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.awb = TRIM(t.return_awb))`)).rows.map(r => r.awb);
                if (returns.length) for (const S of await dlv.track(returns)) { const r = await applyTracking(S, { createdVia: 'portal' }); if (r?.row && !r.was) found++; }
            } catch (err) { errors.push({ error: `Ticket return pickups: ${err.message}`, soft: true }); }

            // 2e. Freight estimates for shipments that don't have one yet.
            try { await fillCharges(s); } catch (err) { errors.push({ error: `Charges: ${err.message}`, soft: true }); }

            // 2d. Support tickets and marketing orders carry the current AWB.
            try { await linkTracking(); } catch (err) { errors.push({ error: `Linking tracking to support/marketing: ${err.message}` }); }

            // 2c. A cancelled shipment already replaced by a new AWB is dealt with (it may have been
            //     linked before it counted as cancelled).
            await db.query(
                `UPDATE shipments SET cancel_handled = 'recreated', cancel_handled_at = CURRENT_TIMESTAMP
                  WHERE bucket = 'cancelled' AND cancel_handled IS NULL AND recreated_as IS NOT NULL`);
            //     And one whose order was since cancelled in Shopify needs nothing.
            await db.query(
                `UPDATE shipments s SET cancel_handled = 'not_shipping', cancel_handled_by = 'Shopify: order cancelled',
                        cancel_handled_at = CURRENT_TIMESTAMP
                   FROM orders o
                  WHERE o.order_number = s.order_number AND o.cancelled_at IS NOT NULL
                    AND s.bucket = 'cancelled' AND s.cancel_kind = 'auto' AND s.cancel_handled IS NULL`);
            //     And one whose order has another parcel that went out after all (an earlier AWB
            //     Delhivery picked up late, or one re-made elsewhere): nothing left to send.
            await db.query(
                `UPDATE shipments s SET cancel_handled = 'not_shipping', cancel_handled_by = 'Tracking: another parcel shipped',
                        cancel_handled_at = CURRENT_TIMESTAMP
                  WHERE s.bucket = 'cancelled' AND s.cancel_kind = 'auto' AND s.cancel_handled IS NULL
                    AND COALESCE(s.direction, 'forward') = 'forward' AND s.order_number IS NOT NULL
                    AND EXISTS (SELECT 1 FROM shipments t WHERE t.order_number = s.order_number AND t.id <> s.id
                                  AND COALESCE(t.direction, 'forward') = 'forward'
                                  AND t.bucket IN ('waiting_pickup', 'in_transit', 'out_for_delivery', 'ndr', 'delivered'))`);

            // 3. Alerts. An auto-cancel is news once it has stood for three hours (some are picked
            //    up later the same day) and if it is from the last three days; older ones are
            //    listed on the Auto-cancelled tab without a ping.
            newlyCancelled.push(...(await db.query(
                `UPDATE shipments SET cancel_alerted_at = CURRENT_TIMESTAMP
                  WHERE bucket = 'cancelled' AND cancel_kind = 'auto' AND cancel_handled IS NULL AND cancel_alerted_at IS NULL
                    AND COALESCE(status_at, cancelled_at) < NOW() - INTERVAL '3 hours'
                    AND COALESCE(status_at, cancelled_at) > NOW() - INTERVAL '3 days'
                RETURNING order_number, awb`)).rows);
            if (newlyCancelled.length) {
                const n = newlyCancelled.length;
                const e = await alert({
                    title: `${n} shipment${n > 1 ? 's' : ''} auto-cancelled by Delhivery`,
                    body: `${listOrders(newlyCancelled)}. Re-create ${n > 1 ? 'them' : 'it'} to get a new AWB.`,
                    link: '/shipping?tab=cancelled',
                    whatsapp: `Delhivery auto-cancelled ${n} shipment${n > 1 ? 's' : ''}: ${listOrders(newlyCancelled, 8)}. Re-create in the CRM under Shipping > Auto-cancelled.`,
                }, s);
                if (e) errors.push({ error: e });
            }
            const atRisk = (await db.query(
                `UPDATE shipments SET at_risk_alerted_at = CURRENT_TIMESTAMP
                  WHERE bucket = 'waiting_pickup' AND at_risk_alerted_at IS NULL
                    AND COALESCE(manifested_at, created_at) < NOW() - ($1 || ' days')::interval
                    AND COALESCE(pickup_location, $2) = $2
                RETURNING order_number, awb`, [String(s.alert_risk_days), s.pickup_location])).rows;
            if (atRisk.length) {
                const n = atRisk.length;
                const e = await alert({
                    title: `${n} parcel${n > 1 ? 's' : ''} waiting for pickup over ${s.alert_risk_days} days`,
                    body: `${listOrders(atRisk)}. Delhivery may auto-cancel these. Check they are packed and labelled for the next pickup.`,
                    link: '/shipping?tab=pickups',
                    whatsapp: `${n} parcel${n > 1 ? 's have' : ' has'} waited over ${s.alert_risk_days} days for Delhivery pickup (${listOrders(atRisk, 8)}). They may be auto-cancelled.`,
                }, s);
                if (e) errors.push({ error: e });
            }

            const parts = [`${checked} checked`, `${moved} moved`];
            if (found) parts.push(`${found} found from the portal`);
            if (newlyCancelled.length) parts.push(`${newlyCancelled.length} auto-cancelled`);
            if (atRisk.length) parts.push(`${atRisk.length} waiting too long`);
            await finishJob(jobId, { ok: checked + found, failed: errors.length, summary: parts.join(' · '), errors });
            return { checked, moved, found, cancelled: newlyCancelled.length, at_risk: atRisk.length };
        } catch (err) {
            await finishJob(jobId, { failed: 1, summary: err.message, errors: [{ error: err.message }] });
            throw err;
        }
    })().finally(() => { syncing = null; });
    return syncing;
}

/* ───────────────────────────── Shopify ───────────────────────────── */

async function shopifyOrder(shopifyId) {
    const id = restId(shopifyId);
    if (!id) throw new Error('This order has no Shopify id');
    const url = `https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/2026-04/orders/${id}.json`
        + '?fields=id,name,phone,email,created_at,shipping_address,billing_address,line_items,total_price,current_total_price,total_outstanding,financial_status,payment_gateway_names,fulfillments,tags,cancelled_at';
    let res;
    try {
        res = await require('../utils/shopify-fetch').shopifyFetch(url, { headers: { 'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN } });
    } catch (err) {
        throw new Error(`Couldn't reach Shopify to read the address (${err.message})`);
    }
    if (res.status === 404) throw Object.assign(new Error('Shopify no longer returns this order (older than 60 days?)'), { tooOld: true });
    if (!res.ok) throw new Error(`Shopify order request failed (${res.status})`);
    return (await res.json()).order;
}

async function shopifyGql(query, variables) {
    let res;
    try {
        res = await fetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/2026-04/graphql.json`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN },
            body: JSON.stringify({ query, variables }),
        });
    } catch (err) {
        throw new Error(`Couldn't reach Shopify (${err.message})`);
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.errors) {
        const msg = JSON.stringify(json.errors || json).slice(0, 300);
        if (/access|scope|denied|permission/i.test(msg)) throw new Error('The CRM\'s Shopify app cannot fulfil orders yet: it needs the write_merchant_managed_fulfillment_orders and write_fulfillments scopes');
        throw new Error(`Shopify: ${msg}`);
    }
    return json.data;
}

/**
 * Mark the order fulfilled with this AWB, or — when it already has a fulfilment carrying
 * `replacingAwb` — swap the tracking number on that fulfilment.
 */
async function shopifyFulfil(shopifyId, awb, { replacingAwb } = {}) {
    const gid = `gid://shopify/Order/${restId(shopifyId)}`;
    const tracking = { company: 'Delhivery', number: String(awb), url: trackingUrl(awb) };
    const d = await shopifyGql(`query($id: ID!) { order(id: $id) {
        fulfillments(first: 20) { id status trackingInfo { number } }
        fulfillmentOrders(first: 20) { nodes { id status } } } }`, { id: gid });
    const order = d?.order;
    if (!order) throw new Error('Order not found in Shopify');
    // Already carrying this number (Delhivery's own Shopify app may have put it there).
    if ((order.fulfillments || []).some(f => f.status !== 'CANCELLED' && (f.trackingInfo || []).some(t => t.number === String(awb)))) return 'already_has';
    const existing = (order.fulfillments || []).find(f => f.status !== 'CANCELLED'
        && (f.trackingInfo || []).some(t => replacingAwb && t.number === String(replacingAwb)));
    if (existing) {
        const r = await shopifyGql(`mutation($id: ID!, $t: FulfillmentTrackingInput!) {
            fulfillmentTrackingInfoUpdate(fulfillmentId: $id, trackingInfoInput: $t, notifyCustomer: false) { userErrors { message } } }`,
        { id: existing.id, t: tracking });
        const ue = r?.fulfillmentTrackingInfoUpdate?.userErrors || [];
        if (ue.length) throw new Error(ue.map(e => e.message).join('; '));
        return 'updated';
    }
    const open = (order.fulfillmentOrders?.nodes || []).filter(f => ['OPEN', 'IN_PROGRESS', 'SCHEDULED'].includes(f.status));
    if (!open.length) {
        if ((order.fulfillments || []).some(f => f.status !== 'CANCELLED')) return 'already_fulfilled';
        throw new Error('Nothing left to fulfil on this order in Shopify');
    }
    const r = await shopifyGql(`mutation($f: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $f) { fulfillment { id } userErrors { message } } }`,
    { f: { lineItemsByFulfillmentOrder: open.map(f => ({ fulfillmentOrderId: f.id })), notifyCustomer: false, trackingInfo: tracking } });
    const ue = r?.fulfillmentCreate?.userErrors || [];
    if (ue.length) throw new Error(ue.map(e => e.message).join('; '));
    return 'created';
}

/** Take back the fulfilment carrying this AWB, so the order is unfulfilled in Shopify again (nothing is emailed). */
async function shopifyUnfulfil(shopifyId, awb) {
    const gid = `gid://shopify/Order/${restId(shopifyId)}`;
    const d = await shopifyGql(`query($id: ID!) { order(id: $id) { fulfillments(first: 20) { id status trackingInfo { number } } } }`, { id: gid });
    if (!d?.order) throw new Error('Order not found in Shopify');
    const live = (d.order.fulfillments || []).filter(f => f.status !== 'CANCELLED');
    const mine = live.filter(f => (f.trackingInfo || []).some(t => t.number === String(awb)));
    for (const f of mine) {
        const r = await shopifyGql(`mutation($id: ID!) { fulfillmentCancel(id: $id) { userErrors { message } } }`, { id: f.id });
        const ue = r?.fulfillmentCancel?.userErrors || [];
        if (ue.length) throw new Error(ue.map(e => e.message).join('; '));
    }
    return { stillFulfilled: live.length > mine.length };
}

/**
 * Send the customer the "Shipped with tracking" WhatsApp again, with the new AWB. Returns a note
 * when it couldn't go (null when it went, or the message isn't set up).
 */
async function notifyNewTracking(shopifyId, awb) {
    try {
        const r = await require('./nl-automations').sendTrackingUpdate(shopifyId, awb);
        if (r?.status === 'sent') {
            await db.query('UPDATE shipments SET customer_notified_at = CURRENT_TIMESTAMP WHERE awb = $1', [String(awb)]);
            return null;
        }
        if (r?.status === 'failed') return `New tracking WhatsApp not sent: ${r.error}`;
        return r === null ? null : null;
    } catch (err) {
        return `New tracking WhatsApp not sent: ${err.message}`;
    }
}

/* ───────────────────────────── building a shipment ───────────────────────────── */

/** What the CRM would send for an order, before anyone has chosen a box. */
function orderFacts(o) {
    const a = o.shipping_address || o.billing_address || {};
    const items = (o.line_items || []).filter(li => (li.current_quantity ?? li.quantity) > 0);
    const qty = items.reduce((n, li) => n + (li.current_quantity ?? li.quantity), 0);
    const gateways = (o.payment_gateway_names || []).join(' ').toLowerCase();
    const outstanding = Number(o.total_outstanding) || 0;
    const isCod = outstanding > 0 || /cod|cash on delivery/.test(gateways) || o.financial_status === 'pending';
    const phone = digits(a.phone || o.phone).slice(-10);
    return {
        name: clean(a.name || [a.first_name, a.last_name].filter(Boolean).join(' ')),
        add: clean([a.address1, a.address2].filter(Boolean).join(', ')),
        city: clean(a.city), state: clean(a.province), pin: digits(a.zip).slice(0, 6),
        phone,
        payment_mode: isCod ? 'COD' : 'Prepaid',
        cod_amount: isCod ? (outstanding || Number(o.current_total_price ?? o.total_price) || 0) : 0,
        total_amount: Number(o.current_total_price ?? o.total_price) || 0,
        products_desc: items.map(li => `${li.title}${li.variant_title ? ` - ${li.variant_title}` : ''} x${li.current_quantity ?? li.quantity}`).join(', ').slice(0, 480),
        quantity: qty || 1,
        lines: items.map(li => ({ product_id: li.product_id ? String(li.product_id) : null, title: li.title, qty: li.current_quantity ?? li.quantity, grams: Number(li.grams) || 0 })),
        tags: o.tags || '',
    };
}

/**
 * Facts for re-making a parcel when Shopify can't supply the order (older than the app's 60 days,
 * or an exchange made in the portal): the cancelled shipment's own details, with the CRM's copy of
 * the order for products and phone. A portal-made parcel has no street address in the CRM, so the
 * team adds it with "Add details" (an override) first.
 */
function factsFromShipment(old, o) {
    let items = [];
    try { items = typeof o?.line_items_json === 'string' ? JSON.parse(o.line_items_json) : (o?.line_items_json || []); } catch { items = []; }
    const qty = items.reduce((n, li) => n + (Number(li.quantity) || 0), 0);
    const phone = digits(old.consignee_phone || (o?.phones || []).find(p => /^[6-9]\d{9}$/.test(digits(p).slice(-10))) || '').slice(-10);
    const cod = old.payment_mode === 'COD';
    return {
        name: clean(old.consignee_name), add: clean(old.consignee_address), city: clean(old.consignee_city),
        state: clean(old.consignee_state), pin: digits(old.consignee_pincode).slice(0, 6), phone,
        payment_mode: cod ? 'COD' : 'Prepaid', cod_amount: cod ? Number(old.cod_amount) || 0 : 0,
        total_amount: Number(old.total_amount) || Number(o?.total_price) || 0,
        products_desc: clean(old.products_desc) || items.map(li => `${li.title}${li.variant ? ` - ${li.variant}` : ''} x${li.quantity}`).join(', ').slice(0, 480) || 'Apparel',
        quantity: Number(old.pieces) || qty || 1,
        lines: items.map(li => ({ product_id: li.shopify_product_id ? String(li.shopify_product_id) : null, title: li.title, qty: Number(li.quantity) || 1, grams: 0 })),
        tags: '', from_shipment: true,
    };
}

/** Details changed in the CRM for an order before its AWB (see shipping_overrides). */
async function overrideFor(orderNumber) {
    return (await db.query('SELECT * FROM shipping_overrides WHERE order_number = $1', [orderOf(orderNumber)])).rows[0] || null;
}
/** Pieces in a product line like "Doom Tee - S x2, Mask x1" (no "x" means one). */
function piecesIn(desc) {
    const parts = String(desc || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!parts.length) return null;
    return parts.reduce((n, p) => n + (Number(p.match(/\bx\s*(\d+)\s*$/i)?.[1]) || 1), 0);
}

function withOverride(facts, ov) {
    if (!ov) return facts;
    if (ov.collect_amount != null) {
        const n = Number(ov.collect_amount);
        facts = { ...facts, payment_mode: n > 0 ? 'COD' : 'Prepaid', cod_amount: n };
    }
    const qty = Number(ov.quantity) > 0 ? Number(ov.quantity) : ov.products_desc ? piecesIn(ov.products_desc) : null;
    return {
        ...facts,
        quantity: qty || facts.quantity,
        name: ov.name || facts.name, phone: ov.phone || facts.phone, add: ov.address || facts.add,
        city: ov.city || facts.city, state: ov.state || facts.state, pin: ov.pincode || facts.pin,
        products_desc: ov.products_desc || facts.products_desc,
        mode_override: ['Express', 'Surface'].includes(ov.shipping_mode) ? ov.shipping_mode : null,
        edited: (ov.name || ov.phone || ov.address || ov.city || ov.state || ov.pincode || ov.products_desc)
            ? { by: ov.updated_by, at: ov.updated_at, note: ov.note || null } : facts.edited,
    };
}

/**
 * Save delivery details for an order that has no AWB yet. Blank fields keep Shopify's. All blank
 * removes the change.
 */
async function saveOverride(orderNumber, fields = {}, actor) {
    const num = orderOf(orderNumber);
    if (!num) throw Object.assign(new Error('Which order?'), { status: 400 });
    const v = {
        name: clean(fields.name).slice(0, 120) || null,
        phone: fields.phone ? digits(fields.phone).slice(-10) : null,
        address: clean(fields.address ?? fields.add).slice(0, 400) || null,
        city: clean(fields.city).slice(0, 80) || null, state: clean(fields.state).slice(0, 80) || null,
        pincode: fields.pincode ? digits(fields.pincode).slice(0, 6) : null,
        products_desc: clean(fields.products_desc).slice(0, 480) || null,
        note: clean(fields.note).slice(0, 300) || null,
    };
    if (v.phone && !/^[6-9]\d{9}$/.test(v.phone)) throw Object.assign(new Error('That phone number isn\'t a valid mobile'), { status: 400 });
    if (v.pincode && !/^[1-9]\d{5}$/.test(v.pincode)) throw Object.assign(new Error('That pincode isn\'t valid'), { status: 400 });
    if (v.address && v.address.length < 8) throw Object.assign(new Error('That address is too short'), { status: 400 });
    if (!Object.entries(v).some(([k, x]) => k !== 'note' && x)) {
        // Only the delivery details are cleared: a Surface / Express choice on the order stays.
        await db.query(`DELETE FROM shipping_overrides WHERE order_number = $1 AND shipping_mode IS NULL AND collect_amount IS NULL`, [num]);
        await db.query(`UPDATE shipping_overrides SET name = NULL, phone = NULL, address = NULL, city = NULL, state = NULL, pincode = NULL,
                               products_desc = NULL, note = NULL, updated_by = $2, updated_at = CURRENT_TIMESTAMP WHERE order_number = $1`, [num, actor || null]);
        return null;
    }
    return (await db.query(
        `INSERT INTO shipping_overrides (order_number, name, phone, address, city, state, pincode, products_desc, note, updated_by, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CURRENT_TIMESTAMP)
         ON CONFLICT (order_number) DO UPDATE SET name = $2, phone = $3, address = $4, city = $5, state = $6, pincode = $7,
                products_desc = $8, note = $9, updated_by = $10, updated_at = CURRENT_TIMESTAMP
         RETURNING *`, [num, v.name, v.phone, v.address, v.city, v.state, v.pincode, v.products_desc, v.note, actor || null])).rows[0];
}

/**
 * Change only the given fields of an order's saved details: a new size keeps an address changed
 * earlier, and the other way round. A field sent blank is cleared; a new address doesn't keep the
 * old one's city, state or pincode.
 */
async function patchOverride(orderNumber, fields = {}, actor) {
    const had = await overrideFor(orderNumber) || {};
    const moved = clean(fields.address ?? fields.add);
    const keep = ['name', 'phone', 'products_desc', ...(moved ? [] : ['address', 'city', 'state', 'pincode'])];
    const next = { ...fields };
    for (const k of keep) if (next[k] === undefined && !(k === 'address' && next.add !== undefined)) next[k] = had[k] ?? undefined;
    return saveOverride(orderNumber, next, actor);
}

/**
 * Change what the courier collects on delivery, from a support ticket (an amount dispute). 0 makes
 * the parcel prepaid. With an AWB it goes to Delhivery, which takes it until the parcel is out for
 * delivery; either way it is kept for the order, so an AWB made (or made again) later carries it.
 */
async function setCollectable(orderNumber, amount, actor) {
    const num = orderOf(orderNumber);
    if (!num) throw Object.assign(new Error('The ticket needs an order number first'), { status: 400 });
    const n = Math.round(Number(amount) * 100) / 100;
    if (amount === '' || amount === null || !Number.isFinite(n) || n < 0 || n > 100000) throw Object.assign(new Error('Enter the amount to collect, or 0 for nothing'), { status: 400 });
    const ship = (await db.query(
        `SELECT * FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward' AND bucket <> 'cancelled'
          ORDER BY COALESCE(manifested_at, created_at) DESC LIMIT 1`, [num])).rows[0];
    if (!ship) {
        const sr = await require('./sr-parcel').srParcel(num);
        if (sr) throw Object.assign(new Error(`${num} is booked through ${sr.label} (AWB ${sr.awb}): change the amount in Shiprocket, it can't be changed from here.`), { status: 409 });
    } else if (!['waiting_pickup', 'in_transit', 'ndr', 'out_for_delivery'].includes(ship.bucket)) {
        throw Object.assign(new Error(`AWB ${ship.awb} is ${ship.bucket.replace(/_/g, ' ')}: the amount can't be changed any more.`), { status: 409 });
    }
    const mode = n > 0 ? 'COD' : 'Prepaid';
    const warnings = [];
    if (ship) {
        try { await dlv.edit(ship.awb, { pt: n > 0 ? 'COD' : 'Pre-paid', cod: n }); }
        catch (err) { throw Object.assign(new Error(`Delhivery didn't take the new amount: ${err.message}`), { status: 502 }); }
        // Delhivery can answer "done" and keep the old value, so read it back.
        const seen = await dlv.track([ship.awb]).then(r => r[0]?.CODAmount).catch(() => undefined);
        if (seen !== undefined && Math.abs((Number(seen) || 0) - n) > 0.5) {
            warnings.push(`Delhivery still shows ₹${Number(seen) || 0} on AWB ${ship.awb}. Check it in the Delhivery portal before it is delivered.`);
        } else {
            await db.query('UPDATE shipments SET payment_mode = $2, cod_amount = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [ship.id, mode, n]);
        }
        if (ship.bucket === 'waiting_pickup') warnings.push('If the label is already printed, print it again: it shows the old amount.');
    }
    await db.query(`INSERT INTO shipping_overrides (order_number, collect_amount, updated_by, updated_at) VALUES ($1,$2,$3,CURRENT_TIMESTAMP)
                    ON CONFLICT (order_number) DO UPDATE SET collect_amount = $2, updated_by = $3, updated_at = CURRENT_TIMESTAMP`, [num, n, actor || null]);
    return { order: num, amount: n, awb: ship?.awb || null, before: ship ? Number(ship.cod_amount) || 0 : null, warnings };
}

/**
 * A customer asked to change their delivery details (address, phone, size…). Before an AWB the
 * change is kept in the CRM and used when the AWB is made; with an AWB still waiting for pickup it
 * goes to Delhivery; once Delhivery has picked the parcel up it is too late, and this says so.
 */
async function changeForCustomer(orderNumber, fields = {}, actor) {
    const num = orderOf(orderNumber);
    if (!num) throw Object.assign(new Error('The ticket needs an order number first'), { status: 400 });
    const live = (await db.query(
        `SELECT * FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward' AND bucket <> 'cancelled'
          ORDER BY COALESCE(manifested_at, created_at) DESC LIMIT 1`, [num])).rows[0];
    if (!live) {
        const sr = await require('./sr-parcel').srParcel(num);
        if (sr) throw Object.assign(new Error(`${num} is booked through ${sr.label} (AWB ${sr.awb}): change it in Shiprocket, it can't be changed from here.`), { status: 409 });
        const saved = await patchOverride(num, fields, actor);
        return { applied: 'crm', message: saved ? `Saved. ${num} has no AWB yet, so these details are used when it is shipped.` : 'Changes removed.' };
    }
    if (live.bucket !== 'waiting_pickup') {
        throw Object.assign(new Error(`Delhivery has already picked up ${num} (AWB ${live.awb}, ${live.status || live.bucket}). It can't be changed from here now: ask Delhivery support, or arrange a return.`), { status: 409 });
    }
    if (fields.pincode && digits(fields.pincode) !== String(live.consignee_pincode || '')) {
        throw Object.assign(new Error(`A new pincode needs a new AWB: cancel AWB ${live.awb} in Shipping and re-create it with the new address.`), { status: 409 });
    }
    const body = {};
    if (fields.name) body.name = fields.name;
    if (fields.phone) body.phone = fields.phone;
    const add = [clean(fields.address ?? fields.add), clean(fields.city), clean(fields.state)].filter(Boolean).join(', ');
    if (clean(fields.address ?? fields.add)) body.add = add;
    // New products can't be edited onto an AWB (Delhivery accepts the edit but the label and the
    // piece count keep the old items, checked 7 Dec 2026): the AWB is made again with them.
    if (clean(fields.products_desc) && clean(fields.products_desc) !== clean(live.products_desc)) {
        const r = await remakeWithItems(live.id, { products_desc: fields.products_desc, name: body.name, phone: body.phone, add: body.add }, actor);
        return { applied: 'delhivery', awb: r.awb, old_awb: r.old_awb, remade: true, message: `New AWB ${r.awb} made with the new items (AWB ${r.old_awb} cancelled). Swap the label if the parcel is packed.` };
    }
    if (!Object.keys(body).length) return { applied: 'delhivery', awb: live.awb, message: 'Nothing to change.' };
    await editOne(live.id, body, actor);
    return { applied: 'delhivery', awb: live.awb, message: `Changed with Delhivery on AWB ${live.awb}.` };
}

/**
 * Freight for each shipment, from Delhivery's rate calculator: the weight Delhivery charged (or
 * ours), the zone, the COD fee. A few dozen per sync, newest first; needs the warehouse pincode.
 */
async function fillCharges(s, limit = 60) {
    if (!/^\d{6}$/.test(String(s.origin_pincode || ''))) return 0;
    const rows = (await db.query(
        `SELECT s.id, s.consignee_pincode, s.weight_g, s.charged_weight_g, s.payment_mode, s.cod_amount, s.shipping_mode, s.products_desc,
                o.line_items_json
           FROM shipments s LEFT JOIN orders o ON o.order_number = s.order_number
          WHERE s.consignee_pincode ~ '^[1-9][0-9]{5}$' AND COALESCE(s.direction, 'forward') = 'forward'
            AND (s.charge_checked_at IS NULL
                 OR (s.charged_weight_g IS NOT NULL AND s.charge_checked_at < s.updated_at AND s.bucket NOT IN ('delivered','cancelled','rto_returned')))
          ORDER BY s.id DESC LIMIT $1`, [limit])).rows;
    let n = 0;
    for (const r of rows) {
        let lines = [];
        try { lines = JSON.parse(r.line_items_json || '[]'); } catch { lines = []; }
        const pieces = lines.reduce((t, l) => t + (Number(l.quantity) || 1), 0) || 1;
        const grams = r.charged_weight_g || r.weight_g || (s.default_item_g || 300) * pieces;
        try {
            const c = await dlv.charges({ originPin: s.origin_pincode, destPin: r.consignee_pincode, grams,
                mode: r.shipping_mode === 'Express' ? 'E' : 'S', paymentType: r.payment_mode === 'COD' ? 'COD' : 'Pre-paid',
                cod: r.payment_mode === 'COD' ? Number(r.cod_amount) || 0 : 0 });
            await db.query(`UPDATE shipments SET charge_estimate = $2, charge_zone = $3, charge_cod = $4, pieces = $5, charge_checked_at = CURRENT_TIMESTAMP WHERE id = $1`,
                [r.id, c?.total ?? null, c?.zone || null, c?.cod ?? null, pieces]);
            n++;
        } catch {
            await db.query('UPDATE shipments SET charge_checked_at = CURRENT_TIMESTAMP WHERE id = $1', [r.id]);
        }
    }
    return n;
}

function problemsOf(f) {
    const p = [];
    if (!f.name) p.push('name missing');
    if (!f.add || f.add.length < 8) p.push('address missing or too short');
    if (!/^[1-9]\d{5}$/.test(f.pin)) p.push(`pincode "${f.pin || '—'}" isn't valid`);
    if (!/^[6-9]\d{9}$/.test(f.phone)) p.push(`phone "${f.phone || '—'}" isn't a valid mobile`);
    return p;
}

/* ───────────────────────────── packing ───────────────────────────── */

const DAY = 86400000;
const typeCache = new Map();        // product id → { type, at }
let catalogCache = null;            // { at, products }

/** Shopify product types for these product ids, from a day-long cache. */
async function productTypes(ids) {
    const want = [...new Set(ids.filter(Boolean).map(String))];
    const missing = want.filter(id => !typeCache.has(id) || Date.now() - typeCache.get(id).at > DAY);
    for (let i = 0; i < missing.length; i += 100) {
        const group = missing.slice(i, i + 100);
        try {
            const d = await shopifyGql(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { id productType } } }`,
                { ids: group.map(id => `gid://shopify/Product/${id}`) });
            for (const n of d?.nodes || []) if (n?.id) typeCache.set(restId(n.id), { type: n.productType || '', at: Date.now() });
        } catch { /* type rules just won't match; product rules and the default still apply */ }
    }
    return new Map(want.map(id => [id, typeCache.get(id)?.type || '']));
}

/** Every product and product type in Shopify, for the packing rules in settings. */
async function catalog({ fresh = false } = {}) {
    if (!fresh && catalogCache && Date.now() - catalogCache.at < 10 * 60000) return catalogCache;
    const products = [];
    let after = null;
    for (let page = 0; page < 20; page++) {
        const d = await shopifyGql(`query($after: String) { products(first: 250, after: $after, sortKey: TITLE) {
            nodes { id title productType status } pageInfo { hasNextPage endCursor } } }`, { after });
        for (const n of d.products.nodes) {
            const id = restId(n.id);
            products.push({ id, title: n.title, type: n.productType || '', status: n.status });
            typeCache.set(id, { type: n.productType || '', at: Date.now() });
        }
        if (!d.products.pageInfo.hasNextPage) break;
        after = d.products.pageInfo.endCursor;
    }
    const types = [...new Set(products.map(p => p.type).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    catalogCache = { at: Date.now(), products, types };
    return catalogCache;
}

const volume = (b) => (Number(b.l) || 0) * (Number(b.b) || 0) * (Number(b.h) || 0);
// A box always outranks a polybag; within a kind, the bigger one wins.
const rank = (b) => (b.kind === 'box' ? 1e9 : 0) + volume(b);

/**
 * The packaging and weight an order needs, from the packing rules. Each piece gets the packaging
 * its product (or else its product type) asks for, or the default. The order goes in the biggest
 * of those; if there are more pieces than that holds, the next size up that holds them all.
 * Weight is the empty packaging plus every piece (rule weight, else Shopify's, else the default).
 */
/**
 * Which mode an order ships by, before anyone chooses in the drawer: Surface or Express set on the
 * order by the team, else Express when any item matches an Express rule (a product, or a product
 * type), else the default. Returns { mode, why, source: 'order' | 'rule' | 'default' }.
 */
function modeOf(lines, override, s, types) {
    if (override === 'Express' || override === 'Surface') return { mode: override, why: `set to ${override} on the order`, source: 'order' };
    for (const r of s.mode_rules || []) {
        const hit = (lines || []).some(l => (r.match === 'product'
            ? String(l.product_id || '') === r.value
            : (types.get(String(l.product_id || '')) || '').toLowerCase() === r.value.toLowerCase()));
        if (hit) return { mode: 'Express', why: `Express rule "${r.label || r.value}"`, source: 'rule' };
    }
    return { mode: s.default_mode || 'Surface', why: 'default mode', source: 'default' };
}
async function modeFor(facts, s) {
    const types = (s.mode_rules || []).some(r => r.match === 'type') ? await productTypes((facts.lines || []).map(l => l.product_id)) : new Map();
    return modeOf(facts.lines, facts.mode_override, s, types);
}
/** Modes for many orders at once (the Pending AWB list): order number → { mode, why, source }. */
async function modesForOrders(orders) {
    const s = await getSettings();
    const nums = orders.map(o => o.order_number);
    const ov = new Map((await db.query(`SELECT order_number, shipping_mode FROM shipping_overrides WHERE order_number = ANY($1) AND shipping_mode IS NOT NULL`, [nums]))
        .rows.map(r => [r.order_number, r.shipping_mode]));
    const linesOf = (o) => { try { return (JSON.parse(o.line_items_json || '[]') || []).map(li => ({ product_id: li.shopify_product_id ? String(li.shopify_product_id) : null })); } catch { return []; } };
    const all = orders.map(o => [o, linesOf(o)]);
    const types = (s.mode_rules || []).some(r => r.match === 'type') ? await productTypes(all.flatMap(([, l]) => l.map(x => x.product_id))) : new Map();
    return new Map(all.map(([o, l]) => [o.order_number, modeOf(l, ov.get(o.order_number), s, types)]));
}
/** Set Surface or Express on orders (no AWB yet), or 'auto' to go back to the rules. */
async function setModes(orderNumbers, mode, actor) {
    const nums = [...new Set(orderNumbers.map(n => orderOf(n)).filter(Boolean))].slice(0, 500);
    if (!nums.length) throw Object.assign(new Error('Choose the orders'), { status: 400 });
    const m = mode === 'Express' || mode === 'Surface' ? mode : null;
    if (m) {
        await db.query(
            `INSERT INTO shipping_overrides (order_number, shipping_mode, updated_by, updated_at)
             SELECT x, $2, $3, CURRENT_TIMESTAMP FROM unnest($1::text[]) x
             ON CONFLICT (order_number) DO UPDATE SET shipping_mode = $2, updated_by = $3, updated_at = CURRENT_TIMESTAMP`, [nums, m, actor || null]);
    } else {
        await db.query(`UPDATE shipping_overrides SET shipping_mode = NULL, updated_by = $2, updated_at = CURRENT_TIMESTAMP WHERE order_number = ANY($1)`, [nums, actor || null]);
        await db.query(`DELETE FROM shipping_overrides WHERE order_number = ANY($1) AND shipping_mode IS NULL AND collect_amount IS NULL
                          AND name IS NULL AND phone IS NULL AND address IS NULL AND city IS NULL AND state IS NULL AND pincode IS NULL AND products_desc IS NULL`, [nums]);
    }
    return { updated: nums.length, mode: m || 'auto' };
}

async function packFor(facts, s) {
    const lines = facts.lines || [];
    const types = await productTypes(lines.map(l => l.product_id));
    const byKey = new Map(s.boxes.map(b => [b.key, b]));

    // Whole-order rules first: "a hoodie and a mask", "any 3 pieces"…
    const pieceCount = lines.reduce((t, l) => t + (Number(l.qty) || 1), 0);
    const qtyOf = (w) => lines.reduce((t, l) => {
        const hit = w.match === 'product' ? l.product_id === w.value : (types.get(l.product_id) || '').toLowerCase() === w.value.toLowerCase();
        return t + (hit ? (Number(l.qty) || 1) : 0);
    }, 0);
    const weightOf = (l) => {
        const type = (types.get(l.product_id) || '').toLowerCase();
        const rule = s.pack_rules.find(r => r.match === 'product' && r.value === l.product_id)
            || s.pack_rules.find(r => r.match === 'type' && type && r.value.toLowerCase() === type);
        return (rule?.item_g || l.grams || s.default_item_g) * (Number(l.qty) || 1);
    };
    for (const r of s.combo_rules || []) {
        const box = byKey.get(r.box);
        if (!box || !lines.length) continue;
        if (r.items_min && pieceCount < r.items_min) continue;
        if (r.items_max && pieceCount > r.items_max) continue;
        if (!(r.when || []).every(w => qtyOf(w) >= (w.min_qty || 1))) continue;
        const itemsG = Math.round(lines.reduce((t, l) => t + weightOf(l), 0));
        const weight = r.weight_g || Math.max(50, Math.round((Number(box.pack_g) || 0) + itemsG));
        return { box: box.key, weight_g: weight, items_g: r.weight_g ? Math.max(0, r.weight_g - (Number(box.pack_g) || 0)) : itemsG,
            pieces: pieceCount, why: `rule "${r.label || 'combination'}"` };
    }
    const fallback = byKey.get(s.default_box) || s.boxes[0];
    let need = null, needFor = null, itemsG = 0, pieces = 0;
    for (const l of lines) {
        const type = (types.get(l.product_id) || '').toLowerCase();
        const rule = s.pack_rules.find(r => r.match === 'product' && r.value === l.product_id)
            || s.pack_rules.find(r => r.match === 'type' && type && r.value.toLowerCase() === type);
        const box = (rule?.box && byKey.get(rule.box)) || fallback;
        const qty = Number(l.qty) || 1;
        pieces += qty;
        itemsG += (rule?.item_g || l.grams || s.default_item_g) * qty;
        if (!need || rank(box) > rank(need)) { need = box; needFor = rule?.box ? l.title : null; }
    }
    if (!need) need = fallback;
    const why = [];
    if (needFor) why.push(`${needFor} goes in a ${need.name.toLowerCase()}`);
    let box = need;
    if (pieces > (Number(need.max_items) || 1)) {
        const bigger = s.boxes.filter(b => rank(b) >= rank(need) && (Number(b.max_items) || 1) >= pieces).sort((a, b) => rank(a) - rank(b))[0]
            || [...s.boxes].sort((a, b) => (Number(b.max_items) || 1) - (Number(a.max_items) || 1))[0];
        if (bigger && bigger.key !== need.key) why.push(`${pieces} pieces don't fit a ${need.name.toLowerCase()}`);
        box = bigger || need;
    }
    if (!why.length) why.push(lines.length ? 'default packaging' : 'no items found');
    const weight = Math.max(50, Math.round((Number(box.pack_g) || 0) + itemsG));
    return { box: box.key, weight_g: weight, items_g: Math.round(itemsG), pieces, why: why.join('; ') };
}

/** The Delhivery payload for one order, with whatever the packer chose on top. */
function payloadFor(facts, choice, s, delhiveryOrder, pack) {
    const box = s.boxes.find(b => b.key === choice.box) || s.boxes.find(b => b.key === pack?.box) || s.boxes[0];
    const grams = Math.round(Number(choice.weight_g) || ((Number(box.pack_g) || 0) + (pack?.items_g ?? s.default_item_g)));
    const mode = ['Prepaid', 'COD', 'Pickup'].includes(choice.payment_mode) ? choice.payment_mode : facts.payment_mode;
    const cod = mode === 'COD' ? Number(choice.cod_amount ?? facts.cod_amount) || 0 : 0;
    const r = s.return_address || {};
    return {
        box, grams, mode, cod,
        payload: {
            name: facts.name, add: facts.add, pin: facts.pin, city: facts.city, state: facts.state, country: 'India',
            phone: facts.phone, order: delhiveryOrder, payment_mode: mode,
            cod_amount: mode === 'COD' ? String(cod) : '', total_amount: String(facts.total_amount),
            products_desc: facts.products_desc, quantity: String(facts.quantity), hsn_code: '',
            weight: String(grams),
            shipment_length: String(Number(choice.length_cm) || box.l),
            shipment_width: String(Number(choice.width_cm) || box.b),
            shipment_height: String(Number(choice.height_cm) || box.h),
            shipping_mode: ['Express', 'Surface'].includes(choice.shipping_mode) ? choice.shipping_mode : (s.default_mode || 'Surface'),
            seller_name: s.seller_name || 'Normless', seller_add: r.address || '', seller_inv: '',
            return_name: r.name || '', return_add: r.address || '', return_city: r.city || '', return_state: r.state || '',
            return_pin: r.pincode || '', return_phone: r.phone || '', return_country: r.address ? 'India' : '',
            waybill: '', order_date: null, address_type: '',
        },
    };
}

/** Preview for the drawer: the order's facts, problems, serviceability and charge. */
async function quote(orderNumber, choice = {}) {
    const s = await getSettings();
    const o = (await db.query('SELECT shopify_id, on_hold, shopify_hold, held_by, hold_reason FROM orders WHERE order_number = $1', [orderNumber])).rows[0];
    if (!o) throw Object.assign(new Error(`Order ${orderNumber} isn't in the CRM`), { status: 404 });
    const facts = withOverride(orderFacts(await shopifyOrder(o.shopify_id)), await overrideFor(orderNumber));
    const pack = await packFor(facts, s);
    // Surface / Express: chosen in the drawer, else set on the order, else the Express rules.
    const auto = await modeFor(facts, s);
    const ship = ['Express', 'Surface'].includes(choice.shipping_mode) ? choice.shipping_mode : auto.mode;
    choice = { ...choice, shipping_mode: ship };
    const { grams, mode, cod, box } = payloadFor(facts, choice, s, orderNumber, pack);
    const out = { order_number: orderNumber, facts, problems: problemsOf(facts), suggested: pack, box: box.key, weight_g: grams, payment_mode: mode, cod_amount: cod,
        shipping_mode: ship, mode_auto: auto };
    // Delhivery may already have an AWB for it from the portal that the sync hasn't seen yet.
    try { await refreshFromDelhivery([orderNumber]); } catch (e) { out.check_error = `Couldn't check Delhivery for an existing AWB (${e.message})`; }
    try { out.pincode = /^\d{6}$/.test(facts.pin) ? await dlv.pincode(facts.pin) : null; } catch (e) { out.pincode_error = e.message; }
    if (out.pincode?.serviceable && mode === 'COD' && !out.pincode.cod) out.problems.push('Delhivery has no COD at this pincode');
    if (out.pincode && !out.pincode.serviceable) out.problems.push('Delhivery doesn\'t deliver to this pincode');
    if (s.origin_pincode && /^\d{6}$/.test(facts.pin)) {
        try {
            out.charge = await dlv.charges({ originPin: s.origin_pincode, destPin: facts.pin, grams, mode: choice.shipping_mode === 'Express' ? 'E' : 'S', paymentType: mode === 'COD' ? 'COD' : 'Pre-paid', cod });
        } catch (e) { out.charge_error = e.message; }
    }
    const active = await activeAwb(orderNumber);
    if (active) out.problems.push(alreadyHas(active));
    if (o.on_hold) out.problems.push(holdText(o));
    return out;
}

/**
 * What making these AWBs will take from the Delhivery wallet, by Delhivery's own rate call. The API
 * has no wallet balance, so the team checks it on Delhivery against this figure. Uses the CRM's
 * copy of the orders. `orders` = order numbers, `shipments` = parcel ids being re-made,
 * `parcels` = [{ pin, weight_g, cod }] for manual ones.
 */
async function estimate({ orders = [], shipments = [], parcels = [], weight_g } = {}) {
    const s = await getSettings();
    if (!/^\d{6}$/.test(String(s.origin_pincode || ''))) throw Object.assign(new Error('Set the origin pincode in Shipping settings to estimate charges'), { status: 400 });
    const jobs = parcels.slice(0, 50).map(p => ({ pin: clean(p.pin), grams: Number(p.weight_g) || s.default_item_g, mode: 'Surface', cod: Number(p.cod) || 0 }));

    if (shipments.length) {
        const rows = (await db.query('SELECT consignee_pincode, weight_g, payment_mode, cod_amount, shipping_mode FROM shipments WHERE id = ANY($1)', [shipments.slice(0, 500)])).rows;
        for (const r of rows) jobs.push({ pin: r.consignee_pincode, grams: Number(r.weight_g) || s.default_item_g, mode: r.shipping_mode, cod: r.payment_mode === 'COD' ? Number(r.cod_amount) || 0 : 0 });
    }

    const nums = [...new Set(orders.map(clean).filter(Boolean))].slice(0, 500);
    if (nums.length) {
        const rows = (await db.query(
            `SELECT o.order_number, o.ship_pincode, o.financial_status, o.total_price, o.line_items_json, ov.pincode,
                    (SELECT x.consignee_pincode FROM shipments x WHERE x.order_number = o.order_number ORDER BY x.id DESC LIMIT 1) AS old_pin
               FROM orders o LEFT JOIN shipping_overrides ov ON ov.order_number = o.order_number WHERE o.order_number = ANY($1)`, [nums])).rows;
        const modes = await modesForOrders(rows);
        for (const o of rows) {
            let li = [];
            try { li = JSON.parse(o.line_items_json || '[]') || []; } catch { li = []; }
            const lines = li.filter(x => Number(x.quantity) > 0).map(x => ({ product_id: x.shopify_product_id ? String(x.shopify_product_id) : null, title: x.title, qty: Number(x.quantity) || 1, grams: 0 }));
            const pack = await packFor({ lines }, s);
            const cod = String(o.financial_status || '').toLowerCase() === 'pending' ? Number(o.total_price) || 0 : 0;
            jobs.push({ pin: clean(o.pincode || o.ship_pincode || o.old_pin), grams: Number(weight_g) || pack.weight_g, mode: modes.get(o.order_number)?.mode, cod });
        }
    }

    // Many parcels share a pincode and weight: ask once for each.
    const asked = new Map();
    const rate = (j) => {
        const key = [j.pin, j.grams, j.mode, j.cod ? 1 : 0].join('|');
        if (!asked.has(key)) {
            asked.set(key, !/^\d{6}$/.test(j.pin || '') ? Promise.resolve(null)
                : dlv.charges({ originPin: s.origin_pincode, destPin: j.pin, grams: Math.round(j.grams), mode: j.mode === 'Express' ? 'E' : 'S', paymentType: j.cod ? 'COD' : 'Pre-paid', cod: j.cod }).catch(() => null));
        }
        return asked.get(key);
    };
    let total = 0, known = 0;
    for (let i = 0; i < jobs.length; i += 5) {
        for (const c of await Promise.all(jobs.slice(i, i + 5).map(rate))) if (c?.total) { total += c.total; known++; }
    }
    // Parcels it couldn't price count as the average of the others.
    const count = Math.max(jobs.length, nums.length + shipments.length + parcels.length);
    const unknown = count - known;
    if (known && unknown) total += (total / known) * unknown;
    return { count, known, unknown, total: Math.ceil(total) };
}

/** Why an order on hold can't ship, and who can release it. */
function holdText(o) {
    if (o.held_by || o.hold_reason) {
        return `on hold in the CRM${o.held_by ? ` by ${o.held_by}` : ''}${o.hold_reason ? ` (${o.hold_reason})` : ''}; release it on the On hold list to ship it`;
    }
    return 'on hold in Shopify (usually a return waiting for a decision); it can ship once released';
}

/**
 * The team holds orders a customer or the AI agent asked to stop (an address being sorted out,
 * a size swap): they leave Pending AWB, can't get an AWB and the packing bench refuses them,
 * until someone releases them. Only orders still waiting for an AWB; one with an AWB has to be
 * cancelled first, and once Delhivery has picked it up a hold can't stop it.
 */
async function holdOrders(orderNumbers, reason, actor) {
    const why = clean(reason).slice(0, 300);
    if (!why) throw Object.assign(new Error('Say why the order is on hold'), { status: 400 });
    const held = [], errors = [];
    for (const num of [...new Set(orderNumbers.map(clean).filter(Boolean))].slice(0, 200)) {
        const o = (await db.query('SELECT order_number, cancelled_at, fulfillment_status FROM orders WHERE order_number = $1', [num])).rows[0];
        if (!o) { errors.push({ order_number: num, error: 'isn\'t in the CRM' }); continue; }
        if (o.cancelled_at) { errors.push({ order_number: num, error: 'is cancelled' }); continue; }
        if (['FULFILLED', 'RESTOCKED'].includes(String(o.fulfillment_status || '').toUpperCase())) { errors.push({ order_number: num, error: 'has already shipped' }); continue; }
        const active = await activeAwb(num);
        if (active) { errors.push({ order_number: num, error: `${alreadyHas(active)}; cancel that shipment first if it hasn't been picked up` }); continue; }
        await db.query(`UPDATE orders SET held_at = now(), held_by = $2, hold_reason = $3, on_hold = true WHERE order_number = $1`, [num, actor, why]);
        held.push(num);
    }
    return { held, errors };
}

/** Lift the team's hold. A hold Shopify placed stays until Shopify releases it. */
async function releaseOrders(orderNumbers) {
    const nums = [...new Set(orderNumbers.map(clean).filter(Boolean))].slice(0, 200);
    const r = await db.query(
        `UPDATE orders SET held_at = NULL, held_by = NULL, hold_reason = NULL, on_hold = COALESCE(shopify_hold, false)
          WHERE order_number = ANY($1) AND held_at IS NOT NULL RETURNING order_number, on_hold`, [nums]);
    return { released: r.rows.filter(x => !x.on_hold).map(x => x.order_number), still_held_in_shopify: r.rows.filter(x => x.on_hold).map(x => x.order_number) };
}

/** A live AWB to the customer for this order, if there is one (other than `exceptId`). */
async function activeAwb(orderNumber, exceptId = null) {
    return (await db.query(
        `SELECT awb, created_via FROM shipments
          WHERE order_number = $1 AND bucket NOT IN ('cancelled', 'rto_returned') AND COALESCE(direction, 'forward') = 'forward'
            AND ($2::int IS NULL OR id <> $2) ORDER BY id DESC LIMIT 1`, [orderNumber, exceptId])).rows[0] || null;
}
const alreadyHas = (a) => `already has AWB ${a.awb}${a.created_via === 'portal' ? ' (made in the Delhivery portal)' : ''}`;

/**
 * Ask Delhivery what it holds for these orders right now and record it. While the portal is
 * still in use, an order can be manifested there minutes before someone ships it here; the
 * 30-minute sync would be too late to stop a second AWB.
 */
async function refreshFromDelhivery(orderNumbers) {
    const list = [...new Set(orderNumbers.map(clean).filter(Boolean))];
    if (!list.length) return;
    // Also any copy cloned in the portal ("13143A", "13143B"…), which links itself to the original.
    const refs = [...list, ...list.flatMap(n => [1, 2, 3].map(i => remakeRef(n, i)))];
    for (const S of await dlv.trackByOrder(refs)) {
        const r = await applyTracking(S, { createdVia: 'portal' });
        if (r?.row && r.was) await linkRemake(r.row);
    }
    for (const n of list) lookedUp.set(n, Date.now());
}

/**
 * Create shipments. `items` = [{ order_number, box, weight_g, payment_mode, cod_amount,
 * shipping_mode, length_cm…, recreate_of }]. Every order is checked first; the ones that pass go
 * to Delhivery in one call. Labels are fetched straight after, and Shopify is told last.
 */
async function createMany(items, { actor, kind = 'create' } = {}) {
    const s = await getSettings();
    if (!s.pickup_location) throw Object.assign(new Error('Set the pickup location in Shipping settings first'), { status: 400 });
    const jobId = await startJob(kind, kind === 'recreate' ? `Re-create auto-cancelled · ${items.length}` : kind === 'reship' ? `Reship ${items.map(i => i.order_number).join(', ')}` : `Get AWB · ${items.length} order${items.length > 1 ? 's' : ''}`, actor, items.length);
    const errors = [];
    const ready = [];
    try {
        await refreshFromDelhivery(items.map(it => it.order_number));
    } catch (err) {
        const msg = `Couldn't check Delhivery for existing AWBs (${err.message}). Nothing was created, to avoid duplicates.`;
        await finishJob(jobId, { failed: items.length, summary: msg, errors: [{ error: msg }] });
        throw Object.assign(new Error(msg), { status: 502 });
    }

    for (const it of items) {
        const orderNumber = clean(it.order_number);
        try {
            const o = (await db.query('SELECT shopify_id, cancelled_at, on_hold, shopify_hold, held_by, hold_reason, line_items_json, phones, total_price FROM orders WHERE order_number = $1', [orderNumber])).rows[0];
            const old = it.recreate_of ? (await db.query('SELECT * FROM shipments WHERE id = $1', [it.recreate_of])).rows[0] : null;
            // A re-make can go without the CRM's order (an exchange made in the portal): the old parcel has the details.
            if (!o && !old) throw new Error('order isn\'t in the CRM');
            if (o?.cancelled_at) throw new Error('order is cancelled in Shopify');
            // Held in Shopify (usually a return waiting for a decision) or by the team: it ships once released.
            if (o?.on_hold) throw new Error(holdText(o));
            const active = await activeAwb(orderNumber, old?.id || null);
            if (active) throw new Error(alreadyHas(active));
            let so = null;
            if (o?.shopify_id) {
                try { so = await shopifyOrder(o.shopify_id); } catch (err) { if (!(old && err.tooOld)) throw err; }
            }
            if (so?.cancelled_at) throw new Error('order is cancelled in Shopify');
            const facts = withOverride(so ? orderFacts(so) : factsFromShipment(old, o), await overrideFor(orderNumber));
            const probs = problemsOf(facts);
            if (probs.length) {
                throw new Error(so ? probs.join('; ')
                    : `${probs.join('; ')}. Shopify no longer shows this order, so add the delivery details with "Add details" and re-create again`);
            }
            // Delhivery refuses an order id it has seen, so a re-create gets "-R1", "-R2"…
            const earlier = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward'`, [orderNumber])).rows[0].n;
            // Delhivery refuses an order id it has seen, so a re-make is "12654A", "12654B"…, the
            // same as cloning the order in the portal.
            const delhiveryOrder = earlier ? remakeRef(orderNumber, earlier) : orderNumber;
            const choice = old ? {
                box: it.box || old.box, weight_g: it.weight_g || old.weight_g, payment_mode: it.payment_mode || old.payment_mode,
                cod_amount: it.cod_amount ?? (old.payment_mode === 'COD' ? old.cod_amount : undefined), shipping_mode: it.shipping_mode || old.shipping_mode,
                length_cm: old.length_cm, width_cm: old.width_cm, height_cm: old.height_cm,
            } : it;
            // Surface / Express: chosen in the drawer, else set on the order, else the Express rules.
            if (!['Express', 'Surface'].includes(choice.shipping_mode)) choice.shipping_mode = (await modeFor(facts, s)).mode;
            const p = payloadFor(facts, choice, s, delhiveryOrder, await packFor(facts, s));
            ready.push({ orderNumber, delhiveryOrder, shopifyId: o?.shopify_id || null, inShopify: !!so, facts, old, ...p });
        } catch (err) {
            errors.push({ order_number: orderNumber, error: err.message });
        }
    }

    const created = [];
    for (let i = 0; i < ready.length; i += 25) {
        const group = ready.slice(i, i + 25);
        let res;
        try {
            res = await dlv.createShipments(group.map(g => g.payload), s.pickup_location);
        } catch (err) {
            for (const g of group) errors.push({ order_number: g.orderNumber, error: err.message });
            continue;
        }
        const packages = res?.packages || [];
        for (const g of group) {
            const pkg = packages.find(p => clean(p.refnum) === g.delhiveryOrder) || (group.length === 1 ? packages[0] : null);
            if (!pkg || !pkg.waybill || /fail/i.test(pkg.status || '')) {
                const why = pkg ? [].concat(pkg.remarks || []).join('; ') : (res?.rmk || 'Delhivery returned no waybill');
                errors.push({ order_number: g.orderNumber, error: why || 'Delhivery returned no waybill', delhivery: true });
                continue;
            }
            const awb = String(pkg.waybill);
            const row = (await db.query(
                `INSERT INTO shipments (awb, order_number, delhivery_order, shopify_order_id, created_via, bucket, status_type, status,
                        payment_mode, cod_amount, total_amount, box, weight_g, length_cm, width_cm, height_cm, shipping_mode, products_desc,
                        consignee_name, consignee_city, consignee_state, consignee_pincode, pickup_location, manifested_at, recreated_from, created_by,
                        consignee_phone, consignee_address, pieces)
                 VALUES ($1,$2,$3,$4,'crm','waiting_pickup','UD','Manifested',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,CURRENT_TIMESTAMP,$20,$21,$22,$23,$24)
                 ON CONFLICT (awb) DO NOTHING RETURNING *`,
                [awb, g.orderNumber, g.delhiveryOrder, g.shopifyId, g.mode, g.cod, g.facts.total_amount, g.box.key, g.grams,
                    g.payload.shipment_length, g.payload.shipment_width, g.payload.shipment_height, g.payload.shipping_mode, g.facts.products_desc,
                    g.facts.name, g.facts.city, g.facts.state, g.facts.pin, s.pickup_location, g.old?.awb || null, actor || null,
                    g.facts.phone, g.facts.add, g.facts.quantity || 1])).rows[0];
            if (g.old) {
                await db.query(`UPDATE shipments SET cancel_handled = 'recreated', cancel_handled_by = $2, cancel_handled_at = CURRENT_TIMESTAMP,
                                       recreated_as = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [g.old.id, actor || null, awb]);
            }
            created.push({ ...g, awb, row });
        }
    }

    // Labels, then Shopify. Neither can undo a shipment that now exists, so their failures are
    // recorded against it rather than counted as the shipment failing.
    let labelLinks = [];
    if (created.length) {
        try {
            labelLinks = await dlv.labels(created.map(c => c.awb), '4R');
            for (const l of labelLinks) {
                if (!l.url) continue;
                await db.query(`UPDATE shipments SET label_url = $2 WHERE awb = ANY($1)`, [String(l.waybill).split(','), l.url]);
            }
        } catch (err) {
            errors.push({ error: `Labels not fetched: ${err.message}. Use Reprint label.`, soft: true });
        }
    }
    let shopifyNote = null;
    if (created.length && s.shopify_fulfil) {
        for (const c of created) {
            if (!c.inShopify) continue;      // Shopify no longer shows the order (or never had it)
            try {
                await shopifyFulfil(c.shopifyId, c.awb, { replacingAwb: c.old?.awb });
                await db.query('UPDATE shipments SET shopify_fulfilled = true, shopify_error = NULL WHERE awb = $1', [c.awb]);
                // A replacement AWB: the customer had the old number, so they are sent the new one.
                if (c.old) {
                    const note = await notifyNewTracking(c.shopifyId, c.awb);
                    if (note) errors.push({ order_number: c.orderNumber, error: note, soft: true });
                }
            } catch (err) {
                await db.query('UPDATE shipments SET shopify_error = $2 WHERE awb = $1', [c.awb, err.message.slice(0, 300)]);
                shopifyNote = err.message;
            }
        }
    }

    const hard = errors.filter(e => !e.soft);
    const parts = [`${created.length} AWB${created.length === 1 ? '' : 's'} created`];
    if (labelLinks.length) parts.push('labels ready');
    if (shopifyNote) parts.push(`Shopify not updated: ${shopifyNote}`);
    else if (created.length && s.shopify_fulfil) parts.push('Shopify updated');
    if (hard.length) parts.push(`${hard.length} failed`);
    await finishJob(jobId, { ok: created.length, failed: hard.length, summary: parts.join(' · '), errors });
    return {
        job_id: jobId,
        created: created.map(c => ({ order_number: c.orderNumber, awb: c.awb, id: c.row?.id })),
        failed: hard,
        labels: labelLinks.filter(l => l.url),
        warnings: [...errors.filter(e => e.soft).map(e => e.error), ...(shopifyNote ? [`Shopify not updated: ${shopifyNote}`] : [])],
    };
}

/** Re-create auto-cancelled shipments: same order, same box and payment, a new AWB. */
async function recreate(ids, opts = {}, { actor } = {}) {
    const rows = (await db.query(`SELECT * FROM shipments WHERE id = ANY($1) AND bucket = 'cancelled' AND cancel_handled IS NULL`, [ids])).rows;
    if (!rows.length) throw Object.assign(new Error('None of those are waiting to be re-created'), { status: 400 });
    const out = await createMany(rows.map(r => ({ order_number: r.order_number, recreate_of: r.id, box: opts.box })), { actor, kind: 'recreate' });
    // Delhivery won't deliver to the pincode: no point re-creating again. Those leave Auto-cancelled
    // for the Non-serviceable list, to go out through Shiprocket.
    const refused = (out.failed || []).filter(f => f.order_number && UNSERVICEABLE.test(f.error || ''));
    if (refused.length) {
        const byOrder = new Map(rows.map(r => [r.order_number, r.id]));
        const moved = await moveToUnserviceable(refused.map(f => byOrder.get(f.order_number)).filter(Boolean), actor,
            Object.fromEntries(refused.map(f => [f.order_number, f.error])));
        out.moved_unserviceable = moved.orders;
    }
    return out;
}

/** The last thing Delhivery said when it refused this order (from the jobs log). */
async function lastRefusal(orderNumber) {
    return (await db.query(
        `SELECT e->>'error' AS error FROM shipping_jobs j, jsonb_array_elements(COALESCE(j.errors, '[]'::jsonb)) e
          WHERE e->>'order_number' = $1 AND COALESCE(e->>'soft', 'false') <> 'true' AND e->>'error' IS NOT NULL
          ORDER BY j.id DESC LIMIT 1`, [orderNumber])).rows[0]?.error || null;
}

/**
 * Auto-cancelled parcels that Delhivery won't take again (the pincode, or any other refusal): put
 * them on the Non-serviceable list, where they go into the Shiprocket sheet, and take them off
 * Auto-cancelled. `reasons` = { order_number: Delhivery's words } when the caller has them.
 */
async function moveToUnserviceable(ids, actor, reasons = {}) {
    const rows = (await db.query(
        `SELECT id, order_number, consignee_pincode FROM shipments
          WHERE id = ANY($1) AND bucket = 'cancelled' AND cancel_handled IS NULL AND order_number IS NOT NULL`, [ids])).rows;
    const orders = [];
    for (const r of rows) {
        const why = reasons[r.order_number] || await lastRefusal(r.order_number) || 'Moved from Auto-cancelled: Delhivery would not take it again';
        const kind = UNSERVICEABLE.test(why) ? 'pincode' : 'other';
        // An open entry keeps what Delhivery said; a closed one opens again with the new refusal.
        await db.query(
            `INSERT INTO shipping_unserviceable (order_number, pincode, error, shipment_id, last_by, kind)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (order_number) DO UPDATE SET shipment_id = EXCLUDED.shipment_id, last_by = EXCLUDED.last_by,
                    pincode = COALESCE(shipping_unserviceable.pincode, EXCLUDED.pincode),
                    error = CASE WHEN shipping_unserviceable.resolved_at IS NULL THEN shipping_unserviceable.error ELSE EXCLUDED.error END,
                    kind = CASE WHEN shipping_unserviceable.resolved_at IS NULL THEN shipping_unserviceable.kind ELSE EXCLUDED.kind END,
                    last_at = CASE WHEN shipping_unserviceable.resolved_at IS NULL THEN shipping_unserviceable.last_at ELSE CURRENT_TIMESTAMP END,
                    shiprocket_at = CASE WHEN shipping_unserviceable.resolved_at IS NULL THEN shipping_unserviceable.shiprocket_at END,
                    resolved_at = NULL, resolved_by = NULL, resolution = NULL`,
            [r.order_number, pinIn(why) || r.consignee_pincode || null, String(why).slice(0, 400), r.id, actor || null, kind]);
        await db.query(`UPDATE shipments SET cancel_handled = 'unserviceable', cancel_handled_by = $2, cancel_handled_at = CURRENT_TIMESTAMP,
                               updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [r.id, actor || null]);
        orders.push(r.order_number);
    }
    return { moved: orders.length, orders, skipped: ids.length - orders.length };
}

/**
 * A shipment typed in rather than taken from a Shopify order: a replacement, a marketing parcel, a
 * support re-send. `input` = { name, phone, address, city, state, pincode, products, quantity,
 * value, payment_mode, cod_amount, box, weight_g, l, b, h, shipping_mode, order_number,
 * source_ref }. Its Delhivery order id is M1001, M1002…
 */
async function createManual(input = {}, { actor } = {}) {
    const s = await getSettings();
    const bad = (m) => Object.assign(new Error(m), { status: 400 });
    const facts = {
        name: clean(input.name).slice(0, 120), add: clean(input.address).slice(0, 400),
        city: clean(input.city).slice(0, 80), state: clean(input.state).slice(0, 80),
        pin: digits(input.pincode).slice(0, 6), phone: digits(input.phone).slice(-10),
        products_desc: clean(input.products).slice(0, 480) || 'Apparel',
        quantity: Math.max(1, parseInt(input.quantity, 10) || 1),
        total_amount: Math.max(0, Number(input.value) || 0),
        // 'Pickup' is a return: Delhivery collects from this address and brings it to our pickup location.
        payment_mode: ['COD', 'Pickup'].includes(input.payment_mode) ? input.payment_mode : 'Prepaid',
        lines: [],
    };
    facts.cod_amount = facts.payment_mode === 'COD' ? Math.max(0, Number(input.cod_amount) || 0) : 0;
    const probs = problemsOf(facts);
    if (!facts.city) probs.push('city missing');
    if (facts.payment_mode === 'COD' && !facts.cod_amount) probs.push('COD amount missing');
    if (!facts.total_amount) probs.push('declared value missing');
    if (probs.length) throw bad(probs.join('; '));
    let pin;
    try { pin = await dlv.pincode(facts.pin); } catch (err) { throw Object.assign(new Error(`Couldn't check the pincode with Delhivery (${err.message})`), { status: 502 }); }
    if (pin && !pin.serviceable) throw bad(`Delhivery doesn't deliver to ${facts.pin}`);
    if (pin && facts.payment_mode === 'COD' && !pin.cod) throw bad(`Delhivery has no COD at ${facts.pin}`);
    if (pin && facts.payment_mode === 'Pickup' && pin.pickup === false) throw bad(`Delhivery doesn't do return pickups at ${facts.pin}`);

    // A parcel sent from a support ticket for an order is "<order>S" (13584S, then 13584S2…), so it
    // reads as that order's support parcel; anything else typed in is M1001, M1002…
    const ticketOrder = /^support:\d+$/.test(String(input.source_ref || '')) && clean(input.order_number)
        ? String(orderOf(input.order_number) || '').replace(/^#/, '') : '';
    let ref;
    if (/^\d{3,8}$/.test(ticketOrder)) {
        const used = (await db.query(
            `SELECT UPPER(LTRIM(delhivery_order, '#')) AS r FROM shipments WHERE UPPER(LTRIM(delhivery_order, '#')) ~ $1`,
            [`^${ticketOrder}S[0-9]*$`])).rows.map(x => x.r);
        let k = 1;
        while (used.includes(k === 1 ? `${ticketOrder}S` : `${ticketOrder}S${k}`)) k++;
        ref = k === 1 ? `${ticketOrder}S` : `${ticketOrder}S${k}`;
    } else {
        const n = (await db.query(`SELECT nextval('shipments_manual_seq') AS n`)).rows[0].n;
        ref = `M${n}`;
    }
    const box = s.boxes.find(b => b.key === input.box) || s.boxes.find(b => b.key === s.default_box) || s.boxes[0];
    const pack = { box: box.key, items_g: facts.quantity * (s.default_item_g || 300) };
    const choice = { box: box.key, weight_g: input.weight_g, length_cm: input.l, width_cm: input.b, height_cm: input.h,
        payment_mode: facts.payment_mode, cod_amount: facts.cod_amount, shipping_mode: input.shipping_mode };
    const p = payloadFor(facts, choice, s, ref, pack);
    const sourceRef = /^(support|marketing):\d+$/.test(String(input.source_ref || '')) ? String(input.source_ref) : null;
    const jobId = await startJob('manual', `Manual shipment ${ref}${sourceRef ? ` · ${sourceRef}` : ''}`, actor, 1);

    let res;
    try {
        res = await dlv.createShipments([p.payload], s.pickup_location);
    } catch (err) {
        await finishJob(jobId, { failed: 1, summary: err.message, errors: [{ error: err.message }] });
        throw Object.assign(err, { status: 502 });
    }
    const pkg = (res?.packages || [])[0];
    if (!pkg?.waybill || /fail/i.test(pkg.status || '')) {
        const why = (pkg ? [].concat(pkg.remarks || []).join('; ') : res?.rmk) || 'Delhivery returned no waybill';
        await finishJob(jobId, { failed: 1, summary: why, errors: [{ error: why }] });
        throw Object.assign(new Error(why), { status: 502 });
    }
    const awb = String(pkg.waybill);
    const orderNumber = clean(input.order_number) ? orderOf(input.order_number) : null;
    const row = (await db.query(
        `INSERT INTO shipments (awb, order_number, delhivery_order, created_via, source, source_ref, bucket, status_type, status,
                payment_mode, cod_amount, total_amount, box, weight_g, length_cm, width_cm, height_cm, shipping_mode, products_desc,
                consignee_name, consignee_phone, consignee_address, consignee_city, consignee_state, consignee_pincode,
                pickup_location, manifested_at, created_by, direction)
         VALUES ($1,$2,$3,'crm','manual',$4,$23,'UD','Manifested',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,CURRENT_TIMESTAMP,$22,$24)
         RETURNING *`,
        [awb, orderNumber, ref, sourceRef, p.mode === 'Pickup' ? 'Return' : p.mode, p.cod, facts.total_amount, p.box.key, p.grams,
            p.payload.shipment_length, p.payload.shipment_width, p.payload.shipment_height, p.payload.shipping_mode, facts.products_desc,
            facts.name, facts.phone, facts.add, facts.city, facts.state, facts.pin, s.pickup_location, actor || null,
            p.mode === 'Pickup' ? 'return_pickup' : 'waiting_pickup', p.mode === 'Pickup' ? 'return' : 'forward'])).rows[0];

    let label = null;
    const warnings = [];
    try {
        label = (await dlv.labels([awb], '4R')).find(l => l.url)?.url || null;
        if (label) await db.query('UPDATE shipments SET label_url = $2 WHERE id = $1', [row.id, label]);
    } catch (err) { warnings.push(`Label not fetched: ${err.message}. Use Reprint label.`); }
    try { await linkSource(row); } catch (err) { warnings.push(`Not written back to ${sourceRef}: ${err.message}`); }
    await finishJob(jobId, { ok: 1, summary: `AWB ${awb} created (${ref})${warnings.length ? ` · ${warnings.join(' · ')}` : ''}` });
    return { id: row.id, awb, ref, label_url: label, tracking_url: trackingUrl(awb), warnings };
}

/** Write a manual shipment's AWB back onto the support ticket or marketing order it was made for. */
async function linkSource(row) {
    const [kind, id] = String(row.source_ref || '').split(':');
    if (kind === 'support') {
        const col = row.direction === 'return' ? 'return_awb' : 'forward_awb';
        await db.query(`UPDATE support_tickets SET ${col} = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [Number(id), row.awb]);
    } else if (kind === 'marketing') {
        await db.query(
            `UPDATE marketing_orders SET shipping_partner = 'Delhivery', awb = $2, tracking_link = $3,
                    status = CASE WHEN status IN ('Pending Approval', 'Dispatch Pending') THEN 'Dispatched' ELSE status END,
                    fulfilled_date = COALESCE(fulfilled_date, CURRENT_DATE), updated_at = CURRENT_TIMESTAMP
              WHERE id = $1`, [Number(id), row.awb, trackingUrl(row.awb)]);
    }
}

/**
 * Keep the AWB on support tickets and marketing orders current: an order's live shipment fills an
 * empty AWB, a re-created one replaces the cancelled number, and a delivered marketing parcel is
 * marked Delivered.
 */
async function linkTracking() {
    const LIVE = `SELECT DISTINCT ON (order_number) order_number, awb FROM shipments
                   WHERE order_number IS NOT NULL AND COALESCE(direction, 'forward') = 'forward' AND bucket <> 'cancelled'
                     AND COALESCE(source, 'shopify') <> 'manual'
                   ORDER BY order_number, COALESCE(manifested_at, created_at) DESC`;
    const support = await db.query(
        `UPDATE support_tickets t SET forward_awb = x.awb, updated_at = CURRENT_TIMESTAMP
           FROM (${LIVE}) x
          WHERE t.order_number = x.order_number AND x.awb IS DISTINCT FROM t.forward_awb
            AND (NULLIF(TRIM(t.forward_awb), '') IS NULL
                 OR t.forward_awb IN (SELECT awb FROM shipments WHERE recreated_as IS NOT NULL))`);
    // Replaced numbers that came from a manual shipment.
    await db.query(
        `UPDATE support_tickets t SET forward_awb = s.recreated_as FROM shipments s
          WHERE s.awb = t.forward_awb AND s.recreated_as IS NOT NULL`);
    const marketing = await db.query(
        `UPDATE marketing_orders m SET awb = x.awb, shipping_partner = 'Delhivery',
                tracking_link = 'https://www.delhivery.com/track-v2/package/' || x.awb,
                status = CASE WHEN m.status IN ('Pending Approval', 'Dispatch Pending') THEN 'Dispatched' ELSE m.status END,
                updated_at = CURRENT_TIMESTAMP
           FROM (${LIVE}) x
          WHERE NULLIF(TRIM(m.shopify_order_number), '') IS NOT NULL
            AND '#' || regexp_replace(TRIM(m.shopify_order_number), '^#', '') = x.order_number
            AND x.awb IS DISTINCT FROM m.awb AND m.status <> 'Cancelled'
            AND (NULLIF(TRIM(m.awb), '') IS NULL OR m.awb IN (SELECT awb FROM shipments WHERE recreated_as IS NOT NULL))`);
    await db.query(
        `UPDATE marketing_orders m SET awb = s.recreated_as, tracking_link = 'https://www.delhivery.com/track-v2/package/' || s.recreated_as,
                updated_at = CURRENT_TIMESTAMP
           FROM shipments s WHERE s.awb = m.awb AND s.recreated_as IS NOT NULL`);
    const delivered = await db.query(
        `UPDATE marketing_orders m SET status = 'Delivered', updated_at = CURRENT_TIMESTAMP
           FROM shipments s WHERE s.awb = m.awb AND s.bucket = 'delivered' AND m.status = 'Dispatched'`);
    return { support: support.rowCount, marketing: marketing.rowCount, delivered: delivered.rowCount };
}

const STATUS_TEXT = {
    waiting_pickup: 'Waiting for pickup', in_transit: 'In transit', out_for_delivery: 'Out for delivery', ndr: 'Delivery failed',
    rto_transit: 'Returning to us', rto_returned: 'Returned to us', delivered: 'Delivered', cancelled: 'Cancelled', lost: 'Lost',
    return_pickup: 'Return: waiting for pickup', return_transit: 'Return: on the way back', return_done: 'Return received', return_closed: 'Return closed',
};

/**
 * Where these AWBs (and the shipments of these orders) are, from what the CRM last tracked. For the
 * scanner, support tickets and marketing orders, so it reads the table rather than Delhivery.
 */
async function statusOf({ awbs = [], orders = [] } = {}) {
    const a = [...new Set(awbs.map(x => clean(x)).filter(Boolean))].slice(0, 500);
    const o = [...new Set(orders.map(x => orderOf(x)).filter(Boolean))].slice(0, 500);
    const rows = (await db.query(
        `SELECT id, awb, order_number, bucket, status, status_code, instructions, status_at, recreated_as, direction, source,
                expected_delivery, delivered_at, cancel_handled, COALESCE(manifested_at, created_at) AS made_at
           FROM shipments WHERE awb = ANY($1) OR order_number = ANY($2)`, [a, o])).rows;
    const view = (r) => r && ({
        id: r.id, awb: r.awb, order_number: r.order_number, bucket: r.bucket,
        label: r.bucket === 'waiting_pickup' ? (!r.status_code || r.status_code === 'X-UCI' ? 'Ready to ship' : 'Ready for pickup') : STATUS_TEXT[r.bucket] || r.status || r.bucket, detail: r.instructions || r.status || '',
        at: r.status_at, expected_delivery: r.expected_delivery, delivered_at: r.delivered_at,
        replaced_by: r.recreated_as || null, tracking_url: trackingUrl(r.awb),
        needs_new_label: r.bucket === 'cancelled' && !r.recreated_as && r.cancel_handled !== 'not_shipping',
    });
    const byAwb = Object.fromEntries(a.map(x => [x, view(rows.find(r => r.awb === x))]).filter(([, v]) => v));
    const byOrder = {};
    for (const num of o) {
        // The order's latest parcel to the customer, a live one before a cancelled one.
        const mine = rows.filter(r => r.order_number === num && r.direction !== 'return')
            .sort((x, y) => (x.bucket === 'cancelled') - (y.bucket === 'cancelled') || new Date(y.made_at) - new Date(x.made_at));
        // Sent through Shiprocket, with no live Delhivery parcel.
        const sr = !mine[0] || mine[0].bucket === 'cancelled' ? await require('./sr-parcel').srParcel(num) : null;
        if (sr) byOrder[num] = { ...sr, shipments: mine.length + 1 };
        else if (mine[0]) byOrder[num] = { ...view(mine[0]), shipments: mine.length };
    }
    for (const x of a.filter(x => !byAwb[x])) {
        const so = (await db.query('SELECT order_number FROM shiprocket_orders WHERE UPPER(awb) = UPPER($1) LIMIT 1', [x]).catch(() => ({ rows: [] }))).rows[0];
        const sr = so && await require('./sr-parcel').srParcel(so.order_number);
        if (sr) byAwb[x] = sr;
    }
    return { by_awb: byAwb, by_order: byOrder };
}

/**
 * Check many parcels at once, from the packing bench: each code is an AWB or an order number, as
 * scanned or pasted. With `live`, Delhivery is asked first (tracking only, nothing changes there),
 * so a parcel cancelled since the last 30-minute sync shows as cancelled now.
 */
async function bulkCheck(codes = [], { live = true } = {}) {
    const items = [];
    const seen = new Set();
    for (const raw of codes.map(c => clean(c)).filter(Boolean)) {
        const d = raw.replace(/\s+/g, '');
        let it;
        if (/^\d{10,20}$/.test(d)) it = { code: raw, awb: d };
        else {
            // A Shopify order label reads "#13584" or "Order 13584"; an exchange "#EXC-#11561-1".
            const num = /^#?\d{3,8}$/.test(d) ? `#${d.replace(/^#/, '')}` : orderOf(d.startsWith('#') ? d : (d.match(/\d{4,8}/) ? `#${d.match(/\d{4,8}/)[0]}` : d));
            it = { code: raw, order: num };
        }
        const key = it.awb || it.order;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        items.push(it);
        if (items.length >= 300) break;
    }
    const awbs = items.filter(i => i.awb).map(i => i.awb);
    const orders = items.filter(i => i.order).map(i => i.order);

    let liveError = null;
    if (live && dlv.configured() && items.length) {
        try {
            // Every forward parcel these codes point at, and what replaced them.
            const known = (await db.query(
                `SELECT awb, order_number, recreated_as FROM shipments
                  WHERE (awb = ANY($1) OR order_number = ANY($2)) AND COALESCE(direction, 'forward') = 'forward'`, [awbs, orders])).rows;
            const ask = new Set([...awbs, ...known.map(r => r.awb), ...known.map(r => r.recreated_as).filter(Boolean)]);
            for (const S of await dlv.track([...ask])) await applyTracking(S);
            // Orders the CRM holds no parcel for may have been shipped from the portal minutes ago.
            const unknown = orders.filter(n => !known.some(r => r.order_number === n));
            if (unknown.length) await refreshFromDelhivery(unknown);
        } catch (err) {
            liveError = `Couldn't ask Delhivery just now (${err.message}); showing the CRM's last update.`;
        }
    }

    const st = await statusOf({ awbs, orders });
    // A replaced label: also say where its replacement is.
    const repl = Object.values(st.by_awb).map(v => v.replaced_by).filter(Boolean);
    const next = repl.length ? (await statusOf({ awbs: repl })).by_awb : {};
    const ords = (await db.query(
        `SELECT order_number, on_hold, cancelled_at, fulfillment_status FROM orders WHERE order_number = ANY($1)`,
        [[...orders, ...Object.values(st.by_awb).map(v => v.order_number).filter(Boolean)]])).rows;
    const orderRow = (n) => ords.find(r => r.order_number === n) || null;

    const out = items.map(it => {
        const s = it.awb ? st.by_awb[it.awb] : st.by_order[it.order];
        const num = s?.order_number || it.order || null;
        const o = num ? orderRow(num) : null;
        let verdict;
        if (!s) verdict = it.awb ? 'unknown_awb' : (o ? (o.cancelled_at ? 'order_cancelled' : o.on_hold ? 'on_hold' : 'no_awb') : 'unknown_order');
        else if (s.replaced_by) verdict = 'replaced';
        else if (s.bucket === 'cancelled') verdict = 'cancelled';
        else if (o?.cancelled_at) verdict = 'order_cancelled';
        else if (o?.on_hold && s.bucket === 'waiting_pickup') verdict = 'on_hold';
        else if (s.bucket === 'waiting_pickup') verdict = 'ok';
        else verdict = 'moving';
        return {
            ...it, order_number: num, verdict,
            shipment: s || null, replacement: s?.replaced_by ? next[s.replaced_by] || { awb: s.replaced_by } : null,
            order: o && { on_hold: !!o.on_hold, cancelled: !!o.cancelled_at },
        };
    });
    return { items: out, live: live && !liveError, live_error: liveError, checked_at: new Date().toISOString() };
}

/* ── Non-serviceable pincodes ─────────────────────────────────────────────────────────────────
   Delhivery answers "400053 is non serviceable pincode" and the order is stuck until it goes
   with another courier. Each refusal is kept per order so the Shipping page can list them. */

const UNSERVICEABLE = /non[\s-]?serviceable|not serviceable|pincode is not serviced/i;
const pinIn = (text) => (String(text || '').match(/\b(\d{6})\b/) || [])[1] || null;

async function noteUnserviceable(jobId, errors, actor) {
    for (const e of errors || []) {
        if (e.soft || !e.order_number) continue;
        // A pincode Delhivery doesn't serve, or any other order Delhivery itself turned down.
        const kind = UNSERVICEABLE.test(e.error || '') ? 'pincode' : e.delhivery ? 'other' : null;
        if (!kind) continue;
        const ship = (await db.query(
            `SELECT id, consignee_pincode FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward'
              ORDER BY created_at DESC LIMIT 1`, [e.order_number])).rows[0];
        await db.query(
            `INSERT INTO shipping_unserviceable (order_number, pincode, error, shipment_id, job_id, last_by, kind)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (order_number) DO UPDATE SET pincode = EXCLUDED.pincode, error = EXCLUDED.error, job_id = EXCLUDED.job_id, kind = EXCLUDED.kind,
                    shipment_id = COALESCE(EXCLUDED.shipment_id, shipping_unserviceable.shipment_id), last_at = CURRENT_TIMESTAMP,
                    last_by = EXCLUDED.last_by,
                    shiprocket_at = CASE WHEN shipping_unserviceable.resolved_at IS NULL THEN shipping_unserviceable.shiprocket_at END,
                    resolved_at = NULL, resolved_by = NULL, resolution = NULL`,
            [e.order_number, pinIn(e.error) || ship?.consignee_pincode || null, String(e.error).slice(0, 400), ship?.id || null, jobId, actor || null, kind]);
    }
}

/**
 * The open ones. An order counts as sorted once it has a live AWB made after Delhivery refused it,
 * or is cancelled in Shopify, or the team recorded how it went out.
 */
const UNSERVICEABLE_OPEN = `u.resolved_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM shipments n WHERE n.order_number = u.order_number AND COALESCE(n.direction, 'forward') = 'forward'
                     AND n.created_at > u.last_at AND n.bucket <> 'cancelled')
    AND NOT EXISTS (SELECT 1 FROM orders o2 WHERE o2.order_number = u.order_number AND o2.cancelled_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM shiprocket_orders so WHERE so.order_number = u.order_number AND so.state = 'shipped')`;

async function unserviceableList({ done = false } = {}) {
    // Sorted by a new AWB: say so, so the "done" view shows how each one ended.
    await db.query(`UPDATE shipping_unserviceable u SET resolved_at = CURRENT_TIMESTAMP, resolution = 'New AWB ' || n.awb
                      FROM shipments n WHERE u.resolved_at IS NULL AND n.order_number = u.order_number
                       AND COALESCE(n.direction, 'forward') = 'forward' AND n.created_at > u.last_at AND n.bucket <> 'cancelled'`);
    await db.query(`UPDATE shipping_unserviceable u SET resolved_at = CURRENT_TIMESTAMP, resolution = 'Order cancelled in Shopify'
                      FROM orders o WHERE u.resolved_at IS NULL AND o.order_number = u.order_number AND o.cancelled_at IS NOT NULL`);
    // Shipped through Shiprocket, even if a later Delhivery try put it back on the list.
    await db.query(`UPDATE shipping_unserviceable u SET resolved_at = CURRENT_TIMESTAMP,
                           resolution = CONCAT_WS(' · ', 'Shiprocket', NULLIF(so.courier, ''), 'AWB ' || NULLIF(so.awb, ''), LOWER(so.status))
                      FROM shiprocket_orders so WHERE u.resolved_at IS NULL AND so.order_number = u.order_number AND so.state = 'shipped'`);
    const rows = (await db.query(
        `SELECT u.*, s.awb AS old_awb, s.bucket AS old_bucket, s.cancel_handled,
                COALESCE(ov.name, s.consignee_name, o.ship_name, NULLIF(TRIM(CONCAT(c.first_name, ' ', c.last_name)), '')) AS name,
                COALESCE(ov.address, s.consignee_address, o.ship_address, '') AS address,
                COALESCE(ov.city, s.consignee_city, o.ship_city, '') AS city, COALESCE(ov.state, s.consignee_state, o.ship_state, '') AS state,
                COALESCE(ov.phone, s.consignee_phone, o.ship_phone, c.phone) AS phone,
                COALESCE(s.payment_mode, CASE WHEN LOWER(o.financial_status) = 'pending' THEN 'COD' WHEN o.order_number IS NOT NULL THEN 'Prepaid' END) AS payment_mode,
                COALESCE(s.cod_amount, CASE WHEN LOWER(o.financial_status) = 'pending' THEN o.total_price END) AS cod_amount,
                COALESCE(ov.products_desc, s.products_desc, '') AS products, o.line_items_json, o.total_price, o.created_at AS ordered_at
           FROM shipping_unserviceable u
           LEFT JOIN shipments s ON s.id = u.shipment_id
           LEFT JOIN orders o ON o.order_number = u.order_number
           LEFT JOIN shipping_overrides ov ON ov.order_number = u.order_number
           LEFT JOIN customers c ON c.shopify_id = o.customer_shopify_id
          WHERE ${done ? 'u.resolved_at IS NOT NULL' : UNSERVICEABLE_OPEN}
          ORDER BY ${done ? 'u.resolved_at DESC LIMIT 100' : 'u.first_at'}`)).rows;
    // Items from the order when the parcel never had any ("Doom Hoodie - Green / L x1").
    return rows.map(({ line_items_json: j, ...r }) => {
        if (!r.products) {
            let li = [];
            try { li = typeof j === 'string' ? JSON.parse(j || '[]') : (j || []); } catch { li = []; }
            r.products = li.filter(x => Number(x.quantity) > 0).map(x => `${x.title}${x.variant ? ` - ${x.variant}` : ''} x${x.quantity}`).join(', ');
        }
        return r;
    });
}

async function unserviceableCount() {
    return (await db.query(`SELECT COUNT(*)::int AS n FROM shipping_unserviceable u WHERE ${UNSERVICEABLE_OPEN}`)).rows[0].n;
}

/** The team sent it another way (another courier, by hand) or isn't sending it: off the list. */
async function resolveUnserviceable(orderNumber, note, actor) {
    const text = String(note || '').trim();
    if (!text) throw Object.assign(new Error('Say how it went out, e.g. "DTDC 1234567890"'), { status: 400 });
    const r = await db.query(`UPDATE shipping_unserviceable SET resolved_at = CURRENT_TIMESTAMP, resolved_by = $2, resolution = $3
                               WHERE order_number = $1 AND resolved_at IS NULL RETURNING order_number, shipment_id`, [orderNumber, actor || null, text.slice(0, 300)]);
    if (!r.rowCount) throw Object.assign(new Error('That order isn\u2019t on the list'), { status: 404 });
    // Its cancelled Delhivery parcel needs nothing more either.
    if (r.rows[0].shipment_id) {
        await db.query(`UPDATE shipments SET cancel_handled = 'not_shipping', cancel_handled_by = $2, cancel_handled_at = CURRENT_TIMESTAMP
                         WHERE id = $1 AND bucket = 'cancelled' AND cancel_handled IS NULL`, [r.rows[0].shipment_id, actor || null]);
    }
    return true;
}

/** Ask Delhivery again whether it delivers to the pincode (it does add pincodes now and then). */
async function recheckUnserviceable(orderNumber) {
    const row = (await db.query('SELECT pincode FROM shipping_unserviceable WHERE order_number = $1', [orderNumber])).rows[0];
    if (!row?.pincode) throw Object.assign(new Error('No pincode recorded for that order'), { status: 400 });
    return { pincode: row.pincode, ...(await dlv.pincode(row.pincode)) };
}

/**
 * Ask Delhivery about every Pending AWB order's pincode before anyone tries to ship it, and put
 * the ones it refuses (or, for COD, where it has no COD) on the Non-serviceable list, to go with
 * another courier. Each pincode is asked once. Runs on the Jobs page.
 */
let checking = false;
async function checkPendingPincodes({ by = 'Automatic' } = {}) {
    if (checking) return { busy: true };
    checking = true;
    try {
        const orders = (await db.query(
            `SELECT o.order_number, LOWER(COALESCE(o.financial_status, '')) = 'pending' AS cod,
                    regexp_replace(COALESCE(ov.pincode, o.ship_pincode, ''), '\\D', '', 'g') AS pin
               FROM orders o LEFT JOIN shipping_overrides ov ON ov.order_number = o.order_number
              WHERE o.cancelled_at IS NULL AND COALESCE(o.on_hold, false) = false
                AND UPPER(COALESCE(o.fulfillment_status, 'UNFULFILLED')) NOT IN ('FULFILLED', 'RESTOCKED')
                AND NOT EXISTS (SELECT 1 FROM shiprocket_orders sx WHERE sx.order_number = o.order_number AND sx.state = 'shipped')
                AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_number = o.order_number AND COALESCE(s.direction, 'forward') = 'forward'
                                  AND (s.bucket <> 'cancelled' OR s.cancel_handled = 'not_shipping' OR s.cancel_handled IS NULL))
                AND NOT EXISTS (SELECT 1 FROM shipping_unserviceable u WHERE u.order_number = o.order_number AND u.resolved_at IS NULL)`)).rows;
        const pins = [...new Set(orders.map(o => o.pin).filter(p => /^[1-9]\d{5}$/.test(p)))];
        const job = await require('./jobs').start('pincode_check', 'Check Pending AWB pincodes with Delhivery', { actor: by, total: pins.length });
        const answer = new Map();
        for (const pin of pins) {
            job.now(`Asking Delhivery about ${pin}`);
            try { answer.set(pin, await dlv.pincode(pin)); job.step(null, 'checked'); }
            catch (err) { job.step(`${pin}: Delhivery didn't answer (${String(err.message).slice(0, 80)})`, 'errors'); }
        }
        let refused = 0, noCod = 0;
        const noPin = orders.filter(o => !/^[1-9]\d{5}$/.test(o.pin)).length;
        for (const o of orders) {
            const a = answer.get(o.pin);
            if (!a) continue;
            const why = !a.serviceable ? `${o.pin} is non serviceable pincode (checked before the AWB)`
                : o.cod && a.cod === false ? `Delhivery has no COD at ${o.pin} (checked before the AWB)` : null;
            if (!why) continue;
            if (a.serviceable) noCod++; else refused++;
            await db.query(
                `INSERT INTO shipping_unserviceable (order_number, pincode, error, last_by) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (order_number) DO UPDATE SET pincode = EXCLUDED.pincode, error = EXCLUDED.error, last_at = CURRENT_TIMESTAMP,
                        last_by = EXCLUDED.last_by, resolved_at = NULL, resolved_by = NULL, resolution = NULL`,
                [o.order_number, o.pin, why, 'pincode check']);
            job.log(`${o.order_number}: ${why}`);
        }
        const summary = `${orders.length} Pending AWB orders, ${pins.length} pincodes asked: ${refused} not served${noCod ? `, ${noCod} COD orders where Delhivery has no COD` : ''}${noPin ? `, ${noPin} without a pincode yet` : ''}`;
        await job.finish(summary);
        if (refused || noCod) console.log(`📍 ${summary}`);
        return { orders: orders.length, pincodes: pins.length, refused, no_cod: noCod, no_pincode: noPin };
    } finally { checking = false; }
}

async function markNotShipping(ids, actor) {
    const r = await db.query(`UPDATE shipments SET cancel_handled = 'not_shipping', cancel_handled_by = $2, cancel_handled_at = CURRENT_TIMESTAMP
                               WHERE id = ANY($1) AND bucket = 'cancelled' AND cancel_handled IS NULL RETURNING id`, [ids, actor || null]);
    return r.rowCount;
}

async function cancelOne(id, actor) {
    const row = (await db.query('SELECT * FROM shipments WHERE id = $1', [id])).rows[0];
    if (!row) throw Object.assign(new Error('Shipment not found'), { status: 404 });
    if (!['waiting_pickup', 'in_transit', 'ndr'].includes(row.bucket)) throw Object.assign(new Error(`Can't cancel a shipment that is ${row.status || row.bucket}`), { status: 400 });
    const jobId = await startJob('cancel', `Cancel ${row.order_number || row.awb}`, actor, 1);
    try {
        await dlv.cancel(row.awb);
    } catch (err) {
        await finishJob(jobId, { failed: 1, summary: err.message, errors: [{ order_number: row.order_number, awb: row.awb, error: err.message }] });
        throw Object.assign(err, { status: 502 });
    }
    // Before pickup it becomes a cancelled shipment; after pickup Delhivery turns it into a return.
    const bucket = row.bucket === 'waiting_pickup' ? 'cancelled' : 'rto_transit';
    await db.query(`UPDATE shipments SET cancel_kind = 'manual', cancelled_at = CURRENT_TIMESTAMP, bucket = $2,
                           cancel_handled = CASE WHEN $2 = 'cancelled' THEN 'not_shipping' ELSE cancel_handled END,
                           cancel_handled_by = $3, cancel_handled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [id, bucket, actor || null]);
    await finishJob(jobId, { ok: 1, summary: bucket === 'cancelled' ? `AWB ${row.awb} cancelled` : `AWB ${row.awb} sent back to us` });
    return { bucket };
}

async function reattempt(ids, actor) {
    const rows = (await db.query(`SELECT * FROM shipments WHERE id = ANY($1) AND bucket = 'ndr'`, [ids])).rows;
    if (!rows.length) throw Object.assign(new Error('None of those are failed deliveries'), { status: 400 });
    const jobId = await startJob('ndr', `Re-attempt · ${rows.length}`, actor, rows.length);
    try {
        const r = await dlv.reattempt(rows.map(x => x.awb));
        const upl = r?.request_id || r?.upl || r?.UPL || null;
        await db.query(`UPDATE shipments SET ndr_action = 'RE-ATTEMPT', ndr_action_at = CURRENT_TIMESTAMP, ndr_action_by = $2, updated_at = CURRENT_TIMESTAMP WHERE id = ANY($1)`,
            [rows.map(x => x.id), actor || null]);
        await finishJob(jobId, { ok: rows.length, summary: `Re-attempt asked for ${rows.length}${upl ? ` · request ${upl}` : ''}` });
        return { requested: rows.length, request_id: upl };
    } catch (err) {
        await finishJob(jobId, { failed: rows.length, summary: err.message, errors: rows.map(x => ({ order_number: x.order_number, awb: x.awb, error: err.message })) });
        throw Object.assign(err, { status: 502 });
    }
}

/**
 * Change a shipment with Delhivery: contact details while it is on its way; payment, weight, size
 * and the product text only before pickup (Delhivery refuses them after).
 */
async function editOne(id, fields, actor) {
    const row = (await db.query('SELECT * FROM shipments WHERE id = $1', [id])).rows[0];
    if (!row) throw Object.assign(new Error('Shipment not found'), { status: 404 });
    const bad = (m) => Object.assign(new Error(m), { status: 400 });
    if (!['waiting_pickup', 'in_transit', 'ndr', 'out_for_delivery'].includes(row.bucket)) throw bad(`Can't change a shipment that is ${row.status || row.bucket}`);
    const beforePickup = row.bucket === 'waiting_pickup';
    const body = {};
    const local = {};
    if (fields.name) { body.name = clean(fields.name).slice(0, 120); local.consignee_name = body.name; }
    if (fields.phone) { const p = digits(fields.phone).slice(-10); if (!/^[6-9]\d{9}$/.test(p)) throw bad('That phone number isn\'t a valid mobile'); body.phone = p; local.consignee_phone = p; }
    if (fields.add) { body.add = clean(fields.add).slice(0, 400); local.consignee_address = body.add; }
    const later = ['payment_mode', 'cod_amount', 'weight_g', 'l', 'b', 'h', 'products_desc', 'box'].filter(k => fields[k] !== undefined && fields[k] !== '' && fields[k] !== null);
    if (later.length && !beforePickup) throw bad('Payment, weight, size and products can only change before Delhivery picks the parcel up');
    if (fields.payment_mode === 'COD' || fields.payment_mode === 'Prepaid') {
        body.pt = fields.payment_mode === 'COD' ? 'COD' : 'Pre-paid'; local.payment_mode = fields.payment_mode;
        if (fields.payment_mode === 'Prepaid') { body.cod = 0; local.cod_amount = 0; }
    }
    if (fields.cod_amount !== undefined && fields.cod_amount !== '' && (fields.payment_mode || row.payment_mode) === 'COD') {
        const c = Number(fields.cod_amount); if (!(c > 0)) throw bad('COD amount must be more than 0'); body.cod = c; local.cod_amount = c;
    }
    if (fields.box) {
        const s = await getSettings();
        const b = s.boxes.find(x => x.key === fields.box);
        if (b) { local.box = b.key; for (const [k, col, dk] of [['l', 'length_cm', 'shipment_length'], ['b', 'width_cm', 'shipment_width'], ['h', 'height_cm', 'shipment_height']]) if (!fields[k]) { body[dk] = b[k]; local[col] = b[k]; } }
    }
    for (const [k, col, dk] of [['l', 'length_cm', 'shipment_length'], ['b', 'width_cm', 'shipment_width'], ['h', 'height_cm', 'shipment_height']]) {
        if (fields[k]) { const v = Number(fields[k]); if (!(v > 0)) throw bad('Sizes must be more than 0'); body[dk] = v; local[col] = v; }
    }
    if (fields.weight_g) { const g = Math.round(Number(fields.weight_g)); if (!(g >= 50)) throw bad('Weight must be at least 50 g'); body.gm = g; local.weight_g = g; }
    // Delhivery answers "status: true" to a products edit but keeps the old items on the label,
    // so new items go through remakeWithItems (a new AWB) instead.
    if (fields.products_desc && clean(fields.products_desc) !== clean(row.products_desc)) throw bad('New items need a new AWB: use "Cancel & make new AWB"');
    if (!Object.keys(body).length) throw bad('Nothing to change');
    const jobId = await startJob('edit', `Edit ${row.order_number || row.awb}`, actor, 1);
    try {
        await dlv.edit(row.awb, body);
    } catch (err) {
        await finishJob(jobId, { failed: 1, summary: err.message, errors: [{ order_number: row.order_number, awb: row.awb, error: err.message }] });
        throw Object.assign(err, { status: 502 });
    }
    const cols = Object.keys(local);
    if (cols.length) await db.query(`UPDATE shipments SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [id, ...cols.map(c => local[c])]);
    if (row.bucket === 'ndr') await db.query(`UPDATE shipments SET ndr_action = 'EDITED', ndr_action_at = CURRENT_TIMESTAMP, ndr_action_by = $2 WHERE id = $1`, [id, actor || null]);
    const said = { name: 'name', phone: 'phone', add: 'address', pt: 'payment', cod: 'COD amount', gm: 'weight', shipment_length: 'size', shipment_width: 'size', shipment_height: 'size', products_desc: 'products' };
    await finishJob(jobId, { ok: 1, summary: `Changed ${[...new Set(Object.keys(body).map(k => said[k] || k))].join(', ')} on AWB ${row.awb}` });
    return { ok: true };
}

/**
 * New items on a parcel Delhivery hasn't picked up: their edit API can't change the number of
 * pieces, and the label keeps what the AWB was made with, so the AWB is cancelled and made again
 * with the new products and quantity (Shopify's tracking moves to the new AWB, the customer is
 * sent it). Returns the new AWB and its label.
 */
async function remakeWithItems(id, { products_desc, quantity, name, phone, add } = {}, actor) {
    const row = (await db.query('SELECT * FROM shipments WHERE id = $1', [id])).rows[0];
    if (!row) throw Object.assign(new Error('Shipment not found'), { status: 404 });
    if (row.bucket !== 'waiting_pickup') throw Object.assign(new Error(`Delhivery has already picked up AWB ${row.awb}: its items can't change now`), { status: 409 });
    if (!row.order_number) throw Object.assign(new Error('This parcel has no order, so it can\'t be re-made from here'), { status: 400 });
    const desc = clean(products_desc).slice(0, 480);
    if (!desc) throw Object.assign(new Error('Write the products, e.g. "Doom Tee - Black / M x1"'), { status: 400 });
    const pieces = Number(quantity) > 0 ? Math.round(Number(quantity)) : piecesIn(desc);
    // Keep the new items on the order, so the new AWB (and any later one) is made with them.
    await db.query(
        `INSERT INTO shipping_overrides (order_number, products_desc, quantity, name, phone, address, updated_by, updated_at) VALUES ($1,$2,$3,$5,$6,$7,$4,CURRENT_TIMESTAMP)
         ON CONFLICT (order_number) DO UPDATE SET products_desc = $2, quantity = $3, updated_by = $4, updated_at = CURRENT_TIMESTAMP,
                name = COALESCE($5, shipping_overrides.name), phone = COALESCE($6, shipping_overrides.phone), address = COALESCE($7, shipping_overrides.address)`,
        [row.order_number, desc, pieces, actor || null, clean(name) || null, phone ? digits(phone).slice(-10) || null : null, clean(add) || null]);
    await cancelOne(id, actor);
    const r = await createMany([{ order_number: row.order_number, recreate_of: id }], { actor, kind: 'recreate' });
    if (!r.created?.length) {
        const why = r.failed?.[0]?.error || 'Delhivery made no AWB';
        throw Object.assign(new Error(`AWB ${row.awb} was cancelled but the new one failed: ${why}. Re-create it from Shipping → Cancelled.`), { status: 502 });
    }
    const awb = r.created[0].awb;
    await alert({ title: `${row.order_number}: new AWB ${awb}, swap the label`,
        body: `The items changed (${desc}), so AWB ${row.awb} was cancelled and ${awb} made by ${String(actor || '').split('@')[0] || 'the CRM'}. If the parcel is packed, print the new label and replace the old one.` }).catch(() => {});
    return { old_awb: row.awb, awb, id: r.created[0].id, label_url: r.labels?.[0]?.url || null, pieces, warnings: r.warnings || [] };
}

/** Book a pickup for everything at our location still waiting. */
/**
 * Book a Delhivery pickup at the warehouse. `awbs` (optional) are the parcels it is for, picked on
 * Shipping → Ready to ship: Delhivery books pickups per warehouse with a parcel count, not per AWB,
 * so they set the count and are recorded with the booking, then re-checked with Delhivery so their
 * new status (Ready for pickup) shows at once rather than at the next sync.
 */
async function bookPickup({ date, time, count, awbs: picked } = {}, actor) {
    const s = await getSettings();
    const chosen = Array.isArray(picked) ? [...new Set(picked.map(String).filter(a => /^\d{6,20}$/.test(a)))] : [];
    if (Array.isArray(picked) && !chosen.length) throw Object.assign(new Error('Choose the parcels for the pickup'), { status: 400 });
    if (chosen.length) {
        const ok = (await db.query(`SELECT awb FROM shipments WHERE awb = ANY($1) AND bucket = 'waiting_pickup'`, [chosen])).rows.map(r => r.awb);
        const gone = chosen.filter(a => !ok.includes(a));
        if (gone.length) throw Object.assign(new Error(`${gone.length === 1 ? `AWB ${gone[0]} is` : `${gone.length} of them are`} no longer waiting for pickup; refresh the list`), { status: 400 });
    }
    const waiting = chosen.length ? chosen : (await db.query(
        `SELECT awb FROM shipments WHERE bucket = 'waiting_pickup' AND COALESCE(pickup_location, $1) = $1`, [s.pickup_location])).rows.map(r => r.awb);
    const n = Math.max(1, parseInt(count, 10) || waiting.length || 1);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
    const at = /^\d{2}:\d{2}(:\d{2})?$/.test(time || '') ? (time.length === 5 ? `${time}:00` : time) : s.pickup_time;
    const jobId = await startJob('pickup', `Pickup ${day} ${at.slice(0, 5)} · ${n} parcels`, actor, 1);
    let r;
    try {
        r = await dlv.requestPickup({ date: day, time: at, location: s.pickup_location, count: n });
    } catch (err) {
        await finishJob(jobId, { failed: 1, summary: err.message, errors: [{ error: err.message }] });
        throw Object.assign(err, { status: 502 });
    }
    const pickupId = String(r?.pickup_id || r?.pickupId || r?.id || '') || null;
    const row = (await db.query(
        `INSERT INTO shipping_pickups (pickup_id, pickup_date, pickup_time, location, expected_count, awbs, response, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [pickupId, day, at, s.pickup_location, n, waiting, JSON.stringify(r || {}), actor || null])).rows[0];
    // Booked again: parcels moved back to Ready to ship by hand go on to Ready for pickup.
    if (waiting.length) await db.query(`UPDATE shipments SET back_to_ready_at = NULL, back_to_ready_by = NULL WHERE awb = ANY($1)`, [waiting]);
    // Ask Delhivery straight away where the chosen parcels now stand.
    let moved = null;
    if (chosen.length) {
        moved = 0;
        try {
            for (const S of await dlv.track(chosen)) {
                const t = await applyTracking(S);
                if (t?.was && t.row && t.was.status_code !== t.row.status_code) moved++;
            }
        } catch { moved = null; }
    }
    await finishJob(jobId, { ok: 1, summary: `Pickup ${pickupId || '(no id returned)'} booked for ${day} ${at.slice(0, 5)}${chosen.length ? ` · ${chosen.length} chosen parcel${chosen.length === 1 ? '' : 's'}` : ''}` });
    return { ...row, chosen: chosen.length, moved };
}

/* ───────────────────────────── worker ───────────────────────────── */

let timer = null;
function start() {
    if (timer) return;
    if (dlv.configured()) {
        setTimeout(() => checkPendingPincodes().catch(e => console.error('pincode check:', e.message)), 10 * 60_000);
        setInterval(() => checkPendingPincodes().catch(e => console.error('pincode check:', e.message)), 6 * 3600_000);
    }
    const tick = async () => {
        try {
            if (!dlv.configured()) return;
            const s = await getSettings();
            if (s.sync_enabled) await sync();
            // Where Shiprocket's parcels stand: its newest orders are enough, the older ones are delivered.
            if (s.sync_enabled && require('./shiprocket-api').configured()) await require('./shiprocket-ship').sync('Automatic', { pages: 5 }).catch(e => console.error('shiprocket sync:', e.message));
            if (s.auto_pickup) {
                const ist = new Date(Date.now() + 5.5 * 3600000);
                const today = ist.toISOString().slice(0, 10);
                const hour = ist.getUTCHours();
                const booked = (await db.query(`SELECT 1 FROM shipping_pickups WHERE pickup_date = $1`, [today])).rows[0];
                const waiting = (await db.query(`SELECT COUNT(*)::int AS n FROM shipments WHERE bucket = 'waiting_pickup' AND COALESCE(pickup_location, $1) = $1`, [s.pickup_location])).rows[0].n;
                if (!booked && waiting && hour >= 10 && hour < 16) await bookPickup({ date: today, count: waiting }, 'Automatic');
            }
        } catch (err) {
            console.error('shipping worker:', err.message);
        }
    };
    setTimeout(tick, 2 * 60 * 1000).unref();
    timer = setInterval(tick, 30 * 60 * 1000);
    timer.unref();
}

module.exports = {
    unserviceableList, unserviceableCount, resolveUnserviceable, recheckUnserviceable, noteUnserviceable, checkPendingPincodes,
    shopifyUnfulfil, estimate, getSettings, saveSettings, sync, quote, createMany, setModes, modesForOrders, createManual, statusOf, bulkCheck, linkTracking, saveOverride, patchOverride, setCollectable, overrideFor, changeForCustomer, fillCharges, catalog, packFor, RETURN_BUCKETS, recreate, markNotShipping, cancelOne, reattempt, editOne, bookPickup, holdOrders, releaseOrders,
    moveToUnserviceable, labelsFor: (awbs) => dlv.labels(awbs, '4R'), bucketOf, fromTracking, trackingUrl, start,
    shopifyOrder, orderFacts, orderOf, applyTracking, remakeWithItems, piecesIn, withOverride,
};
