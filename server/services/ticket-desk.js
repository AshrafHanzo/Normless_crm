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
async function update(t, fields, message, actor = null) {
    if (actor && fields.changed_by === undefined) fields = { ...fields, changed_by: actor };
    const keys = Object.keys(fields);
    const sets = keys.map((k, i) => `${k} = $${i + 2}`);
    await db.query(`UPDATE support_tickets SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [t.id, ...keys.map(k => fields[k])]);
    const after = await ticketOf(t.id);
    if (message) require('./nl-agent').ticketUpdated(t, after, { message }).catch(() => {});
    return after;
}

const addNote = (t, line) => [clean(t.ops_note), line].filter(Boolean).join('\n');

const phone10 = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : null; };

/** The customer's phone: the ticket's, else the order's. */
async function phoneOf(t) {
    const own = phone10(t.customer_phone);
    if (own) return own;
    const num = orderKey(t.order_number);
    const o = num ? (await db.query('SELECT phones FROM orders WHERE order_number = $1', [num])).rows[0] : null;
    return (o?.phones || []).map(phone10).find(Boolean) || null;
}

/**
 * Every parcel we have sent or collected for this customer, newest first: the ticket's order and
 * AWBs, and anything to or from the same phone number (their other orders, support parcels).
 */
async function parcelsOf(t) {
    const num = orderKey(t.order_number);
    const awbs = [t.forward_awb, t.return_awb].map(clean).filter(Boolean);
    const phone = await phoneOf(t);
    const rows = (await db.query(
        `SELECT id, awb, order_number, delhivery_order, COALESCE(direction, 'forward') AS direction, bucket, status, instructions, status_location,
                status_at, status_code, expected_delivery, delivered_at, picked_up_at, payment_mode, cod_amount, products_desc, scans, source_ref,
                consignee_name, consignee_city, consignee_pincode, recreated_from, recreated_as,
                COALESCE(manifested_at, created_at) AS made_at
           FROM shipments
          WHERE ($1::text IS NOT NULL AND order_number = $1) OR awb = ANY($2)
             OR ($3::text IS NOT NULL AND (RIGHT(regexp_replace(COALESCE(consignee_phone, ''), '\\D', '', 'g'), 10) = $3
                  OR order_number IN (SELECT order_number FROM orders WHERE $3 = ANY(phones))))
          ORDER BY COALESCE(manifested_at, created_at) DESC NULLS LAST LIMIT 60`,
        [num, awbs, phone])).rows;
    const shipping = require('./shipping');
    const sr = await require('./sr-parcel').srParcel(num);
    const other = sr ? [{
        ...sr, id: `sr-${sr.awb}`, delhivery_order: null, instructions: sr.label, status_location: null, status_at: null, scans: [],
        label: `${sr.bucket === 'waiting_pickup' ? 'Ready for pickup' : LABEL[sr.bucket] || sr.status} · ${sr.label}`, this_order: true, rto_reason: null,
    }] : [];
    return [...other, ...rows.map(r => ({
        ...r, label: r.bucket === 'waiting_pickup' ? (!r.status_code || r.status_code === 'X-UCI' ? 'Ready to ship' : 'Ready for pickup') : LABEL[r.bucket] || r.status || r.bucket,
        tracking_url: shipping.trackingUrl(r.awb),
        this_order: !!num && r.order_number === num, rto_reason: rtoReason(r.scans)?.text || null,
        scans: (Array.isArray(r.scans) ? r.scans : []).slice().reverse(),
    }))];
}

/**
 * Why a parcel came back, from its scans: the last delivery-failure scan before the return.
 * `customer` is true when it was the customer's side (not available, refused, rescheduled), which
 * makes a reship cost ₹198 (owner's rule, 7 Dec 2026); courier-side reasons are reshipped free.
 */
const CUSTOMER_SIDE = /^(EOD-11|EOD-148|EOD-6|EOD-6O|ST-6W|EOD-3|DLYDC-107)$/i;
const CUSTOMER_TEXT = /unavailable|not available|refus|verified cancellation|order cancelled|rescheduled by customer|establishment closed|office\/institute closed|door ?lock|not reachable/i;
function rtoReason(scans) {
    const list = Array.isArray(scans) ? scans : [];
    const fails = list.filter(x => /^(EOD|DLYDC|DLYRG|RT-113)/i.test(String(x.code || '')));
    const last = fails[fails.length - 1];
    if (!last) return null;
    const customer = CUSTOMER_SIDE.test(String(last.code || '')) || CUSTOMER_TEXT.test(String(last.text || ''));
    const tries = list.filter(x => /^EOD-/i.test(String(x.code || ''))).length;
    return { code: last.code, text: clean(last.text), at: last.at, customer, attempts: tries };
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
        `SELECT order_number, shopify_id, total_price, cancelled_at, COALESCE(on_hold, false) AS on_hold, hold_reason, line_items_json,
                created_at, financial_status, fulfillment_status, tags
           FROM orders WHERE order_number = $1`, [num])).rows[0] : null;
    const parcels = await parcelsOf(t);
    const forward = parcels.filter(p => p.direction !== 'return');
    const live = forward.filter(p => p.this_order).find(p => p.bucket !== 'cancelled');
    const mine = forward.filter(p => p.this_order);
    // Reshipping is a Delhivery action, so it only starts from a Delhivery parcel.
    const own = mine.filter(p => p.carrier !== 'shiprocket');
    const back = own.find(p => p.bucket === 'rto_returned') || own.find(p => p.bucket === 'rto_transit');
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
            : picked ? { allowed: false, why: `Picked up by ${live.carrier === 'shiprocket' ? live.label : 'Delhivery'} (AWB ${live.awb}, ${live.label}): the customer refuses it at the door and the refund follows once it is back` }
                : {
                    allowed: true, pct, amount: refundable != null ? money(refundable * pct / 100) : null,
                    basis: `${pct}% of ₹${refundable ?? '?'} paid online${pay?.partial_cod ? ' (partial COD: the advance is not refunded)' : ''} — ${live ? `AWB ${live.awb} made, not picked up` : doom ? 'Dr Doom Hoodie order' : 'no AWB yet'}`,
                    partial_cod: !!pay?.partial_cod,
                };
    if (cancel.allowed && pay?.partial_cod) cancel.amount = 0;

    // Reship once the parcel is back, or (by choice) while it is still on its way back.
    const reship = back
        ? { allowed: !live || live.id === back.id, early: back.bucket === 'rto_transit',
            from: { id: back.id, awb: back.awb, bucket: back.bucket, label: back.label, payment_mode: back.payment_mode, cod_amount: Number(back.cod_amount) || 0, rto_reason: back.rto_reason },
            why: live && live.id !== back.id ? `A newer AWB ${live.awb} is already ${live.label.toLowerCase()}` : null }
        : { allowed: false, why: live ? `The parcel (AWB ${live.awb}) is ${live.label.toLowerCase()}, not coming back to us` : 'No parcel is coming back to us for this order' };
    // A parcel that will never reach the customer though Delhivery doesn't say it is coming back:
    // lost, marked delivered but not received, damaged on the way. The team can reship anyway,
    // saying why (Delhivery usually refunds us for a lost parcel).
    if (!reship.allowed && live && live.carrier !== 'shiprocket' && LOST_FROM.includes(live.bucket)) {
        reship.anyway = {
            from: { id: live.id, awb: live.awb, bucket: live.bucket, label: live.label, payment_mode: live.payment_mode, cod_amount: Number(live.cod_amount) || 0 },
            reasons: LOST_REASONS, suggested: live.bucket === 'lost' ? LOST_REASONS[0] : t.courier_issue && LOST_REASONS.includes(t.courier_issue) ? t.courier_issue : null,
        };
    }

    const phone = await phoneOf(t);
    const related = await relatedOf(t);

    // What the courier will collect: the parcel's amount, or before an AWB the amount set here or Shopify's balance.
    const kept = num ? (await db.query('SELECT collect_amount FROM shipping_overrides WHERE order_number = $1', [num])).rows[0]?.collect_amount : null;
    const open = live && ['waiting_pickup', 'in_transit', 'ndr', 'out_for_delivery'].includes(live.bucket);
    const collect = !order || order.cancelled_at ? null
        : live?.carrier === 'shiprocket' ? { allowed: false, why: 'Sent through Shiprocket: change it there', awb: live.awb, amount: null }
            : live ? { allowed: !!open, why: open ? null : `The parcel is ${live.label.toLowerCase()}`, awb: live.awb, amount: Number(live.cod_amount) || 0 }
                : { allowed: true, awb: null, amount: kept != null ? Number(kept) : pay ? money(pay.due_on_delivery) : null };

    // The customer's other orders, by phone.
    const others = phone ? (await db.query(
        `SELECT order_number, TO_CHAR(created_at, 'YYYY-MM-DD') AS created, total_price, financial_status, fulfillment_status, cancelled_at IS NOT NULL AS cancelled
           FROM orders WHERE $1 = ANY(phones) AND order_number <> COALESCE($2, '') ORDER BY created_at DESC LIMIT 10`, [phone, num])).rows : [];

    return {
        ticket: { id: t.id, ref: ref(t.ref_no), nature: t.nature, reason: t.reason, status: t.status },
        related, other_orders: others, phone, collect,
        shiprocket: live?.carrier === 'shiprocket' ? { awb: live.awb, courier: live.courier, url: live.tracking_url, status: live.status } : null,
        order: order && { number: order.order_number, total: money(order.total_price), cancelled: !!order.cancelled_at || !!t.order_cancelled_at, on_hold: order.on_hold, hold_reason: order.hold_reason,
            created: order.created_at, financial_status: order.financial_status, fulfillment_status: order.fulfillment_status, tags: order.tags,
            shopify_url: order.shopify_id ? `https://admin.shopify.com/store/${String(process.env.SHOPIFY_STORE_DOMAIN || '').replace('.myshopify.com', '')}/orders/${String(order.shopify_id).match(/(\d+)$/)?.[1]}` : null,
            items: items.map(li => ({ title: li.title, variant: li.variant || li.variant_title, quantity: li.quantity, price: li.price })) },
        money: pay && { paid_online: pay.paid_online, refunded_in_shopify: pay.refunded, refunded_on_tickets: viaTickets, refundable, due_on_delivery: pay.due_on_delivery,
            partial_cod: pay.partial_cod, has_payment: !!pay.payment_id },
        money_error: payError,
        refund_done: t.refund_status === 'done' ? { amount: Number(t.refund_amount), at: t.refund_at, by: t.refund_by, id: t.refund_id, method: t.refund_method || 'razorpay', upi: t.refund_upi, utr: t.refund_utr } : null,
        // COD orders have nothing to refund onto: the team pays by UPI, or sends a RazorpayX payout link.
        upi_refund: {
            payouts: require('../config/razorpay').payoutsReady,
            link: t.refund_status === 'link_sent' ? { amount: Number(t.refund_amount), url: t.payout_link_url, id: t.payout_link_id, at: t.refund_at, by: t.refund_by } : null,
            failed: t.refund_status === 'failed' && t.refund_method === 'payout_link' ? t.refund_error : null,
            limit: money(Math.max(0, (Number(order?.total_price) || 0) - viaTickets)),
        },
        cancel, reship, address, qc_at: t.qc_at,
        stage: { waiting_for: t.waiting_for, ready_at: t.ready_at },
        return_parcel: returnParcel && { awb: returnParcel.awb, bucket: returnParcel.bucket, label: returnParcel.label, back: returnParcel.bucket === 'return_done' },
        replacement: t.replacement_status ? { status: t.replacement_status, plan: t.replacement_json, order: t.replacement_order, qc_at: t.qc_at, qc_by: t.qc_by } : null,
        return_mode: t.return_mode || null,
        return_refund: refundable != null || order ? (() => {
            const at = (pct) => money(Math.min(money((Number(order?.total_price) || 0) * pct / 100), refundable ?? Infinity));
            const pct = returnPct(t);
            return { pct, amount: at(pct), half: at(RETURN_REFUND_PCT), full: at(100) };
        })() : null,
        replacement_lines: light || !order ? null : await require('./replacement-order').replacementLines(order, [t.request, t.ops_note].filter(Boolean).join(' ')).catch(() => null),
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
        if (!s.money?.has_payment) throw fail('No Razorpay payment on this order (COD or paid another way): use Refund by UPI', 409);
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
                    refund_at = CURRENT_TIMESTAMP, refund_status = 'done', refund_error = NULL, refund_method = 'razorpay',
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
        action: cancel_order ? 'Cancelled' : 'Refunded', status: 'Closed', progress: 'Completed', ready_at: null,
        resolved_on: today(),
        ops_note: addNote(fresh, `${today()}: ${cancel_order ? 'Cancelled' : 'Refunded'}${value > 0 ? ` ₹${value} (Razorpay ${refunded.id})` : ''} by ${String(actor || '').split('@')[0]}.`),
    }, `${what}${value > 0 ? ` Refund ID: ${refunded.id}. It reaches the account in 5 to 7 business days, and your bank can trace it with this ID.` : ''}`, actor);
    return { refunded: value || 0, refund_id: refunded?.id || null, cancel: cancelled, ticket: after };
}

