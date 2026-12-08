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
    shipping: 37, discount: 41, docs: 43, weight: 45, length: 46, breadth: 47, height: 48,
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
    const codAmount = cod ? money(old?.cod_amount || total) : 0;
    const paid = cod ? Math.max(0, money(total - codAmount)) : 0;
    return { order: orderNumber, problems, facts, lines, cod, codAmount, paid, extra: gap > 0 ? { shipping: gap } : gap < 0 ? { discount: -gap } : {}, created_at: o.created_at, email: o.email || o.cust_email || '' };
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
    const out = await build(orderNumbers);
    if (out.orders.length) {
        await db.query(`UPDATE shipping_unserviceable SET shiprocket_at = CURRENT_TIMESTAMP, shiprocket_by = $2 WHERE order_number = ANY($1)`, [out.orders, actor || null]);
    }
    return out;
}

module.exports = { build, sheetFor };
