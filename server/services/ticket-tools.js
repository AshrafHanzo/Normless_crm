/**
 * What the AI agents (WhatsApp and email) can do with a customer's support tickets, beyond raising
 * one: read everything the team recorded on them (status, action, the ops note, comments), leave a
 * comment for the team, and cancel one the customer no longer wants. Plus adding a creator who
 * asks to collaborate to Marketing's influencer list.
 *
 * A ticket is the customer's when it came from this chat or email thread, or carries their phone
 * number or email address. Nothing here touches another customer's ticket.
 */

const db = require('../db/connection');
const actions = require('./ticket-actions');

const ref = (n) => `CS-${String(n).padStart(4, '0')}`;
const refNo = (v) => Number(String(v || '').match(/(\d{1,6})\s*$/)?.[1]) || null;
const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
const OPEN = `t.status NOT IN ('Closed','Cancelled')`;

/** SQL + values matching the tickets that belong to this customer. */
function ownerWhere({ convId = null, phone = null, threadId = null, email = null, orders = [] }, vals) {
    const or = [];
    if (convId) { vals.push(convId); or.push(`t.wa_conversation_id = $${vals.length}`); }
    if (last10(phone).length === 10) { vals.push(last10(phone)); or.push(`RIGHT(regexp_replace(COALESCE(t.customer_phone,''), '\\D', '', 'g'), 10) = $${vals.length}`); }
    if (threadId) { vals.push(threadId); or.push(`t.email_thread_id = $${vals.length}`); }
    if (email) { vals.push(String(email).toLowerCase()); or.push(`LOWER(t.customer_email) = $${vals.length}`); }
    if (orders.length) { vals.push(orders); or.push(`t.order_number = ANY($${vals.length})`); }
    return or.length ? `(${or.join(' OR ')})` : 'FALSE';
}

/** The customer's recent tickets with everything the team recorded, for the agent's context. */
async function ticketsFor(owner) {
    const vals = [];
    const where = ownerWhere(owner, vals);
    const rows = (await db.query(
        `SELECT t.id, t.ref_no, t.order_number, t.reason, t.request, t.status, t.progress, t.action, t.ops_note, t.priority,
                t.payment_status, t.forward_awb, t.return_awb, TO_CHAR(t.raised_on,'YYYY-MM-DD') AS raised, TO_CHAR(t.resolved_on,'YYYY-MM-DD') AS resolved,
                t.courier_status, t.courier_issue, t.courier_awb, t.courier_ref, TO_CHAR(t.courier_raised_at,'YYYY-MM-DD') AS courier_raised, t.courier_reply
           FROM support_tickets t WHERE ${where} ORDER BY t.id DESC LIMIT 6`, vals)).rows;
    if (!rows.length) return [];
    const comments = (await db.query(
        `SELECT entity_id, created_by, body, created_at FROM comments
          WHERE entity = 'support_ticket' AND entity_id = ANY($1) ORDER BY created_at DESC`, [rows.map(r => r.id)])).rows;
    return rows.map(t => ({
        ref: ref(t.ref_no), order: t.order_number, reason: t.reason, raised: t.raised,
        status: t.status, progress: t.progress, resolved: t.resolved || undefined,
        request: t.request ? String(t.request).slice(0, 300) : undefined,
        done_by_team: t.action || undefined,
        team_note: t.ops_note ? String(t.ops_note).slice(0, 400) : undefined,
        top_priority: t.priority === 'Top' || undefined,
        replacement_paid: t.payment_status || undefined,
        forward_awb: t.forward_awb || undefined, return_awb: t.return_awb || undefined,
        // Raised with Delhivery's support: tell the customer it is with Delhivery and we update them as soon as they answer.
        with_delhivery: t.courier_status ? {
            status: t.courier_status === 'open' ? 'waiting for Delhivery' : 'Delhivery answered', issue: t.courier_issue || undefined,
            awb: t.courier_awb || undefined, delhivery_ref: t.courier_ref || undefined, raised: t.courier_raised || undefined,
            their_reply: t.courier_reply ? String(t.courier_reply).slice(0, 400) : undefined,
        } : undefined,
        comments: comments.filter(c => c.entity_id === t.id).slice(0, 4).map(c => `${String(c.created_by || 'team').split('@')[0]}: ${String(c.body).replace(/\s+/g, ' ').slice(0, 300)}`),
    }));
}

/** One of the customer's tickets by its CS number, or why not. */
async function findOwn(ticket, owner) {
    const n = refNo(ticket);
    if (!n) return { error: 'Give the ticket number, e.g. CS-0104' };
    const vals = [n];
    const where = ownerWhere(owner, vals);
    const t = (await db.query(`SELECT t.* FROM support_tickets t WHERE t.ref_no = $1 AND ${where}`, vals)).rows[0];
    return t ? { ticket: t } : { error: `${ref(n)} isn't one of this customer's tickets` };
}

