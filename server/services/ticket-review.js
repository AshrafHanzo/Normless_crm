/**
 * The AI agent reviews each open support ticket against everything the CRM knows: the ticket, the
 * team's note and comments, the order, every AWB on it (forward and return, with Delhivery's latest
 * scan), and the payments when money is the question. For each it decides:
 *
 *   - close:  what the ticket asked for is done or can no longer happen (delivered, picked up so it
 *             can't be cancelled or changed, a refund that matches the policy, a duplicate…). The
 *             customer gets a short message saying so, and the ticket closes with a comment.
 *   - update: nothing is finished, but the customer can be told where it stands (label made and
 *             pickup booked, parcel on its way with tracking, return on its way and the 48-hour QC,
 *             parcel coming back as RTO…). The ticket stays open.
 *   - keep:   nothing new to tell; or it needs the team's decision.
 *
 * A ticket is only looked at again when something about it changes (a scan, the team's note, a
 * comment), so customers never get the same update twice. Some things are always the team's:
 * a refund waiting for approval, damaged or wrong items before the return is done, a legal threat
 * whose parcel isn't delivered yet; for those the review can only send an update.
 */

const crypto = require('crypto');
const Anthropic = require('@anthropic-ai/sdk');
const db = require('../db/connection');
const usage = require('./ai-usage');
const { srParcel } = require('./sr-parcel');

const EVERY_MS = 60 * 60_000;
const ref = (n) => `CS-${String(n).padStart(4, '0')}`;
const track = (awb) => `https://www.delhivery.com/track-v2/package/${awb}`;
const day = (v) => (v ? new Date(v).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : null);

// Never closed by the review itself (it may still tell the customer where things stand).
const NEVER_CLOSE = ['Damaged product', 'Wrong product', 'Initiate Return', 'Initiate Replacement', 'Return QC'];

/* ── Tickets about waiting, once the parcel has left ──────────────────────────────────────── */

// Only ever about waiting: ship it faster, it's late, or cancel it before it comes. Once the courier has
// the parcel there is nothing left to do, so these close by rule, with a fixed message.
const WAIT_REASONS = ['Priority order', 'Cancel & Refund', 'Order Cancelled'];
// These may be about waiting too; the model says whether that is all they are about.
const MAYBE_WAIT = ['Other', 'Legal complaint'];
const MOVING = ['in_transit', 'dispatched', 'pending', 'out_for_delivery'];
// A refund under way is the team's to finish or withdraw.
const refundOpen = (t) => !!t.refund_status && !['rejected', 'withdrawn'].includes(t.refund_status);
// Before pickup an order can still be cancelled (for half back), so a booked parcel doesn't settle these.
// Asked for in words: "AWB cancelled" or "cancelled by seller" in a request is not the customer asking.
const ASKS_CANCEL = /\b(want(s|ed)?|ask(s|ed)?|confirm(s|ed)?|request(s|ed)?|decided|demand(s|ed)?)\b[^.]{0,30}\b(to cancel|cancellation|cancel (the |my |this |her |his |their )?order)|\bplease cancel\b/i;
const wantsCancel = (t) => /cancel/i.test(t.reason || '') || ASKS_CANCEL.test(t.request || '');
// A ticket raised to get an order out first. A booked parcel settles it (it is picked up within a day),
// even where the customer said they would cancel otherwise: cancelling has its own ticket.
const isPriority = (t) => t.reason === 'Priority order' || /^\s*priority order\b/i.test(t.request || '');

/**
 * The order's parcel, once it is booked with a courier (AWB made), on its way, or delivered since the
 * ticket was raised; else null. Parcels coming back or lost don't count, and neither does one delivered
 * before the ticket: that ticket is about something after delivery.
 */
async function parcelGone(t) {
    if (!t.order_number) return null;
    const own = (await db.query(
        `SELECT awb, bucket, delivered_at, picked_up_at FROM shipments
          WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward' AND bucket <> 'cancelled'
          ORDER BY COALESCE(manifested_at, created_at) DESC LIMIT 1`, [t.order_number])).rows[0];
    const s = own ? { ...own, url: track(own.awb) } : await srParcel(t.order_number).then(p => p && { ...p, url: p.tracking_url });
    if (!s) return null;
    if (s.bucket === 'delivered') {
        return s.delivered_at && new Date(s.delivered_at) > new Date(t.created_at) ? { awb: s.awb, bucket: 'delivered', at: s.delivered_at, url: s.url } : null;
    }
    if (MOVING.includes(s.bucket) || (s.bucket === 'waiting_pickup' && !!s.picked_up_at)) return { awb: s.awb, bucket: s.bucket, url: s.url };
    return s.bucket === 'waiting_pickup' && (isPriority(t) || !wantsCancel(t)) ? { awb: s.awb, bucket: 'booked', url: s.url } : null;
}

