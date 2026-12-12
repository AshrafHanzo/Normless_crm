/**
 * Shiprocket bulk-upload sheet. Orders Delhivery won't take (pincode not served, or refused) go out
 * through Shiprocket's partner couriers: the CRM fills Shiprocket's own "Bulk Order Advance"
 * template (kept in server/data) and the team uploads it on Shiprocket → Orders → Bulk Orders.
 *
 * Everything comes from the CRM's copy of the order (so it works past Shopify's 60-day window),
 * with the details changed in the CRM (shipping_overrides) on top, the same as for Delhivery.
 */
const path = require('path');
const ExcelJS = require('exceljs');
const db = require('../db/connection');
const shipping = require('./shipping');
const { parseCsv } = require('../utils/csv');

const TEMPLATE = path.join(__dirname, '..', 'data', 'shiprocket-bulk-template.xlsx');
const FIRST_ROW = 3;                       // row 1 groups the columns, row 2 names them, data from row 3
const digits = (v) => String(v ?? '').replace(/\D/g, '');
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
// Shiprocket: no symbols in the order id, 30 characters at most.
const refOf = (num, prefix = '') => `${prefix}${String(num).replace(/[^A-Za-z0-9]/g, '')}`.slice(0, 30);
const skuOf = (title, variant) => clean(`${title} ${variant || ''}`).toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'ITEM';

const COLS = {
    id: 1, date: 2, mobile: 4, first: 5, last: 6, address: 7, pin: 9, city: 10, state: 11, country: 12, email: 13,
    pickup: 24, channel: 25, payment: 26, product: 27, sku: 28, qty: 29, price: 30, partial: 31, paid: 32,
    shipping: 37, discount: 41, tag: 42, docs: 43, weight: 45, length: 46, breadth: 47, height: 48,
};

/** Everything the sheet needs for one order, or why it can't be sent. */
async function describe(orderNumber) {
    const o = (await db.query(
        `SELECT o.order_number, o.created_at, o.total_price, o.financial_status, o.line_items_json, o.phones, o.email,
                o.ship_name, o.ship_phone, o.ship_address, o.ship_city, o.ship_state, o.ship_pincode,
                c.first_name, c.last_name, c.phone AS cust_phone, c.email AS cust_email
           FROM orders o LEFT JOIN customers c ON c.shopify_id = o.customer_shopify_id WHERE o.order_number = $1`, [orderNumber])).rows[0];
    const old = (await db.query(
        `SELECT * FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward' ORDER BY created_at DESC LIMIT 1`, [orderNumber])).rows[0];
    if (!o) return { order: orderNumber, problems: ['order is not in the CRM'] };
    let items = [];
    try { items = typeof o.line_items_json === 'string' ? JSON.parse(o.line_items_json || '[]') : (o.line_items_json || []); } catch { items = []; }
    items = items.filter(li => Number(li.quantity) > 0);

    // Details as the team last saw them: the parcel's, else the order's, then any changes made in the CRM.
    const cod = old ? old.payment_mode === 'COD' : String(o.financial_status || '').toLowerCase() === 'pending';
    const base = {
        name: clean(old?.consignee_name || o.ship_name || `${o.first_name || ''} ${o.last_name || ''}`),
        add: clean(old?.consignee_address || o.ship_address), city: clean(old?.consignee_city || o.ship_city),
        state: clean(old?.consignee_state || o.ship_state), pin: digits(old?.consignee_pincode || o.ship_pincode).slice(0, 6),
        phone: digits(old?.consignee_phone || o.ship_phone || o.cust_phone || (o.phones || []).find(p => /^[6-9]\d{9}$/.test(digits(p).slice(-10))) || '').slice(-10),
        products_desc: '', quantity: items.reduce((n, li) => n + Number(li.quantity), 0) || 1,
        lines: items.map(li => ({ product_id: li.shopify_product_id ? String(li.shopify_product_id) : null, title: li.title, qty: Number(li.quantity) || 1, grams: 0 })),
    };
    const facts = shipping.withOverride(base, await shipping.overrideFor(orderNumber));

    const problems = [];
    if (!facts.name) problems.push('name missing');
    if (!facts.add || facts.add.length < 5) problems.push('address missing or too short');
    if (!/^[1-9]\d{5}$/.test(facts.pin)) problems.push(`pincode "${facts.pin || '—'}" isn't valid`);
    if (!/^[6-9]\d{9}$/.test(facts.phone)) problems.push(`phone "${facts.phone || '—'}" isn't a valid mobile`);
    if (!facts.city) problems.push('city missing');
    if (!facts.state) problems.push('state missing');
    if (!items.length) problems.push('no items on the order');

    // Prices: the order's own lines; whatever is left to reach the total is shipping (or a discount).
    const lines = items.map(li => ({
        title: clean(li.title).slice(0, 190), variant: clean(li.variant), qty: Number(li.quantity) || 1, price: money(li.price),
    }));
    const itemsTotal = lines.reduce((t, l) => t + l.price * l.qty, 0);
    const total = money(old?.total_amount || o.total_price) || itemsTotal;
    const gap = money(total - itemsTotal);
    // An amount to collect set on a ticket (an amount dispute) wins.
    const useCod = facts.payment_mode ? facts.payment_mode === 'COD' : cod;
    const codAmount = !useCod ? 0 : facts.payment_mode ? money(facts.cod_amount) : money(old?.cod_amount || total);
    const paid = useCod ? Math.max(0, money(total - codAmount)) : 0;
    return { order: orderNumber, problems, facts, lines, cod: useCod, codAmount, paid, extra: gap > 0 ? { shipping: gap } : gap < 0 ? { discount: -gap } : {}, created_at: o.created_at, email: o.email || o.cust_email || '' };
}