/**
 * Refund by UPI, for an order with no online payment to refund onto (COD), or more than the online
 * part. Two ways:
 *  - mode 'paid': the team has paid the customer by UPI (GPay) and records the UPI ID and UTR. The
 *    ticket closes and the customer is told, like a Razorpay refund.
 *  - mode 'link': a RazorpayX payout link goes to the customer by SMS/email; they enter their own
 *    UPI ID or bank account and RazorpayX pays them. The ticket stays in progress until the sweep
 *    sees the link processed. Needs RazorpayX activated (RAZORPAYX_ACCOUNT_NUMBER).
 */
const UTR = /^[A-Za-z0-9]{6,30}$/;
const UPI_ID = /^[\w.\-]{2,256}@[A-Za-z][A-Za-z0-9.]{1,64}$/;
async function refundUpi(id, { amount, mode = 'paid', upi = '', utr = '', phone = '', email = '', kind = 'refund', cancel_order = false, note: why = '' } = {}, actor) {
    const t = await ticketOf(id);
    if (t.refund_status === 'done') throw fail(`₹${t.refund_amount} was already refunded on this ticket`, 409);
    if (t.refund_status === 'link_sent') throw fail('A payout link is already out on this ticket: wait for the customer to claim it', 409);
    const s = await state(id, { light: true });
    if (cancel_order && !s.cancel.allowed) throw fail(s.cancel.why, 409);
    const value = money(amount);
    if (!(value > 0)) throw fail('Type the amount to refund');
    if (value > s.upi_refund.limit + 0.5) throw fail(`That is more than the order is worth after earlier refunds (₹${s.upi_refund.limit})`);
    const rz = require('../config/razorpay');
    const reason = clean(why);
    let customerLine;

    if (mode === 'paid') {
        const u = clean(utr).replace(/\s+/g, '');
        if (!UTR.test(u)) throw fail('Type the UTR / UPI reference of the payment you made (6 to 30 letters or digits)');
        const vpa = clean(upi);
        if (vpa && !UPI_ID.test(vpa) && !/^\d{10}$/.test(vpa)) throw fail('That UPI ID looks wrong (name@bank, or the 10-digit number)');
        await db.query(
            `UPDATE support_tickets SET refund_kind = $2, refund_amount = $3, refund_method = 'upi', refund_upi = $4, refund_utr = $5, refund_id = $5,
                    refund_by = $6, refund_at = CURRENT_TIMESTAMP, refund_status = 'done', refund_error = NULL,
                    refund_basis = COALESCE(NULLIF($7, ''), refund_basis) WHERE id = $1`,
            [t.id, cancel_order ? 'cancel' : kind, value, vpa || null, u, actor, reason]);
        await note(t, `Refunded ₹${value} by UPI${vpa ? ` to ${vpa}` : ''} (UTR ${u})${reason ? `: ${reason}` : ''}.`, actor);
        customerLine = `₹${value} is refunded to your UPI${vpa ? ` (${vpa})` : ''} for order ${t.order_number}. UPI reference (UTR): ${u}.`;
    } else if (mode === 'link') {
        if (!rz.payoutsReady) throw fail('Payout links need RazorpayX: activate it in the Razorpay dashboard and set RAZORPAYX_ACCOUNT_NUMBER on the server', 409);
        const ph = phone10(phone) || await phoneOf(t);
        const mail = clean(email) || clean(t.customer_email);
        if (!ph && !mail) throw fail('Give the customer\'s phone or email, so the link reaches them');
        let link;
        try {
            link = await rz.api('POST', '/payout-links', {
                account_number: rz.payoutAccount,
                contact: { name: clean(t.customer_name) || 'Customer', type: 'customer', ...(ph ? { contact: ph } : {}), ...(mail ? { email: mail } : {}) },
                amount: Math.round(value * 100), currency: 'INR', purpose: 'refund',
                description: `Normless refund ${t.order_number || ''} ${ref(t.ref_no)}`.trim().slice(0, 255),
                receipt: ref(t.ref_no), send_sms: !!ph, send_email: !!mail,
                notes: { ticket: ref(t.ref_no), order: t.order_number || '', by: actor || '' },
            });
        } catch (err) { throw fail(`Razorpay refused the payout link: ${err.message}`, 502); }
        await db.query(
            `UPDATE support_tickets SET refund_kind = $2, refund_amount = $3, refund_method = 'payout_link', payout_link_id = $4, payout_link_url = $5,
                    refund_by = $6, refund_at = CURRENT_TIMESTAMP, refund_status = 'link_sent', refund_error = NULL,
                    refund_basis = COALESCE(NULLIF($7, ''), refund_basis) WHERE id = $1`,
            [t.id, cancel_order ? 'cancel' : kind, value, link.id, link.short_url || null, actor, reason]);
        await note(t, `Sent a RazorpayX payout link for ₹${value} (${link.id})${reason ? `: ${reason}` : ''}. The ticket closes when the customer claims it.`, actor);
        customerLine = `We have sent your refund of ₹${value} for order ${t.order_number} as a Razorpay link${ph ? ' by SMS' : ''}${mail ? `${ph ? ' and' : ' by'} email` : ''}${link.short_url ? `: ${link.short_url}` : ''}. Open it and enter your UPI ID or bank account to receive the money.`;
    } else throw fail('Pick how the refund goes: paid by UPI, or a payout link');

    let cancelled = null;
    if (cancel_order) cancelled = await require('./ticket-actions').cancelOrderForTicket(t.id, actor);
    const fresh = await ticketOf(t.id);
    const done = mode === 'paid';
    const after = await update(fresh, done
        ? { action: cancel_order ? 'Cancelled' : 'Refunded', status: 'Closed', progress: 'Completed', ready_at: null, resolved_on: today(),
            ops_note: addNote(fresh, `${today()}: ${cancel_order ? 'Cancelled and refunded' : 'Refunded'} ₹${value} by UPI (UTR ${clean(utr)}) by ${String(actor || '').split('@')[0]}.`) }
        : { progress: 'In Progress', ops_note: addNote(fresh, `${today()}: payout link for ₹${value} sent by ${String(actor || '').split('@')[0]}.`) },
        `${cancel_order ? `Your order ${t.order_number} is cancelled. ` : ''}${customerLine}`, actor);
    return { refunded: done ? value : 0, link_sent: done ? null : value, cancel: cancelled, ticket: after };
}