/** What the customer is told when a ticket about waiting closes because the parcel is booked or gone. */
function shippedMessage(t, p) {
    const cancel = wantsCancel(t) && !isPriority(t);
    if (p.bucket === 'booked') {
        return `Your order ${t.order_number} is booked with the courier and will be picked up soon. Tracking ID ${p.awb}: ${p.url} It will show movement once the courier collects it. Sorry for the wait.`;
    }
    if (p.bucket === 'delivered') {
        return `Your order ${t.order_number} was delivered on ${day(p.at)}.${cancel ? ' Since it has already reached you, it can no longer be cancelled.' : ''} Sorry for the wait.`;
    }
    const where = p.bucket === 'out_for_delivery' ? 'is out for delivery' : 'has been picked up by the courier and is on its way';
    return `Your order ${t.order_number} ${where}. Track it here: ${p.url}${cancel ? ' Since it has shipped, it can no longer be cancelled.' : ''} Sorry for the wait.`;
}

/**
 * A ticket closed when the parcel was only booked opens again if that AWB is cancelled before pickup
 * and nothing has replaced it: the customer is still waiting.
 */
async function reopenCancelled() {
    const rows = (await db.query(
        `UPDATE support_tickets t SET status = 'Open', progress = 'Pending', action = NULL, resolved_on = NULL,
                ops_note = TRIM(BOTH ' ' FROM CONCAT(REPLACE(t.ops_note, 'Closed: booked', 'Booked, then cancelled'), ' [AI agent] Reopened: that AWB was cancelled.')),
                updated_at = CURRENT_TIMESTAMP
           FROM shipments s
          WHERE t.status = 'Closed' AND t.ops_note LIKE '%Closed: booked (AWB ' || s.awb || ')%' AND s.bucket = 'cancelled'
            AND NOT EXISTS (SELECT 1 FROM shipments n WHERE n.order_number = t.order_number AND COALESCE(n.direction, 'forward') = 'forward' AND n.bucket <> 'cancelled')
          RETURNING t.id, t.ref_no, t.order_number`)).rows;
    for (const t of rows) {
        await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, 'ai-agent', '[]')`,
            [t.id, `Reopened by the AI agent: the AWB was cancelled before pickup, so ${t.order_number} has not shipped.`]);
    }
    return rows.length;
}

/**
 * Close a ticket and tell the customer, unless `quiet` (they have been told on another ticket of the
 * same order) or their last update already had this tracking link.
 */
async function closeShipped(t, p, { quiet = false } = {}) {
    const msg = quiet || String(t.customer_message || '').includes(p.awb) ? null : shippedMessage(t, p);
    const done = await db.query(
        `UPDATE support_tickets SET status = 'Closed', progress = 'Completed', action = ${p.bucket === 'booked' ? 'action' : "COALESCE(action, 'Shipped')"},
                resolved_on = (now() AT TIME ZONE 'Asia/Kolkata')::date,
                ops_note = TRIM(BOTH ' ' FROM CONCAT(ops_note, ' ', $2::text)), updated_at = CURRENT_TIMESTAMP
          WHERE id = $1 AND status NOT IN ('Closed','Cancelled') RETURNING *`,
        [t.id, `[AI agent] Closed: ${p.bucket === 'booked' ? 'booked' : 'shipped'} (AWB ${p.awb}).`]);
    if (!done.rows[0]) return null;
    await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, 'ai-agent', '[]')`,
        [t.id, `Closed by the AI agent: the parcel is ${p.bucket === 'booked' ? 'booked with the courier' : 'on its way'} (AWB ${p.awb}).${msg ? `\nTold the customer: "${msg}"` : ''}`]);
    if (msg) {
        await db.query(`UPDATE support_tickets SET customer_message = $2, customer_message_at = CURRENT_TIMESTAMP, customer_message_by = 'ai-agent' WHERE id = $1`, [t.id, msg]);
        const row = { ...done.rows[0], customer_message: msg };
        await require('./nl-agent').ticketUpdated(row, row, { message: msg }).catch(err => console.error('ticket review message:', err.message));
    }
    return msg;
}

