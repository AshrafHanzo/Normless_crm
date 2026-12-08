/**
 * Cancel and refund an order from the Non-serviceable pincodes list: no courier (Delhivery or
 * Shiprocket) delivers there, so the order can't go. One button does all of it:
 *   1. refund what the customer paid online, in full (it is our failure, so no 80% / 50% cut), in Razorpay;
 *   2. cancel the order in Shopify without a second refund, stock put back;
 *   3. tell the customer on WhatsApp (the "pincode not serviceable" template);
 *   4. take the order off the list.
 * The order is claimed first, so a double click can't refund twice. COD orders owe nothing.
 */
const db = require('../db/connection');
const shipping = require('./shipping');
const money = (n) => Math.round((Number(n) || 0) * 100) / 100;
const restId = (gid) => String(gid || '').match(/(\d+)\s*$/)?.[1] || null;
const rupees = (n) => `₹${money(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

const refundLine = (amount) => (amount > 0
    ? `Your payment of ${rupees(amount)} is being refunded to your original payment method and should reach you in 5 to 7 working days.`
    : 'You had not paid anything for this order, so there is nothing to refund.');

async function rowOf(orderNumber) {
    const u = (await db.query('SELECT * FROM shipping_unserviceable WHERE order_number = $1', [orderNumber])).rows[0];
    if (!u) throw Object.assign(new Error('That order isn’t on the list'), { status: 404 });
    const o = (await db.query('SELECT order_number, shopify_id, cancelled_at FROM orders WHERE order_number = $1', [orderNumber])).rows[0];
    if (!o) throw Object.assign(new Error('That order isn’t in the CRM'), { status: 404 });
    return { u, o };
}

/** What pressing the button would do, and anything that stops it. */
async function preview(orderNumber) {
    const { u, o } = await rowOf(orderNumber);
    const d = await require('./shiprocket').describe(orderNumber);
    const out = { order_number: orderNumber, blockers: [], name: d.facts?.name || '', phone: d.facts?.phone || '', pincode: d.facts?.pin || u.pincode || '' };
    if (u.resolved_at) out.blockers.push('It is already sorted');
    if (u.cancel_state) out.blockers.push(u.cancel_state === 'done' ? 'It was already cancelled and refunded' : 'A cancel and refund is already running for it');
    if (o.cancelled_at) out.blockers.push('The order is already cancelled in Shopify');
    if (u.sr_state === 'shipped') out.blockers.push(`Shiprocket already shipped it${u.sr_courier ? ` (${u.sr_courier}${u.sr_awb ? ` ${u.sr_awb}` : ''})` : ''}`);
    const live = (await db.query(
        `SELECT awb, bucket FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward'
            AND bucket NOT IN ('cancelled', 'rto_transit', 'rto_returned', 'rto_delivered')`, [orderNumber])).rows;
    if (live.length) out.blockers.push(`It has a live Delhivery AWB (${live[0].awb}, ${String(live[0].bucket).replace(/_/g, ' ')}); cancel that first`);
    let m = null;
    try { m = await require('./ticket-actions').moneyOf(o, { fresh: true }); } catch (err) { out.blockers.push(`Couldn't read the payment from Shopify (${err.message})`); }
    out.paid_online = m?.paid_online || 0;
    out.refunded = m?.refunded || 0;
    out.refund_amount = m ? Math.max(0, money(m.paid_online - m.refunded)) : 0;
    out.payment_id = m?.payment_id || null;
    if (m && out.refund_amount > 0 && !out.payment_id) out.blockers.push('No Razorpay payment ID was found, so it has to be refunded by hand (then use "Sent another way")');
    out.partial_cod = !!m?.partial_cod;
    out.shiprocket_copy = u.sr_state === 'new';
    return out;
}