/** Payout links out on tickets: close the ticket when the customer has been paid. */
async function payoutSweep() {
    const rz = require('../config/razorpay');
    if (!rz.payoutsReady) return { skipped: true };
    const out = [];
    const rows = (await db.query(`SELECT * FROM support_tickets WHERE refund_status = 'link_sent' AND payout_link_id IS NOT NULL`)).rows;
    for (const t of rows) {
        let link;
        try { link = await rz.api('GET', `/payout-links/${encodeURIComponent(t.payout_link_id)}`); } catch (err) { out.push({ ref: ref(t.ref_no), error: err.message }); continue; }
        if (link.status === 'processed') {
            await db.query(`UPDATE support_tickets SET refund_status = 'done', refund_id = $2, refund_at = CURRENT_TIMESTAMP WHERE id = $1`, [t.id, link.id]);
            await note(t, `The customer claimed the payout link: ₹${t.refund_amount} paid out by RazorpayX (${link.id}).`, 'system');
            const fresh = await ticketOf(t.id);
            await update(fresh, { action: fresh.action || 'Refunded', status: 'Closed', progress: 'Completed', ready_at: null, resolved_on: today(),
                ops_note: addNote(fresh, `${today()}: payout link claimed, ₹${t.refund_amount} paid.`) },
                `Your refund of ₹${t.refund_amount} for order ${t.order_number} has been paid out. It can take up to a day to show in your account.`);
            out.push({ ref: ref(t.ref_no), paid: true });
        } else if (['cancelled', 'rejected', 'expired'].includes(link.status)) {
            await db.query(`UPDATE support_tickets SET refund_status = 'failed', refund_error = $2 WHERE id = $1`, [t.id, `Payout link ${link.status}`]);
            await note(t, `The payout link (${link.id}) is ${link.status}: refund again from the ticket.`, 'system');
            out.push({ ref: ref(t.ref_no), status: link.status });
        }
    }
    return out;
}