let client = null;
const anthropic = () => (client ||= new (Anthropic.default || Anthropic)({ timeout: 90_000, maxRetries: 2 }));

let schemaReady = null;
const ensureSchema = () => (schemaReady ||= db.exec(`
    ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS ai_review_hash TEXT;
    ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS ai_reviewed_at TIMESTAMP;
    ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS ai_review TEXT;
`));

const RULES = `You review one Normless customer support ticket and decide what happens to it now. Normless is an
Indian clothing brand; orders ship with Delhivery from our Chennai warehouse.

How to read the shipments (bucket):
- waiting_pickup: the label is made and the parcel is packed, waiting for Delhivery to pick it up (usually
  the same or next working day). Not shipped yet.
- in_transit / dispatched / pending / out_for_delivery: picked up, on its way. Share the tracking link.
- delivered: delivered (date given).
- cancelled: that AWB was cancelled (often auto-cancelled by Delhivery when not picked up; a newer AWB
  replaces it). The order is not cancelled.
- rto_transit / rto_returned: the parcel is coming back to us / came back (not delivered). Reship happens
  only after it is back, through the team.
- lost: Delhivery lost it; the team resolves it by reshipping or refunding.
- return_pickup / return_transit / return_done (direction return): the customer's return: pickup booked /
  on its way to us / reached us. After it reaches us, the team does a 48-hour quality check, then sends the
  new piece (exchange) or the refund.

Dates: the "Dispatch dates" announcement in the lessons is the latest word and overrides any older date
in the comments or previous updates.
If the customer was earlier told a date that is now out of date, include the correct one in your message.

Policy: cancellation refunds 80% before the AWB, 50% after the AWB and before pickup; no cancellation
once picked up. The partial COD advance is never refunded. Returns refund 50% of the item. Refunds reach
the bank in 5 to 7 business days. No full refunds for delays. No calls. Never invent a date or amount
that isn't in the facts.

You can also make two changes yourself, before Delhivery picks the parcel up, with "do":
- {"tool":"change_size","product":"<product on the order>","from_size":"S","to_size":"L"} when a ticket asks for another size (or the size first ordered back)
- {"tool":"change_address","address":"house, street, area","city":"...","state":"...","pincode":"6 digits","name":"only if it changes","phone":"only if it changes"} when a ticket asks for another address
They work on any ticket with an order. Nothing is changed unless it is in "do": never write that a size or
address was changed, in the message or the note, when "do" is empty and the shipment details don't show it.
Take the values from the ticket's request and comments only; from_size is the size that ships now. If the shipment details already show the
change ("Changed in the shipment details" below), don't do it again: "close" the ticket, because the stock
allocation, the label and the packers all go by the shipment details, so nothing is left for the team. In
that case send a short confirmation only if the customer hasn't been told yet (else customer_message null). After a change is done, "close" with
a message confirming it (for a size: their Shopify order page still shows the old size, the parcel goes in
the new one). If the parcel is already picked up, don't change anything: close and tell them it can't be
changed now (an address: it goes to the original address and comes back to us if nobody takes it; a size:
they can ask for a size exchange after delivery). If the values are unclear, "keep" and say what's missing.

Decide:
- "close" when what the ticket asks for is done, or can't happen any more and the customer just needs to
  be told (e.g. the parcel was delivered; it was picked up so it can't be cancelled or changed; a refund
  amount that matches policy, explained; the size/address change is already in place and the parcel has
  shipped; a duplicate of another ticket that is handled). Not when the team still has to do something.
- "update" when nothing is finished but there is real news for the customer that they haven't been told
  in the comments or last update (label made and pickup booked; on its way with the link; return on its
  way or reached us; parcel coming back as RTO and the team reships after it arrives).
- "keep" when there is nothing new, or it needs the team (a decision, a refund, a dispute: Delhivery says
  delivered but the customer says not received, a lost parcel, a damaged item, a legal threat before delivery).

Also say whether the ticket is only about waiting ("only_waiting"): true when all it asks is to ship or
deliver faster, that the order is late or not dispatched, or to cancel before it arrives (a legal threat made
only over that delay counts). false when there is anything else: a payment or refund dispute, cash asked at
the door, a wrong, damaged or missing item, a size or address problem, not received, a delivery problem.

Reply with ONLY a JSON object:
{"decision":"close"|"update"|"keep",
 "only_waiting": true|false,
 "do": [ ...changes as above, or empty ],
 "customer_message": "for close/update: 1 to 3 short friendly sentences to the customer, with facts only (tracking link if shipped), no ticket number needed; else null",
 "team_note": "one line for the team: what you saw and did, or what the team must do",
 "action": "for close only: Shipped | Refunded | null (Shipped when it closes because the parcel shipped/delivered)"}`;

