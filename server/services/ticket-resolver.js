/**
 * The AI agent closes support tickets the parcel itself has answered, every 30 minutes.
 *
 * Most open tickets are about one thing: the order hasn't shipped. Once Delhivery has the parcel,
 * that ticket is done, and once it is delivered nearly every pre-delivery request is done or moot.
 * The rules, by what the ticket asks:
 *
 *  - The parcel is DELIVERED: tickets about the delay, dispatch, pickup, a parcel stuck or not
 *    arriving, a store pickup, a hold, an address or size change before dispatch, and legal
 *    threats over the delay are closed. The customer has the parcel; nobody is told again.
 *  - The parcel is PICKED UP / on its way (not delivered, not returning): tickets that only ask
 *    for it to ship (delay, dispatch, pickup, priority, urgent, store pickup) are closed as Shipped,
 *    with the AWB, and the customer is told it has shipped (WhatsApp / email, by the agent).
 *    Tickets about a parcel stuck, lost, not reaching, returning (RTO), an address or a refund
 *    stay open: shipping doesn't answer those.
 *  - Refund-for-delay and legal-threat tickets (Cancel & Refund, Legal complaint): once the parcel is
 *    picked up it can't be cancelled, and the delay they were about is over, so they close too. A
 *    refund the agent had proposed is withdrawn. Not when a refund was already sent: that's the team's.
 *  - Never touched: damaged / wrong product, returns and replacements, Return QC, amount disputes,
 *    a parcel coming back (RTO), a failed delivery attempt, or a customer disputing a delivery.
 *
 * Every close tells the customer where their parcel is (tracking link, expected or delivered date)
 * on WhatsApp or email, wherever the ticket came from, and that they can message us for anything
 * else; and leaves a comment by the AI agent saying why, so the team can reopen it.
 */

const db = require('../db/connection');

const EVERY_MS = 30 * 60_000;
const ref = (n) => `CS-${String(n).padStart(4, '0')}`;

// Reasons this ever closes, by what it takes.
const ON_DELIVERY = ['Other', 'Failed Shipment', 'Legal complaint', 'Cancel & Refund', 'Address update', 'Size Change', 'Store pickup', 'Hold order', 'Order Cancelled', 'Return QC'];
const ON_PICKUP = ['Other', 'Failed Shipment', 'Store pickup', 'Legal complaint', 'Cancel & Refund', 'Return QC'];
// About the delay itself: the parcel moving answers them, whatever else the words say.
const DELAY_TICKETS = ['Legal complaint', 'Cancel & Refund'];
// A ticket only about getting the parcel out of our warehouse.
const ABOUT_DISPATCH = /delay|dispatch|not (yet )?(been )?(shipped|dispatched|picked)|pick ?up|prioriti|priority|urgent|asap|fast|waiting|when will|ship|manifest|auto-?cancel|collect|in person/i;
// Things shipping doesn't answer.
const NOT_DISPATCH = /stuck|\blost\b|not reaching|not (been )?delivered|not received|\brto\b|return to origin|attempts?\b|refus|damag|defect|wrong product|amount|\bpaid\b|payment id|screenshot/i;
// The customer says they never got a parcel Delhivery calls delivered: a dispute, not a close.
const NOT_RECEIVED = /\blost\b|not received|never received|didn.?t receive|not (been )?delivered|not reach/i;

const PICKED = ['in_transit', 'dispatched', 'out_for_delivery', 'pending', 'open'];
const RETURNING = ['rto_transit', 'rto_returned', 'lost', 'return', 'return_transit', 'return_done', 'return_closed', 'return_pickup'];

/** The order's newest forward parcel. */
async function parcelOf(orderNumber) {
    return (await db.query(
        `SELECT awb, bucket, status, status_location, picked_up_at, expected_delivery, delivered_at FROM shipments
          WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward' AND bucket <> 'cancelled'
          ORDER BY COALESCE(manifested_at, created_at) DESC LIMIT 1`, [orderNumber])).rows[0] || null;
}