/* ── Return pickup: a replacement held until QC, or a 50% refund after QC ─────────────────── */

const addressOf = (a = {}) => ({
    name: clean(a.name), phone: clean(a.phone), address: clean(a.address), city: clean(a.city), state: clean(a.state), pincode: clean(a.pincode),
});
// A return for a refund (the customer doesn't like it) refunds half the order value after QC.
const RETURN_REFUND_PCT = 50;
// The ticket's own share when it was booked for a full refund (wrong or faulty product, our call).
const returnPct = (t) => (Number(t?.return_refund_pct) === 100 ? 100 : RETURN_REFUND_PCT);
const pctWords = (pct) => (pct === 100 ? 'the full order value' : `${pct}% of the order value`);

/**
 * Book the return pickup. `mode` 'replace': the replacement is created at once as a Shopify order
 * held until QC (`replacement.lines` = [{ variant_id, quantity, title, variant_title }]); if
 * Shopify refuses, the replacement is kept on the ticket instead and made as a CRM parcel at QC.
 * `mode` 'refund': nothing is sent; QC passed refunds RETURN_REFUND_PCT% of the order value.
 */
async function arrangeReturn(id, { mode = 'replace', pickup = {}, return_items = '', quantity = 1, value = 0, replacement = null, refund_pct = RETURN_REFUND_PCT } = {}, actor) {
    const t = await ticketOf(id);
    if (t.return_awb && !/^\s*$/.test(t.return_awb)) {
        const existing = (await db.query(`SELECT bucket FROM shipments WHERE awb = $1`, [clean(t.return_awb)])).rows[0];
        if (!existing || existing.bucket !== 'return_closed') throw fail(`This ticket already has a return pickup (AWB ${t.return_awb})`, 409);
    }
    const from = addressOf(pickup);
    if (!from.pincode || !from.address || !from.phone) throw fail('The pickup address needs a name, phone, address and pincode');
    const refundMode = mode === 'refund';
    const lines = refundMode ? [] : (replacement?.lines || []).filter(l => l?.variant_id && Number(l.quantity) > 0);
    if (!refundMode && !lines.length && !clean(replacement?.items)) throw fail('Pick the replacement size');

    const shipping = require('./shipping');
    const made = await shipping.createManual({
        ...from, products: clean(return_items) || 'Apparel (return)', quantity: Math.max(1, parseInt(quantity, 10) || 1),
        value: Math.max(1, Number(value) || 1), payment_mode: 'Pickup', order_number: t.order_number, source_ref: `support:${t.id}`,
    }, { actor });

    const warnings = [...(made.warnings || [])];
    const pct = Number(refund_pct) === 100 ? 100 : RETURN_REFUND_PCT;
    const fields = { return_awb: made.awb, return_mode: refundMode ? 'refund' : 'replace', return_refund_pct: refundMode ? pct : null,
        action: 'Return Initiated', progress: 'In Progress', status: 'Open', changed_by: actor };
    let what = '';
    if (!refundMode) {
        const to = replacement?.same_address === false ? addressOf(replacement) : from;
        const words = lines.length ? lines.map(l => `${l.title}${l.variant_title ? ` - ${l.variant_title}` : ''} x${l.quantity}`).join(', ') : clean(replacement.items);
        const original = (await db.query('SELECT order_number, customer_shopify_id, email FROM orders WHERE order_number = $1', [orderKey(t.order_number)])).rows[0];
        let held = null;
        if (lines.length) {
            try {
                held = await require('./replacement-order').createHeld({ ticketRef: ref(t.ref_no), returnAwb: made.awb, original, lines, address: to, actor });
                if (held.hold_error) warnings.push(`Replacement order ${held.order_number} was made but Shopify didn't hold it (${held.hold_error}); it is held in the CRM instead`);
            } catch (err) {
                warnings.push(`${err.message}. The replacement is kept on the ticket and made as a parcel at QC instead.`);
            }
        }
        if (held) {
            Object.assign(fields, { replacement_order: held.order_number, replacement_order_id: held.shopify_id, replacement_status: 'waiting_qc',
                replacement_json: JSON.stringify({ ...to, items: words, lines }) });
            what = `; replacement order ${held.order_number} (${words}) on hold until QC`;
        } else {
            Object.assign(fields, { replacement_status: 'waiting_qc',
                replacement_json: JSON.stringify({ ...to, items: words, quantity: lines.reduce((n, l) => n + Number(l.quantity), 0) || 1, value: Math.max(1, Number(value) || 1) }) });
            what = `; replacement ${words} waits for QC`;
        }
    } else {
        what = `; ${pct}% refund after QC`;
    }
    await note(t, `Return pickup booked with Delhivery: AWB ${made.awb} from ${from.city || from.pincode}${what}.`, actor);
    fields.ops_note = addNote(t, `${today()}: return pickup AWB ${made.awb}${what}.`);
    const after = await update(t, fields,
        `We've booked a pickup for your return (AWB ${made.awb}). Delhivery will collect it from you in the next few days. ${refundMode
            ? `Once it reaches us and passes our quality check, we refund ${pctWords(pct)} to you.`
            : 'Once it reaches us and passes our quality check (about 48 hours), we send your replacement.'}`, actor);
    return { awb: made.awb, label_url: made.label_url, tracking_url: made.tracking_url, warnings, held: !refundMode, replacement_order: fields.replacement_order || null, ticket: after };
}