/**
 * Fill the template for these orders. Orders that can't be sent (no valid phone, no address…) are
 * left out and listed in `skipped` with the reason. Returns { buffer, count, orders, skipped }.
 */
async function build(orderNumbers) {
    const s = await shipping.getSettings();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(TEMPLATE);
    const ws = wb.getWorksheet('Order Sheet');
    // Out go the sample rows and the instruction lines under them; the headers and the other sheets stay.
    for (const range of Object.keys(ws._merges || {})) {
        if (Number(String(range).match(/\d+/)?.[0]) >= FIRST_ROW) ws.unMergeCells(range);
    }
    for (let i = FIRST_ROW; i <= ws.rowCount; i++) {
        const row = ws.getRow(i);
        // Values and the sample rows' look (the struck-through, wrapped instruction text) both go.
        for (let c = 1; c <= 51; c++) { const cell = row.getCell(c); cell.value = null; cell.style = {}; }
        row.height = undefined;
        row.commit();
    }

    const sent = [], skipped = [];
    let r = FIRST_ROW;
    for (const num of [...new Set(orderNumbers.map(String))]) {
        const d = await describe(num);
        if (d.problems.length) { skipped.push({ order_number: num, why: d.problems.join('; ') }); continue; }
        const pack = await shipping.packFor(d.facts, s);
        const box = s.boxes.find(b => b.key === pack.box) || s.boxes[0];
        const [first, ...rest] = d.facts.name.split(' ');
        const date = new Date(d.created_at || Date.now());
        const ymd = [String(date.getDate()).padStart(2, '0'), String(date.getMonth() + 1).padStart(2, '0'), date.getFullYear()].join('-');
        d.lines.forEach((l, i) => {
            const row = ws.getRow(r++);
            const set = (k, v) => { if (v !== undefined && v !== '' && v !== null) row.getCell(COLS[k]).value = v; };
            set('id', refOf(num, s.shiprocket_order_prefix ?? 'SR')); set('date', ymd); set('mobile', d.facts.phone); set('first', first); set('last', rest.join(' ').replace(/^[^A-Za-z0-9]+$/, ''));
            set('address', d.facts.add); set('pin', d.facts.pin); set('city', d.facts.city); set('state', d.facts.state); set('country', 'India');
            set('email', d.email); set('pickup', s.shiprocket_pickup_id || undefined); set('channel', 'Custom');
            set('payment', d.cod ? 'COD' : 'Prepaid');
            set('product', l.variant ? `${l.title} - ${l.variant}`.slice(0, 200) : l.title);
            set('sku', skuOf(l.title, l.variant)); set('qty', l.qty); set('price', l.price);
            set('partial', d.cod && d.paid > 0 ? 'Yes' : 'No');
            if (d.cod && d.paid > 0 && i === 0) set('paid', d.paid);
            // Order-level amounts sit on the first row of the order only.
            if (i === 0) { set('shipping', d.extra.shipping); set('discount', d.extra.discount); }
            set('tag', s.shiprocket_order_tag ?? 'CRMSR');
            set('docs', 'No');
            set('weight', Math.round(pack.weight_g) / 1000); set('length', box.l); set('breadth', box.b); set('height', box.h);
            row.commit();
        });
        sent.push(num);
    }
    return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), count: sent.length, orders: sent, skipped };
}