/** Everything about one ticket, as text for the model, and a fingerprint of what can change. */
async function factsOf(t) {
    const awbs = [t.forward_awb, t.return_awb].map(a => String(a || '').trim()).filter(Boolean);
    const ships = (await db.query(
        `SELECT awb, COALESCE(direction, 'forward') AS direction, bucket, status, status_location, status_at, instructions,
                picked_up_at, expected_delivery, delivered_at, rto_started_at, ndr_reason, ndr_attempts, consignee_city, consignee_pincode, products_desc
           FROM shipments WHERE order_number = $1 OR awb = ANY($2)
          ORDER BY COALESCE(manifested_at, created_at)`, [t.order_number || '', awbs])).rows;
    const sr = await srParcel(t.order_number);
    if (sr) ships.push(sr);
    const order = t.order_number ? (await db.query(
        `SELECT order_number, created_at, total_price, financial_status, fulfillment_status, cancelled_at, line_items_json
           FROM orders WHERE order_number = $1`, [t.order_number])).rows[0] : null;
    const override = t.order_number ? (await db.query('SELECT * FROM shipping_overrides WHERE order_number = $1', [t.order_number])).rows[0] || null : null;
    const comments = (await db.query(
        `SELECT created_by, body, created_at FROM comments WHERE entity = 'support_ticket' AND entity_id = $1 ORDER BY created_at DESC LIMIT 6`, [t.id])).rows;
    const others = t.order_number ? (await db.query(
        `SELECT ref_no, reason, status, action FROM support_tickets WHERE order_number = $1 AND id <> $2 ORDER BY id`, [t.order_number, t.id])).rows : [];
    let money = null;
    if (t.reason === 'Amount dispute' && order) {
        money = await require('./ticket-actions').moneyOf((await db.query('SELECT shopify_id FROM orders WHERE order_number = $1', [t.order_number])).rows[0]).catch(() => null);
    }
    let items = [];
    try { items = JSON.parse(order?.line_items_json || '[]').map(li => `${li.title}${li.variant || li.variant_title ? ` / ${li.variant || li.variant_title}` : ''} x${li.quantity}`); } catch { items = []; }

    const text = [
        `Today: ${day(new Date())}`,
        `Ticket ${ref(t.ref_no)}: reason "${t.reason}", status ${t.status} / ${t.progress || 'Pending'}${t.priority === 'Top' ? ', top priority' : ''}, raised ${day(t.raised_on)}.`,
        `What it asks: ${t.request || '-'}`,
        t.action ? `Team action recorded: ${t.action}` : null,
        t.ops_note ? `Team note: ${t.ops_note}` : null,
        t.refund_status ? `Refund on the ticket: ${t.refund_status} ₹${t.refund_amount} (${t.refund_basis || ''})` : null,
        t.customer_message ? `Last update sent to the customer (${day(t.customer_message_at)}): ${t.customer_message}` : null,
        t.ai_review ? `Your previous review: ${t.ai_review}` : null,
        comments.length ? `Comments (newest first):\n${comments.map(c => `- ${day(c.created_at)} ${String(c.created_by || '').split('@')[0]}: ${String(c.body).replace(/\s+/g, ' ').slice(0, 300)}`).join('\n')}` : null,
        order ? `Order ${order.order_number}: placed ${day(order.created_at)}, ₹${order.total_price}, payment ${order.financial_status}, ${order.fulfillment_status || 'unfulfilled'}${order.cancelled_at ? ', CANCELLED' : ''}. Items: ${items.join('; ') || '-'}` : 'No order on the ticket.',
        money ? `Payments (Shopify): paid online ₹${money.paid_online}, due on delivery ₹${money.due_on_delivery}, refunded ₹${money.refunded}${money.refunds.length ? ` (${money.refunds.map(r => `₹${r.amount} on ${r.date}`).join(', ')})` : ''}${money.partial_cod ? ', partial COD' : ''}.` : null,
        ships.length ? `Shipments (oldest first):\n${ships.map(s => `- ${s.direction} AWB ${s.awb}: ${s.bucket} (${s.status || '-'}${s.status_location ? ` at ${s.status_location}` : ''}${s.status_at ? `, ${day(s.status_at)}` : ''})${s.instructions ? ` "${s.instructions}"` : ''}${s.picked_up_at ? `, picked up ${day(s.picked_up_at)}` : ''}${s.expected_delivery && !s.delivered_at ? `, expected ${day(s.expected_delivery)}` : ''}${s.delivered_at ? `, delivered ${day(s.delivered_at)}` : ''}${s.ndr_reason ? `, delivery failed: ${s.ndr_reason} (${s.ndr_attempts || 1} tries)` : ''}${s.carrier === 'shiprocket' ? ` Sent through ${s.label}.` : ''} Tracking ${s.tracking_url || track(s.awb)}`).join('\n')}` : 'No shipments yet.',
        override ? `Changed in the shipment details (what ships): ${[override.products_desc && `products: ${override.products_desc}`, override.address && `address: ${[override.name, override.address, override.city, override.state, override.pincode, override.phone].filter(Boolean).join(', ')}`].filter(Boolean).join('; ')}` : null,
        others.length ? `Other tickets on this order: ${others.map(o => `${ref(o.ref_no)} ${o.reason} ${o.status}${o.action ? ` (${o.action})` : ''}`).join('; ')}` : null,
    ].filter(Boolean).join('\n');
    const hash = crypto.createHash('sha1').update(JSON.stringify([
        t.status, t.progress, t.action, t.ops_note, t.refund_status, t.customer_message, comments.filter(c => c.created_by !== 'ai-agent').length,
        ships.map(s => [s.awb, s.bucket, s.status, s.ndr_attempts]), money && [money.refunded, money.paid_online],
    ])).digest('hex').slice(0, 16);
    return { text, hash, ships };
}