/** What a return-for-refund pays back: half the order value, never more than is left to refund. */
async function returnRefundAmount(t) {
    const s = await state(t.id, { light: true });
    const total = Number(s.order?.total) || 0;
    const pct = returnPct(t);
    const want = money(total * pct / 100);
    const left = s.money?.refundable;
    return { amount: left != null ? Math.min(want, left) : want, basis: `${pct}% of the order value ₹${total} (return after QC)`, has_payment: !!s.money?.has_payment, money_error: s.money_error };
}

/**
 * The returned piece passed QC. A held replacement order is released to Pending AWB (or, for one
 * kept on the ticket, its parcel is made); a return for a refund is refunded 50%.
 */
async function qcPassed(id, actor) {
    const t = await ticketOf(id);
    await db.query(`UPDATE support_tickets SET qc_at = CURRENT_TIMESTAMP, qc_by = $2 WHERE id = $1`, [t.id, actor]);

    if (t.return_mode === 'refund') {
        const r = await returnRefundAmount(t);
        if (!r.has_payment || !(r.amount > 0)) {
            await note(t, `Return QC passed. ${r.money_error ? `Couldn't read the payment (${r.money_error})` : 'No Razorpay payment on this order'}: refund ₹${r.amount} by hand.`, actor);
            const after = await update(t, { ops_note: addNote(t, `${today()}: QC passed; refund ₹${r.amount} by hand.`), ready_at: null, changed_by: actor },
                'Your returned item reached us and passed our quality check. We are processing your refund now.', actor);
            return { refunded: 0, by_hand: r.amount, ticket: after };
        }
        await note(t, 'Return QC passed.', actor);
        const out = await refund(t.id, { amount: r.amount, kind: 'return', note: r.basis }, actor);
        return { ...out, qc: true };
    }

    if (t.replacement_status === 'waiting_qc' && t.replacement_order_id) {
        const rel = await require('./replacement-order').release(t.replacement_order_id);
        await note(t, `QC passed. Replacement order ${t.replacement_order} released to Pending AWB${rel.still_held ? ' (it still has another hold in Shopify)' : ''}.`, actor);
        const after = await update(t, {
            replacement_status: 'released', action: 'Replacement Initiated', progress: 'Completed', status: 'Closed', resolved_on: today(), ready_at: null, changed_by: actor,
            ops_note: addNote(t, `${today()}: QC passed; replacement order ${t.replacement_order} released.`),
        }, `Your returned item passed our quality check, and your replacement (order ${t.replacement_order}) is now being packed. You'll get the tracking link as soon as it ships.`, actor);
        return { released: t.replacement_order, still_held: rel.still_held, ticket: after };
    }

    if (t.replacement_status !== 'waiting_qc') {
        await note(t, 'Return QC passed.', actor);
        const after = await update(t, { ops_note: addNote(t, `${today()}: QC passed.`), ready_at: null, changed_by: actor },
            'Your returned item reached us and passed our quality check. We are processing your request now.', actor);
        return { sent: false, ticket: after };
    }
    // A replacement kept on the ticket (Shopify refused the order): make its parcel now.
    const plan = typeof t.replacement_json === 'string' ? JSON.parse(t.replacement_json) : t.replacement_json;
    const made = await require('./shipping').createManual({
        name: plan.name, phone: plan.phone, address: plan.address, city: plan.city, state: plan.state, pincode: plan.pincode,
        products: plan.items, quantity: plan.quantity || 1, value: plan.value || 1, payment_mode: 'Prepaid',
        order_number: t.order_number, source_ref: `support:${t.id}`,
    }, { actor });
    await note(t, `QC passed. Replacement AWB ${made.awb} created (${plan.items}).`, actor);
    const after = await update(t, {
        forward_awb: made.awb, replacement_status: 'sent', action: 'Shipped', progress: 'Completed', status: 'Closed', resolved_on: today(), ready_at: null, changed_by: actor,
        ops_note: addNote(t, `${today()}: QC passed; replacement AWB ${made.awb}.`),
    }, `Your returned item passed our quality check, and your replacement (${plan.items}) is booked with Delhivery: AWB ${made.awb}. Track it here: ${made.tracking_url}`, actor);
    return { sent: true, awb: made.awb, label_url: made.label_url, warnings: made.warnings, ticket: after };
}

/** Drop the held replacement (QC failed, or the customer changed their mind); its order is cancelled. */
/** An amount dispute: change what the courier collects. Noted on the ticket. */
async function setCollectable(id, { amount, note: why = '' } = {}, actor) {
    const t = await ticketOf(id);
    const r = await require('./shipping').setCollectable(t.order_number, amount, actor);
    const was = r.before === null ? '' : ` (was ₹${r.before})`;
    await note(t, `Amount to collect on ${r.order} changed to ₹${r.amount}${was}${r.awb ? ` on AWB ${r.awb}` : ', used when the AWB is made'}${clean(why) ? `: ${clean(why)}` : ''}.${r.warnings.length ? ` ${r.warnings.join(' ')}` : ''}`, actor);
    // The customer is told what the courier will now ask for, so the amount at the door is no surprise.
    let told = false;
    if (Number(r.before) !== Number(r.amount)) {
        const amt = Number(r.amount) || 0;
        const msg = amt > 0
            ? `The amount to pay on delivery for your order ${t.order_number} has been updated to ₹${amt}${r.before !== null ? ` (it was ₹${r.before})` : ''}. Please keep this amount ready for the delivery partner.`
            : `Nothing is to be paid on delivery for your order ${t.order_number} now; the delivery partner will not collect any amount.`;
        try { await update(t, { changed_by: actor }, msg); told = true; } catch (e) { console.error('collectable notice:', e.message); }
        if (told) await note(t, `Customer told the amount to collect is ${amt > 0 ? `₹${amt}` : 'nothing'}.`, actor);
    }
    return { ...r, told, ticket: { id: t.id } };
}

async function dropReplacement(id, why, actor) {
    const t = await ticketOf(id);
    if (t.replacement_status !== 'waiting_qc') throw fail('No replacement is waiting on this ticket', 409);
    if (t.replacement_order_id) await require('./replacement-order').cancel(t.replacement_order_id, `${ref(t.ref_no)}: ${clean(why) || 'replacement not needed'}`);
    await note(t, `Held replacement dropped${t.replacement_order ? ` and order ${t.replacement_order} cancelled` : ''}${why ? `: ${clean(why)}` : ''}.`, actor);
    return { ticket: await update(t, { replacement_status: 'dropped', ready_at: null, changed_by: actor }) };
}

/* ── Reship once the parcel is back ─────────────────────────────────────────────────────── */

// Reshipping a parcel that never came back needs a reason, and these are the ones that justify it.
const LOST_REASONS = ['Lost or stuck in transit', 'Marked delivered, not received', 'Damaged in transit'];
const LOST_FROM = ['delivered', 'in_transit', 'out_for_delivery', 'ndr', 'lost'];

/**
 * The items a reship sends, as "Product - Variant xN, …" and the piece count: from the team's
 * edited lines ([{ title, variant_title, quantity }]), or null to send what the order had.
 */
function itemsFrom(lines) {
    const ok = (Array.isArray(lines) ? lines : []).map(l => ({ title: clean(l.title), variant: clean(l.variant_title), qty: Math.round(Number(l.quantity)) }))
        .filter(l => l.title && l.qty > 0);
    if (!ok.length) return null;
    return { desc: ok.map(l => `${l.title}${l.variant ? ` - ${l.variant}` : ''} x${l.qty}`).join(', ').slice(0, 480), pieces: ok.reduce((n, l) => n + l.qty, 0) };
}

async function reship(id, { payment_mode, cod_amount, anyway_reason, lines } = {}, actor) {
    const t = await ticketOf(id);
    const s = await state(id, { light: true });
    let from = s.reship.from;
    const anyway = !s.reship.allowed && s.reship.anyway && LOST_REASONS.includes(anyway_reason);
    if (!s.reship.allowed && !anyway) throw fail(s.reship.anyway ? 'Say why it is being reshipped (lost, not received or damaged)' : s.reship.why, 409);
    if (anyway) from = s.reship.anyway.from;
    const shipping = require('./shipping');
    const item = { order_number: orderKey(t.order_number), recreate_of: from.id };
    if (payment_mode === 'Prepaid' || payment_mode === 'COD') { item.payment_mode = payment_mode; item.cod_amount = payment_mode === 'COD' ? Number(cod_amount) || 0 : 0; }
    // Edited items (another size, a different quantity, a second piece) are what the new AWB carries:
    // kept on the order as its shipment details, which the AWB, the label and stock allocation read.
    const items = itemsFrom(lines);
    if (items) {
        await db.query(
            `INSERT INTO shipping_overrides (order_number, products_desc, quantity, note, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,CURRENT_TIMESTAMP)
             ON CONFLICT (order_number) DO UPDATE SET products_desc = $2, quantity = $3, note = $4, updated_by = $5, updated_at = CURRENT_TIMESTAMP`,
            [item.order_number, items.desc, items.pieces, `Reship on ${ref(t.ref_no)}`, actor || null]);
    }
    const r = await shipping.createMany([item], { actor, kind: 'reship' });
    if (!r.created?.length) throw fail(r.failed?.[0]?.error || 'Delhivery made no AWB', 502);
    const awb = r.created[0].awb;
    await note(t, anyway
        ? `Reshipped: new AWB ${awb}, because AWB ${from.awb} was ${anyway_reason.toLowerCase()} (Delhivery showed it as ${from.label.toLowerCase()}).`
        : `Reshipped: new AWB ${awb} (the parcel ${from.awb} came back to us).`, actor);
    if (items) await note(t, `Reshipped items: ${items.desc} (${items.pieces} piece${items.pieces === 1 ? '' : 's'}).`, actor);
    const after = await update(t, {
        forward_awb: awb, action: 'Reshipped', progress: 'Completed', status: 'Closed', resolved_on: today(), ready_at: null, waiting_for: null, changed_by: actor,
        ops_note: addNote(t, `${today()}: reshipped on AWB ${awb}.`),
    }, `We've shipped your order ${t.order_number} again with Delhivery: AWB ${awb}. Track it here: ${shipping.trackingUrl(awb)}`);
    return { awb, warnings: r.warnings, label: r.labels?.[0]?.url || null, ticket: after };
}

/**
 * A reship or replacement that went out through Shiprocket (Delhivery wouldn't take the pincode):
 * the ticket gets that AWB, closes as shipped, and the customer is sent the Shiprocket tracking.
 * Used by the button on the ticket and by Shiprocket's own AWB hook.
 */
async function shippedViaShiprocket(id, actor) {
    const t = await ticketOf(id);
    if (['Closed', 'Cancelled'].includes(t.status)) throw fail('This ticket is already closed', 409);
    const sr = await require('./sr-parcel').srParcel(orderKey(t.order_number));
    if (!sr?.awb) throw fail('This order has no Shiprocket parcel with an AWB yet', 409);
    const reship = /reship/i.test(t.nature || '') || /failed shipment/i.test(t.reason || '');
    const via = `Shiprocket${sr.courier ? ` (${sr.courier})` : ''}`;
    await note(t, `${reship ? 'Reshipped' : 'Replacement sent'} through ${via}: AWB ${sr.awb}.`, actor);
    const after = await update(t, {
        forward_awb: sr.awb, action: reship ? 'Reshipped' : 'Shipped', progress: 'Completed', status: 'Closed', resolved_on: today(), ready_at: null, waiting_for: null,
        ...(t.replacement_status === 'waiting_qc' ? { replacement_status: 'sent' } : {}), changed_by: actor,
        ops_note: addNote(t, `${today()}: ${reship ? 'reshipped' : 'replacement sent'} through ${via}, AWB ${sr.awb}.`),
    }, `We've ${reship ? 'shipped your order' : 'shipped your replacement'} ${t.order_number} again${sr.courier ? ` with ${sr.courier}` : ''}: AWB ${sr.awb}. Track it here: ${sr.tracking_url}`, actor);
    return { awb: sr.awb, courier: sr.courier || null, tracking_url: sr.tracking_url, ticket: after };
}

/** When an order's Shiprocket AWB appears: every open reship or replacement ticket on it is sent on. Never throws. */
async function shiprocketAwbMade(orderNumber, actor = 'system') {
    const done = [];
    try {
        const rows = (await db.query(
            `SELECT id FROM support_tickets WHERE order_number = $1 AND status NOT IN ('Closed','Cancelled')
                AND (nature IN ('Reship', 'Return & Replacement')) AND COALESCE(replacement_status, '') <> 'waiting_qc' ORDER BY id`, [orderKey(orderNumber)])).rows;
        for (const r of rows) { try { await shippedViaShiprocket(r.id, actor); done.push(r.id); } catch (e) { console.error('ticket shiprocket:', e.message); } }
    } catch (err) { console.error('ticket shiprocket:', err.message); }
    return done;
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
            // Only this order's parcels and the ticket's own are asked about live; the rest of the
            // customer's history shows as of the last sync.
            const mine = [t.forward_awb, t.return_awb].map(clean).filter(Boolean);
            const known = (await parcelsOf(t)).filter(p => p.this_order || mine.includes(p.awb)).map(p => p.awb);
            const num = orderKey(t.order_number);
            const found = [...(known.length ? await dlv.track(known) : []), ...(num ? await dlv.trackByOrder([num]) : [])];
            for (const S of found) await shipping.applyTracking(S);
        } catch (err) { error = err.message; }
    }
    return { parcels: await parcelsOf(t), live_error: error };
}