/** What to do with one ticket now: null, or { why, shipped, awb }. */
function verdict(t, p) {
    if (!p || p.bucket === 'waiting_pickup' || p.bucket === 'ndr' || RETURNING.includes(p.bucket)) return null;
    if (t.refund_status === 'done') return null;   // money already went back and it shipped: the team's call
    // A parcel delivered before the ticket was raised: the ticket is about something after delivery
    // (a return, an exchange, a dispute), which shipping doesn't answer.
    if (p.delivered_at && t.raised_on && new Date(p.delivered_at) < new Date(t.raised_on)) return null;
    if (t.reason === 'Return QC') return { why: `the replacement shipped (AWB ${p.awb}, ${p.status || p.bucket})`, shipped: true, awb: p.awb };
    const words = `${t.request || ''} ${t.ops_note || ''}`;
    const delivered = p.bucket === 'delivered' || !!p.delivered_at;
    if (delivered) {
        if (!ON_DELIVERY.includes(t.reason)) return null;
        const raised = t.raised_on ? new Date(t.raised_on) : null;
        if (raised && p.delivered_at && new Date(p.delivered_at) < raised && NOT_RECEIVED.test(words)) return null;
        const when = p.delivered_at ? ` on ${new Date(p.delivered_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}` : '';
        return { why: `the order was delivered${when} (AWB ${p.awb})`, shipped: false, awb: p.awb };
    }
    if (!PICKED.includes(p.bucket) && !p.picked_up_at) return null;
    if (!ON_PICKUP.includes(t.reason)) return null;
    if (DELAY_TICKETS.includes(t.reason)) return { why: `Delhivery picked the parcel up (AWB ${p.awb}, ${p.status || p.bucket}), so the delay is over and it can't be cancelled`, shipped: true, awb: p.awb };
    // "the first AWB was auto-cancelled" is part of the delay story, not a cancellation request.
    const asked = String(t.request || '').replace(/auto-?cancel\w*|cancelled by (the )?courier|prepaid|shipment not received from client/gi, ' ');
    if (!ABOUT_DISPATCH.test(words) || NOT_DISPATCH.test(asked)) return null;
    return { why: `Delhivery picked the parcel up (AWB ${p.awb}, ${p.status || p.bucket})`, shipped: true, awb: p.awb };
}

const day = (v) => new Date(v).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });

/** What the customer is told when their ticket closes: where the parcel is, and how to ask more. */
function messageFor(t, p) {
    const link = `https://www.delhivery.com/track-v2/package/${p.awb}`;
    const order = t.reason === 'Return QC' ? 'replacement' : t.order_number ? `order ${t.order_number}` : 'order';
    let where;
    if (p.bucket === 'delivered' || p.delivered_at) where = `Your ${order} was delivered${p.delivered_at ? ` on ${day(p.delivered_at)}` : ''}. Tracking: ${link}`;
    else if (p.bucket === 'out_for_delivery') where = `Your ${order} is out for delivery today with Delhivery. Track it here: ${link}`;
    else where = `Your ${order} has been picked up from our warehouse and is on its way with Delhivery${p.expected_delivery ? `, expected by ${day(p.expected_delivery)}` : ''}. Track it here: ${link}`;
    const cancel = t.reason === 'Cancel & Refund' && !(p.bucket === 'delivered' || p.delivered_at)
        ? ' As it has already shipped, it can no longer be cancelled.' : '';
    return `${where}.${cancel} We've closed your request ${ref(t.ref_no)}. If you need anything else, just message us here and we'll help.`.replace('..', '.');
}

let running = false;