async function decide(model, facts, lineId) {
    const book = lineId ? await require('./nl-agent').playbook(lineId).catch(() => null) : null;
    const response = await anthropic().messages.create({
        model, max_tokens: 1500,
        system: [{ type: 'text', text: RULES, cache_control: { type: 'ephemeral' } },
            ...(book ? [{ type: 'text', text: `The team's current lessons and announcements (follow them):\n${book.text}`, cache_control: { type: 'ephemeral' } }] : [])],
        messages: [{ role: 'user', content: facts }],
    });
    await usage.record('ticket_review', response);
    const out = response.content.filter(b => b.type === 'text').map(b => b.text).join('');
    const json = out.match(/\{[\s\S]*\}/)?.[0];
    let v = null;
    // Raw line breaks or stray quotes inside a string are the usual slip; mend them before giving up.
    for (const text of [json, json && json.replace(/\r?\n/g, ' '), json && json.replace(/[\u201c\u201d]/g, "'")]) {
        if (!text) continue;
        try { v = JSON.parse(text); break; } catch { /* next */ }
    }
    if (!v && json) {
        const pick = (k) => json.match(new RegExp(`"${k}"\\s*:\\s*"([\\s\\S]*?)"\\s*(,\\s*"[a-z_]+"\\s*:|\\})`))?.[1] ?? null;
        v = { decision: pick('decision'), customer_message: pick('customer_message'), team_note: pick('team_note'), action: pick('action') };
        // A change it asked for must not get lost: run it, or leave the ticket for the team.
        const asked = json.match(/"do"\s*:\s*(\[[\s\S]*?\])/)?.[1];
        if (asked && asked.replace(/\s/g, '') !== '[]') {
            try { v.do = JSON.parse(asked); } catch {
                Object.assign(v, { decision: 'keep', customer_message: null, team_note: `Couldn't read the change it wanted to make; please do it by hand. ${v.team_note || ''}`.trim() });
            }
        }
    }
    if (!v || !['close', 'update', 'keep'].includes(v.decision)) throw new Error(`Unreadable review: ${out.slice(0, 200)}`);
    return v;
}

