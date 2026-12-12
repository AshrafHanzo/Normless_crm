/**
 * Ship from the CRM through Shiprocket's API: quote the couriers for each order, then make the
 * AWB with the courier picked, ask for the pickup and print the label. Making an AWB takes money
 * from the Shiprocket wallet, so it only happens on an explicit "ship" with the couriers chosen.
 *
 * Orders go in as "SR<number>" (the same ids as the bulk sheet), so one already uploaded by sheet
 * and not yet shipped is used as it is, never created twice.
 */
const db = require('../db/connection');
const shipping = require('./shipping');
const api = require('./shiprocket-api');
const { describe, applyStates, stateOf } = require('./shiprocket');

const MAX = 50;
const busy = new Set();   // orders being shipped right now: a double press must not make two AWBs
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const shipmentOf = (o) => (Array.isArray(o?.shipments) ? o.shipments[0] : o?.shipments) || {};
const refOf = (num, prefix) => `${prefix}${String(num).replace(/[^A-Za-z0-9]/g, '')}`.slice(0, 30);

async function pickupOf(s) {
    const data = await api.get('/settings/company/pickup');
    const list = data?.data?.shipping_address || [];
    const hit = list.find(a => String(a.id) === String(s.shiprocket_pickup_id)) || (list.length === 1 ? list[0] : null);
    if (!hit) throw fail('The pickup address Id in Shipping settings isn’t one of Shiprocket’s pickup addresses');
    return { name: hit.pickup_location, pin: String(hit.pin_code) };
}

const wallet = async () => Number((await api.get('/account/details/wallet-balance'))?.data?.balance_amount) || 0;

/** The order as Shiprocket already has it, under our SR id or its own Shopify number. */
async function inShiprocket(num, prefix) {
    const found = [];
    for (const ref of [...new Set([refOf(num, prefix), refOf(num, '')])]) {
        const data = await api.get(`/orders?search=${encodeURIComponent(ref)}`);
        for (const o of data?.data || []) if (String(o.channel_order_id).toUpperCase() === ref.toUpperCase()) found.push({ ...o, ours: ref === refOf(num, prefix) });
    }
    const shipped = found.find(o => stateOf(o.status) === 'shipped' || shipmentOf(o).awb && stateOf(o.status) !== 'canceled');
    const open = found.find(o => o.ours && stateOf(o.status) === 'new');
    return { shipped, open };
}

async function parcelOf(num, s) {
    const d = await describe(num);
    if (d.problems.length) throw fail(d.problems.join('; '));
    const pack = await shipping.packFor(d.facts, s);
    const box = s.boxes.find(b => b.key === pack.box) || s.boxes[0];
    const itemsTotal = money(d.lines.reduce((t, l) => t + l.price * l.qty, 0));
    const total = money(itemsTotal + (d.extra.shipping || 0) - (d.extra.discount || 0));
    return { ...d, box, weight: Math.round(pack.weight_g) / 1000, itemsTotal, total };
}

function listed(orderNumbers, max = MAX) {
    const list = [...new Set((orderNumbers || []).map(String))];
    if (!list.length) throw fail('Pick the orders for Shiprocket first');
    if (list.length > max) throw fail(`At most ${max} orders at a time`);
    return list;
}

/** Couriers and their rates for each order. Reads only: nothing is created or charged. */
async function quote(orderNumbers) {
    const s = await shipping.getSettings();
    const prefix = String(s.shiprocket_order_prefix ?? 'SR');
    const pickup = await pickupOf(s);
    const orders = [];
    for (const num of listed(orderNumbers)) {
        try {
            const had = await inShiprocket(num, prefix);
            if (had.shipped) { const sh = shipmentOf(had.shipped); throw fail(`already shipped in Shiprocket${sh.awb ? ` (AWB ${sh.awb})` : ''}`); }
            const p = await parcelOf(num, s);
            const q = new URLSearchParams({ pickup_postcode: pickup.pin, delivery_postcode: p.facts.pin, weight: String(p.weight), cod: p.cod ? '1' : '0', declared_value: String(Math.round(p.total)), length: String(p.box.l), breadth: String(p.box.b), height: String(p.box.h) });
            const data = await api.get(`/courier/serviceability/?${q}`);
            const couriers = (data?.data?.available_courier_companies || [])
                .map(c => ({ id: c.courier_company_id, name: c.courier_name, rate: money(c.rate), etd: c.etd || '' }))
                .sort((a, b) => a.rate - b.rate);
            if (!couriers.length) throw fail(data?.message || `no Shiprocket courier serves ${p.facts.pin}${p.cod ? ' with COD' : ''}`);
            orders.push({ order: num, pin: p.facts.pin, name: p.facts.name, amount: p.cod ? p.codAmount : p.total, cod: p.cod, in_sheet: !!had.open, couriers });
        } catch (e) { orders.push({ order: num, error: e.message }); }
    }
    return { orders, wallet: await wallet() };
}