/** Download: build the sheet and note when and by whom each order went into one. */
async function sheetFor(orderNumbers, actor) {
    if (!orderNumbers.length) throw Object.assign(new Error('Pick the orders for Shiprocket first'), { status: 400 });
    // Shiprocket's export said some of these already went out through it: not again. ("Self
    // fulfilled" doesn't count: it is Shopify's fulfilment from an old, cancelled Delhivery AWB.)
    const known = (await db.query(
        `SELECT order_number, sr_state, sr_courier, sr_awb FROM shipping_unserviceable WHERE order_number = ANY($1) AND sr_state = 'shipped'`,
        [orderNumbers])).rows;
    const held = new Map(known.map(k => [k.order_number, k]));
    const out = await build(orderNumbers.filter(n => !held.has(n)));
    for (const k of known) {
        out.skipped.push({ order_number: k.order_number, why: `already shipped in Shiprocket${k.sr_courier ? ` (${k.sr_courier}${k.sr_awb ? ` ${k.sr_awb}` : ''})` : ''}` });
    }
    if (out.orders.length) {
        await db.query(`UPDATE shipping_unserviceable SET shiprocket_at = CURRENT_TIMESTAMP, shiprocket_by = $2 WHERE order_number = ANY($1)`, [out.orders, actor || null]);
    }
    return out;
}

/**
 * Read Shiprocket's "all orders" export (CSV) and note, for every order on the list, where it
 * stands there. Shiprocket imports the Shopify orders itself, so most are in it already; one it
 * shipped is taken off the list with the courier and AWB. Matches the plain number or our prefix.
 */
async function importExport(text, actor) {
    const rows = parseCsv(text);
    const head = (rows[0] || []).map(h => String(h).trim().toLowerCase());
    const col = (name) => head.indexOf(name);
    const [cId, cStatus, cCourier, cAwb] = ['order id', 'status', 'courier company', 'awb code'].map(col);
    if (cId < 0 || cStatus < 0) throw Object.assign(new Error('That doesn\u2019t look like Shiprocket\u2019s orders export (no "Order ID" and "Status" columns). Export All orders from Shiprocket → Orders.'), { status: 400 });
    return applyStates(rows.slice(1).map(r => ({ id: r[cId], status: r[cStatus], courier: r[cCourier], awb: r[cAwb] })), actor);
}

/** Shiprocket's status words (CSV export or API) → new · self · canceled · shipped. */
function stateOf(status) {
    const raw = String(status || '').trim().toUpperCase();
    if (raw === 'NEW' || raw === 'NEW ORDER' || raw === 'INVOICED') return 'new';
    if (raw.startsWith('CANCEL')) return 'canceled';
    if (raw === 'SELF FULFILED' || raw === 'SELF FULFILLED') return 'self';
    return 'shipped';
}

/** The tracking link of a Shiprocket parcel, once per AWB, for an order still waiting for it. Never throws. */
async function tellCustomer(num, awb, courier) {
    try {
        const o = (await db.query('SELECT shopify_id, fulfillment_status, cancelled_at FROM orders WHERE order_number = $1', [num])).rows[0];
        const { srParcel } = require('./sr-parcel');
        const p = await srParcel(num);
        if (!o?.shopify_id || o.cancelled_at || o.fulfillment_status === 'FULFILLED' || !p || !['waiting_pickup', 'in_transit'].includes(p.bucket)) return null;
        return await require('./nl-automations').sendTrackingUpdate(o.shopify_id, awb, { courier: courier || 'our courier partner', url: p.tracking_url });
    } catch (err) {
        console.error('shiprocket tracking message:', err.message);
        return null;
    }
}