/** Carry out one decision on a ticket: its changes, the ticket, the comment and the customer's message. */
async function applyDecision({ t, v, hash, decision, msg, todoChanges, job = null }) {
            // The changes it decided to make, in the shipment details, on the ticket's own order.
            if (todoChanges.length) {
                const actions = require('./ticket-actions');
                const owner = { trusted: true, convId: t.wa_conversation_id, phone: t.customer_phone, threadId: t.email_thread_id, email: t.customer_email };
                for (const d of todoChanges) {
                    job?.now?.(`${ref(t.ref_no)}: ${d.tool === 'change_size' ? `size ${d.from_size || ''} → ${d.to_size}` : 'new address'} in the shipment details`);
                    const r = d.tool === 'change_size'
                        ? await actions.changeSize({ ...d, order_number: t.order_number }, owner).catch(e => ({ error: e.message }))
                        : await actions.changeAddress({ ...d, order_number: t.order_number }, owner).catch(e => ({ error: e.message }));
                    if (r.error || r.not_in_stock || (!r.size_changed && !r.address_changed)) {
                        // It couldn't: the team takes it, and the customer hears nothing new yet.
                        decision = 'keep'; msg = '';
                        v.team_note = `${v.team_note || ''} Tried ${d.tool.replace('_', ' ')} but: ${r.error || r.note || (r.not_in_stock ? `not in stock (in stock: ${(r.sizes_in_stock || []).join(', ')})` : 'no change made')}`.trim();
                        break;
                    }
                    job?.log(`${ref(t.ref_no)}: ${r.size_changed || 'address changed'} in the shipment details`, 'closed');
                }
            }
            const WORD = { close: 'closed', update: 'updated', keep: 'kept' };
            job?.step(`${ref(t.ref_no)} ${WORD[decision]}: ${String(v.team_note || '').slice(0, 220)}`, WORD[decision]);

            await db.query(`UPDATE support_tickets SET ai_review_hash = $2, ai_reviewed_at = CURRENT_TIMESTAMP, ai_review = $3 WHERE id = $1`,
                [t.id, hash, `${decision}: ${String(v.team_note || '').slice(0, 400)}`]);
            if (decision === 'keep') return decision;
            if (decision === 'close') {
                const action = ['Shipped', 'Refunded'].includes(v.action) && !t.action ? v.action : null;
                await db.query(
                    `UPDATE support_tickets SET status = 'Closed', progress = 'Completed', action = COALESCE($2, action),
                            resolved_on = (now() AT TIME ZONE 'Asia/Kolkata')::date,
                            ops_note = TRIM(BOTH ' ' FROM CONCAT(ops_note, ' ', $3::text)), updated_at = CURRENT_TIMESTAMP
                      WHERE id = $1 AND status NOT IN ('Closed','Cancelled')`,
                    [t.id, action, `[AI agent] Closed: ${String(v.team_note || '').slice(0, 300)}`]);
            }
            await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, 'ai-agent', '[]')`,
                [t.id, `${decision === 'close' ? 'Closed by the AI agent' : 'AI agent update'}: ${v.team_note || ''}${msg ? `\nTold the customer: "${msg}"` : ''}`]);
            if (msg) {
                const row = (await db.query('SELECT * FROM support_tickets WHERE id = $1', [t.id])).rows[0];
                await db.query(`UPDATE support_tickets SET customer_message = $2, customer_message_at = CURRENT_TIMESTAMP, customer_message_by = 'ai-agent' WHERE id = $1`, [t.id, msg]);
                await require('./nl-agent').ticketUpdated(row, row, { message: msg }).catch(err => console.error('ticket review message:', err.message));
            }
    return decision;
}

let running = false;

/** One pass. `dry` decides but changes nothing; `only` limits it to these ticket numbers. */
/**
 * `plan` is a preview for approval: it picks the same tickets a real run would, changes nothing, and
 * gives back what applyPlan() needs to carry out exactly what was shown.
 */
async function review({ dry = false, plan = false, only = null, skip = [], limit = 80, by = null, onProgress = null } = {}) {
    if (running) return { busy: true };
    running = true;
    if (plan) dry = true;
    const results = [];
    try {
        await ensureSchema();
        if (!dry && !only) { const n = await reopenCancelled(); if (n) console.log(`🤖 Ticket review: reopened ${n} whose AWB was cancelled`); }
        const lines = require('./wa-line');
        const line = lines.get('normless');
        const settings = line?.id ? await require('./nl-settings').readSettings(line.id) : null;
        const model = require('./nl-agent').MODELS.includes(settings?.agent?.model) ? settings.agent.model : 'claude-sonnet-5-5';
        if (!process.env.ANTHROPIC_API_KEY) return { error: 'No Anthropic key' };
        const tickets = (await db.query(
            `SELECT * FROM support_tickets WHERE status NOT IN ('Closed','Cancelled') AND COALESCE(courier_status, '') <> 'open'
               ${only ? 'AND ref_no = ANY($1)' : ''} ORDER BY priority = 'Top' DESC, id`, only ? [only] : [])).rows;
        // Waiting tickets whose parcel has left close by rule. The rest: only those whose shipments,
        // notes or comments changed since the last look, up to the limit.
        const shipped = [];
        let todo = [];
        for (const t of tickets) {
            if (skip.includes(t.id)) continue;
            const gone = refundOpen(t) ? null : await parcelGone(t);
            if (gone && (WAIT_REASONS.includes(t.reason) || isPriority(t))) { shipped.push({ t, p: gone }); continue; }
            const f = await factsOf(t);
            const maybe = gone && MAYBE_WAIT.includes(t.reason) ? gone : null;
            // One more look at these, even if nothing else changed since the last review.
            if (maybe) f.hash = `${f.hash}:w`;
            if ((dry && !plan) || only || t.ai_review_hash !== f.hash) todo.push({ t, f, maybe });
            else if (plan && t.ai_review) results.push({ id: t.id, ref: ref(t.ref_no), reason: t.reason, order: t.order_number, unchanged: true, decision: 'keep', note: String(t.ai_review).replace(/^\w+: /, '') });
        }
        todo = todo.slice(0, Number(limit) || 80);
        const total = shipped.length + todo.length;
        // A job on the Jobs page, live: a quiet automatic pass with nothing to read shows nothing.
        const job = (!dry && (total || by)) ? await require('./jobs').start('ticket_review', 'AI ticket review', { actor: by || 'Automatic', total }) : null;
        if (job && !total) job.log(`All ${tickets.length} open tickets are unchanged since the last review`);
        const told = new Set();   // orders whose customer has heard it shipped, this pass
        let done = 0;
        const progress = () => onProgress?.(++done, total);
        for (const { t, p } of shipped) {
            progress();
            job?.now(`${ref(t.ref_no)} · ${t.order_number} is booked or shipped`);
            const quiet = told.has(t.order_number);
            told.add(t.order_number);
            const message = dry ? (quiet ? null : shippedMessage(t, p)) : await closeShipped(t, p, { quiet });
            results.push({ id: t.id, ref: ref(t.ref_no), reason: t.reason, order: t.order_number, decision: 'close', message, note: `${p.bucket === 'booked' ? 'Booked' : 'Shipped'} (AWB ${p.awb})`,
                apply: plan ? { kind: 'shipped', p, quiet } : undefined });
            job?.step(`${ref(t.ref_no)} closed: ${t.order_number} ${p.bucket === 'booked' ? 'is booked' : 'has shipped'}`, 'closed');
        }
        for (const { t, f, maybe } of todo) {
            progress();
            job?.now(`Reading ${ref(t.ref_no)} · ${t.reason}${t.order_number ? ` · ${t.order_number}` : ''}`);
            let v;
            try { v = await decide(model, f.text, line?.id); } catch (err) {
                results.push({ ref: ref(t.ref_no), error: err.message });
                job?.step(`${ref(t.ref_no)}: couldn't review (${String(err.message).slice(0, 120)})`, 'errors');
                if (require('./ai-outage').isOutage(err)) { job?.log('The AI service is unavailable; the rest waits for the next run', 'failed'); break; }
                continue;
            }
            // A ticket that was only about waiting closes now the parcel has left, whatever else the model said.
            if (maybe && v.only_waiting === true && !(Array.isArray(v.do) && v.do.length)) {
                const quiet = told.has(t.order_number);
                told.add(t.order_number);
                const message = dry ? (quiet ? null : shippedMessage(t, maybe)) : await closeShipped(t, maybe, { quiet });
                results.push({ id: t.id, ref: ref(t.ref_no), reason: t.reason, order: t.order_number, decision: 'close', message, note: `Shipped (AWB ${maybe.awb})`,
                    apply: plan ? { kind: 'shipped', p: maybe, quiet } : undefined });
                job?.step(`${ref(t.ref_no)} closed: ${t.order_number} has shipped`, 'closed');
                continue;
            }
            // The team's own decisions stay theirs.
            let decision = v.decision;
            const delivered = f.ships.some(s => s.direction === 'forward' && s.bucket === 'delivered');
            if (decision === 'close' && (NEVER_CLOSE.includes(t.reason) || t.refund_status === 'proposed'
                || (t.reason === 'Legal complaint' && !delivered))) decision = v.customer_message ? 'update' : 'keep';
            let msg = String(v.customer_message || '').trim();
            const todoChanges = (Array.isArray(v.do) ? v.do : []).filter(d => ['change_size', 'change_address'].includes(d?.tool));
            results.push({ id: t.id, ref: ref(t.ref_no), reason: t.reason, order: t.order_number, decision, message: msg || null, note: v.team_note || null, do: todoChanges.length ? todoChanges : undefined,
                apply: plan ? { kind: 'decision', v, hash: f.hash, todoChanges } : undefined });
            if (dry) continue;
            await applyDecision({ t, v, hash: f.hash, decision, msg, todoChanges, job });
        }
        const n = (d) => results.filter(r => r.decision === d).length;
        const summary = `${n('close')} closed, ${n('update')} customers updated, ${n('keep')} kept for the team`;
        if (!dry && results.length) console.log(`🤖 Ticket review: ${summary}`);
        await job?.finish(total ? summary : 'Nothing changed since the last review');
        return { results };
    } finally {
        running = false;
    }
}