/** A new order in Shiprocket for this parcel. Nothing is charged until an AWB is made. */
async function create(num, s, pickup, p) {
    const prefix = String(s.shiprocket_order_prefix ?? 'SR');
    const [first, ...rest] = p.facts.name.split(' ');
    const date = new Date(p.created_at || Date.now()).toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' }).slice(0, 16);
    // A part-paid COD order: the advance goes in as a discount, so the courier collects the rest only.
    const collect = p.cod ? money(p.codAmount) : p.total;
    const discount = money((p.extra.discount || 0) + (p.total - collect));
    const made = await api.post('/orders/create/adhoc', {
        order_id: refOf(num, prefix), order_date: date, pickup_location: pickup.name,
        billing_customer_name: first, billing_last_name: rest.join(' ').replace(/^[^A-Za-z0-9]+$/, ''),
        billing_address: p.facts.add, billing_city: p.facts.city, billing_pincode: p.facts.pin, billing_state: p.facts.state, billing_country: 'India',
        billing_email: p.email || 'contact@normless.store', billing_phone: p.facts.phone, shipping_is_billing: true,
        order_items: p.lines.map((l, i) => ({
            name: (l.variant ? `${l.title} - ${l.variant}` : l.title).slice(0, 200),
            sku: `${l.title} ${l.variant}`.toUpperCase().replace(/[^A-Z0-9]+/g, '-').slice(0, 36) + `-${i + 1}`,
            units: l.qty, selling_price: l.price,
        })),
        payment_method: p.cod ? 'COD' : 'Prepaid',
        shipping_charges: p.extra.shipping || 0, total_discount: discount, sub_total: p.itemsTotal,
        length: p.box.l, breadth: p.box.b, height: p.box.h, weight: p.weight,
    });
    if (!made?.shipment_id) throw fail(`Shiprocket didn’t take the order: ${api.why(made, made?.status_code)}`, 502);
    return { orderId: made.order_id, shipmentId: made.shipment_id };
}

async function shipOne(num, courier, s, pickup, actor) {
    const prefix = String(s.shiprocket_order_prefix ?? 'SR');
    const had = await inShiprocket(num, prefix);
    if (had.shipped) throw fail(`already shipped in Shiprocket${shipmentOf(had.shipped).awb ? ` (AWB ${shipmentOf(had.shipped).awb})` : ''}`);
    const p = await parcelOf(num, s);
    const ids = had.open ? { orderId: had.open.id, shipmentId: shipmentOf(had.open).id } : await create(num, s, pickup, p);

    // COD: what the courier will collect is checked in Shiprocket before any money is spent.
    if (p.cod) {
        const theirs = money((await api.get(`/orders/show/${ids.orderId}`))?.data?.total);
        if (Math.abs(theirs - p.codAmount) > 1) throw fail(`Shiprocket would collect ₹${theirs} but this order’s COD is ₹${p.codAmount}. Fix or cancel ${refOf(num, prefix)} in Shiprocket first`);
    }

    const res = await api.post('/courier/assign/awb', { shipment_id: ids.shipmentId, courier_id: courier });
    const got = res?.response?.data || {};
    if (!got.awb_code) throw fail(got.awb_assign_error || res?.message || 'Shiprocket made no AWB', 502);
    const awb = String(got.awb_code), name = got.courier_name || '';

    // The AWB exists and is paid for: record it before anything else can fail.
    await db.query(`INSERT INTO shiprocket_orders (order_number, state, status, courier, awb, shipment_id, seen_at) VALUES ($1,'shipped','AWB ASSIGNED',$2,$3,$4,CURRENT_TIMESTAMP)
                    ON CONFLICT (order_number) DO UPDATE SET status = EXCLUDED.status, courier = EXCLUDED.courier, awb = EXCLUDED.awb, shipment_id = EXCLUDED.shipment_id, seen_at = CURRENT_TIMESTAMP`,
        [num, name || null, awb, ids.shipmentId]);
    await db.query(`UPDATE shipping_unserviceable SET sr_state = 'shipped', sr_status = 'AWB ASSIGNED', sr_courier = $2, sr_awb = $3, sr_checked_at = CURRENT_TIMESTAMP,
                           resolved_at = CURRENT_TIMESTAMP, resolved_by = $4, resolution = $5 WHERE order_number = $1`,
        [num, name || null, awb, actor || null, `Shiprocket · ${name} · AWB ${awb}`.slice(0, 300)]);

    let warning = '';
    try { await api.post('/courier/generate/pickup', { shipment_id: [ids.shipmentId] }); }
    catch (e) { if (!/already/i.test(e.message)) warning = `AWB made, but the pickup wasn’t booked: ${e.message}`; }
    // Booked: it is Ready for pickup, without waiting for the next sync.
    if (!warning) await db.query(`UPDATE shiprocket_orders SET status = 'PICKUP SCHEDULED' WHERE order_number = $1`, [num]);
    await require('./shiprocket').tellCustomer(num, awb, name);
    await require('./ticket-desk').shiprocketAwbMade(num, actor);
    return { order: num, awb, courier: name, shipment_id: ids.shipmentId, warning };
}

