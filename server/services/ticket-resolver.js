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
 *  - Never touched: damaged / wrong product, returns and replacements, Return QC, amount disputes,
 *    a refund waiting for approval, cancellations (Cancel & Refund) and legal threats before delivery.
 *
 * Every close carries a comment by the AI agent saying why, so the team can reopen it.
 */

const db = require('../db/connection');

const EVERY_MS = 30 * 60_000;
const ref = (n) => `CS-${String(n).padStart(4, '0')}`;

// Reasons this ever closes, by what it takes.
const ON_DELIVERY = ['Other', 'Failed Shipment', 'Legal complaint', 'Address update', 'Size Change', 'Store pickup', 'Hold order', 'Order Cancelled'];
const ON_PICKUP = ['Other', 'Failed Shipment', 'Store pickup'];
// A ticket only about getting the parcel out of our warehouse.
const ABOUT_DISPATCH = /delay|dispatch|not (yet )?(been )?(shipped|dispatched|picked)|pick ?up|prioriti|priority|urgent|asap|fast|waiting|when will|ship|manifest|auto-?cancel|collect|in person/i;
// Things shipping doesn't answer.
const NOT_DISPATCH = /stuck|\blost\b|not reaching|not (been )?delivered|not received|\brto\b|return to origin|attempts?\b|refus|address|refund|\bcancel|damag|defect|wrong product|amount|\bpaid\b|payment id|screenshot/i;
// The customer says they never got a parcel Delhivery calls delivered: a dispute, not a close.
const NOT_RECEIVED = /\blost\b|not received|never received|didn.?t receive|not (been )?delivered|not reach/i;

const PICKED = ['in_transit', 'dispatched', 'out_for_delivery', 'pending', 'ndr', 'open'];
const RETURNING = ['rto_transit', 'rto_returned', 'lost', 'return', 'return_transit', 'return_done', 'return_closed', 'return_pickup'];

/** The order's newest forward parcel. */
async function parcelOf(orderNumber) {
    return (await db.query(
        `SELECT awb, bucket, status, picked_up_at, delivered_at FROM shipments
          WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward' AND bucket <> 'cancelled'
          ORDER BY COALESCE(manifested_at, created_at) DESC LIMIT 1`, [orderNumber])).rows[0] || null;
}

/** What to do with one ticket now: null, or { why, shipped, awb }. */
function verdict(t, p) {
    if (!p || p.bucket === 'waiting_pickup' || RETURNING.includes(p.bucket)) return null;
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
    // "the first AWB was auto-cancelled" is part of the delay story, not a cancellation request.
    const asked = String(t.request || '').replace(/auto-?cancel\w*|cancelled by (the )?courier|prepaid|shipment not received from client/gi, ' ');
    if (!ABOUT_DISPATCH.test(words) || NOT_DISPATCH.test(asked)) return null;
    return { why: `Delhivery picked the parcel up (AWB ${p.awb}, ${p.status || p.bucket})`, shipped: true, awb: p.awb };
}

let running = false;

/** One pass over the open tickets. Returns what it closed. */
async function sweep({ dry = false, by = null } = {}) {
    if (running) return { busy: true };
    running = true;
    const closed = [];
    try {
        const tickets = (await db.query(
            `SELECT * FROM support_tickets
              WHERE status NOT IN ('Closed','Cancelled') AND order_number IS NOT NULL
                AND COALESCE(refund_status, '') <> 'proposed'
                AND reason = ANY($1)
              ORDER BY id`, [[...new Set([...ON_DELIVERY, ...ON_PICKUP])]])).rows;
        // On the Jobs page only when it closes something, or someone started it by hand.
        let job = (!dry && by) ? await require('./jobs').start('ticket_resolver', 'Close delivered / shipped tickets', { actor: by, total: tickets.length }) : null;
        for (const t of tickets) {
            job?.now(`Checking ${ref(t.ref_no)} · ${t.order_number}`);
            const p = await parcelOf(t.order_number);
            const v = verdict(t, p);
            if (!v) { job?.step(null, 'open'); continue; }
            closed.push({ ref: ref(t.ref_no), order: t.order_number, reason: t.reason, why: v.why });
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
            await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, 'ai-agent', '[]')`,
                [t.id, `Closed by the AI agent: ${v.why}. Reopen it if something is still left to do.`]);
            if (v.shipped) {
                // They are waiting to hear it has shipped; a delivered parcel needs no message.
                const after = (await db.query('SELECT * FROM support_tickets WHERE id = $1', [t.id])).rows[0];
                await require('./nl-agent').ticketUpdated(t, after).catch(() => {});
            }
        }
        if (closed.length && !dry) console.log(`🤖 AI agent closed ${closed.length} support ticket(s) the parcel answered`);
        await job?.finish(closed.length ? `${closed.length} ticket${closed.length > 1 ? 's' : ''} closed, ${tickets.length - closed.length} still open` : `Nothing to close among ${tickets.length} tickets`);
        return { closed };
    } finally {
        running = false;
    }
}

function start() {
    setTimeout(() => sweep().catch(e => console.error('ticket resolver:', e.message)), 3 * 60_000);
    setInterval(() => sweep().catch(e => console.error('ticket resolver:', e.message)), EVERY_MS);
}

module.exports = { sweep, verdict, start };
