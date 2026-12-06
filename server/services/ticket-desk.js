/**
 * Handling a support ticket from the ticket itself: cancel and refund, refund, a return pickup
 * with a replacement held until QC passes, a reship once the parcel is back, and tracking.
 *
 * The replacement is held in the CRM rather than as a Delhivery AWB: an AWB that isn't picked up
 * within a few days is cancelled by Delhivery ("Not Picked"), and a return takes longer than
 * that. "QC passed" creates the AWB from the saved plan and tells the customer.
 *
 * Money moves and parcels are booked here, so every action is for owners and admins (the route
 * checks), and every action leaves a comment on the ticket.
 */

const db = require('../db/connection');

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const ref = (n) => `CS-${String(n).padStart(4, '0')}`;
const money = (n) => Math.round(Number(n || 0) * 100) / 100;
const fail = (msg, status = 400) => Object.assign(new Error(msg), { status });
const orderKey = (v) => { const d = String(v || '').match(/\d{3,}/)?.[0]; return d ? `#${d}` : null; };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

const PICKED = ['in_transit', 'out_for_delivery', 'ndr', 'delivered', 'rto_transit', 'rto_returned', 'lost'];
const LABEL = {
    waiting_pickup: 'Waiting for pickup', in_transit: 'In transit', out_for_delivery: 'Out for delivery', ndr: 'Delivery failed',
    delivered: 'Delivered', rto_transit: 'Coming back to us', rto_returned: 'Back with us', cancelled: 'Cancelled', lost: 'Lost',
    return_pickup: 'Pickup booked', return_transit: 'Return on its way', return_done: 'Return received', return_closed: 'Pickup closed',
};

async function ticketOf(id) {
    const t = (await db.query('SELECT * FROM support_tickets WHERE id = $1', [id])).rows[0];
    if (!t) throw fail('That ticket is gone', 404);
    return t;
}

async function note(t, body, actor) {
    await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, $3, '[]')`, [t.id, body, actor || null]);
}

/** Save fields on the ticket and tell the customer, the same way a team edit does. */
async function update(t, fields, message) {
    const keys = Object.keys(fields);
    const sets = keys.map((k, i) => `${k} = $${i + 2}`);
    await db.query(`UPDATE support_tickets SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [t.id, ...keys.map(k => fields[k])]);
    const after = await ticketOf(t.id);
    if (message) require('./nl-agent').ticketUpdated(t, after, { message }).catch(() => {});
    return after;
}

const addNote = (t, line) => [clean(t.ops_note), line].filter(Boolean).join('\n');

/** Every parcel for the ticket's order and its own AWBs, newest first. */
async function parcelsOf(t) {
    const num = orderKey(t.order_number);
    const awbs = [t.forward_awb, t.return_awb].map(clean).filter(Boolean);
    const rows = (await db.query(
        `SELECT id, awb, order_number, delhivery_order, COALESCE(direction, 'forward') AS direction, bucket, status, instructions, status_location,
                status_at, expected_delivery, delivered_at, picked_up_at, payment_mode, cod_amount, products_desc, scans, source_ref,
                COALESCE(manifested_at, created_at) AS made_at
           FROM shipments WHERE ($1::text IS NOT NULL AND order_number = $1) OR awb = ANY($2) ORDER BY COALESCE(manifested_at, created_at) DESC NULLS LAST`,
        [num, awbs])).rows;
    const shipping = require('./shipping');
    return rows.map(r => ({
        ...r, label: LABEL[r.bucket] || r.status || r.bucket, tracking_url: shipping.trackingUrl(r.awb),
        scans: (Array.isArray(r.scans) ? r.scans : []).slice().reverse(),
    }));
}

/** What has already gone back to the customer on this order through tickets. */
async function ticketRefunds(num) {
    return money((await db.query(
        `SELECT COALESCE(SUM(refund_amount), 0) AS n FROM support_tickets WHERE order_number = $1 AND refund_status = 'done'`, [num])).rows[0].n);
}

/**
 * The ticket's desk: the order, its money, its parcels, and which actions make sense now.
 */