/* ── Where a ticket stands, from tracking ───────────────────────────────────────────────────
   A ticket waiting for a parcel to come back (a return pickup, or an RTO) moves to In progress by
   itself; when the parcel reaches us it is marked ready to act and shows under "Approve & refund"
   until someone refunds, sends the replacement or reships. */
const RTO_TICKETS = { natures: ['Reship', 'Return & Replacement', 'Return & Refund', 'Refund', 'Cancel & Refund'], reasons: ['Failed Shipment', 'Cancel & Refund', 'Return QC'] };
const STAGE_EVERY_MS = 10 * 60_000;
let staging = false;

async function stageSweep() {
    if (staging) return { busy: true };
    payoutSweep().catch(e => console.error('payout links:', e.message));
    staging = true;
    const moved = [];
    try {
        const tickets = (await db.query(
            `SELECT * FROM support_tickets WHERE status NOT IN ('Closed','Cancelled') AND (order_number IS NOT NULL OR return_awb IS NOT NULL) ORDER BY id`)).rows;
        for (const t of tickets) {
            const num = orderKey(t.order_number);
            const ret = clean(t.return_awb) ? (await db.query(`SELECT awb, bucket FROM shipments WHERE awb = $1`, [clean(t.return_awb)])).rows[0] : null;
            const fwd = num ? (await db.query(
                `SELECT awb, bucket FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward' AND bucket <> 'cancelled'
                  ORDER BY COALESCE(manifested_at, created_at) DESC NULLS LAST LIMIT 1`, [num])).rows[0] : null;
            const rtoTicket = RTO_TICKETS.natures.includes(t.nature) || RTO_TICKETS.reasons.includes(t.reason);
            let waiting = null, received = null, awb = null;
            if (ret && ['return_pickup', 'return_transit'].includes(ret.bucket)) waiting = 'return';
            else if (ret && ret.bucket === 'return_done') { received = 'return'; awb = ret.awb; }
            if (!waiting && !received && rtoTicket && fwd?.bucket === 'rto_transit') waiting = 'rto';
            if (!waiting && !received && rtoTicket && fwd?.bucket === 'rto_returned') { received = 'rto'; awb = fwd.awb; }

            if (received && t.ready_awb !== awb) {
                const what = received === 'return' ? `Return ${awb} reached us` : `RTO ${awb} is back with us`;
                await db.query(`UPDATE support_tickets SET ready_at = now(), ready_awb = $2, waiting_for = $3, progress = 'In Progress', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
                    [t.id, awb, received]);
                await note(t, `${what}: ready to act (QC, then refund, replacement or reship). Listed under Approve & refund.`, 'ai-agent');
                if (t.assigned_to) {
                    await require('./notify').notify({ usernames: [t.assigned_to], kind: 'mention', actor: 'ai-agent', link: `/support?focus=${t.id}`,
                        title: `${ref(t.ref_no)}: ${what}`, body: `${t.order_number || ''} · ready to act` }).catch(() => {});
                }
                moved.push(`${ref(t.ref_no)} ready (${what})`);
            } else if (waiting && t.waiting_for !== waiting && !t.ready_at) {
                await db.query(`UPDATE support_tickets SET waiting_for = $2, progress = 'In Progress', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [t.id, waiting]);
                await note(t, waiting === 'return' ? `Return pickup ${ret.awb} is on its way: moved to In progress until it reaches us.` : `Parcel ${fwd.awb} is coming back to us (RTO): moved to In progress until it arrives.`, 'ai-agent');
                moved.push(`${ref(t.ref_no)} in progress (${waiting})`);
            }
        }
        if (moved.length) console.log(`🎫 Ticket stages: ${moved.join('; ')}`);
        return { moved };
    } finally { staging = false; }
}