/** A comment from the agent on the ticket, and a nudge to whoever has it. */
async function addComment(t, body) {
    await db.query(
        `INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, 'ai-agent', '[]')`,
        [t.id, String(body).trim().slice(0, 2000)]);
    await db.query(`UPDATE support_tickets SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [t.id]);
    if (t.assigned_to) {
        await require('./notify').notify({
            usernames: [t.assigned_to], kind: 'mention', actor: 'ai-agent', link: `/support?focus=${t.id}`,
            title: `AI agent commented on ${ref(t.ref_no)}`, body: String(body).slice(0, 300),
        });
    }
}

/** comment_on_ticket: tell the team what the customer said or asked about this ticket. */
async function comment(input, owner) {
    const found = await findOwn(input.ticket, owner);
    if (found.error) return found;
    const text = String(input.comment || '').trim();
    if (!text) return { error: 'Write the comment' };
    await addComment(found.ticket, text);
    return { commented: ref(found.ticket.ref_no) };
}

/**
 * cancel_ticket: the customer no longer wants what an open ticket asks for. The ticket is marked
 * Cancelled with a comment saying why, and a hold that ticket put on the order is released.
 */
async function cancel(input, owner) {
    const found = await findOwn(input.ticket, owner);
    if (found.error) return found;
    const t = found.ticket;
    if (['Closed', 'Cancelled'].includes(t.status)) return { error: `${ref(t.ref_no)} is already ${t.status.toLowerCase()}` };
    const why = String(input.reason || '').trim();
    if (!why) return { error: 'Say why the customer no longer wants it' };
    await db.query(
        `UPDATE support_tickets SET status = 'Cancelled', resolved_on = (now() AT TIME ZONE 'Asia/Kolkata')::date, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [t.id]);
    const out = { cancelled: ref(t.ref_no) };
    // A hold this ticket placed on the order (its CS number starts the hold reason) is lifted.
    if (t.order_number) {
        const held = (await db.query(`SELECT order_number FROM orders WHERE order_number = $1 AND held_at IS NOT NULL AND hold_reason LIKE $2`,
            [t.order_number, `${ref(t.ref_no)}:%`])).rows[0];
        if (held) {
            const r = await require('./shipping').releaseOrders([t.order_number]);
            out.order_released = r.released.length ? 'yes, the order can ship again' : 'still on hold in Shopify';
        }
    }
    const holdNote = !out.order_released ? ''
        : out.order_released.startsWith('yes') ? ` The hold this ticket put on ${t.order_number} was released, so it can ship.`
            : ` This ticket's hold on ${t.order_number} was lifted, but the order is still on hold in Shopify.`;
    await addComment(t, `Cancelled by the AI agent: ${why.replace(/[.\s]+$/, '')}.${holdNote}`);
    return out;
}

/** add_influencer: someone who wants to collaborate goes onto Marketing's influencer list. */
async function addInfluencer(input, source) {
    const name = String(input.name || '').trim();
    const url = String(input.profile_url || '').trim();
    if (!name) return { error: 'Give their name or handle' };
    if (!url) return { error: 'Ask for their profile link first' };
    const dup = (await db.query(
        `SELECT id FROM marketing_influencers WHERE LOWER(profile_url) = LOWER($1) OR LOWER(name) = LOWER($2) LIMIT 1`, [url, name])).rows[0];
    if (dup) return { already_listed: true, note: 'They are already on our influencer list; the marketing team will reach out.' };
    const notes = [
        input.followers ? `Followers: ${input.followers}` : null,
        input.notes ? String(input.notes).slice(0, 500) : null,
        `Asked to collaborate via ${source}`,
    ].filter(Boolean).join('. ');
    await db.query(
        `INSERT INTO marketing_influencers (name, content_type, platform, profile_url, location, email, contact_number, notes, active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,'ai-agent')`,
        [name.slice(0, 200), input.content_type || null, input.platform || 'Instagram', url.slice(0, 500), input.location || null,
            input.email || null, input.phone || null, notes]);
    return { added: true, note: 'Added to our influencer list. Tell them our marketing team will review it and reach out.' };
}

/** Tool definitions, shared by both agents. */
const TOOLS = [
    {
        name: 'comment_on_ticket',
        description: "Leave a comment on one of the customer's support tickets for the team: what the customer just said, asked or sent about it. Do this whenever a customer asks about a ticket or adds anything to it.",
        input_schema: {
            type: 'object',
            properties: { ticket: { type: 'string', description: 'e.g. CS-0104' }, comment: { type: 'string', description: 'What the customer said or asked, and anything the team should do' } },
            required: ['ticket', 'comment'],
        },
    },
    {
        name: 'cancel_ticket',
        description: "Cancel one of the customer's open support tickets when they clearly say they no longer want it (e.g. they now want to keep the order they asked to cancel). Adds a comment for the team saying why, and releases any hold that ticket put on the order.",
        input_schema: {
            type: 'object',
            properties: { ticket: { type: 'string', description: 'e.g. CS-0104' }, reason: { type: 'string', description: 'Why, in the customer\'s terms' } },
            required: ['ticket', 'reason'],
        },
    },
    {
        name: 'add_influencer',
        description: 'Add a creator who wants to collaborate with Normless to the marketing influencer list. Only once you have their profile link.',
        input_schema: {
            type: 'object',
            properties: {
                name: { type: 'string' }, profile_url: { type: 'string' },
                platform: { type: 'string', description: 'Instagram, YouTube, ...' },
                followers: { type: 'string' }, content_type: { type: 'string' }, location: { type: 'string' },
                email: { type: 'string' }, phone: { type: 'string' }, notes: { type: 'string' },
            },
            required: ['name', 'profile_url'],
        },
    },
    ...actions.TOOLS,
];

/** Run one of these tools for an agent. Null if the name isn't one of them. */
async function run(name, input, owner, source) {
    if (name === 'comment_on_ticket') return comment(input || {}, owner);
    if (name === 'cancel_ticket') return cancel(input || {}, owner);
    if (name === 'add_influencer') return addInfluencer(input || {}, source);
    if (actions.NAMES.includes(name)) return actions.run(name, input || {}, owner);
    return null;
}

const NAMES = TOOLS.map(t => t.name);

module.exports = { TOOLS, NAMES, run, ticketsFor, OPEN };
