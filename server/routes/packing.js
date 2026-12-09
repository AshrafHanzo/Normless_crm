/**
 * The packing bench: confirming an order packed, and the dispatch log that comes out of it.
 *
 * What is recorded is a SNAPSHOT of the parcel as it left — the courier's AWB, who it went to,
 * what was in it — rather than a pointer to the order. Three reasons, all of which have bitten
 * this app before: an order can be edited afterwards, a customer's address changes, and Shopify
 * stops serving order data older than sixty days. A dispatch record has to outlive all three.
 *
 * The AWB is not typed. By the time a parcel is packed the order has been fulfilled in Shopify and
 * the courier has assigned a tracking number, so it is read straight off the fulfilment. When it
 * is not there yet — packing ahead of fulfilment — the row is still written and the AWB can be
 * filled in afterwards, because refusing to record a parcel that physically exists would be worse
 * than recording it without a number.
 */

const express = require('express');
const db = require('../db/connection');
const { hasPermission } = require('../utils/permissions');
const { tableParams, pagination } = require('../utils/table');
const { toCsv } = require('../utils/csv');

const router = express.Router();

const PACKED_SORTS = {
    order_number: 'order_number', awb: 'awb', customer_name: 'customer_name',
    total_price: 'total_price', packed_by: 'packed_by', packed_at: 'packed_at',
};

/** Same right as the scanner itself — the bench that scans is the bench that packs. */
const canScan = async (req, res, next) => {
    try {
        if (!await hasPermission(req, 'can_scan_orders')) return res.status(403).json({ error: 'Access denied' });
        next();
    } catch (err) { next(err); }
};
router.use(canScan);

const trim = (v) => { const t = String(v ?? '').trim(); return t || null; };
const safeJson = (v, fallback) => { try { return typeof v === 'string' ? (JSON.parse(v || 'null') ?? fallback) : (v || fallback); } catch { return fallback; } };

/** "#11553" and "11553" are the same label; orders are stored with the hash. */
const orderKey = (v) => {
    const raw = String(v ?? '').trim();
    const digits = raw.match(/\d{3,}/);
    return digits ? `#${digits[0]}` : raw;
};

/** The numeric id inside "gid://shopify/Order/123", for the REST call. */
const restId = (gid) => (String(gid || '').match(/(\d+)\s*$/) || [])[1] || null;

/**
 * What Shopify knows that we don't hold locally: where the parcel is going, and the AWB the
 * courier put on it. Never allowed to fail the confirmation — a packer at the bench cannot do
 * anything about Shopify being slow, and the parcel is packed either way.
 */
async function shopifyDispatchDetails(shopifyOrderId) {
    const id = restId(shopifyOrderId);
    const domain = process.env.SHOPIFY_STORE_DOMAIN;
    const token = process.env.SHOPIFY_ACCESS_TOKEN;
    if (!id || !domain || !token) return {};
    try {
        const url = `https://${domain}/admin/api/2026-04/orders/${id}.json`
            + '?fields=id,name,phone,email,shipping_address,fulfillments,total_price';
        const res = await fetch(url, { headers: { 'X-Shopify-Access-Token': token } });
        if (!res.ok) throw new Error(`Shopify order request failed (${res.status})`);
        const { order } = await res.json();
        if (!order) return {};
        const addr = order.shipping_address || {};
        // The latest fulfilment that actually carries a tracking number: a split or re-issued
        // shipment leaves the earlier one behind, and the live label is the last one made.
        const tracked = (order.fulfillments || [])
            .filter(f => f.status !== 'cancelled' && (f.tracking_number || (f.tracking_numbers || [])[0]))
            .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
            .pop();
        return {
            awb: trim(tracked?.tracking_number || (tracked?.tracking_numbers || [])[0]),
            courier: trim(tracked?.tracking_company),
            tracking_url: trim(tracked?.tracking_url || (tracked?.tracking_urls || [])[0]),
            customer_name: trim(addr.name || [addr.first_name, addr.last_name].filter(Boolean).join(' ')),
            customer_phone: trim(addr.phone || order.phone),
            customer_email: trim(order.email),
            ship_address: trim([addr.address1, addr.address2].filter(Boolean).join(', ')),
            ship_city: trim(addr.city),
            ship_state: trim(addr.province),
            ship_pincode: trim(addr.zip),
        };
    } catch (err) {
        console.error('packing: could not read the order from Shopify:', err.message);
        return {};
    }
}