/* ── A case raised with Delhivery's support ──────────────────────────────────────────────────
   Some problems only Delhivery can answer: a parcel marked delivered that never arrived, one lost
   or stuck, one damaged on the way, a return they never collected. The team raises it in the
   Delhivery portal (their API has no complaints), records it here, and passes on the answer. */
const COURIER_ISSUES = ['Marked delivered, not received', 'Lost or stuck in transit', 'Damaged in transit', 'Delivery delayed',
    'Not attempted / fake attempt', 'Wrong RTO', 'Return pickup not done', 'COD amount issue', 'Other'];

async function courierRaise(id, { awb, issue, details, ref: theirRef, tell_customer = true } = {}, actor) {
    const t = await ticketOf(id);
    if (t.courier_status === 'open') throw fail('This ticket is already with Delhivery', 409);
    const what = COURIER_ISSUES.includes(issue) ? issue : 'Other';
    const parcel = clean(awb) || clean(t.forward_awb) || clean(t.return_awb) || null;
    if (!parcel) throw fail('Which AWB is it about?');
    await note(t, `Raised with Delhivery: ${what} (AWB ${parcel})${clean(theirRef) ? `, their ref ${clean(theirRef)}` : ''}${clean(details) ? `. ${clean(details)}` : ''}.`, actor);
    const after = await update(t, {
        courier_status: 'open', courier_issue: what, courier_awb: parcel, courier_ref: clean(theirRef) || null, courier_details: clean(details) || null,
        courier_raised_at: new Date(), courier_raised_by: actor, courier_reply: null, courier_reply_at: null,
        progress: 'In Progress', status: 'Open', resolved_on: null, changed_by: actor,
    }, tell_customer ? `We've raised your issue with our courier partner Delhivery${clean(theirRef) ? ` (their reference ${clean(theirRef)})` : ''} for AWB ${parcel}. We'll update you as soon as they reply.` : null, actor);
    return { ticket: after };
}

async function courierUpdate(id, { ref: theirRef, reply, send_to_customer = false, resolve = false, reopen = false } = {}, actor) {
    const t = await ticketOf(id);
    if (!t.courier_status) throw fail('This ticket was never raised with Delhivery', 409);
    const fields = { changed_by: actor };
    if (theirRef !== undefined && clean(theirRef) !== (t.courier_ref || '')) fields.courier_ref = clean(theirRef) || null;
    const said = clean(reply);
    if (said) { fields.courier_reply = said.slice(0, 2000); fields.courier_reply_at = new Date(); }
    if (resolve) fields.courier_status = 'resolved';
    if (reopen) fields.courier_status = 'open';
    if (Object.keys(fields).length === 1) throw fail('Nothing to save: add their reply or reference');
    if (said) await note(t, `Delhivery replied${fields.courier_ref || t.courier_ref ? ` (ref ${fields.courier_ref || t.courier_ref})` : ''}: ${said}${send_to_customer ? ' (passed on to the customer)' : ''}`, actor);
    if (resolve) await note(t, 'Delhivery case closed.', actor);
    const after = await update(t, fields, send_to_customer && said ? `Update from our courier partner Delhivery on AWB ${t.courier_awb}: ${said}` : null, actor);
    return { ticket: after };
}