async function cancelAndRefund(orderNumber, actor) {
    const p = await preview(orderNumber);
    if (p.blockers.length) throw Object.assign(new Error(`${orderNumber}: ${p.blockers[0]}`), { status: 409 });
    const { o } = await rowOf(orderNumber);
    const claim = await db.query(`UPDATE shipping_unserviceable SET cancel_state = 'running' WHERE order_number = $1 AND cancel_state IS NULL AND resolved_at IS NULL RETURNING order_number`, [orderNumber]);
    if (!claim.rowCount) throw Object.assign(new Error('Someone else is already cancelling it'), { status: 409 });
    const done = [];
    const unclaim = () => db.query(`UPDATE shipping_unserviceable SET cancel_state = NULL WHERE order_number = $1 AND cancel_state = 'running'`, [orderNumber]);

    // 1. The money.
    let refundId = null;
    if (p.refund_amount > 0) {
        try {
            const r = await require('../config/razorpay').client().payments.refund(p.payment_id, {
                amount: Math.round(p.refund_amount * 100), speed: 'normal',
                notes: { reason: 'Pincode not serviceable', order: orderNumber, by: actor || '' },
            });
            refundId = r.id;
            await db.query(`UPDATE shipping_unserviceable SET cancel_refund_amount = $2, cancel_refund_id = $3 WHERE order_number = $1`, [orderNumber, p.refund_amount, refundId]);
            done.push(`${rupees(p.refund_amount)} refunded in Razorpay (${refundId})`);
        } catch (err) {
            await unclaim();
            throw Object.assign(new Error(`Razorpay refused the refund: ${err?.error?.description || err.message}. Nothing was cancelled.`), { status: 502 });
        }
    } else done.push('nothing was paid online, so no refund');

    // 2. Shopify, without a second refund.
    let shopify = 'cancelled';
    try {
        const { shopifyGraphQL } = require('./shopify');
        const d = await shopifyGraphQL(`mutation($id: ID!, $note: String) {
            orderCancel(orderId: $id, reason: OTHER, restock: true, notifyCustomer: false, staffNote: $note,
                        refundMethod: { originalPaymentMethodsRefund: false }) {
                job { id } orderCancelUserErrors { message } } }`,
        { id: o.shopify_id, note: `Pincode ${p.pincode} not serviceable by any courier. ${refundId ? `Refunded ${rupees(p.refund_amount)} in Razorpay (${refundId}).` : 'Nothing paid online.'}` });
        const errs = d?.orderCancel?.orderCancelUserErrors || [];
        if (errs.length) throw new Error(errs.map(e => e.message).join('; '));
        await db.query('UPDATE orders SET cancelled_at = COALESCE(cancelled_at, now()) WHERE order_number = $1', [orderNumber]);
        done.push('order cancelled in Shopify (stock put back)');
    } catch (err) {
        shopify = /access|scope|denied|write_orders/i.test(err.message) ? 'no_access' : 'failed';
        await db.query(`UPDATE orders SET held_at = now(), held_by = $2, hold_reason = $3, on_hold = true WHERE order_number = $1`,
            [orderNumber, actor || null, 'Pincode not serviceable, refunded: cancel in Shopify without refunding']);
        done.push(`Shopify did not cancel it (${String(err.message).slice(0, 120)}): it is held in the CRM, cancel it in Shopify without refunding`);
    }

    // 3. The customer.
    const first = String(p.name || '').trim().split(/\s+/)[0] || 'there';
    let notice;
    try {
        notice = await require('./nl-automations').sendPincodeNotice(o.shopify_id, {
            phone: p.phone, first_name: first[0].toUpperCase() + first.slice(1).toLowerCase(), order_number: orderNumber, pincode: p.pincode,
            unserv_refund_line: refundLine(p.refund_amount),
        });
    } catch (err) { notice = { status: 'failed', error: err.message }; }
    done.push(notice.status === 'failed' ? `customer not told yet: ${notice.error}` : 'customer told on WhatsApp');

    // 4. Off the list.
    const how = `Cancelled and refunded${p.refund_amount > 0 ? ` ${rupees(p.refund_amount)}` : ''}: pincode ${p.pincode} not serviceable`;
    await shipping.resolveUnserviceable(orderNumber, how, actor).catch(() => {});
    await db.query(`UPDATE shipping_unserviceable SET cancel_state = 'done', cancel_shopify = $2, cancel_notice = $3, cancel_notice_error = $4 WHERE order_number = $1`,
        [orderNumber, shopify, notice.status === 'failed' ? 'failed' : notice.status === 'skipped' ? 'skipped' : 'sent', notice.error || null]);
    return { order_number: orderNumber, shopify, notice: notice.status, notice_error: notice.error || null, refund_amount: p.refund_amount, refund_id: refundId,
        shiprocket_copy: p.shiprocket_copy, summary: `${orderNumber}: ${done.join('; ')}.` };
}

/** Send the customer notice again (it failed, e.g. the template wasn't approved yet). */
async function resendNotice(orderNumber) {
    const { u, o } = await rowOf(orderNumber);
    if (u.cancel_state !== 'done') throw Object.assign(new Error('That order wasn’t cancelled from this list'), { status: 409 });
    if (u.cancel_notice === 'sent') throw Object.assign(new Error('The customer was already told'), { status: 409 });
    const d = await require('./shiprocket').describe(orderNumber);
    const first = String(d.facts?.name || '').trim().split(/\s+/)[0] || 'there';
    const r = await require('./nl-automations').sendPincodeNotice(o.shopify_id, {
        phone: d.facts?.phone, first_name: first[0].toUpperCase() + first.slice(1).toLowerCase(), order_number: orderNumber,
        pincode: d.facts?.pin || u.pincode, unserv_refund_line: refundLine(Number(u.cancel_refund_amount) || 0),
    }, { resend: true });
    await db.query(`UPDATE shipping_unserviceable SET cancel_notice = $2, cancel_notice_error = $3 WHERE order_number = $1`,
        [orderNumber, r.status === 'failed' ? 'failed' : 'sent', r.error || null]);
    return r;
}

module.exports = { preview, cancelAndRefund, resendNotice };