async function state(id, { light = false } = {}) {
    const t = await ticketOf(id);
    const num = orderKey(t.order_number);
    const order = num ? (await db.query(
        `SELECT order_number, shopify_id, total_price, cancelled_at, COALESCE(on_hold, false) AS on_hold, hold_reason, line_items_json
           FROM orders WHERE order_number = $1`, [num])).rows[0] : null;
    const parcels = await parcelsOf(t);
    const forward = parcels.filter(p => p.direction !== 'return');
    const live = forward.find(p => p.bucket !== 'cancelled');
    const back = forward.find(p => p.bucket === 'rto_returned');
    const returnParcel = parcels.find(p => p.direction === 'return' && (!t.return_awb || p.awb === clean(t.return_awb))) || null;

    let pay = null, payError = null;
    if (order?.shopify_id) {
        try { pay = await require('./ticket-actions').moneyOf(order); } catch (err) { payError = err.message; }
    }
    const viaTickets = num ? await ticketRefunds(num) : 0;

    // Where the customer is, for a pickup or a replacement: Shopify's address with the CRM's edits,
    // else the last parcel's.
    let address = null;
    if (!light) try {
        const shipping = require('./shipping');
        let f = null;
        if (order?.shopify_id) f = await shipping.shopifyOrder(order.shopify_id).then(shipping.orderFacts).catch(() => null);
        const last = (await db.query(`SELECT * FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward' ORDER BY id DESC LIMIT 1`, [num])).rows[0];
        const base = f || (last ? { name: last.consignee_name, add: last.consignee_address, city: last.consignee_city, state: last.consignee_state, pin: last.consignee_pincode, phone: last.consignee_phone, products_desc: last.products_desc, total_amount: Number(last.total_amount) || 0 } : null);
        const ov = num ? await shipping.overrideFor(num) : null;
        if (base) {
            address = {
                name: ov?.name || base.name || t.customer_name || '', phone: ov?.phone || base.phone || t.customer_phone || '',
                address: ov?.address || base.add || '', city: ov?.city || base.city || '', state: ov?.state || base.state || '',
                pincode: ov?.pincode || base.pin || '', products: ov?.products_desc || base.products_desc || '', value: base.total_amount || Number(order?.total_price) || 0,
            };
        }
    } catch { /* the form starts blank */ }
    const refundable = pay ? Math.max(0, money(pay.paid_online - pay.refunded - viaTickets)) : null;

    // Cancellation: 80% before the AWB, 50% after it (Dr Doom Hoodie orders 50% either way); not after pickup.
    const items = (() => { const v = order?.line_items_json; try { return (typeof v === 'string' ? JSON.parse(v || '[]') : v) || []; } catch { return []; } })();
    const doom = items.some(li => /dr doom hoodie/i.test(li.title || ''));
    const picked = live && PICKED.includes(live.bucket);
    const pct = live || doom ? 50 : 80;
    const cancel = !order ? { allowed: false, why: 'The order isn\'t in the CRM' }
        : order.cancelled_at || t.order_cancelled_at ? { allowed: false, why: 'The order is already cancelled' }
            : picked ? { allowed: false, why: `Picked up by Delhivery (AWB ${live.awb}, ${live.label}): the customer refuses it at the door and the refund follows once it is back` }
                : {
                    allowed: true, pct, amount: refundable != null ? money(refundable * pct / 100) : null,
                    basis: `${pct}% of ₹${refundable ?? '?'} paid online${pay?.partial_cod ? ' (partial COD: the advance is not refunded)' : ''} — ${live ? `AWB ${live.awb} made, not picked up` : doom ? 'Dr Doom Hoodie order' : 'no AWB yet'}`,
                    partial_cod: !!pay?.partial_cod,
                };
    if (cancel.allowed && pay?.partial_cod) cancel.amount = 0;

    const reship = back
        ? { allowed: !live || live.id === back.id, from: { id: back.id, awb: back.awb, payment_mode: back.payment_mode, cod_amount: Number(back.cod_amount) || 0 },
            why: live && live.id !== back.id ? `A newer AWB ${live.awb} is already ${live.label.toLowerCase()}` : null }
        : { allowed: false, why: live ? `The parcel (AWB ${live.awb}) is ${live.label.toLowerCase()}, not back with us` : 'No parcel has come back to us for this order' };

    return {
        ticket: { id: t.id, ref: ref(t.ref_no), nature: t.nature, reason: t.reason, status: t.status },
        order: order && { number: order.order_number, total: money(order.total_price), cancelled: !!order.cancelled_at || !!t.order_cancelled_at, on_hold: order.on_hold, hold_reason: order.hold_reason,
            items: items.map(li => ({ title: li.title, variant: li.variant || li.variant_title, quantity: li.quantity, price: li.price })) },
        money: pay && { paid_online: pay.paid_online, refunded_in_shopify: pay.refunded, refunded_on_tickets: viaTickets, refundable, due_on_delivery: pay.due_on_delivery,
            partial_cod: pay.partial_cod, has_payment: !!pay.payment_id },
        money_error: payError,
        refund_done: t.refund_status === 'done' ? { amount: Number(t.refund_amount), at: t.refund_at, by: t.refund_by, id: t.refund_id } : null,
        cancel, reship, address, qc_at: t.qc_at,
        return_parcel: returnParcel && { awb: returnParcel.awb, bucket: returnParcel.bucket, label: returnParcel.label, back: returnParcel.bucket === 'return_done' },
        replacement: t.replacement_status ? { status: t.replacement_status, plan: t.replacement_json, qc_at: t.qc_at, qc_by: t.qc_by } : null,
        parcels,
    };
}