/** One PDF of labels for these orders' Shiprocket shipments. */
async function labels(orderNumbers) {
    const rows = (await db.query('SELECT shipment_id FROM shiprocket_orders WHERE order_number = ANY($1) AND shipment_id IS NOT NULL', [listed(orderNumbers, 200)])).rows;
    if (!rows.length) throw fail('No Shiprocket shipment on record for these orders. Press “Sync from Shiprocket” and try again');
    const res = await api.post('/courier/generate/label', { shipment_id: rows.map(r => Number(r.shipment_id)) });
    if (!res?.label_url) throw fail(res?.response || res?.message || 'Shiprocket made no label', 502);
    return { url: res.label_url, count: rows.length };
}

/** Make the AWBs: picks are [{ order, courier_id }]. One failing doesn't stop the rest. */
async function ship(picks, actor) {
    const byOrder = new Map((picks || []).filter(p => p?.order && Number(p.courier_id)).map(p => [String(p.order), Number(p.courier_id)]));
    const list = listed([...byOrder.keys()]);
    const s = await shipping.getSettings();
    const pickup = await pickupOf(s);
    // Nothing is made unless the wallet covers the whole lot.
    const need = money((picks || []).reduce((t, p) => t + (byOrder.has(String(p?.order)) ? Number(p.rate) || 0 : 0), 0));
    const have = await wallet();
    if (have < need || have <= 0) throw fail(`Shiprocket wallet has ₹${have.toFixed(2)}, these AWBs need about ₹${need.toFixed(2)}. Recharge at least ₹${Math.ceil(Math.max(need - have, 1))} in Shiprocket, then try again.`, 402);
    const done = [], failed = [];
    for (const num of list) {
        if (busy.has(num)) { failed.push({ order: num, error: 'being shipped already' }); continue; }
        busy.add(num);
        try { done.push(await shipOne(num, byOrder.get(num), s, pickup, actor)); }
        catch (e) { failed.push({ order: num, error: e.message }); }
        finally { busy.delete(num); }
    }
    let label_url = '';
    if (done.length) {
        try { label_url = (await labels(done.map(d => d.order))).url; }
        catch (e) { console.warn('[shiprocket] labels:', e.message); }
    }
    return { done, failed, label_url };
}

/** What the CSV import did, read from the API instead: where every order stands in Shiprocket. */
async function sync(actor, { pages = 200 } = {}) {
    const entries = [];
    let all = false;
    for (let page = 1; page <= pages; page++) {
        const data = await api.get(`/orders?per_page=200&page=${page}`);
        for (const o of data?.data || []) {
            const sh = shipmentOf(o);
            entries.push({ id: o.channel_order_id, status: o.status, courier: sh.courier, awb: sh.awb, shipmentId: sh.id });
        }
        if (page >= (data?.meta?.pagination?.total_pages || 1)) { all = true; break; }
    }
    return applyStates(entries, actor, { partial: !all });
}

module.exports = { quote, ship, labels, sync };