/* ── The customer's other tickets, and closing duplicates ─────────────────────────────────── */

const FINISHED = ['Closed', 'Cancelled'];

/**
 * Other tickets for the same order, phone or email, newest first. `duplicate` marks an open one
 * asking for the same thing (same reason or request type) while this ticket is open too.
 */
async function relatedOf(t) {
    const num = orderKey(t.order_number);
    const phone = await phoneOf(t);
    const email = clean(t.customer_email).toLowerCase() || null;
    const rows = (await db.query(
        `SELECT id, ref_no, order_number, reason, nature, request, source, status, progress, action, priority, assigned_to,
                refund_status, courier_status, TO_CHAR(raised_on, 'YYYY-MM-DD') AS raised_on, created_by
           FROM support_tickets
          WHERE id <> $1 AND (($2::text IS NOT NULL AND order_number = $2)
                OR ($3::text IS NOT NULL AND RIGHT(regexp_replace(COALESCE(customer_phone, ''), '\\D', '', 'g'), 10) = $3)
                OR ($4::text IS NOT NULL AND LOWER(customer_email) = $4))
          ORDER BY raised_on DESC, id DESC LIMIT 30`, [t.id, num, phone, email])).rows;
    const open = !FINISHED.includes(t.status);
    return rows.map(r => ({
        ...r, ref: ref(r.ref_no), same_order: !!num && r.order_number === num,
        request: r.request ? clean(r.request).slice(0, 220) : null,
        duplicate: open && !FINISHED.includes(r.status) && (!num || !r.order_number || r.order_number === num)
            && ((r.reason && r.reason === t.reason) || (r.nature && r.nature === t.nature)),
    }));
}

async function related(id) {
    const t = await ticketOf(id);
    return { ticket: { id: t.id, ref: ref(t.ref_no), status: t.status }, related: await relatedOf(t) };
}

/** Move a ticket to a stage from a list (Pending, In progress, Closed, Cancelled); the customer hears what changed. */
const STAGES = {
    pending: { status: 'Open', progress: 'Pending', resolved_on: null },
    in_progress: { status: 'Open', progress: 'In Progress', resolved_on: null },
    closed: { status: 'Closed', progress: 'Completed' },
    cancelled: { status: 'Cancelled' },
};
async function setStage(id, stage, actor) {
    const t = await ticketOf(id);
    const fields = STAGES[stage];
    if (!fields) throw fail('Pick Pending, In progress, Closed or Cancelled');
    const next = { ...fields, changed_by: actor };
    if (['closed', 'cancelled'].includes(stage) && !FINISHED.includes(t.status)) next.resolved_on = today();
    const after = await update(t, next, null, actor);
    require('./nl-agent').ticketUpdated(t, after).catch(() => {});
    return { ticket: after };
}

/**
 * Close `dupId` as a duplicate of `keepId` (the same customer asking again for the same thing): it
 * is cancelled with a note on both tickets, and the customer is told it was closed as a duplicate
 * and that updates come on the one kept.
 */
async function closeDuplicate(dupId, keepId, actor) {
    if (Number(dupId) === Number(keepId)) throw fail('A ticket can\'t be a duplicate of itself');
    const dup = await ticketOf(dupId);
    const keep = await ticketOf(keepId);
    if (FINISHED.includes(dup.status)) throw fail(`${ref(dup.ref_no)} is already ${dup.status.toLowerCase()}`, 409);
    if (dup.refund_status === 'proposed') throw fail(`${ref(dup.ref_no)} has a refund waiting for approval: approve or turn it down first`, 409);
    if (dup.courier_status === 'open') throw fail(`${ref(dup.ref_no)} has an open Delhivery case: resolve it first, or close the other ticket instead`, 409);
    const dupRef = ref(dup.ref_no), keepRef = ref(keep.ref_no);
    await note(dup, `Closed as a duplicate of ${keepRef} by ${String(actor || '').split('@')[0]}.`, actor);
    await note(keep, `${dupRef} (${dup.reason || dup.nature || 'same request'}) was closed as a duplicate of this ticket.${dup.request ? ` It said: "${clean(dup.request).slice(0, 300)}"` : ''}`, actor);
    const after = await update(dup, {
        status: 'Cancelled', resolved_on: today(), changed_by: actor,
        ops_note: addNote(dup, `${today()}: closed as a duplicate of ${keepRef}.`),
    }, `Your request ${dupRef} was a duplicate of ${keepRef}, which our team is already working on, so we have closed ${dupRef}. You will get every update on ${keepRef}.`, actor);
    return { ticket: after, kept: keepRef };
}

/* ── Moving a ticket to someone else ────────────────────────────────────────────────────── */

async function team() {
    return (await db.query(
        `SELECT username, split_part(username, '@', 1) AS name, role
           FROM admin_users WHERE COALESCE(is_active, true) AND (role IN ('owner', 'admin') OR can_view_support) ORDER BY 2`)).rows;
}

async function assign(id, to, why, actor) {
    const t = await ticketOf(id);
    const who = clean(to) || null;
    if (who && !(await team()).some(u => u.username === who)) throw fail('That person can\'t see support tickets');
    if ((t.assigned_to || null) === who) return { ticket: t };
    await db.query(`UPDATE support_tickets SET assigned_to = $2, changed_by = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [t.id, who, actor]);
    const name = (u) => String(u || '').split('@')[0];
    await note(t, who ? `Moved to ${name(who)}${t.assigned_to ? ` from ${name(t.assigned_to)}` : ''} by ${name(actor)}${why ? `: ${clean(why)}` : ''}.` : `Unassigned by ${name(actor)}.`, actor);
    if (who) {
        await require('./notify').notify({ usernames: [who], kind: 'mention', actor, link: `/support?focus=${t.id}`,
            title: `${ref(t.ref_no)} moved to you`, body: `${t.order_number || ''} · ${t.reason || t.nature || ''}${why ? ` · ${clean(why)}` : ''}` }).catch(() => {});
    }
    return { ticket: await ticketOf(t.id) };
}

function start() {
    setTimeout(() => stageSweep().catch(e => console.error('ticket stages:', e.message)), 3 * 60_000);
    setInterval(() => stageSweep().catch(e => console.error('ticket stages:', e.message)), STAGE_EVERY_MS);
}

module.exports = { shippedViaShiprocket, shiprocketAwbMade, related, setStage, closeDuplicate, COURIER_ISSUES, courierRaise, courierUpdate, state, refund, refundUpi, payoutSweep, arrangeReturn, qcPassed, setCollectable, dropReplacement, reship, track, stageSweep, team, assign, start, rtoReason };