/* ── Refund (and cancel) ─────────────────────────────────────────────────────────────────── */

async function refund(id, { amount, kind = 'refund', cancel_order = false, note: why = '' } = {}, actor) {
    const t = await ticketOf(id);
    if (t.refund_status === 'done' && !cancel_order) throw fail(`₹${t.refund_amount} was already refunded on this ticket`, 409);
    const s = await state(id, { light: true });
    if (cancel_order && !s.cancel.allowed) throw fail(s.cancel.why, 409);
    const value = money(amount);
    if (value < 0) throw fail('That amount looks wrong');
    if (!cancel_order && !(value > 0)) throw fail('Type the amount to refund');

    let refunded = null;
    if (value > 0) {
        if (s.money_error) throw fail(`Couldn't read the payment from Shopify (${s.money_error})`, 502);
        if (!s.money?.has_payment) throw fail('No Razorpay payment on this order (COD or paid another way): refund it by hand', 409);
        if (value > s.money.refundable + 0.5) throw fail(`Only ₹${s.money.refundable} is left to refund on this order`);
        const order = (await db.query('SELECT shopify_id FROM orders WHERE order_number = $1', [orderKey(t.order_number)])).rows[0];
        const paymentId = (await require('./ticket-actions').moneyOf(order)).payment_id;   // cached from the read above
        try {
            refunded = await require('../config/razorpay').client().payments.refund(paymentId, {
                amount: Math.round(value * 100), speed: 'normal',
                notes: { ticket: ref(t.ref_no), order: t.order_number || '', by: actor || '' },
            });
        } catch (err) {
            const msg = err?.error?.description || err.message;
            throw fail(`Razorpay refused the refund: ${msg}`, 502);
        }
        await db.query(
            `UPDATE support_tickets SET refund_kind = $2, refund_amount = $3, refund_payment_id = $4, refund_id = $5, refund_by = $6,
                    refund_at = CURRENT_TIMESTAMP, refund_status = 'done', refund_error = NULL,
                    refund_basis = COALESCE(NULLIF($7, ''), refund_basis) WHERE id = $1`,
            [t.id, cancel_order ? 'cancel' : kind, value, paymentId, refunded.id, actor, clean(why) || (cancel_order ? s.cancel.basis : '')]);
        await note(t, `Refunded ₹${value} through Razorpay (${refunded.id})${why ? `: ${clean(why)}` : ''}.`, actor);
    }

    let cancelled = null;
    if (cancel_order) cancelled = await require('./ticket-actions').cancelOrderForTicket(t.id, actor);

    const what = cancel_order
        ? `Your order ${t.order_number} is cancelled${value > 0 ? ` and ₹${value} is refunded to your original payment method` : ''}.`
        : `₹${value} is refunded to your original payment method for order ${t.order_number}.`;
    const fresh = await ticketOf(t.id);
    const after = await update(fresh, {
        action: cancel_order ? 'Cancelled' : 'Refunded', status: 'Closed', progress: 'Completed',
        resolved_on: today(),
        ops_note: addNote(fresh, `${today()}: ${cancel_order ? 'Cancelled' : 'Refunded'}${value > 0 ? ` ₹${value} (Razorpay ${refunded.id})` : ''} by ${String(actor || '').split('@')[0]}.`),
    }, `${what}${value > 0 ? ' It reaches the account in 5 to 7 business days.' : ''}`);
    return { refunded: value || 0, refund_id: refunded?.id || null, cancel: cancelled, ticket: after };
}