function start() {
    // Soon after start-up: a deploy or a memory restart must not keep pushing the first pass back.
    // Off when the team wants to approve every pass from Support → AI agent.
    // A cancelled AWB reopens its ticket either way: nothing is sent.
    const run = async () => ((await require('./ai-desk').autoOn()) ? review() : ensureSchema().then(reopenCancelled));
    setTimeout(() => run().catch(e => console.error('ticket review:', e.message)), 3 * 60_000);
    setInterval(() => run().catch(e => console.error('ticket review:', e.message)), EVERY_MS);
}

/**
 * Carry out the approved lines of a preview. A ticket that was closed, or changed since the preview
 * (a new comment, the parcel moved), is left for the next look.
 */
async function applyPlan(items, { job = null } = {}) {
    if (running) return { busy: true };
    running = true;
    const out = { closed: 0, updated: 0, kept: 0, skipped: [] };
    try {
        await ensureSchema();
        for (const it of items) {
            const a = it.apply;
            const left = (why) => { out.skipped.push({ ref: it.ref, why }); job?.step(`${it.ref} left alone: ${why}`, 'kept'); };
            const t = (await db.query(`SELECT * FROM support_tickets WHERE id = $1 AND status NOT IN ('Closed','Cancelled')`, [it.id])).rows[0];
            if (!t) { left('already closed'); continue; }
            try {
                if (a.kind === 'shipped') {
                    const p = refundOpen(t) ? null : await parcelGone(t);
                    if (!p || p.awb !== a.p.awb) { left('the parcel changed since the preview'); continue; }
                    // One message per order: quiet only if another line of this order carries it.
                    const quiet = a.quiet && items.some(x => x !== it && x.order === it.order && x.apply?.kind === 'shipped' && !x.apply.quiet);
                    await closeShipped(t, p, { quiet });
                    out.closed++; job?.step(`${it.ref} closed: ${it.note}`, 'closed');
                } else {
                    const f = await factsOf(t);
                    if (f.hash !== String(a.hash).replace(/:w$/, '')) { left('it changed since the preview'); continue; }
                    const decision = await applyDecision({ t, v: { ...a.v }, hash: a.hash, decision: it.decision, msg: it.message || '', todoChanges: a.todoChanges || [], job });
                    const word = { close: 'closed', update: 'updated', keep: 'kept' }[decision];
                    out[word]++; job?.step(`${it.ref} ${word}`, word);
                }
            } catch (err) { left(err.message); }
        }
        return out;
    } finally {
        running = false;
    }
}

module.exports = { review, applyPlan, reviewing: () => running, start, factsOf, parcelGone, shippedMessage, reopenCancelled };