/** The order as this database holds it, with its customer. */
async function localOrder(orderNumber) {
    const r = await db.query(
        `SELECT o.id, o.shopify_id, o.order_number, o.total_price, o.line_items_json,
                o.fulfillment_status, o.financial_status, o.cancelled_at, o.on_hold,
                c.first_name, c.last_name, c.email AS customer_email, c.phone AS customer_phone
           FROM orders o
           LEFT JOIN customers c ON c.shopify_id = o.customer_shopify_id
          WHERE o.order_number = $1`, [orderNumber]);
    return r.rows[0] || null;
}

const hydrate = (row) => (row ? { ...row, items: safeJson(row.items_json, []) } : null);

// Delhivery already has the parcel: picked up, on the way, delivered or coming back.
const WITH_DELHIVERY = ['in_transit', 'out_for_delivery', 'ndr', 'delivered', 'rto_transit', 'rto_returned', 'lost'];
const BUCKET_WORDS = {
    in_transit: 'in transit', out_for_delivery: 'out for delivery', ndr: 'a failed delivery attempt',
    delivered: 'delivered', rto_transit: 'coming back to us (RTO)', rto_returned: 'returned to us (RTO)', lost: 'lost',
};
const bare = (v) => String(v || '').trim().replace(/^#/, '').toUpperCase();

/**
 * Which parcel a scanned code means: an AWB, a Delhivery order id ("13584A" re-made, "13584S" from
 * a support ticket, "M1001" manual or marketing, "EXC-…"), or a plain order number. Each parcel has
 * its own line in the dispatch log (`ref`): the order number for the order's own parcel, else its
 * Delhivery order id, so re-made, support and marketing parcels are counted too.
 */
async function resolveParcel(code) {
    const raw = String(code ?? '').trim();
    if (!raw) return null;
    let flat = raw.replace(/\s+/g, '');
    // A parcel Shiprocket shipped: its courier's AWB, or the order id we gave it ("SR13737").
    let sr = (await db.query(`SELECT * FROM shiprocket_orders WHERE UPPER(awb) = $1 LIMIT 1`, [flat.toUpperCase()])).rows[0] || null;
    if (sr) flat = sr.order_number;
    else if (/^SR\d+$/i.test(flat)) flat = flat.slice(2);
    let ship = null;
    if (!sr && /^\d{10,20}$/.test(flat)) {
        ship = (await db.query(`SELECT * FROM shipments WHERE awb = $1`, [flat])).rows[0] || null;
    }
    if (!ship && /[A-Za-z]/.test(flat)) {
        ship = (await db.query(
            `SELECT * FROM shipments WHERE UPPER(LTRIM(delhivery_order, '#')) = $1 AND COALESCE(direction, 'forward') = 'forward'
              ORDER BY id DESC LIMIT 1`, [bare(flat)])).rows[0] || null;
    }
    let order = null;
    if (ship?.order_number) order = await localOrder(ship.order_number);
    if (!ship) {
        const num = orderKey(flat);
        order = await localOrder(num);
        if (!order && !/^\d{10,20}$/.test(flat)) return null;
        if (order) {
            // The order's current parcel: a live one before a cancelled one, the newest first.
            ship = (await db.query(
                `SELECT * FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward'
                  ORDER BY (bucket = 'cancelled'), COALESCE(manifested_at, created_at) DESC LIMIT 1`, [order.order_number])).rows[0] || null;
        }
    }
    if (!ship && !order) return null;
    // An order with no Delhivery parcel of its own that Shiprocket shipped.
    if (!sr && order && (!ship || ship.bucket === 'cancelled')) {
        sr = (await db.query(`SELECT * FROM shiprocket_orders WHERE order_number = $1 AND state = 'shipped'`, [order.order_number])).rows[0] || null;
        if (sr) ship = null;
    }
    const own = !ship || !ship.delhivery_order || bare(ship.delhivery_order) === bare(order?.order_number);
    const ref = own && order ? order.order_number
        : (/^\d/.test(bare(ship.delhivery_order)) ? `#${bare(ship.delhivery_order)}` : bare(ship.delhivery_order));
    const kind = own ? 'order'
        : ship.source === 'manual' ? (String(ship.source_ref || '').startsWith('marketing:') ? 'marketing' : String(ship.source_ref || '').startsWith('support:') ? 'support' : 'manual')
            : /S\d*$/.test(bare(ship.delhivery_order)) ? 'support' : ship.recreated_from || /[A-Z]$/.test(bare(ship.delhivery_order)) ? 'recreated' : 'other';
    let warning = null;
    if (ship && WITH_DELHIVERY.includes(ship.bucket)) {
        warning = { kind: 'with_delhivery', text: `Delhivery already has this parcel: it is ${BUCKET_WORDS[ship.bucket] || ship.status}. This looks like a duplicate.` };
    } else if (ship?.bucket === 'cancelled') {
        warning = { kind: 'cancelled', text: ship.recreated_as ? `This label (AWB ${ship.awb}) was cancelled: use the new label, AWB ${ship.recreated_as}.` : `AWB ${ship.awb} is CANCELLED by Delhivery: don't send this label.` };
    }
    if (sr && !ship) {
        // Already with Shiprocket's courier: a second label would be a duplicate.
        if (/picked|transit|deliver|rto|out for|undeliver|lost/i.test(sr.status || '') && !/scheduled/i.test(sr.status || '')) {
            warning = { kind: 'with_shiprocket', text: `Shiprocket's courier already has this parcel: it is ${String(sr.status).toLowerCase()}. This looks like a duplicate.` };
        }
    }
    return { ref, kind, ship, order, warning, sr: sr && !ship ? sr : null };
}

/** A dispatch-log row for a parcel that isn't an order's own (re-made, support, marketing, manual). */
function parcelRowValues(p, extra) {
    const s = p.ship || {};
    const lines = safeJson(p.order?.line_items_json, []);
    const items = (p.kind === 'recreated' && lines.length)
        ? lines.map(it => ({ title: it.title, variant: it.variant || null, quantity: Number(it.quantity) || 0, shopify_variant_id: it.shopify_variant_id || null }))
        : [{ title: s.products_desc || 'Parcel', variant: null, quantity: Number(s.pieces) || 1 }];
    return [p.ref, p.order?.shopify_id || null, s.awb || null, 'Delhivery',
        s.awb ? `https://www.delhivery.com/track-v2/package/${encodeURIComponent(s.awb)}` : null,
        s.consignee_name || null, s.consignee_phone || null, p.order?.customer_email || null, s.consignee_address || null,
        s.consignee_city || null, s.consignee_state || null, s.consignee_pincode || null,
        Number(s.total_amount) || null, items.reduce((n, it) => n + it.quantity, 0), JSON.stringify(items),
        extra.note, extra.by];
}

/** One row of the dispatch log, by order number. Used by the scanner to say "already packed". */
async function packedRow(orderNumber) {
    const r = await db.query('SELECT * FROM packed_orders WHERE order_number = $1', [orderNumber]);
    return hydrate(r.rows[0]);
}

/**
 * POST /api/scanner/packed { order_number, awb?, note? }
 *
 * Confirm a parcel packed. Idempotent on the order number: scanning the same label twice is the
 * same parcel, so the second one reports what the first recorded rather than logging a dispatch
 * that never happened.
 */
router.post('/packed', async (req, res) => {
    try {
        const code = trim(req.body?.code) || trim(req.body?.order_number);
        if (!code) return res.status(400).json({ error: 'Which order was packed?' });
        const parcel = await resolveParcel(code);
        if (!parcel) return res.status(404).json({ error: `"${code}" isn't an order, AWB or shipment the CRM knows — run a sync and scan it again.` });
        const orderNumber = parcel.ref;

        // The AWB in hand is packed: Shipping lists it under Packed, ready to book a pickup.
        // Not a dead or duplicate label, a cancelled order, or (unless insisted) a held one.
        if (parcel.ship?.id && parcel.ship.bucket === 'waiting_pickup' && !parcel.warning && !parcel.order?.cancelled_at
            && (!parcel.order?.on_hold || req.body?.force)) {
            await db.query(`UPDATE shipments SET packed_at = COALESCE(packed_at, now()), packed_by = COALESCE(packed_by, $2) WHERE id = $1`,
                [parcel.ship.id, req.user?.username || null]);
        }

        const existing = await packedRow(orderNumber);
        // The log has this order from an earlier label that is now dead (cancelled, returned, lost,
        // or re-sent through Shiprocket): this is its new parcel, so the row moves to the new label.
        const newAwb = parcel.ship?.awb || parcel.sr?.awb || null;
        if (existing && newAwb && existing.awb && existing.awb !== newAwb && !parcel.warning && !parcel.order?.cancelled_at
            && (!parcel.order?.on_hold || req.body?.force)) {
            const old = (await db.query(`SELECT bucket FROM shipments WHERE awb = $1`, [existing.awb])).rows[0];
            if (!old || ['cancelled', 'rto_returned', 'lost'].includes(old.bucket)) {
                const r = await db.query(
                    `UPDATE packed_orders SET awb = $1, courier = $2, tracking_url = $3, packed_at = now(), packed_by = $4,
                            note = concat_ws(' · ', NULLIF(note, ''), $5::text), updated_at = CURRENT_TIMESTAMP
                      WHERE id = $6 RETURNING *`,
                    [newAwb, parcel.sr ? `Shiprocket${parcel.sr.courier ? ` · ${parcel.sr.courier}` : ''}` : 'Delhivery',
                        parcel.sr ? `https://shiprocket.co/tracking/${encodeURIComponent(newAwb)}` : `https://www.delhivery.com/track-v2/package/${encodeURIComponent(newAwb)}`,
                        req.user?.username || null, `new label, was AWB ${existing.awb}`, existing.id]);
                console.log(`📦 ${orderNumber} re-packed with new AWB ${newAwb} (was ${existing.awb}) by ${req.user?.username || 'unknown'}`);
                return res.status(201).json({ packed: hydrate(r.rows[0]), already: false, relabelled: existing.awb });
            }
        }
        if (existing) return res.json({ packed: existing, already: true });

        // Already picked up / delivered, or a dead label: refused unless the bench insists (force).
        if (parcel.warning && !req.body?.force) {
            return res.status(409).json({ error: `${orderNumber}: ${parcel.warning.text}`, warning: parcel.warning.kind, ref: orderNumber });
        }

        // Re-made, support, marketing and manual parcels: recorded from the shipment itself.
        if (parcel.kind !== 'order') {
            if (parcel.order?.cancelled_at) return res.status(409).json({ error: `Order ${parcel.order.order_number} is cancelled — it should not be going out.` });
            const r = await db.query(
                `INSERT INTO packed_orders
                   (order_number, shopify_order_id, awb, courier, tracking_url, customer_name,
                    customer_phone, customer_email, ship_address, ship_city, ship_state, ship_pincode,
                    total_price, total_qty, items_json, note, packed_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
                 ON CONFLICT (order_number) DO NOTHING RETURNING *`,
                parcelRowValues(parcel, { note: trim(req.body?.note) || `${parcel.kind} parcel`, by: req.user?.username || null }));
            if (!r.rows[0]) return res.json({ packed: await packedRow(orderNumber), already: true });
            console.log(`📦 ${orderNumber} (${parcel.kind}) packed by ${req.user?.username || 'unknown'} · AWB ${r.rows[0].awb || '-'}`);
            return res.status(201).json({ packed: hydrate(r.rows[0]), already: false });
        }

        const order = parcel.order;
        if (!order) return res.status(404).json({ error: `Order ${orderNumber} is not in the CRM yet — run a sync and scan it again.` });
        if (order.cancelled_at) return res.status(409).json({ error: `Order ${orderNumber} is cancelled — it should not be going out.` });
        // A held order is one somebody deliberately stopped. The bench can still record it after
        // being told — the hold may have been lifted a minute ago and the sync not caught up — but
        // only deliberately, with `force`. Scanning a stack in bulk sends none, so a held parcel
        // drops out of the run instead of going out in it.
        if (order.on_hold && !req.body?.force) {
            return res.status(409).json({ error: `Order ${orderNumber} is ON HOLD — do not pack it.`, on_hold: true });
        }

        const items = safeJson(order.line_items_json, []).map(it => ({
            title: it.title, variant: it.variant || null, quantity: Number(it.quantity) || 0,
            shopify_variant_id: it.shopify_variant_id || null,
        }));
        const fromShopify = await shopifyDispatchDetails(order.shopify_id);
        const localName = [order.first_name, order.last_name].filter(Boolean).join(' ');

        const r = await db.query(
            `INSERT INTO packed_orders
               (order_number, shopify_order_id, awb, courier, tracking_url, customer_name,
                customer_phone, customer_email, ship_address, ship_city, ship_state, ship_pincode,
                total_price, total_qty, items_json, note, packed_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
             ON CONFLICT (order_number) DO NOTHING
             RETURNING *`,
            [orderNumber, order.shopify_id,
                trim(req.body?.awb) || parcel.ship?.awb || parcel.sr?.awb || fromShopify.awb || null,
                parcel.sr ? `Shiprocket${parcel.sr.courier ? ` · ${parcel.sr.courier}` : ''}` : (fromShopify.courier || null),
                parcel.sr?.awb ? `https://shiprocket.co/tracking/${encodeURIComponent(parcel.sr.awb)}` : (fromShopify.tracking_url || null),
                fromShopify.customer_name || trim(localName), fromShopify.customer_phone || trim(order.customer_phone),
                fromShopify.customer_email || trim(order.customer_email), fromShopify.ship_address || null,
                fromShopify.ship_city || null, fromShopify.ship_state || null, fromShopify.ship_pincode || null,
                order.total_price, items.reduce((n, it) => n + it.quantity, 0), JSON.stringify(items),
                trim(req.body?.note), req.user?.username || null]);

        // Lost the race with another bench scanning the same label — report theirs.
        if (!r.rows[0]) return res.json({ packed: await packedRow(orderNumber), already: true });

        console.log(`📦 ${orderNumber} packed by ${req.user?.username || 'unknown'}${r.rows[0].awb ? ` · AWB ${r.rows[0].awb}` : ' · no AWB yet'}`);
        res.status(201).json({ packed: hydrate(r.rows[0]), already: false });
    } catch (err) {
        console.error('packing confirm error:', err);
        res.status(500).json({ error: 'Failed to record this parcel' });
    }
});

/**
 * POST /api/scanner/packed/:id/awb { awb? }
 *
 * Fill in a missing tracking number — read from Shopify again, or typed in when the courier gave
 * one outside Shopify. Only ever fills a blank: an AWB already recorded is what was on the parcel.
 */
router.post('/packed/:id/awb', async (req, res) => {
    try {
        const row = (await db.query('SELECT * FROM packed_orders WHERE id = $1', [req.params.id])).rows[0];
        if (!row) return res.status(404).json({ error: 'That parcel is not in the log' });
        if (row.awb) return res.json({ packed: hydrate(row), unchanged: true });

        const typed = trim(req.body?.awb);
        const found = typed ? { awb: typed } : await shopifyDispatchDetails(row.shopify_order_id);
        if (!found.awb) return res.status(404).json({ error: 'Shopify still has no tracking number for this order' });

        const r = await db.query(
            `UPDATE packed_orders SET awb = $1, courier = COALESCE($2, courier),
                    tracking_url = COALESCE($3, tracking_url), updated_at = CURRENT_TIMESTAMP
              WHERE id = $4 RETURNING *`,
            [found.awb, found.courier || null, found.tracking_url || null, row.id]);
        res.json({ packed: hydrate(r.rows[0]) });
    } catch (err) {
        console.error('packing awb error:', err);
        res.status(500).json({ error: 'Failed to update the tracking number' });
    }
});

/** GET /api/scanner/packed — the dispatch log, newest first. */
/** The dispatch log's filters (search, from, to), shared by the list and its CSV download. */
function packedFilter({ search, from, to }) {
    const where = [];
    const vals = [];
    if (search) {
        vals.push(`%${String(search).trim().replace(/^#/, '')}%`);
        where.push(`(order_number ILIKE $${vals.length} OR awb ILIKE $${vals.length}
                     OR customer_name ILIKE $${vals.length} OR customer_phone ILIKE $${vals.length})`);
    }
    // Dates are the packer's day in IST, which is what the bench means by "today".
    const day = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
    if (day(from)) { vals.push(from); where.push(`(packed_at AT TIME ZONE 'Asia/Kolkata')::date >= $${vals.length}`); }
    if (day(to)) { vals.push(to); where.push(`(packed_at AT TIME ZONE 'Asia/Kolkata')::date <= $${vals.length}`); }
    return { vals, sql: where.length ? `WHERE ${where.join(' AND ')}` : '' };
}

/**
 * GET /api/scanner/packed.csv?search=&from=&to= — every parcel in the dispatch log that matches,
 * not just the page on screen, as a spreadsheet.
 */
router.get('/packed.csv', async (req, res) => {
    try {
        const { vals, sql } = packedFilter(req.query);
        const rows = (await db.query(
            `SELECT *, to_char(packed_at, 'YYYY-MM-DD HH24:MI') AS packed_at_text FROM packed_orders ${sql} ORDER BY packed_at DESC LIMIT 50000`, vals)).rows;
        const out = rows.map(hydrate).map(r => ({
            order: r.order_number, awb: r.awb || '', courier: r.courier || '', tracking: r.tracking_url || '',
            customer: r.customer_name || '', phone: r.customer_phone || '', email: r.customer_email || '',
            address: r.ship_address || '', city: r.ship_city || '', state: r.ship_state || '', pincode: r.ship_pincode || '',
            items: (r.items || []).map(i => `${i.title}${i.variant ? ` (${i.variant})` : ''} x${i.quantity}`).join('; '),
            units: r.total_qty ?? '', value: r.total_price ?? '', note: r.note || '',
            packed_by: r.packed_by || '', packed_at: r.packed_at_text || '',
        }));
        const range = [...new Set([req.query.from, req.query.to].filter(Boolean))];
        const name = `packed-orders${range.length ? `-${range.join('-to-')}` : ''}.csv`;
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="${name}"`);
        res.send(toCsv(out, [
            { key: 'order', label: 'Order' }, { key: 'awb', label: 'AWB' }, { key: 'courier', label: 'Courier' },
            { key: 'customer', label: 'Customer' }, { key: 'phone', label: 'Phone' }, { key: 'email', label: 'Email' },
            { key: 'address', label: 'Address' }, { key: 'city', label: 'City' }, { key: 'state', label: 'State' }, { key: 'pincode', label: 'Pincode' },
            { key: 'items', label: 'Items' }, { key: 'units', label: 'Units' }, { key: 'value', label: 'Value (Rs)' },
            { key: 'packed_by', label: 'Packed by' }, { key: 'packed_at', label: 'Packed at (IST)' },
            { key: 'note', label: 'Note' }, { key: 'tracking', label: 'Tracking link' },
        ]));
    } catch (err) {
        console.error('packing csv error:', err);
        res.status(500).json({ error: 'Failed to download the dispatch log' });
    }
});

router.get('/packed', async (req, res) => {
    try {
        const t = tableParams(req.query, { sortable: PACKED_SORTS, defaultSort: 'packed_at' });
        const { vals, sql } = packedFilter(req.query);

        const rows = (await db.query(
            `SELECT * FROM packed_orders ${sql} ${t.orderBy} LIMIT ${t.limit} OFFSET ${t.offset}`, vals)).rows;
        const total = (await db.query(`SELECT COUNT(*)::int AS n FROM packed_orders ${sql}`, vals)).rows[0].n;
        const today = (await db.query(
            `SELECT COUNT(*)::int AS n FROM packed_orders
              WHERE (packed_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date`)).rows[0].n;
        const missing = (await db.query('SELECT COUNT(*)::int AS n FROM packed_orders WHERE awb IS NULL')).rows[0].n;

        res.json({ packed: rows.map(hydrate), summary: { total, today, missing_awb: missing }, pagination: pagination(total, t) });
    } catch (err) {
        console.error('packing log error:', err);
        res.status(500).json({ error: 'Failed to load the dispatch log' });
    }
});

/**
 * DELETE /api/scanner/packed/:id — owner/admin only.
 * A parcel wrongly marked packed has to be removable, but not by the bench that marked it.
 */
router.delete('/packed/:id', async (req, res) => {
    if (req.user?.role !== 'owner' && req.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Only an owner or admin can remove a dispatch record' });
    }
    try {
        const r = await db.query('DELETE FROM packed_orders WHERE id = $1 RETURNING order_number', [req.params.id]);
        if (!r.rows[0]) return res.status(404).json({ error: 'That parcel is not in the log' });
        console.log(`🗑️  packed record for ${r.rows[0].order_number} removed by ${req.user?.username}`);
        res.json({ success: true });
    } catch (err) {
        console.error('packing delete error:', err);
        res.status(500).json({ error: 'Failed to remove the record' });
    }
});

module.exports = router;
module.exports.packedRow = packedRow;
module.exports.resolveParcel = resolveParcel;