/** Note where each order stands in Shiprocket: entries are { id, status, courier, awb, shipmentId }. */
async function applyStates(entries, actor, { partial = false } = {}) {
    const s = await shipping.getSettings();
    const prefix = String(s.shiprocket_order_prefix ?? 'SR');
    const rank = { shipped: 4, self: 3, new: 2, canceled: 1 };
    const best = new Map();
    for (const e of entries) {
        const raw = String(e.status || '').trim().toUpperCase();
        if (!raw) continue;
        const state = stateOf(raw);
        const id = String(e.id || '').replace(/[^A-Za-z0-9]/g, '');
        const key = prefix && id.startsWith(prefix) && id.length > prefix.length ? id.slice(prefix.length) : id;
        const cur = best.get(key);
        if (cur && rank[cur.state] >= rank[state]) continue;
        const awb = clean(e.awb);
        best.set(key, { state, status: raw, courier: /^(other|n\/a)$/i.test(clean(e.courier)) ? '' : clean(e.courier), awb: /^n\/a$/i.test(awb) ? '' : awb, shipmentId: Number(e.shipmentId) || null });
    }
    // Every order the export shows as shipped, whether or not it is on the list: out of Pending AWB.
    // An order the export now shows as not shipped (cancelled there, say) comes back.
    let stored = 0;
    for (const [key, f] of best) {
        if (!/^\d+$/.test(key)) continue;
        const num = `#${key}`;
        if (f.state === 'shipped') {
            const had = (await db.query('SELECT awb FROM shiprocket_orders WHERE order_number = $1', [num])).rows[0];
            await db.query(`INSERT INTO shiprocket_orders (order_number, state, status, courier, awb, shipment_id, seen_at) VALUES ($1,'shipped',$2,$3,$4,$5,CURRENT_TIMESTAMP)
                            ON CONFLICT (order_number) DO UPDATE SET status = EXCLUDED.status, courier = EXCLUDED.courier, awb = EXCLUDED.awb,
                                shipment_id = COALESCE(EXCLUDED.shipment_id, shiprocket_orders.shipment_id), seen_at = CURRENT_TIMESTAMP`,
                [num, f.status, f.courier || null, f.awb || null, f.shipmentId]);
            stored++;
            // An AWB seen for the first time: the customer gets the tracking link.
            if (f.awb && !had?.awb) { await tellCustomer(num, f.awb, f.courier); await require('./ticket-desk').shiprocketAwbMade(num, actor || 'system'); }
        } else {
            await db.query('DELETE FROM shiprocket_orders WHERE order_number = $1', [num]);
        }
    }
    const mine = (await db.query('SELECT order_number, resolved_at FROM shipping_unserviceable')).rows;
    const tally = { in_shiprocket: stored, checked: mine.length, shipped: 0, new: 0, self: 0, canceled: 0, none: 0 };
    for (const u of mine) {
        const f = best.get(String(u.order_number).replace(/[^A-Za-z0-9]/g, ''));
        if (!f && partial) continue;   // only the newest orders were read
        const state = f?.state || 'none';
        tally[state]++;
        await db.query(`UPDATE shipping_unserviceable SET sr_state = $2, sr_status = $3, sr_courier = $4, sr_awb = $5, sr_checked_at = CURRENT_TIMESTAMP WHERE order_number = $1`,
            [u.order_number, state, f?.status || null, f?.courier || null, f?.awb || null]);
        if (state === 'shipped' && !u.resolved_at) {
            const how = `Shiprocket${f.courier ? ` · ${f.courier}` : ''}${f.awb ? ` · AWB ${f.awb}` : ''} (${f.status.toLowerCase()})`;
            await db.query(`UPDATE shipping_unserviceable SET resolved_at = CURRENT_TIMESTAMP, resolved_by = $2, resolution = $3 WHERE order_number = $1`, [u.order_number, actor || null, how.slice(0, 300)]);
        }
    }
    return tally;
}

module.exports = { build, sheetFor, importExport, applyStates, stateOf, describe, tellCustomer };