/** One pass over the open tickets. Returns what it closed. */
async function sweep({ dry = false, by = null, only = null } = {}) {
    if (running) return { busy: true };
    running = true;
    const closed = [];
    try {
        const tickets = (await db.query(
            `SELECT * FROM support_tickets
              WHERE status NOT IN ('Closed','Cancelled') AND order_number IS NOT NULL
                AND reason = ANY($1) AND COALESCE(courier_status, '') <> 'open'
              ORDER BY id`, [[...new Set([...ON_DELIVERY, ...ON_PICKUP])]])).rows;
        if (only) tickets.splice(0, tickets.length, ...tickets.filter(t => only.includes(t.id)));
        // On the Jobs page only when it closes something, or someone started it by hand.
        let job = (!dry && by) ? await require('./jobs').start('ticket_resolver', 'Close delivered / shipped tickets', { actor: by, total: tickets.length }) : null;
        for (const t of tickets) {
            job?.now(`Checking ${ref(t.ref_no)} · ${t.order_number}`);
            const p = await parcelOf(t.order_number);
            const v = verdict(t, p);
            if (!v) { job?.step(null, 'open'); continue; }
            closed.push({ id: t.id, ref: ref(t.ref_no), order: t.order_number, reason: t.reason, why: v.why, message: messageFor(t, p) });
            if (dry) continue;
            if (!job) job = await require('./jobs').start('ticket_resolver', 'Close delivered / shipped tickets', { actor: 'Automatic', total: tickets.length });
            job.step(`${ref(t.ref_no)} closed: ${v.why}`, 'closed');
            await db.query(
                `UPDATE support_tickets SET status = 'Closed', progress = 'Completed',
                        action = CASE WHEN $2 AND COALESCE(action, '') = '' THEN 'Shipped' ELSE action END,
                        forward_awb = COALESCE(NULLIF(forward_awb, ''), $3),
                        resolved_on = (now() AT TIME ZONE 'Asia/Kolkata')::date,
                        ops_note = TRIM(BOTH ' ' FROM CONCAT(ops_note, ' ', $4::text)), updated_at = CURRENT_TIMESTAMP
                  WHERE id = $1 AND status NOT IN ('Closed','Cancelled')`,
                [t.id, v.shipped, v.awb, `[AI agent] Closed: ${v.why}.`]);
            const msg = messageFor(t, p);
            if (t.refund_status === 'proposed') {
                await db.query(`UPDATE support_tickets SET refund_status = 'withdrawn', refund_by = 'ai-agent', refund_at = CURRENT_TIMESTAMP WHERE id = $1`, [t.id]);
            }
            await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, 'ai-agent', '[]')`,
                [t.id, `Closed by the AI agent: ${v.why}.${t.refund_status === 'proposed' ? ` The proposed refund of ₹${t.refund_amount} was withdrawn.` : ''}\nTold the customer: "${msg}"\nReopen it if something is still left to do.`]);
            // The customer hears where the parcel is, on WhatsApp or email, wherever the ticket came from.
            await db.query(`UPDATE support_tickets SET customer_message = $2, customer_message_at = CURRENT_TIMESTAMP, customer_message_by = 'ai-agent' WHERE id = $1`, [t.id, msg]);
            const after = (await db.query('SELECT * FROM support_tickets WHERE id = $1', [t.id])).rows[0];
            await require('./nl-agent').ticketUpdated(after, after, { message: msg }).catch(err => console.error('ticket resolver message:', err.message));
        }
        if (closed.length && !dry) console.log(`🤖 AI agent closed ${closed.length} support ticket(s) the parcel answered`);
        await job?.finish(closed.length ? `${closed.length} ticket${closed.length > 1 ? 's' : ''} closed, ${tickets.length - closed.length} still open` : `Nothing to close among ${tickets.length} tickets`);
        return { closed };
    } finally {
        running = false;
    }
}

function start() {
    const run = async () => (await require('./ai-desk').autoOn()) && sweep();
    setTimeout(() => run().catch(e => console.error('ticket resolver:', e.message)), 3 * 60_000);
    setInterval(() => run().catch(e => console.error('ticket resolver:', e.message)), EVERY_MS);
}

module.exports = { sweep, verdict, start, messageFor };