/* ── Return pickup, replacement held for QC ─────────────────────────────────────────────── */

const addressOf = (a = {}) => ({
    name: clean(a.name), phone: clean(a.phone), address: clean(a.address), city: clean(a.city), state: clean(a.state), pincode: clean(a.pincode),
});

async function arrangeReturn(id, { pickup = {}, return_items = '', quantity = 1, value = 0, replacement = null } = {}, actor) {
    const t = await ticketOf(id);
    if (t.return_awb && !/^\s*$/.test(t.return_awb)) {
        const existing = (await db.query(`SELECT bucket FROM shipments WHERE awb = $1`, [clean(t.return_awb)])).rows[0];
        if (!existing || existing.bucket !== 'return_closed') throw fail(`This ticket already has a return pickup (AWB ${t.return_awb})`, 409);
    }
    const from = addressOf(pickup);
    if (!from.pincode || !from.address || !from.phone) throw fail('The pickup address needs a name, phone, address and pincode');
    const shipping = require('./shipping');
    const made = await shipping.createManual({
        ...from, products: clean(return_items) || 'Apparel (return)', quantity: Math.max(1, parseInt(quantity, 10) || 1),
        value: Math.max(1, Number(value) || 1), payment_mode: 'Pickup', order_number: t.order_number, source_ref: `support:${t.id}`,
    }, { actor });

    let plan = null;
    if (replacement && clean(replacement.items)) {
        const to = replacement.same_address === false ? addressOf(replacement) : from;
        plan = { ...to, items: clean(replacement.items), quantity: Math.max(1, parseInt(replacement.quantity, 10) || 1), value: Math.max(1, Number(replacement.value) || Number(value) || 1) };
    }
    await note(t, `Return pickup booked with Delhivery: AWB ${made.awb} from ${from.city || from.pincode}.${plan ? ` Replacement (${plan.items}) is held until QC passes.` : ''}`, actor);
    const after = await update(t, {
        return_awb: made.awb, action: 'Return Initiated', progress: 'In Progress',
        ...(plan ? { replacement_json: JSON.stringify(plan), replacement_status: 'waiting_qc' } : {}),
        ops_note: addNote(t, `${today()}: return pickup AWB ${made.awb}${plan ? `; replacement ${plan.items} waits for QC` : ''}.`),
    }, `We've booked a pickup for your return (AWB ${made.awb}). Delhivery will collect it from you in the next few days.${plan ? ' Once it reaches us and passes our quality check (about 48 hours), we send your replacement.' : ' Once it reaches us and passes our quality check, we process your request.'}`);
    return { awb: made.awb, label_url: made.label_url, tracking_url: made.tracking_url, warnings: made.warnings, held: !!plan, ticket: after };
}

/** The returned piece passed QC: send the held replacement (or just record it for a refund). */
async function qcPassed(id, actor) {
    const t = await ticketOf(id);
    await db.query(`UPDATE support_tickets SET qc_at = CURRENT_TIMESTAMP, qc_by = $2 WHERE id = $1`, [t.id, actor]);
    if (t.replacement_status !== 'waiting_qc') {
        await note(t, 'Return QC passed.', actor);
        const after = await update(t, { ops_note: addNote(t, `${today()}: QC passed.`) },
            'Your returned item reached us and passed our quality check. We are processing your request now.');
        return { sent: false, ticket: after };
    }
    const plan = typeof t.replacement_json === 'string' ? JSON.parse(t.replacement_json) : t.replacement_json;
    const made = await require('./shipping').createManual({
        name: plan.name, phone: plan.phone, address: plan.address, city: plan.city, state: plan.state, pincode: plan.pincode,
        products: plan.items, quantity: plan.quantity, value: plan.value, payment_mode: 'Prepaid',
        order_number: t.order_number, source_ref: `support:${t.id}`,
    }, { actor });
    await note(t, `QC passed. Replacement AWB ${made.awb} created (${plan.items}).`, actor);
    const after = await update(t, {
        forward_awb: made.awb, replacement_status: 'sent', action: 'Replacement Initiated', progress: 'In Progress',
        ops_note: addNote(t, `${today()}: QC passed; replacement AWB ${made.awb}.`),
    }, `Your returned item passed our quality check, and your replacement (${plan.items}) is booked with Delhivery: AWB ${made.awb}. Track it here: ${made.tracking_url}`);
    return { sent: true, awb: made.awb, label_url: made.label_url, warnings: made.warnings, ticket: after };
}

/** Drop the held replacement (QC failed, or the customer changed their mind). */
async function dropReplacement(id, why, actor) {
    const t = await ticketOf(id);
    if (t.replacement_status !== 'waiting_qc') throw fail('No replacement is waiting on this ticket', 409);
    await note(t, `Held replacement dropped${why ? `: ${clean(why)}` : ''}.`, actor);
    return { ticket: await update(t, { replacement_status: 'dropped' }) };
}

/* ── Reship once the parcel is back ─────────────────────────────────────────────────────── */

async function reship(id, { payment_mode, cod_amount } = {}, actor) {
    const t = await ticketOf(id);
    const s = await state(id, { light: true });
    if (!s.reship.allowed) throw fail(s.reship.why, 409);
    const shipping = require('./shipping');
    const item = { order_number: orderKey(t.order_number), recreate_of: s.reship.from.id };
    if (payment_mode === 'Prepaid' || payment_mode === 'COD') { item.payment_mode = payment_mode; item.cod_amount = payment_mode === 'COD' ? Number(cod_amount) || 0 : 0; }
    const r = await shipping.createMany([item], { actor, kind: 'reship' });
    if (!r.created?.length) throw fail(r.failed?.[0]?.error || 'Delhivery made no AWB', 502);
    const awb = r.created[0].awb;
    await note(t, `Reshipped: new AWB ${awb} (the parcel ${s.reship.from.awb} came back to us).`, actor);
    const after = await update(t, {
        forward_awb: awb, action: 'Reshipped', progress: 'In Progress',
        ops_note: addNote(t, `${today()}: reshipped on AWB ${awb}.`),
    }, `We've shipped your order ${t.order_number} again with Delhivery: AWB ${awb}. Track it here: ${shipping.trackingUrl(awb)}`);
    return { awb, warnings: r.warnings, label: r.labels?.[0]?.url || null, ticket: after };
}

/* ── Tracking ───────────────────────────────────────────────────────────────────────────── */

/** The ticket's parcels with their scans, after asking Delhivery for the latest. */
async function track(id, { live = true } = {}) {
    const t = await ticketOf(id);
    let error = null;
    if (live) {
        const shipping = require('./shipping');
        const dlv = require('./delhivery');
        try {
            const known = (await parcelsOf(t)).map(p => p.awb);
            const num = orderKey(t.order_number);
            const found = [...(known.length ? await dlv.track(known) : []), ...(num ? await dlv.trackByOrder([num]) : [])];
            for (const S of found) await shipping.applyTracking(S);
        } catch (err) { error = err.message; }
    }
    return { parcels: await parcelsOf(t), live_error: error };
}

module.exports = { state, refund, arrangeReturn, qcPassed, dropReplacement, reship, track };
