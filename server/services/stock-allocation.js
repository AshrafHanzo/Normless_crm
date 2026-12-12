/**
 * Stock allocation: a delivery of finished pieces has arrived (126 Doom hoodies, 55 masks) and
 * there are more people waiting than pieces. This decides who gets them, in the order the team
 * agreed, and then does the shipping work for exactly those people.
 *
 * Who comes first (each group oldest order first):
 *   1. Support tickets marked Top, or where the customer wanted to cancel or be refunded
 *      (Cancelled tickets too, as long as no refund went out). Singles count here.
 *   2. Other open support tickets: orders with two or more of the stocked products first.
 *   3. Auto-cancelled parcels waiting to be re-made (back in, even if an earlier batch gave them stock).
 *   4. Waiting labels: AWBs not yet picked up.
 *   5. Orders still waiting for an AWB.
 * (The stored group numbers are 1, 2, 5, 3, 4 in that order: 5 was added later.)
 * An order gets all of its stocked pieces or none of them: a parcel is never split. Other items
 * on the order are listed for the packer and don't hold the order back.
 *
 * The ranking is plain rules, so the same stock gives the same list and anyone can check it. The
 * only thing read from words is a size change ("from L to XL"), and the team can correct that on
 * the row.
 *
 * A saved allocation is a batch. Orders given stock in a batch that wasn't discarded are left out
 * of later ones, so the same piece is never promised twice.
 */

const db = require('../db/connection');
const shipping = require('./shipping');

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const digits = (v) => String(v ?? '').replace(/\D/g, '');
const SIZES = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', '3XL', 'XXXL', '4XL', '5XL'];
const ONE = 'One size';
const sizeRank = (s) => { const i = SIZES.indexOf(String(s).toUpperCase()); return i < 0 ? 99 : i; };

/** "Black / XL" → "XL"; "XL" → "XL"; nothing or "Default Title" → "One size". */
function sizeOf(variant) {
    const v = clean(variant);
    if (!v || v === 'Default Title') return ONE;
    const last = clean(v.split('/').pop());
    return last || ONE;
}
const variantOf = (li) => { const v = clean(li.variant || li.variant_title); return v === 'Default Title' ? '' : v; };
const keyOf = (product, size) => `${clean(product).toLowerCase()}|${clean(size).toUpperCase()}`;

/** "XL, 2XL, 3XL" (or "XL / 2XL / 3XL", "XL+2XL") → ['XL', '2XL', '3XL']; one size → one entry. */
function parseSizes(text) {
    const out = [];
    for (const part of clean(text).split(/\s*(?:,|\/|\+|&|\band\b|\bor\b)\s*/i)) {
        const s = clean(part);
        if (s && !out.some(x => x.toUpperCase() === s.toUpperCase())) out.push(s);
    }
    return out;
}
/**
 * Stock counted as a mix: one line "Dr Doom Hoodie · XL, 2XL, 3XL · 55" is a pool of 55 that any of
 * those sizes can take from, in whatever mix the orders need. Returns:
 *   need(product, size)  the pool key an order's piece draws from (its own size when not pooled)
 *   stockKey(entry)      the pool key of a stock line
 */
function poolsOf(stock) {
    // Combo lines ("Hoodie M + Mask") are counted apart, as sets: see takeFrom.
    const singles = stock.filter(s => !s.combo);
    const own = new Map();
    const poolKey = (s) => (Array.isArray(s.sizes) && s.sizes.length > 1
        ? `${clean(s.product).toLowerCase()}|${[...s.sizes].map(x => clean(x).toUpperCase()).sort().join('+')}` : keyOf(s.product, s.size));
    for (const s of singles) {
        const k = poolKey(s);
        for (const z of (Array.isArray(s.sizes) && s.sizes.length > 1 ? s.sizes : [s.size])) own.set(keyOf(s.product, z), k);
    }
    return { need: (product, size) => own.get(keyOf(product, size)) || keyOf(product, size), stockKey: poolKey };
}
/** The product titles a stock list covers, lower-cased: single lines and combo parts. */
const productsOf = (stock) => new Set(stock.flatMap(s => (s.combo || [s]).map(x => clean(x.product).toLowerCase())));
const sizesOfPart = (p) => (Array.isArray(p.sizes) && p.sizes.length ? p.sizes : [p.size]).map(z => clean(z).toUpperCase());

/** One whole set of a combo out of `rest` (the order's pieces still to be filled), or null if it hasn't them all. */
function oneSet(parts, rest) {
    const trial = rest.map(r => ({ ...r }));
    const picked = [];
    for (const p of parts) {
        const hit = trial.find(r => r.qty > 0 && clean(r.product).toLowerCase() === clean(p.product).toLowerCase() && sizesOfPart(p).includes(clean(r.size).toUpperCase()));
        if (!hit) return null;
        hit.qty -= 1;
        picked.push({ product: p.product, size: hit.size });
    }
    return { trial, picked };
}

/**
 * Fill an order's pieces: whole combo sets first (only an order with every part can draw on them),
 * what is left from the single lines. All or nothing: `state` changes only when everything fits.
 */
function takeFrom(needs, state) {
    let rest = needs.map(n => ({ product: n.product, size: n.size, qty: Number(n.qty) || 0 }));
    const sets = [];
    state.combos.forEach((c, i) => {
        let free = c.left;
        for (let one; free > 0 && (one = oneSet(c.parts, rest)); free--) { rest = one.trial; sets.push({ i, picked: one.picked }); }
    });
    const want = new Map();
    for (const n of rest) {
        if (!n.qty) continue;
        const k = state.pools.need(n.product, n.size);
        want.set(k, (want.get(k) || 0) + n.qty);
    }
    const missing = [...want].filter(([k, q]) => (state.left.get(k) || 0) < q);
    if (missing.length) return { missing, rest };
    for (const [k, q] of want) state.left.set(k, state.left.get(k) - q);
    for (const x of sets) state.combos[x.i].left -= 1;
    return { sets, rest };
}
const stockState = (stock) => {
    const pools = poolsOf(stock);
    const left = new Map();
    for (const s of stock.filter(x => !x.combo)) left.set(pools.stockKey(s), (left.get(pools.stockKey(s)) || 0) + (Number(s.qty) || 0));
    return { pools, left, combos: stock.filter(x => x.combo).map(s => ({ parts: s.combo, left: Number(s.qty) || 0, line: s })) };
};
const parseLines = (j) => {
    try { const a = typeof j === 'string' ? JSON.parse(j || '[]') : (j || []); return Array.isArray(a) ? a.filter(li => (Number(li.quantity) || 0) > 0) : []; } catch { return []; }
};
const lineText = (li) => `${li.title || 'Item'}${variantOf(li) ? ` / ${variantOf(li)}` : ''}${(Number(li.quantity) || 1) > 1 ? ` ×${li.quantity}` : ''}`;

// Ticket words that mean "the customer wanted out": they go to the very front.
const CANCEL_WORDS = /cancel|refund/i;
// Tickets that, once the order has already gone out, mean sending something again.
const RESEND = /replacement|reship|damaged|wrong product|size change|failed shipment|exchange/i;
const REFUNDED = ['refunded', 'voided'];
const TIER_LABEL = { 1: 'Top priority tickets', 2: 'Support tickets', 5: 'Auto-cancelled', 3: 'Waiting labels', 4: 'Pending AWB' };
const TIER_ORDER = [1, 2, 5, 3, 4];
const tierPos = (t) => TIER_ORDER.indexOf(t);

let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = db.exec(`
            CREATE TABLE IF NOT EXISTS stock_batches (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                stock JSONB NOT NULL,               -- [{ product, size, qty }]
                summary JSONB,                      -- per product + size: stock, given, left, short
                status TEXT NOT NULL DEFAULT 'open',  -- open | ready | discarded
                prepare_state TEXT DEFAULT 'idle',  -- idle | running | done | failed
                prepare_note TEXT,
                pickup JSONB,                       -- the pickup booked when it moved to Ready for pickup
                qc JSONB,                           -- the duplicate check
                qc_at TIMESTAMP,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS stock_batch_rows (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                batch_id INTEGER NOT NULL REFERENCES stock_batches(id) ON DELETE CASCADE,
                rank INTEGER NOT NULL,
                tier INTEGER NOT NULL,
                how TEXT NOT NULL,                  -- label | recreate | create | support
                ticket_id INTEGER,
                ticket_ref INTEGER,
                order_number TEXT,
                shipment_id INTEGER,                -- the waiting or auto-cancelled shipment it starts from
                awb_before TEXT,
                needs JSONB NOT NULL,               -- [{ product, size, qty, from_size, price, variant }]
                others JSONB,                       -- other items on the order, as text
                combo BOOLEAN DEFAULT false,
                allocated BOOLEAN NOT NULL,
                short_reason TEXT,
                note TEXT,                          -- why it is where it is (Top, cancel wish, size guessed…)
                ordered_at TIMESTAMP,
                customer TEXT, phone TEXT, city TEXT, pincode TEXT, payment TEXT,
                state TEXT NOT NULL DEFAULT 'waiting',  -- waiting | prepared | failed | closed
                awb TEXT,
                error TEXT,
                prepared_at TIMESTAMP,
                ticket_closed_at TIMESTAMP,
                notified JSONB
            );
            CREATE INDEX IF NOT EXISTS stock_batch_rows_batch_idx ON stock_batch_rows (batch_id, rank);
            CREATE INDEX IF NOT EXISTS stock_batch_rows_order_idx ON stock_batch_rows (order_number);
            -- What a ticket needs sent, when it differs from the order: [{ product, size, qty, from_size }].
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS items JSONB;
            -- Why a customer on a Cancel & Refund ticket wants out, as the AI read the ticket, its
            -- comments and the chat: 'delay' (ship them the stock) or 'other' (refund). Kept with a
            -- fingerprint of what was read, so it is only asked again when something new was said.
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS cancel_why TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS cancel_why_note TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS cancel_why_key TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS cancel_why_at TIMESTAMP;
            -- Whether the AI (or the team) says the ticket should be served first.
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS urgent BOOLEAN;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS urgent_note TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS urgent_key TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS urgent_kinds TEXT;
            -- What a parcel really holds when it differs from its order (see shipping-label.js).
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS label_items JSONB;
        `).catch(err => { ready = null; throw err; });
    }
    return ready;
}

/* ───────────────────────────── reading a size change ───────────────────────────── */

const SIZE_RE = '(XXS|XS|S|M|L|XL|XXL|2XL|3XL|XXXL|4XL|5XL)';
/**
 * "Change size of Doom Hoodie from L to XL", "L → XL", "size L to XL": the old and new size. Only
 * when the words clearly say both; anything vaguer is left for the team to fill in on the row.
 */
function sizeSwap(text) {
    const t = String(text || '').toUpperCase().replace(/[–—→]|->|TO\b/g, ' TO ');
    const m = t.match(new RegExp(`(?:FROM|SIZE)?\\s*\\b${SIZE_RE}\\b\\s+TO\\s+\\b${SIZE_RE}\\b`));
    if (!m || m[1] === m[2]) return null;
    return { from: m[1], to: m[2] };
}

/**
 * What a ticket asks to be sent: the ticket's own items when the team set them, otherwise the
 * order's lines with any size change from the request applied to the line it names.
 */
function ticketNeeds(t, lines) {
    if (Array.isArray(t.items) && t.items.length) {
        return {
            set: true,
            lines: t.items.map(i => {
                const li = lines.find(l => clean(l.title).toLowerCase() === clean(i.product).toLowerCase()) || {};
                return { title: clean(i.product), size: clean(i.size) || ONE, quantity: Math.max(1, parseInt(i.qty, 10) || 1), from_size: clean(i.from_size) || null, price: li.price, variant: li.variant };
            }),
        };
    }
    const out = lines.map(li => ({ title: li.title, size: sizeOf(li.variant || li.variant_title), quantity: Number(li.quantity) || 1, price: li.price, variant: variantOf(li), from_size: null }));
    const swap = /size/i.test(`${t.reason} ${t.nature} ${t.request}`) ? sizeSwap(t.request) : null;
    if (swap) {
        const words = String(t.request || '').toLowerCase();
        const fits = out.filter(l => l.size.toUpperCase() === swap.from);
        const hit = fits.find(l => words.includes(String(l.title || '').toLowerCase().split(/\s+-\s+|\s+\|\s+/)[0])) || (fits.length === 1 ? fits[0] : null);
        if (hit) {
            hit.from_size = hit.size;
            hit.size = swap.to;
            hit.variant = hit.variant ? hit.variant.replace(new RegExp(`\\b${swap.from}\\b`, 'i'), swap.to) : swap.to;
        }
        return { set: false, lines: out, swap, swapped: !!hit };
    }
    return { set: false, lines: out };
}

/* ───────────────────────────── who is waiting ───────────────────────────── */

const ORDER_COLS = `o.order_number, o.created_at AS ordered_at, o.line_items_json, o.financial_status, o.fulfillment_status,
    o.cancelled_at, COALESCE(o.on_hold, false) AS on_hold, o.held_by, o.hold_reason, COALESCE(o.shopify_hold, false) AS shopify_hold,
    o.total_price, o.phones, ov.products_desc AS edited_products,
    COALESCE(NULLIF(ov.name, ''), NULLIF(p.customer_name, ''), TRIM(CONCAT(c.first_name, ' ', c.last_name))) AS customer,
    COALESCE(ov.city, p.ship_city) AS city, COALESCE(ov.pincode, p.ship_pincode) AS pincode`;
const ORDER_JOINS = `LEFT JOIN customers c ON c.shopify_id = o.customer_shopify_id
    LEFT JOIN packed_orders p ON p.order_number = o.order_number
    LEFT JOIN shipping_overrides ov ON ov.order_number = o.order_number`;

// An order's shipments to the customer, newest first.
async function shipmentsByOrder(orderNumbers) {
    const rows = orderNumbers.length ? (await db.query(
        `SELECT id, awb, order_number, delhivery_order, bucket, status, status_code, cancel_kind, cancel_handled, source, source_ref, direction,
                consignee_name, consignee_phone, consignee_city, consignee_pincode, payment_mode
           FROM shipments WHERE order_number = ANY($1)
          ORDER BY id DESC`, [orderNumbers])).rows : [];
    const map = new Map();
    for (const r of rows) { if (!map.has(r.order_number)) map.set(r.order_number, []); map.get(r.order_number).push(r); }
    return map;
}
const LIVE = (s) => s.bucket !== 'cancelled' && !['rto_transit', 'rto_returned', 'lost'].includes(s.bucket);
const OPEN_CANCEL = (s) => s.bucket === 'cancelled' && s.cancel_kind === 'auto' && !s.cancel_handled;

/** Orders and tickets already given stock in a batch that is still standing. */
async function alreadyGiven(exceptBatch = null) {
    const r = await db.query(
        `SELECT r.order_number, r.ticket_id FROM stock_batch_rows r JOIN stock_batches b ON b.id = r.batch_id
          WHERE r.allocated AND b.status <> 'discarded' AND ($1::int IS NULL OR b.id <> $1)`, [exceptBatch]);
    return { orders: new Set(r.rows.map(x => x.order_number).filter(Boolean)), tickets: new Set(r.rows.map(x => x.ticket_id).filter(Boolean)) };
}

/* ───────────────────────────── why a customer wants to cancel ───────────────────────────── */

let aiClient = null;
const ai = () => {
    if (!aiClient) { const A = require('@anthropic-ai/sdk'); aiClient = new (A.default || A)({ timeout: 60_000, maxRetries: 2 }); }
    return aiClient;
};

/** Everything said about a ticket's order: its tickets, their comments, the WhatsApp chat and email. */
async function ticketStory(t) {
    const tickets = (await db.query(
        `SELECT id, ref_no, nature, reason, status, request, ops_note, raised_on FROM support_tickets WHERE order_number = $1 ORDER BY raised_on, id`, [t.order_number])).rows;
    const comments = (await db.query(
        `SELECT entity_id, created_by, body FROM comments WHERE entity = 'support_ticket' AND entity_id = ANY($1) ORDER BY id`, [tickets.map(x => x.id)])).rows;
    const chat = t.wa_conversation_id ? (await db.query(
        `SELECT direction, sender_type, body FROM (SELECT id, direction, sender_type, body FROM wa_messages
           WHERE conversation_id = $1 AND COALESCE(body, '') <> '' ORDER BY id DESC LIMIT 40) m ORDER BY id`, [t.wa_conversation_id]).catch(() => ({ rows: [] }))).rows : [];
    const mail = t.email_thread_id ? (await db.query(
        `SELECT direction, body FROM (SELECT id, direction, body FROM email_messages WHERE thread_id = $1 ORDER BY id DESC LIMIT 10) m ORDER BY id`,
        [t.email_thread_id]).catch(() => ({ rows: [] }))).rows : [];
    return [
        `Order ${t.order_number}, ordered ${new Date(t.ordered_at).toISOString().slice(0, 10)}.`,
        'Tickets:', ...tickets.map(x => `- CS-${String(x.ref_no).padStart(4, '0')} (${x.status}, ${x.nature} / ${x.reason}): ${clean(x.request).slice(0, 500)}${x.ops_note ? ` Team note: ${clean(x.ops_note).slice(0, 200)}` : ''}`),
        comments.length ? 'Comments:' : '', ...comments.map(c => `- ${c.created_by}: ${clean(c.body).slice(0, 400)}`),
        chat.length ? 'WhatsApp chat (oldest first):' : '', ...chat.map(m => `- ${m.direction === 'in' ? 'Customer' : 'Normless'}: ${clean(m.body).slice(0, 300)}`),
        mail.length ? 'Email (oldest first):' : '', ...mail.map(m => `- ${m.direction === 'in' ? 'Customer' : 'Normless'}: ${clean(m.body).slice(0, 600)}`),
    ].filter(Boolean).join('\n').slice(0, 14000);
}

/**
 * Whether an open ticket should jump the queue. The AI only reports which reasons the history
 * shows; URGENT_REASONS decides which of them move it to the top, so most late orders (everyone
 * chasing, everyone wanting it before the film) keep their place by date. Cached on the ticket
 * until something new is said; the team can say it isn't urgent. Unreadable = not urgent.
 */
const URGENT_REASONS = { legal: 'threatens a complaint or chargeback', own_date: 'needs it for their own date', our_mistake: 'replacing our mistake', promised: 'the team promised priority or a date' };

async function urgency(t) {
    if (t.urgent_key === 'team') return { urgent: !!t.urgent, note: t.urgent_note, team: true };
    const text = await ticketStory(t);
    const key = require('crypto').createHash('sha1').update(`u2\n${text}`).digest('hex');
    const verdict = (kinds, note) => ({ urgent: kinds.some(k => URGENT_REASONS[k]), kinds, note: note || null });
    if (t.urgent_key === key) return verdict(String(t.urgent_kinds || '').split(',').filter(Boolean), t.urgent_note);
    if (!process.env.ANTHROPIC_API_KEY) return { urgent: false };
    try {
        const response = await ai().messages.create({
            model: 'claude-haiku-5-5', max_tokens: 400,
            tools: [{
                name: 'verdict', description: 'Which of the listed reasons the history clearly shows.',
                input_schema: {
                    type: 'object', required: ['reasons', 'note'],
                    properties: {
                        reasons: { type: 'array', items: { type: 'string', enum: ['legal', 'own_date', 'our_mistake', 'release_date', 'promised', 'chasing'] } },
                        note: { type: 'string', description: 'The strongest reason in at most 12 words' },
                    },
                },
            }],
            tool_choice: { type: 'tool', name: 'verdict' },
            system: `You read a Normless (Indian streetwear brand) customer's support history and list which of these it clearly shows. List none if none apply; being late is not a reason by itself.
legal: the CUSTOMER threatens or has filed a consumer complaint, police complaint, legal action, bank chargeback or a public post.
own_date: a date personal to them that is still ahead (birthday, wedding, trip, college or office event). A film release is not one.
our_mistake: they are waiting for a replacement because we sent a wrong, damaged or missing item.
release_date: they want it before a film release or screening.
promised: someone at Normless promised priority or a dispatch date.
chasing: they have written three or more times without a real answer.
Give your answer with the verdict tool.`,
            messages: [{ role: 'user', content: `Today is ${new Date().toISOString().slice(0, 10)}.\n${text}` }],
        });
        await require('./ai-usage').record('stock_allocation', response, { ref: t.order_number });
        const j = response.content.find(b => b.type === 'tool_use')?.input;
        if (!j || !Array.isArray(j.reasons)) throw new Error(`no verdict (stop: ${response.stop_reason})`);
        const v = verdict(j.reasons, clean(j.note).slice(0, 160));
        await db.query('UPDATE support_tickets SET urgent = $2, urgent_note = $3, urgent_key = $4, urgent_kinds = $5 WHERE id = $1', [t.id, v.urgent, v.note, key, v.kinds.join(',')]);
        return v;
    } catch (err) {
        console.error('stock allocation urgency:', err.message);
        return { urgent: false };
    }
}

/**
 * Whether a customer on an open Cancel & Refund ticket wants out because of the delay (then they
 * get the stock, shipped fast) or for any other reason (wrong size, changed their mind: the team
 * refunds). Read by the AI from the order's tickets, their comments and the customer's chat and
 * email; cached on the ticket until something new is said. 'unknown' when it can't be read, which
 * holds the order for the team to look at.
 */
async function cancelWhy(t) {
    // The team's own call on this ticket is final; the AI is never asked again.
    if (t.cancel_why_key === 'team' && t.cancel_why) return { why: t.cancel_why, note: t.cancel_why_note, team: true };
    const text = await ticketStory(t);
    // The instructions' version is part of the fingerprint, so changing them re-reads every ticket once.
    const key = require('crypto').createHash('sha1').update(`v2\n${text}`).digest('hex');
    if (t.cancel_why_key === key && t.cancel_why) return { why: t.cancel_why, note: t.cancel_why_note };
    if (!process.env.ANTHROPIC_API_KEY) return { why: 'unknown', note: 'AI not set up on this server' };
    try {
        const response = await ai().messages.create({
            model: 'claude-haiku-5-5', max_tokens: 400,
            tools: [{
                name: 'verdict', description: 'Why the customer wants to cancel.',
                input_schema: {
                    type: 'object', required: ['why', 'note'],
                    properties: {
                        why: { type: 'string', enum: ['delay', 'other'] },
                        note: { type: 'string', description: 'The reason in at most 12 words' },
                    },
                },
            }],
            tool_choice: { type: 'tool', name: 'verdict' },
            system: `You read a Normless (Indian streetwear brand) customer's support history and decide why they want to cancel their order.
Answer "delay" only if their main reason is that the order is late: not dispatched yet, taking too long, waiting too long, or frustration about the wait.
Answer "other" for any other main reason (ordered the wrong size or product, changed their mind, no longer needs it, found it cheaper, budget, duplicate order), or if it isn't clear.
If the trouble started with the customer's own mistake (a wrong size or product they ordered) and they then cancelled, answer "other" even if they also mention the wait.
Give your answer with the verdict tool.`,
            messages: [{ role: 'user', content: text }],
        });
        await require('./ai-usage').record('stock_allocation', response, { ref: t.order_number });
        const j = response.content.find(b => b.type === 'tool_use')?.input;
        if (!j || !j.why) throw new Error(`no verdict (stop: ${response.stop_reason})`);
        const why = j.why === 'delay' ? 'delay' : 'other';
        const note = clean(j.note).slice(0, 160) || null;
        await db.query(`UPDATE support_tickets SET cancel_why = $2, cancel_why_note = $3, cancel_why_key = $4, cancel_why_at = CURRENT_TIMESTAMP WHERE id = $1`,
            [t.id, why, note, key]);
        return { why, note };
    } catch (err) {
        console.error('stock allocation cancel reason:', err.message);
        return { why: 'unknown', note: 'the AI could not read it' };
    }
}

/** Run `fn` over `items`, a few at a time. */
async function inBatches(items, n, fn) {
    const out = [];
    for (let i = 0; i < items.length; i += n) out.push(...await Promise.all(items.slice(i, i + n).map(fn)));
    return out;
}

/**
 * Everyone waiting for any of the stocked products, as units to ship, unranked.
 * `stocked` = Set of lower-cased product titles.
 */
async function candidates(stocked) {
    const given = await alreadyGiven();
    const units = [];
    const taken = new Set();       // order numbers already a unit
    const isStocked = (title) => stocked.has(clean(title).toLowerCase());
    const split = (lines) => {
        const needs = [], others = [];
        for (const l of lines) {
            if (isStocked(l.title)) needs.push({ product: clean(l.title), size: l.size, qty: Number(l.quantity) || 1, from_size: l.from_size || null, price: Number(l.price) || null, variant: l.variant || '' });
            else others.push(lineText(l));
        }
        return { needs, others };
    };
    const asLines = (json) => parseLines(json).map(li => ({ title: li.title, size: sizeOf(li.variant || li.variant_title), quantity: li.quantity, price: li.price, variant: variantOf(li) }));
    // What the order ships: the products as changed in the shipment details (a new size the
    // customer asked for, set by the team or the AI agent) when there are any, else Shopify's lines.
    const orderLines = (row) => {
        const shopify = asLines(row.line_items_json);
        if (!clean(row.edited_products)) return shopify;
        const edited = String(row.edited_products).split(/,\s*(?=[^,]+ x\d+\s*(?:,|$))/).map(part => {
            const m = clean(part).match(/^(.*?)(?:\s+-\s+(.*?))?\s+x(\d+)$/);
            if (!m) return null;
            const was = shopify.find(l => clean(l.title).toLowerCase() === clean(m[1]).toLowerCase());
            const variant = clean(m[2] || '');
            return { title: clean(m[1]), size: sizeOf(variant), quantity: Number(m[3]) || 1, price: was?.price, variant };
        }).filter(Boolean);
        return edited.length ? edited : shopify;
    };
    const base = (o) => ({
        order_number: o.order_number, ordered_at: o.ordered_at, customer: clean(o.customer) || null,
        city: o.city || null, pincode: o.pincode || null,
        payment: String(o.financial_status || '').toLowerCase() === 'pending' ? 'COD' : 'Prepaid',
    });

    /* 1–2. Support tickets */
    const tickets = (await db.query(
        `SELECT t.id, t.ref_no, t.order_number, t.nature, t.reason, t.request, t.status, t.priority, t.action, t.items,
                t.forward_awb, t.return_awb, t.customer_name, t.customer_phone, t.raised_on, t.wa_conversation_id, t.email_thread_id,
                t.cancel_why, t.cancel_why_note, t.cancel_why_key, t.urgent, t.urgent_note, t.urgent_key, t.urgent_kinds, ${ORDER_COLS}
           FROM support_tickets t
           JOIN orders o ON o.order_number = t.order_number
           ${ORDER_JOINS}
          WHERE (t.status NOT IN ('Closed', 'Cancelled')
                 OR (t.status = 'Cancelled' AND COALESCE(t.resolved_on, t.raised_on) > CURRENT_DATE - 45
                     AND (t.nature ~* 'cancel|refund' OR t.reason ~* 'cancel|refund')))
            AND COALESCE(t.action, '') <> 'Refunded'
          ORDER BY o.created_at, t.raised_on DESC, t.id DESC`)).rows
        // An order's newest ticket says what the customer wants now: a customer who dropped a
        // cancellation and later asked for it again is cancelling.
        .filter((t, i, all) => all.findIndex(x => x.order_number === t.order_number) === i);
    // Open cancellations: why they want out decides whether they get stock or a refund.
    const whys = new Map();
    const asking = tickets.filter(t => t.status !== 'Cancelled' && CANCEL_WORDS.test(`${t.nature} ${t.reason}`)
        && !given.tickets.has(t.id) && !t.cancelled_at && !REFUNDED.includes(String(t.financial_status || '').toLowerCase()));
    await inBatches(asking, 4, async (t) => whys.set(t.id, await cancelWhy(t)));
    // The other open tickets that could get this stock: is any of them urgent?
    const urgent = new Map();
    const others = tickets.filter(t => t.status !== 'Cancelled' && !asking.includes(t) && t.priority !== 'Top' && !given.tickets.has(t.id) && !given.orders.has(t.order_number)
        && !t.cancelled_at && !REFUNDED.includes(String(t.financial_status || '').toLowerCase())
        && split(ticketNeeds(t, orderLines(t)).lines).needs.length);
    await inBatches(others, 4, async (t) => urgent.set(t.id, await urgency(t)));
    const tShips = await shipmentsByOrder([...new Set(tickets.map(t => t.order_number))]);
    const retAwbs = [...new Set(tickets.map(t => String(t.return_awb || '').trim()).filter(Boolean))];
    const byAwb = new Map((retAwbs.length ? (await db.query(
        `SELECT id, awb, order_number, bucket, status, direction FROM shipments WHERE awb = ANY($1)`, [retAwbs])).rows : []).map(r => [r.awb, r]));
    for (const t of tickets) {
        if (given.tickets.has(t.id) || given.orders.has(t.order_number) || taken.has(t.order_number)) continue;
        if (t.cancelled_at) continue;
        const fin = String(t.financial_status || '').toLowerCase();
        if (REFUNDED.includes(fin) || (t.status === 'Cancelled' && fin === 'partially_refunded')) continue;
        const want = ticketNeeds(t, orderLines(t));
        const { needs, others } = split(want.lines);
        if (!needs.length) continue;

        const all = tShips.get(t.order_number) || [];
        const ships = all.filter(s => (s.direction || 'forward') === 'forward');
        const returnAwb = String(t.return_awb || '').trim();
        const backs = all.filter(s => s.direction === 'return' || (returnAwb && s.awb === returnAwb));
        if (returnAwb && byAwb.has(returnAwb) && !backs.some(s => s.awb === returnAwb)) backs.push(byAwb.get(returnAwb));
        const fulfilled = ['FULFILLED', 'RESTOCKED'].includes(String(t.fulfillment_status || '').toUpperCase());
        const own = t.forward_awb ? ships.find(s => s.awb === t.forward_awb && s.bucket === 'waiting_pickup' && s.source_ref === `support:${t.id}`) : null;
        const live = ships.find(LIVE);
        const openCancel = ships.find(OPEN_CANCEL);
        // A parcel already on its way: nothing can be added to it or sent beside it from here.
        const onTheWay = ships.some(s => ['in_transit', 'out_for_delivery', 'ndr'].includes(s.bucket));
        const blockedUnit = (why) => {
            units.push({ ...base(t), tier: CANCEL_WORDS.test(`${t.nature} ${t.reason}`) || t.priority === 'Top' ? 1 : 2, how: 'support',
                ticket_id: t.id, ticket_ref: t.ref_no, customer: clean(t.customer) || clean(t.customer_name) || null,
                needs, others: [], note: null, blocked: why, cancel_check: whys.get(t.id) || null });
            taken.add(t.order_number);
        };
        // A parcel that never reached the customer is Delhivery's to find, not a new piece: only
        // one that came back to the warehouse (RTO) is sent again.
        if (!own && /failed shipment|reship/i.test(`${t.nature} ${t.reason}`) && fulfilled && !ships.some(s => s.bucket === 'rto_returned')) {
            const last = ships.find(s => s.bucket !== 'cancelled') || ships[0];
            blockedUnit(`Delhivery shows ${last ? (last.status || last.bucket.replace(/_/g, ' ')) : 'no parcel'}: raise it with Delhivery, a new one goes only after the parcel is back with us`);
            continue;
        }
        // An open cancellation: shipped only when it's the delay they're cancelling over.
        const why = whys.get(t.id);
        if (why && why.why !== 'delay') {
            blockedUnit(why.why === 'unknown'
                ? `Wants to cancel; couldn't tell why (${why.note}): held for the team, check the chat`
                : why.team ? `Team decided: refund, no stock${why.note ? ` (${why.note})` : ''}`
                    : `Wants to cancel for another reason (${why.note || 'not the delay'}): no stock, refund`);
            continue;
        }
        let how, from = null;
        if (own) { how = 'label'; from = own; }
        else if (onTheWay) continue;
        else if (live && live.bucket === 'waiting_pickup' && live.source !== 'manual') { how = 'label'; from = live; }
        else if (!live && !fulfilled && openCancel) { how = 'recreate'; from = openCancel; }
        else if (!live && !fulfilled) how = 'create';
        // Delivered (or come back): a replacement, a damaged or wrong item, an exchange is sent again.
        else if (RESEND.test(`${t.nature} ${t.reason} ${t.request}`) && !ships.some(s => s.bucket === 'waiting_pickup')) how = 'support';
        else continue;      // nothing to send (a cancel wish after delivery, or a parcel already waiting)

        // A replacement waits for the piece coming back: the ticket has a return AWB (or says a
        // return was started) and that return hasn't reached us yet.
        let waitReturn = null;
        if (how === 'support') {
            const expected = returnAwb || /return initiated/i.test(t.action || '') || backs.length;
            const got = backs.some(s => s.bucket === 'return_done');
            if (expected && !got) {
                const b = backs.find(s => !returnAwb || s.awb === returnAwb) || backs[0];
                const where = b ? (b.bucket === 'return_closed' ? 'pickup closed without the parcel' : (b.status || b.bucket.replace(/_/g, ' '))) : 'not tracked yet';
                waitReturn = `Return not received yet${returnAwb || b ? ` (AWB ${returnAwb || b.awb}: ${where})` : ''}: send the new one once it's back`;
            }
        }
        const wantsOut = CANCEL_WORDS.test(`${t.nature} ${t.reason}`) || t.status === 'Cancelled';
        const pressing = urgent.get(t.id);
        const tier = t.priority === 'Top' || wantsOut || pressing?.urgent ? 1 : 2;
        const notes = [];
        if (t.priority === 'Top') notes.push('Top priority');
        else if (pressing?.urgent) notes.push(pressing.team ? 'Team marked it urgent' : `AI: urgent${pressing.note ? ` (${pressing.note})` : ''}`);
        if (t.status === 'Cancelled') notes.push('Customer dropped the cancellation, no refund given');
        else if (why?.team) notes.push(`Team decided: ship it${why.note ? ` (${why.note})` : ''}`);
        else if (why) notes.push(`Wants to cancel over the delay${why.note ? ` (${why.note})` : ''}: ship fast`);
        else if (wantsOut) notes.push('Customer wanted to cancel');
        if (want.swap && !want.swapped) notes.push(`Size change ${want.swap.from}→${want.swap.to} not matched to an item: check the items`);
        if (!want.set && how === 'support') notes.push('Items taken from the order: check what to re-send');
        units.push({
            ...base(t), tier, how, ticket_id: t.id, ticket_ref: t.ref_no,
            customer: clean(t.customer) || clean(t.customer_name) || null,
            shipment_id: from?.id || null, awb_before: how === 'label' ? from.awb : (from?.awb || null),
            // A re-send carries only what the ticket is about; the order's other pieces already went.
            needs, others: how === 'support' ? [] : others, note: notes.join(' · ') || null,
            on_hold: t.on_hold, shopify_hold: t.shopify_hold, held_by: t.held_by, wait_return: waitReturn, cancel_check: why || null, urgent_check: pressing && (pressing.urgent || pressing.team) ? pressing : null,
        });
        taken.add(t.order_number);
    }

    /* 3–4. Auto-cancelled ones and waiting labels */
    // An auto-cancel after the batch that gave it stock: the parcel never left, so it is back in.
    const givenAt = new Map((await db.query(
        `SELECT r.order_number, b.id, b.created_at FROM stock_batch_rows r JOIN stock_batches b ON b.id = r.batch_id
          WHERE r.allocated AND b.status <> 'discarded' ORDER BY b.id`)).rows.map(r => [r.order_number, r]));
    const waiting = (await db.query(
        `SELECT s.id AS shipment_id, s.awb, s.bucket, s.cancel_kind, s.cancel_handled, s.cancelled_at AS parcel_cancelled_at, s.consignee_name, s.consignee_city, s.consignee_pincode, s.payment_mode,
                ${ORDER_COLS}
           FROM shipments s
           JOIN orders o ON o.order_number = s.order_number
           ${ORDER_JOINS}
          WHERE COALESCE(s.direction, 'forward') = 'forward' AND COALESCE(s.source, 'shopify') <> 'manual'
            AND (s.bucket = 'waiting_pickup' OR (s.bucket = 'cancelled' AND s.cancel_kind = 'auto' AND s.cancel_handled IS NULL))
          ORDER BY o.created_at, s.id`)).rows;
    const wShips = await shipmentsByOrder([...new Set(waiting.map(w => w.order_number))]);
    for (const w of waiting) {
        const isCancel = w.bucket === 'cancelled';
        const earlier = givenAt.get(w.order_number);
        const droppedOut = isCancel && earlier && new Date(w.parcel_cancelled_at) > new Date(earlier.created_at);
        if (taken.has(w.order_number) || (given.orders.has(w.order_number) && !droppedOut)) continue;
        if (w.cancelled_at || REFUNDED.includes(String(w.financial_status || '').toLowerCase())) continue;
        // An auto-cancel whose order already has a live parcel (re-made in the portal) is done.
        if (isCancel && (wShips.get(w.order_number) || []).some(s => (s.direction || 'forward') === 'forward' && LIVE(s))) continue;
        const { needs, others } = split(orderLines(w));
        if (!needs.length) continue;
        units.push({
            ...base(w), customer: clean(w.customer) || clean(w.consignee_name) || null,
            city: w.city || w.consignee_city, pincode: w.pincode || w.consignee_pincode,
            payment: w.payment_mode || base(w).payment,
            tier: isCancel ? 5 : 3, how: isCancel ? 'recreate' : 'label', shipment_id: w.shipment_id, awb_before: w.awb,
            needs, others, note: isCancel ? `Auto-cancelled by Delhivery: gets a new AWB${droppedOut ? `. Had stock in batch #${earlier.id}: check whether its packed parcel is still on the shelf` : ''}` : null,
            on_hold: w.on_hold, shopify_hold: w.shopify_hold, held_by: w.held_by,
        });
        taken.add(w.order_number);
    }

    /* 4. Orders still waiting for an AWB (not on hold) */
    const pending = (await db.query(
        `SELECT ${ORDER_COLS} FROM orders o ${ORDER_JOINS}
          WHERE o.cancelled_at IS NULL
            AND UPPER(COALESCE(o.fulfillment_status, 'UNFULFILLED')) NOT IN ('FULFILLED', 'RESTOCKED')
            AND LOWER(COALESCE(o.financial_status, '')) NOT IN ('refunded', 'voided')
            AND COALESCE(o.on_hold, false) = false
            AND NOT EXISTS (SELECT 1 FROM shiprocket_orders sx WHERE sx.order_number = o.order_number AND sx.state = 'shipped')
            AND NOT EXISTS (SELECT 1 FROM shipments s WHERE s.order_number = o.order_number
                              AND COALESCE(s.direction, 'forward') = 'forward'
                              AND (s.bucket <> 'cancelled' OR s.cancel_handled = 'not_shipping' OR s.cancel_handled IS NULL))
          ORDER BY o.created_at, o.id`)).rows;
    for (const o of pending) {
        if (taken.has(o.order_number) || given.orders.has(o.order_number)) continue;
        const { needs, others } = split(orderLines(o));
        if (!needs.length) continue;
        units.push({ ...base(o), tier: 4, how: 'create', needs, others, note: null });
        taken.add(o.order_number);
    }
    // Orders Delhivery refused for the pincode (Shipping → Non-serviceable pincodes) can't get a
    // new AWB, so they don't take stock until the team sorts them out (another courier, a new address).
    const noCourier = new Map((await db.query(
        `SELECT u.order_number, u.pincode FROM shipping_unserviceable u
          WHERE u.resolved_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM shipments n WHERE n.order_number = u.order_number AND COALESCE(n.direction, 'forward') = 'forward'
                              AND n.created_at > u.last_at AND n.bucket <> 'cancelled')`)).rows.map(r => [r.order_number, r.pincode]));
    for (const u of units) {
        if (u.how !== 'label' && noCourier.has(u.order_number)) u.no_courier = noCourier.get(u.order_number) || 'its pincode';
    }
    return units;
}

/* ───────────────────────────── ranking and giving out ───────────────────────────── */

/**
 * Rank the units and give out the stock. `stock` = [{ product, size, qty }].
 * Returns { rows, summary } where every row says whether it got its pieces and, if not, why.
 */
function allocate(units, stock) {
    const state = stockState(stock);
    const { pools, left } = state;
    const singles = stock.filter(s => !s.combo);
    const setsGiven = state.combos.map(() => []);     // per combo line: the pieces of each set given
    const setsWanted = state.combos.map(() => 0);
    const names = new Map();      // pool key → "Dr Doom Hoodie XL / 2XL / 3XL"
    for (const s of singles) {
        const k = pools.stockKey(s);
        names.set(k, `${clean(s.product)} ${clean(s.size)}`);
    }
    const start = new Map(left);
    const givenBySize = new Map();    // pool key → Map(size → pieces given)
    const wantedBySize = new Map();   // pool key → Map(size → pieces wanted)
    const bump = (m, k, size, q) => { const x = m.get(k) || new Map(); x.set(size, (x.get(size) || 0) + q); m.set(k, x); };
    const demand = new Map();
    for (const u of units) {
        u.combo = new Set(u.needs.map(n => n.product.toLowerCase())).size >= 2;
    }
    const sorted = [...units].sort((a, b) =>
        tierPos(a.tier) - tierPos(b.tier)
        // Top-priority tickets go strictly by age; below that, hoodie + mask orders come first.
        || (a.tier === 1 ? 0 : Number(b.combo) - Number(a.combo))
        || new Date(a.ordered_at || 0) - new Date(b.ordered_at || 0)
        || String(a.order_number).localeCompare(String(b.order_number)));

    sorted.forEach((u, i) => {
        u.rank = i + 1;
        // What it would draw on, counted whether or not it gets it.
        let rest = u.needs.map(n => ({ product: n.product, size: n.size, qty: n.qty }));
        state.combos.forEach((c, j) => { for (let one; (one = oneSet(c.parts, rest));) { rest = one.trial; setsWanted[j]++; } });
        for (const n of rest) {
            if (!n.qty) continue;
            const pk = pools.need(n.product, n.size);
            demand.set(pk, (demand.get(pk) || 0) + n.qty);
            bump(wantedBySize, pk, clean(n.size), n.qty);
        }
        // What the ticket or the chat says comes first: it holds the order whatever the stock.
        if (u.blocked || u.wait_return) {
            u.allocated = false;
            u.short_reason = u.blocked || u.wait_return;
            return;
        }
        // Tried on a copy first: an order held below mustn't use up any stock.
        const trial = { pools, left: new Map(left), combos: state.combos.map(c => ({ ...c })) };
        const got = takeFrom(u.needs, trial);
        if (got.missing) {
            u.allocated = false;
            u.short_reason = got.missing.map(([k]) => {
                const [p, s] = k.split('|');
                const n = got.rest.find(x => x.qty && pools.need(x.product, x.size) === k);
                const name = names.get(k) || `${n?.product || p} ${n?.size || s}`;
                if (start.has(k)) return `${name} ran out`;
                const inCombo = state.combos.some(c => c.parts.some(x => clean(x.product).toLowerCase() === p && sizesOfPart(x).includes(String(n?.size || '').toUpperCase())));
                return inCombo ? `${name} is only in a combo: no set left, or the order hasn't the whole combo` : `${name} not in this stock`;
            }).join('; ');
            return;
        }
        if (u.no_courier) {
            u.allocated = false;
            u.short_reason = `Delhivery doesn't deliver to ${u.no_courier}: on the Non-serviceable pincodes list`;
            return;
        }
        // A ticket's order still on hold in Shopify can't be shipped from here.
        if (u.how !== 'label' && u.how !== 'support' && u.shopify_hold) {
            u.allocated = false;
            u.short_reason = 'On hold in Shopify: release it there first';
            return;
        }
        if (u.how !== 'label' && u.how !== 'support' && u.on_hold && !u.ticket_id) {
            u.allocated = false;
            u.short_reason = 'On hold in the CRM';
            return;
        }
        for (const [k, v] of trial.left) left.set(k, v);
        trial.combos.forEach((c, j) => { state.combos[j].left = c.left; });
        for (const x of got.sets) setsGiven[x.i].push(x.picked);
        for (const n of got.rest) if (n.qty) bump(givenBySize, pools.need(n.product, n.size), clean(n.size), n.qty);
        u.allocated = true;
        u.short_reason = null;
    });

    const comboRows = state.combos.map((c, j) => {
        const row = { product: c.line.product, size: c.line.size, stock: c.line.qty, given: c.line.qty - c.left, left: c.left, waiting: setsWanted[j] };
        // A part counted as a mix: how many of each size to pull.
        const split = [];
        c.parts.forEach((p, k) => {
            if (!Array.isArray(p.sizes) || p.sizes.length < 2) return;
            for (const z of p.sizes) split.push({ size: `${p.product} ${z}`, given: setsGiven[j].filter(g => String(g[k].size).toUpperCase() === z.toUpperCase()).length, waiting: 0 });
        });
        if (split.length) row.split = split;
        return row;
    });
    const summary = singles.map(s => {
        const k = pools.stockKey(s);
        const qty = start.get(k) || 0;
        const row = { product: clean(s.product), size: clean(s.size), stock: qty, given: qty - (left.get(k) || 0), left: left.get(k) || 0, waiting: demand.get(k) || 0 };
        // A pool of several sizes: how the pieces given split by size, so the packer knows what to pull.
        if (Array.isArray(s.sizes) && s.sizes.length > 1) {
            row.sizes = s.sizes;
            row.split = [...new Set([...s.sizes, ...(wantedBySize.get(k)?.keys() || [])])]
                .sort((a, b) => sizeRank(a) - sizeRank(b))
                .map(z => ({ size: z, given: givenBySize.get(k)?.get(z) || 0, waiting: wantedBySize.get(k)?.get(z) || 0 }));
        }
        return row;
    }).filter((x, i, a) => a.findIndex(y => keyOf(y.product, y.size) === keyOf(x.product, x.size)) === i)
        .sort((a, b) => a.product.localeCompare(b.product) || sizeRank(a.size) - sizeRank(b.size));
    return { rows: sorted, summary: [...comboRows, ...summary] };
}

function cleanStock(stock) {
    const list = (Array.isArray(stock) ? stock : [])
        .map(s => {
            if (Array.isArray(s.combo)) {
                const parts = s.combo.slice(0, 5).map(p => {
                    const sizes = (Array.isArray(p.sizes) && p.sizes.length ? p.sizes.map(clean) : parseSizes(p.size)).slice(0, 12);
                    const product = clean(p.product).slice(0, 200);
                    return sizes.length > 1 ? { product, size: sizes.join(' / '), sizes } : { product, size: sizes[0] || ONE };
                }).filter(p => p.product);
                if (parts.length < 2) throw Object.assign(new Error('A combo needs at least two products'), { status: 400 });
                const label = parts.map(p => `${p.product}${p.size === ONE ? '' : ` ${p.size}`}`).join(' + ');
                return { combo: parts, product: label, size: 'set', qty: Math.max(0, parseInt(s.qty, 10) || 0) };
            }
            // "XL, 2XL, 3XL" on one line is a pool: those sizes share the count.
            const sizes = (Array.isArray(s.sizes) && s.sizes.length ? s.sizes.map(clean) : parseSizes(s.size)).slice(0, 12);
            const base = { product: clean(s.product).slice(0, 200), qty: Math.max(0, parseInt(s.qty, 10) || 0) };
            return sizes.length > 1 ? { ...base, size: sizes.join(' / '), sizes } : { ...base, size: sizes[0] || ONE };
        })
        .filter(s => s.product && s.qty > 0);
    if (!list.length) throw Object.assign(new Error('Enter at least one product and how many pieces came in'), { status: 400 });
    // A size can sit in one pool (or one single line), not two: its pieces would be counted twice.
    const seen = new Map();
    for (const s of list.filter(x => !x.combo)) {
        for (const z of (s.sizes || [s.size])) {
            const k = keyOf(s.product, z);
            const other = seen.get(k);
            if (other && (other.sizes || s.sizes) && other !== s) {
                throw Object.assign(new Error(`${s.product} ${z} is on two lines (${other.size} and ${s.size}). Put each size on one line only.`), { status: 400 });
            }
            seen.set(k, s);
        }
    }
    return list;
}

async function preview(stock) {
    await ensureSchema();
    const list = cleanStock(stock);
    const units = await candidates(productsOf(list));
    const out = allocate(units, list);
    return { stock: list, summary: out.summary, rows: out.rows.map(publicRow), tiers: TIER_LABEL };
}

const publicRow = (u) => ({
    rank: u.rank, tier: u.tier, how: u.how, ticket_id: u.ticket_id || null, ticket_ref: u.ticket_ref || null,
    order_number: u.order_number, shipment_id: u.shipment_id || null, awb_before: u.awb_before || null,
    needs: u.needs, others: u.others || [], combo: !!u.combo, allocated: !!u.allocated, short_reason: u.short_reason || null,
    note: u.note || null, urgent_check: u.urgent_check ? { urgent: u.urgent_check.urgent, team: !!u.urgent_check.team } : null, cancel_check: u.cancel_check ? { why: u.cancel_check.why, team: !!u.cancel_check.team } : null, ordered_at: u.ordered_at, customer: u.customer, city: u.city, pincode: u.pincode, payment: u.payment,
});

/** Work the allocation out again and save it as a batch. */
async function save(stock, actor) {
    await ensureSchema();
    const p = await preview(stock);
    return db.transaction(async (tx) => {
        const b = (await tx.query(
            `INSERT INTO stock_batches (stock, summary, created_by) VALUES ($1, $2, $3) RETURNING id`,
            [JSON.stringify(p.stock), JSON.stringify(p.summary), actor || null])).rows[0];
        for (const r of p.rows) {
            await tx.query(
                `INSERT INTO stock_batch_rows (batch_id, rank, tier, how, ticket_id, ticket_ref, order_number, shipment_id, awb_before, needs, others,
                        combo, allocated, short_reason, note, ordered_at, customer, city, pincode, payment, awb)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
                [b.id, r.rank, r.tier, r.how, r.ticket_id, r.ticket_ref, r.order_number, r.shipment_id, r.awb_before,
                    JSON.stringify(r.needs), JSON.stringify(r.others), r.combo, r.allocated, r.short_reason, r.note,
                    r.ordered_at, r.customer, r.city, r.pincode, r.payment,
                    // A waiting label is already the parcel; anything with a size swap still needs work.
                    null]);
        }
        return b.id;
    });
}

async function list() {
    await ensureSchema();
    return (await db.query(
        `SELECT b.id, b.status, b.prepare_state, b.created_by, b.created_at, b.stock, b.summary, b.pickup, b.qc_at,
                COUNT(r.*) FILTER (WHERE r.allocated)::int AS given,
                COUNT(r.*) FILTER (WHERE r.allocated AND r.state IN ('prepared', 'closed'))::int AS prepared,
                COUNT(r.*) FILTER (WHERE r.allocated AND r.state = 'failed')::int AS failed
           FROM stock_batches b LEFT JOIN stock_batch_rows r ON r.batch_id = b.id
          GROUP BY b.id ORDER BY b.id DESC LIMIT 50`)).rows;
}

async function get(id) {
    await ensureSchema();
    const batch = (await db.query('SELECT * FROM stock_batches WHERE id = $1', [id])).rows[0];
    if (!batch) throw Object.assign(new Error('That batch is gone'), { status: 404 });
    const rows = (await db.query(
        `SELECT r.*, s.bucket AS ship_bucket, s.status_code AS ship_code, s.status AS ship_status, s.id AS awb_shipment_id
           FROM stock_batch_rows r
           LEFT JOIN shipments s ON s.awb = COALESCE(r.awb, CASE WHEN r.how = 'label' THEN r.awb_before END)
          WHERE r.batch_id = $1 ORDER BY r.rank`, [id])).rows;
    await explainFailures(rows);
    return { batch, rows, tiers: TIER_LABEL };
}

async function discard(id) {
    await ensureSchema();
    const b = (await db.query('SELECT * FROM stock_batches WHERE id = $1', [id])).rows[0];
    if (!b) throw Object.assign(new Error('That batch is gone'), { status: 404 });
    const done = (await db.query(`SELECT COUNT(*)::int AS n FROM stock_batch_rows WHERE batch_id = $1 AND state IN ('prepared','closed','unfulfil') AND how <> 'label'`, [id])).rows[0].n;
    if (done) throw Object.assign(new Error(`${done} AWBs were already made from this batch, so it can't be discarded`), { status: 409 });
    await db.query(`UPDATE stock_batches SET status = 'discarded', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [id]);
}

/** The team corrects what a ticket's row needs (a size the words didn't make clear). */
async function setRowNeeds(batchId, rowId, items) {
    await ensureSchema();
    const r = (await db.query('SELECT * FROM stock_batch_rows WHERE id = $1 AND batch_id = $2', [rowId, batchId])).rows[0];
    if (!r) throw Object.assign(new Error('That row is gone'), { status: 404 });
    if (r.state !== 'waiting' && r.state !== 'failed') throw Object.assign(new Error('This row has already been prepared'), { status: 409 });
    const needs = (Array.isArray(items) ? items : []).map(i => ({
        product: clean(i.product), size: clean(i.size) || ONE, qty: Math.max(1, parseInt(i.qty, 10) || 1),
        from_size: clean(i.from_size) || null, price: Number(i.price) || null,
        variant: clean(i.variant) || '',
    })).filter(i => i.product);
    if (!needs.length) throw Object.assign(new Error('Keep at least one item'), { status: 400 });
    // The size moves into the variant text too, so the label reads the new size.
    for (const n of needs) {
        if (n.from_size && n.variant) n.variant = n.variant.replace(new RegExp(`\\b${n.from_size}\\b`, 'i'), n.size);
        else if (n.size !== ONE && !n.variant) n.variant = n.size;
    }
    // A new size takes a different piece: refuse it if the batch has none of that size left.
    if (r.allocated) {
        const b = (await db.query('SELECT stock FROM stock_batches WHERE id = $1', [batchId])).rows[0];
        const others = (await db.query('SELECT needs FROM stock_batch_rows WHERE batch_id = $1 AND allocated AND id <> $2', [batchId, rowId])).rows;
        const stock = b.stock || [];
        const state = stockState(stock);
        for (const o of others) takeFrom(o.needs || [], state);
        const stocked = productsOf(stock);
        const short = takeFrom(needs.filter(n => stocked.has(n.product.toLowerCase())), state);
        if (short.missing) {
            const [k] = short.missing[0];
            const n = short.rest.find(x => x.qty && state.pools.need(x.product, x.size) === k);
            throw Object.assign(new Error(`Not enough ${n?.product} ${n?.size} left in this batch (${Math.max(0, state.left.get(k) || 0)} free)`), { status: 409 });
        }
    }
    await db.query(`UPDATE stock_batch_rows SET needs = $2 WHERE id = $1`, [rowId, JSON.stringify(needs)]);
    if (r.ticket_id) {
        await db.query(`UPDATE support_tickets SET items = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
            [r.ticket_id, JSON.stringify(needs.map(n => ({ product: n.product, size: n.size, qty: n.qty, from_size: n.from_size })))]);
    }
    return needs;
}

/* ───────────────────────────── doing the shipping work ───────────────────────────── */

const swapped = (needs) => (needs || []).some(n => n.from_size);
const descOf = (needs, others = []) => [...needs.map(n => `${n.product}${n.size && n.size !== ONE ? ` - ${n.size}` : ''} x${n.qty}`), ...others].join(', ').slice(0, 480);
/** The label's product lines for a parcel whose contents differ from its order. */
function labelItems(row, orderLines) {
    const out = [];
    for (const n of row.needs) out.push({ title: n.product, variant: n.variant || (n.size !== ONE ? n.size : ''), quantity: n.qty, price: n.price || 0 });
    if (row.how !== 'support') {
        for (const li of orderLines) if (!row.needs.some(n => clean(n.product).toLowerCase() === clean(li.title).toLowerCase())) out.push(li);
    }
    return out;
}

async function markRow(id, fields) {
    const cols = Object.keys(fields);
    await db.query(`UPDATE stock_batch_rows SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...cols.map(c => fields[c])]);
}

/** Details for a re-send: the last parcel's, else Shopify's. */
async function resendFacts(row) {
    const last = (await db.query(
        `SELECT * FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward'
          ORDER BY (consignee_address IS NOT NULL AND consignee_address <> '') DESC, id DESC LIMIT 1`, [row.order_number])).rows[0];
    const o = (await db.query('SELECT shopify_id FROM orders WHERE order_number = $1', [row.order_number])).rows[0];
    let f = null;
    if (o?.shopify_id) {
        try { f = shipping.orderFacts(await shipping.shopifyOrder(o.shopify_id)); } catch { f = null; }
    }
    const ov = await shipping.overrideFor(row.order_number);
    const pick = (a, b) => clean(a) || clean(b) || '';
    return {
        name: pick(ov?.name, f?.name || last?.consignee_name), phone: digits(pick(ov?.phone, f?.phone || last?.consignee_phone)).slice(-10),
        address: pick(ov?.address, f?.add || last?.consignee_address), city: pick(ov?.city, f?.city || last?.consignee_city),
        state: pick(ov?.state, f?.state || last?.consignee_state), pincode: pick(ov?.pincode, f?.pin || last?.consignee_pincode),
    };
}

const running = new Set();

/**
 * Make every given row shippable: keep a waiting label (changing its contents with Delhivery when
 * a size was swapped), re-make an auto-cancelled one, get an AWB for an order, or send a ticket's
 * re-send. Runs in the background; the batch shows how far it got.
 */
/** [1, 3] / "1,3" → [1, 3]; nothing or junk → null (every group). */
function tiersOf(v) {
    const list = (Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/)).map(x => parseInt(x, 10)).filter(x => x >= 1 && x <= 5);
    return list.length ? [...new Set(list)] : null;
}

async function prepare(batchId, actor, tiers = null) {
    tiers = tiersOf(tiers);
    await ensureSchema();
    const b = (await db.query('SELECT * FROM stock_batches WHERE id = $1', [batchId])).rows[0];
    if (!b) throw Object.assign(new Error('That batch is gone'), { status: 404 });
    if (b.status !== 'open') throw Object.assign(new Error(`This batch is ${b.status}`), { status: 409 });
    if (running.has(batchId) || b.prepare_state === 'running') throw Object.assign(new Error('Already preparing this batch'), { status: 409 });
    const rows = (await db.query(
        `SELECT * FROM stock_batch_rows WHERE batch_id = $1 AND allocated AND state IN ('waiting', 'failed')
            AND ($2::int[] IS NULL OR tier = ANY($2)) ORDER BY rank`, [batchId, tiers])).rows;
    if (!rows.length) throw Object.assign(new Error(tiers ? 'Nothing left to prepare in the groups you chose' : 'Nothing left to prepare in this batch'), { status: 400 });
    running.add(batchId);
    await db.query(`UPDATE stock_batches SET prepare_state = 'running', prepare_note = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [batchId]);
    runPrepare(batchId, rows, actor)
        .then(note => db.query(`UPDATE stock_batches SET prepare_state = 'done', prepare_note = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [batchId, note]))
        .catch(err => db.query(`UPDATE stock_batches SET prepare_state = 'failed', prepare_note = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [batchId, String(err.message).slice(0, 500)]))
        .finally(() => running.delete(batchId));
    return { started: rows.length };
}

async function orderLinesOf(orderNumber) {
    const o = (await db.query('SELECT line_items_json FROM orders WHERE order_number = $1', [orderNumber])).rows[0];
    return parseLines(o?.line_items_json).map(li => ({ title: li.title, variant: variantOf(li), quantity: Number(li.quantity) || 1, price: Number(li.price) || 0, sku: li.sku }));
}

async function setLabelItems(awb, row) {
    if (!awb || !(swapped(row.needs) || row.how === 'support')) return;
    const items = labelItems(row, await orderLinesOf(row.order_number));
    await db.query('UPDATE shipments SET label_items = $2 WHERE awb = $1', [awb, JSON.stringify(items)]);
}

async function runPrepare(batchId, rows, actor) {
    const done = { ok: 0, failed: 0 };
    const ok = async (row, awb) => {
        await markRow(row.id, { state: 'prepared', awb, error: null, prepared_at: new Date() });
        try { await setLabelItems(awb, row); } catch (err) { console.error('stock allocation label items:', err.message); }
        done.ok++;
    };
    const bad = async (row, error) => { await markRow(row.id, { state: 'failed', error: String(error).slice(0, 500) }); done.failed++; };

    // A ticket's hold (Cancel & Refund, Hold order) is lifted: the customer is getting the order.
    const holds = rows.filter(r => r.ticket_id && ['create', 'recreate'].includes(r.how)).map(r => r.order_number);
    if (holds.length) await shipping.releaseOrders(holds).catch(err => console.error('stock allocation release:', err.message));

    /* Waiting labels: nothing to make; a swapped size is changed with Delhivery. */
    for (const r of rows.filter(x => x.how === 'label')) {
        try {
            const s = (await db.query(`SELECT id, awb, bucket FROM shipments WHERE awb = $1`, [r.awb_before])).rows[0];
            if (!s) throw new Error(`AWB ${r.awb_before} is no longer in the CRM`);
            if (s.bucket !== 'waiting_pickup') throw new Error(`AWB ${s.awb} is ${s.bucket.replace(/_/g, ' ')} now`);
            if (swapped(r.needs)) {
                const others = await orderLinesOf(r.order_number);
                const rest = others.filter(li => !r.needs.some(n => clean(n.product).toLowerCase() === clean(li.title).toLowerCase())).map(lineText);
                await shipping.editOne(s.id, { products_desc: descOf(r.needs, rest) }, actor);
            }
            await ok(r, s.awb);
        } catch (err) { await bad(r, err.message); }
    }

    /* Auto-cancelled: re-made, all in one go. */
    const remakes = rows.filter(x => x.how === 'recreate' && x.shipment_id);
    if (remakes.length) {
        for (const r of remakes.filter(x => swapped(x.needs))) {
            const rest = (await orderLinesOf(r.order_number)).filter(li => !r.needs.some(n => clean(n.product).toLowerCase() === clean(li.title).toLowerCase())).map(lineText);
            await shipping.patchOverride(r.order_number, { products_desc: descOf(r.needs, rest), note: 'Stock allocation: size changed on the support ticket' }, actor).catch(() => {});
        }
        try {
            const res = await shipping.recreate(remakes.map(r => r.shipment_id), {}, { actor });
            await settle(remakes, res, ok, bad);
        } catch (err) { for (const r of remakes) await bad(r, err.message); }
    }

    /* Orders with no AWB: one createMany for all of them. */
    const creates = rows.filter(x => x.how === 'create');
    if (creates.length) {
        for (const r of creates.filter(x => swapped(x.needs))) {
            const rest = (await orderLinesOf(r.order_number)).filter(li => !r.needs.some(n => clean(n.product).toLowerCase() === clean(li.title).toLowerCase())).map(lineText);
            await shipping.patchOverride(r.order_number, { products_desc: descOf(r.needs, rest), note: 'Stock allocation: size changed on the support ticket' }, actor).catch(() => {});
        }
        try {
            const res = await shipping.createMany(creates.map(r => ({ order_number: r.order_number })), { actor });
            await settle(creates, res, ok, bad);
        } catch (err) { for (const r of creates) await bad(r, err.message); }
    }

    /* Support re-sends: "<order>S" parcels, one at a time. */
    for (const r of rows.filter(x => x.how === 'support')) {
        try {
            const f = await resendFacts(r);
            const value = r.needs.reduce((n, x) => n + (Number(x.price) || 0) * x.qty, 0) || 999;
            const res = await shipping.createManual({
                ...f, products: descOf(r.needs), quantity: r.needs.reduce((n, x) => n + x.qty, 0),
                value, payment_mode: 'Prepaid', order_number: r.order_number, source_ref: `support:${r.ticket_id}`,
            }, { actor });
            await ok(r, res.awb);
        } catch (err) { await bad(r, err.message); }
    }

    return `${done.ok} ready${done.failed ? `, ${done.failed} failed` : ''}`;
}

/** Match createMany's answer back to the rows by order number. */
async function settle(rows, res, ok, bad) {
    for (const r of rows) {
        const c = (res.created || []).find(x => x.order_number === r.order_number);
        if (c) { await ok(r, c.awb); continue; }
        const f = (res.failed || []).find(x => x.order_number === r.order_number);
        await bad(r, f?.error || 'Delhivery returned no AWB for this order');
    }
}

/* ───────────────────────────── undoing a prepared batch ───────────────────────────── */

// The rows whose AWB this batch made ('label' rows kept the one they already had).
const MADE = `r.batch_id = $1 AND r.allocated AND r.how <> 'label' AND r.state IN ('prepared', 'unfulfil') AND r.awb IS NOT NULL`;

/** What Undo would do, and what stops it. Reads only. */
async function undoPreview(batchId) {
    await ensureSchema();
    const b = (await db.query('SELECT * FROM stock_batches WHERE id = $1', [batchId])).rows[0];
    if (!b) throw Object.assign(new Error('That batch is gone'), { status: 404 });
    const rows = (await db.query(
        `SELECT r.*, s.id AS parcel_id, s.bucket, s.status, s.packed_at, o.shopify_id
           FROM stock_batch_rows r LEFT JOIN shipments s ON s.awb = r.awb LEFT JOIN orders o ON o.order_number = r.order_number
          WHERE ${MADE} ORDER BY r.rank`, [batchId])).rows;
    const blockers = [];
    const list = (xs) => `${xs.slice(0, 6).map(r => r.order_number).join(', ')}${xs.length > 6 ? ` and ${xs.length - 6} more` : ''}`;
    if (b.status !== 'open' || b.pickup) blockers.push('A pickup was already booked or its tickets closed for this batch');
    if (b.prepare_state === 'running' && running.has(batchId)) blockers.push('The batch is still being worked on');
    const gone = rows.filter(r => r.parcel_id && !['waiting_pickup', 'cancelled'].includes(r.bucket));
    if (gone.length) blockers.push(`${gone.length} parcels have already left: ${list(gone)}`);
    const packed = rows.filter(r => r.packed_at);
    if (packed.length) blockers.push(`${packed.length} parcels are scanned as packed: ${list(packed)}`);
    if (!rows.length) blockers.push('This batch has no AWB of its own to cancel');
    return { batch: b, rows, blockers };
}

/** Cancel one row's AWB and put its order back where it was. Safe to run again after a failure. */
async function undoRow(r, actor) {
    if (r.state === 'prepared') {
        if (r.bucket !== 'cancelled') {
            const res = await require('./delhivery').cancel(r.awb);
            if (res && res.status === false) throw new Error(res.remark || res.error || 'Delhivery refused to cancel');
        }
        // 'batch_undone', not 'not_shipping': the order goes back to Pending AWB.
        await db.query(`UPDATE shipments SET bucket = 'cancelled', cancel_kind = 'manual', cancelled_at = CURRENT_TIMESTAMP, cancel_handled = $2,
                               cancel_handled_by = $3, cancel_handled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE awb = $1`,
            [r.awb, r.how === 'support' ? 'not_shipping' : 'batch_undone', actor || null]);
        // An auto-cancelled parcel that was re-made is waiting to be re-made again.
        if (r.how === 'recreate' && r.shipment_id) {
            await db.query(`UPDATE shipments SET cancel_handled = NULL, cancel_handled_by = NULL, cancel_handled_at = NULL, recreated_as = NULL WHERE id = $1`, [r.shipment_id]);
        }
        if (r.ticket_id) await db.query('UPDATE support_tickets SET forward_awb = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND forward_awb = $2', [r.ticket_id, r.awb]);
        await markRow(r.id, { state: 'unfulfil', error: null });
    }
    if (r.how === 'create' && r.shopify_id) {
        const x = await shipping.shopifyUnfulfil(r.shopify_id, r.awb);
        if (!x.stillFulfilled) await db.query(`UPDATE orders SET fulfillment_status = NULL, fulfilled_at = NULL WHERE order_number = $1`, [r.order_number]);
    }
    await markRow(r.id, { state: 'undone', awb: null, error: null });
}

/** Undo a prepared batch in the background; it is discarded once every row is undone. */
async function undo(batchId, actor) {
    if (running.has(batchId)) throw Object.assign(new Error('Already working on this batch'), { status: 409 });
    const p = await undoPreview(batchId);
    if (p.blockers.length) throw Object.assign(new Error(p.blockers.join('. ')), { status: 409 });
    running.add(batchId);
    const note = (text, state = 'running') => db.query('UPDATE stock_batches SET prepare_state = $2, prepare_note = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [batchId, state, text]);
    await note(`Undoing ${p.rows.length} AWBs…`);
    (async () => {
        let ok = 0;
        const failed = [];
        for (const r of p.rows) {
            try { await undoRow(r, actor); ok++; }
            catch (err) {
                failed.push(r.order_number);
                console.error(`stock batch ${batchId} undo ${r.order_number}:`, err.message);
                await db.query('UPDATE stock_batch_rows SET error = $2 WHERE id = $1', [r.id, String(err.message).slice(0, 500)]);
            }
            if ((ok + failed.length) % 10 === 0) await note(`Undoing… ${ok + failed.length} of ${p.rows.length}`);
        }
        if (failed.length) return note(`${ok} undone, ${failed.length} not: ${failed.slice(0, 8).join(', ')}. Press Undo batch again.`, 'done');
        await db.query(`UPDATE stock_batches SET status = 'discarded' WHERE id = $1`, [batchId]);
        return note(`Undone: ${ok} AWBs cancelled, their orders are waiting for stock again`, 'done');
    })().catch(err => note(`Undo stopped: ${String(err.message).slice(0, 400)}`, 'failed'))
        .finally(() => running.delete(batchId));
    return { started: p.rows.length };
}

/* ───────────────────────────── ready for pickup, tickets, QC ───────────────────────────── */

/**
 * Book the pickup for the batch's parcels that have none yet, then close their support tickets
 * and tell those customers, then check for duplicates.
 */
async function moveToPickup(batchId, { date, time, book = true, tiers = null } = {}, actor) {
    tiers = tiersOf(tiers);
    await ensureSchema();
    const b = (await db.query('SELECT * FROM stock_batches WHERE id = $1', [batchId])).rows[0];
    if (!b) throw Object.assign(new Error('That batch is gone'), { status: 404 });
    if (b.status === 'discarded') throw Object.assign(new Error('This batch was discarded'), { status: 409 });
    if (b.prepare_state === 'running') throw Object.assign(new Error('Wait for Prepare to finish first'), { status: 409 });
    const rows = (await db.query(
        `SELECT r.*, s.bucket, s.status_code FROM stock_batch_rows r LEFT JOIN shipments s ON s.awb = r.awb
          WHERE r.batch_id = $1 AND r.allocated AND r.state IN ('prepared', 'closed') AND r.awb IS NOT NULL
            AND ($2::int[] IS NULL OR r.tier = ANY($2)) ORDER BY r.rank`, [batchId, tiers])).rows;
    if (!rows.length) throw Object.assign(new Error(tiers ? 'No parcels in the groups you chose have an AWB yet' : 'No parcels in this batch have an AWB yet: run Prepare first'), { status: 400 });
    // Only some groups chosen: the others (labels already in hand, say) are left alone and the batch stays open for them.
    const present = (await db.query(`SELECT DISTINCT tier FROM stock_batch_rows WHERE batch_id = $1 AND allocated`, [batchId])).rows.map(x => x.tier);
    const partial = !!tiers && present.some(t => !tiers.includes(t));

    // Parcels with an AWB and no pickup yet ("Ready to ship"); the rest already have one booked.
    const toBook = rows.filter(r => r.bucket === 'waiting_pickup' && (r.status_code || 'X-UCI') === 'X-UCI').map(r => r.awb);
    let pickup = null;
    if (toBook.length && book !== false) {
        pickup = await shipping.bookPickup({ date, time, count: toBook.length, awbs: toBook }, actor);
    }
    await db.query(`UPDATE stock_batches SET status = $3, pickup = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [batchId, JSON.stringify({ booked: book === false ? 0 : toBook.length, skipped_booking: book === false, already: rows.length - toBook.length, at: new Date(), by: actor || null, response: pickup || null, groups: tiers || null }),
            partial ? b.status : 'ready']);

    const closed = await closeTickets(rows.filter(r => r.ticket_id && r.state === 'prepared'), actor);
    const qc = await duplicateCheck(batchId);
    return { booked: book === false ? 0 : toBook.length, already: rows.length - toBook.length, pickup, closed, qc, partial };
}

async function closeTickets(rows, actor) {
    const out = { closed: 0, told: 0, failed: [] };
    const agent = require('./nl-agent');
    for (const r of rows) {
        try {
            const before = (await db.query('SELECT * FROM support_tickets WHERE id = $1', [r.ticket_id])).rows[0];
            if (!before) continue;
            const action = swapped(r.needs) ? 'Size Updated' : r.how === 'support' ? 'Reshipped' : 'Shipped';
            const after = (await db.query(
                `UPDATE support_tickets SET status = 'Closed', progress = 'Completed', action = $2, forward_awb = $3,
                        resolved_on = (now() AT TIME ZONE 'Asia/Kolkata')::date, updated_at = CURRENT_TIMESTAMP
                  WHERE id = $1 RETURNING *`, [r.ticket_id, action, r.awb])).rows[0];
            await db.query(
                `INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, $3, '[]')`,
                [r.ticket_id, `Shipped from stock allocation batch ${r.batch_id}: AWB ${r.awb}, handed over for Delhivery pickup. Ticket closed.`, actor || 'stock-allocation']);
            const sizeWords = swapped(r.needs) ? ` in the new size (${r.needs.filter(n => n.from_size).map(n => `${n.product} ${n.size}`).join(', ')})` : '';
            const message = `Your order ${r.order_number} is packed${sizeWords} and handed to Delhivery today. Tracking ID ${r.awb}: ${shipping.trackingUrl(r.awb)}`;
            const sent = await agent.ticketUpdated(before, after, { message }).catch(err => ({ status: 'failed', error: err.message }));
            await markRow(r.id, { state: 'closed', ticket_closed_at: new Date(), notified: JSON.stringify(sent || null) });
            out.closed++;
            if (sent && !sent.error && (sent.whatsapp || sent.email)) out.told++;
        } catch (err) {
            out.failed.push({ ticket_ref: r.ticket_ref, error: err.message });
        }
    }
    return out;
}

/**
 * Duplicate check across every parcel still going out, for this batch's AWBs:
 *   - the same order with two parcels not yet delivered (a re-send next to a still-waiting original
 *     counts; a re-send after the original was delivered or returned is the point of it),
 *   - the same customer phone with another parcel waiting or on the way,
 *   - the same name and pincode with another parcel.
 */
async function duplicateCheck(batchId) {
    await ensureSchema();
    const mine = (await db.query(
        `SELECT r.id AS row_id, r.order_number, r.how, r.ticket_ref, s.id, s.awb, s.delhivery_order, s.bucket, s.source, s.consignee_name, s.consignee_pincode,
                RIGHT(regexp_replace(COALESCE(s.consignee_phone, ''), '\\D', '', 'g'), 10) AS phone
           FROM stock_batch_rows r JOIN shipments s ON s.awb = r.awb
          WHERE r.batch_id = $1 AND r.allocated AND r.awb IS NOT NULL`, [batchId])).rows;
    const active = (await db.query(
        `SELECT s.id, s.awb, s.order_number, s.delhivery_order, s.bucket, s.status, s.source, s.consignee_name, s.consignee_pincode,
                RIGHT(regexp_replace(COALESCE(s.consignee_phone, ''), '\\D', '', 'g'), 10) AS phone
           FROM shipments s
          WHERE COALESCE(s.direction, 'forward') = 'forward' AND s.bucket IN ('waiting_pickup', 'in_transit', 'out_for_delivery', 'ndr')`)).rows;
    const issues = [];
    const seen = new Set();
    const norm = (v) => clean(v).toLowerCase();
    for (const m of mine) {
        for (const o of active) {
            if (o.awb === m.awb) continue;
            const pair = [m.awb, o.awb].sort().join('|');
            let level = null, reason = null;
            if (o.order_number && o.order_number === m.order_number) {
                const resend = m.source === 'manual' || o.source === 'manual';
                if (!resend) { level = 'duplicate'; reason = 'Same order has two live AWBs'; }
                else if (o.bucket === 'waiting_pickup' && m.bucket === 'waiting_pickup') { level = 'duplicate'; reason = 'Support re-send and the original are both waiting for pickup'; }
                else { level = 'check'; reason = 'Support re-send while the original is still on the way'; }
            } else if (m.phone && m.phone.length === 10 && m.phone === o.phone) {
                level = 'check'; reason = 'Same customer phone has another parcel going out';
            } else if (norm(m.consignee_name) && norm(m.consignee_name) === norm(o.consignee_name) && m.consignee_pincode && m.consignee_pincode === o.consignee_pincode) {
                level = 'check'; reason = 'Same name and pincode has another parcel going out';
            }
            if (!level || seen.has(pair)) continue;
            seen.add(pair);
            issues.push({
                level, reason, awb: m.awb, shipment_id: m.id, order_number: m.order_number, ticket_ref: m.ticket_ref,
                other_awb: o.awb, other_id: o.id, other_order: o.order_number, other_status: o.status || o.bucket, other_bucket: o.bucket,
                customer: m.consignee_name,
            });
        }
    }
    issues.sort((a, b) => (a.level === 'duplicate' ? 0 : 1) - (b.level === 'duplicate' ? 0 : 1));
    const qc = { checked: mine.length, against: active.length, duplicates: issues.filter(i => i.level === 'duplicate').length, checks: issues.filter(i => i.level === 'check').length, issues };
    await db.query(`UPDATE stock_batches SET qc = $2, qc_at = CURRENT_TIMESTAMP WHERE id = $1`, [batchId, JSON.stringify(qc)]);
    return qc;
}

/**
 * The team overrules the AI on a cancellation: 'delay' (ship it) or 'other' (refund), or null to
 * let the AI read it again.
 */
/** The team's say on urgency: false = not urgent, null = let the AI decide again. */
async function setUrgent(ticketId, urgent, actor) {
    await ensureSchema();
    const by = String(actor || 'team').split('@')[0];
    const r = await db.query(
        urgent === null
            ? 'UPDATE support_tickets SET urgent = NULL, urgent_note = NULL, urgent_key = NULL WHERE id = $1 RETURNING id'
            : `UPDATE support_tickets SET urgent = $2, urgent_note = $3, urgent_key = 'team' WHERE id = $1 RETURNING id`,
        urgent === null ? [ticketId] : [ticketId, !!urgent, `set by ${by}`]);
    if (!r.rowCount) throw Object.assign(new Error('That ticket is gone'), { status: 404 });
}

async function setCancelWhy(ticketId, why, actor) {
    await ensureSchema();
    if (why !== null && !['delay', 'other'].includes(why)) throw Object.assign(new Error('Ship or refund?'), { status: 400 });
    const by = String(actor || 'team').split('@')[0];
    const r = await db.query(
        why === null
            ? `UPDATE support_tickets SET cancel_why = NULL, cancel_why_note = NULL, cancel_why_key = NULL, cancel_why_at = NULL WHERE id = $1 RETURNING id`
            : `UPDATE support_tickets SET cancel_why = $2, cancel_why_note = $3, cancel_why_key = 'team', cancel_why_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING id`,
        why === null ? [ticketId] : [ticketId, why, `set by ${by}`]);
    if (!r.rows[0]) throw Object.assign(new Error('That ticket is gone'), { status: 404 });
    await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, $3, '[]')`,
        [ticketId, why === null ? 'Stock allocation: the AI decides again whether this cancellation is over the delay.'
            : why === 'delay' ? 'Stock allocation: team decided to ship this order from new stock instead of refunding.'
                : 'Stock allocation: team decided to refund, not ship from new stock.', actor || 'team']);
}

/** Products and sizes people are waiting for, for the stock form. */
async function productChoices() {
    const r = await db.query(
        `SELECT li->>'title' AS product, NULLIF(COALESCE(li->>'variant', li->>'variant_title', ''), 'Default Title') AS variant, SUM((li->>'quantity')::int)::int AS qty
           FROM orders o, jsonb_array_elements(CASE WHEN o.line_items_json LIKE '[%' THEN o.line_items_json::jsonb ELSE '[]'::jsonb END) li
          WHERE o.created_at > NOW() - INTERVAL '180 days' AND o.cancelled_at IS NULL
            AND UPPER(COALESCE(o.fulfillment_status, 'UNFULFILLED')) NOT IN ('FULFILLED', 'RESTOCKED')
            AND NOT EXISTS (SELECT 1 FROM shiprocket_orders sx WHERE sx.order_number = o.order_number AND sx.state = 'shipped')
          GROUP BY 1, 2`);
    const map = new Map();
    for (const x of r.rows) {
        if (!x.product) continue;
        const p = map.get(x.product) || { product: x.product, sizes: new Map(), waiting: 0 };
        const s = sizeOf(x.variant);
        p.sizes.set(s, (p.sizes.get(s) || 0) + (x.qty || 0));
        p.waiting += x.qty || 0;
        map.set(x.product, p);
    }
    return [...map.values()]
        .map(p => ({ product: p.product, waiting: p.waiting, sizes: [...p.sizes].map(([size, waiting]) => ({ size, waiting })).sort((a, b) => sizeRank(a.size) - sizeRank(b.size)) }))
        .sort((a, b) => b.waiting - a.waiting);
}

/**
 * Everyone in the top group (top-priority and urgent tickets, customers cancelling over the delay)
 * who is waiting for a piece we can send, whatever the product: what the team should bring in
 * first. Needs the same reading of the tickets as an allocation, so it is as slow as one on the
 * first look and quick after (the AI's reads are kept on the tickets). Nothing is saved.
 */
async function priorityWaiting() {
    await ensureSchema();
    const stocked = new Set((await productChoices()).map(p => clean(p.product).toLowerCase()));
    const units = (await candidates(stocked)).filter(u => u.tier === 1 && !u.blocked && !u.wait_return && !u.no_courier && !u.on_hold && !u.shopify_hold);
    units.sort((a, b) => new Date(a.ordered_at) - new Date(b.ordered_at));
    const need = new Map();
    for (const u of units) for (const n of u.needs) {
        const k = `${n.product}|${n.size || 'One size'}`;
        const e = need.get(k) || { product: n.product, size: n.size || 'One size', qty: 0, orders: 0 };
        e.qty += n.qty; e.orders++;
        need.set(k, e);
    }
    return {
        orders: units.map(u => ({
            order_number: u.order_number, ticket_ref: u.ticket_ref || null, ordered_at: u.ordered_at, customer: u.customer || null,
            city: u.city || null, how: u.how, payment: u.payment, note: u.note || null, needs: u.needs, others: u.others || [],
        })),
        needs: [...need.values()].sort((a, b) => a.product.localeCompare(b.product) || sizeRank(a.size) - sizeRank(b.size)),
        pieces: [...need.values()].reduce((n, x) => n + x.qty, 0),
    };
}

/** A Prepare failure in plain words, and what the team does about it. */
function failReason(error, other = null) {
    const e = String(error || '');
    if (other && other.bucket !== 'waiting_pickup') return `Already shipped on AWB ${other.awb} (${other.status || other.bucket.replace(/_/g, ' ')})`;
    const pin = e.match(/(\d{6}) is non serviceable/i);
    if (pin) return `Delhivery doesn't deliver to ${pin[1]}`;
    const awb = e.match(/already has AWB (\d+)/i);
    if (awb) return `Already has AWB ${awb[1]}${/portal/i.test(e) ? ' (made in the Delhivery portal)' : ''}`;
    if (/address/i.test(e)) return 'Address missing or too short';
    if (/phone/i.test(e)) return 'Phone number missing or not valid';
    if (/pincode/i.test(e)) return 'Pincode missing or not valid';
    if (/hold/i.test(e)) return 'Order is on hold';
    if (/cancelled/i.test(e)) return 'Order is cancelled in Shopify';
    return e.slice(0, 160) || 'Unknown';
}
function failFix(error, other = null) {
    const e = String(error || '');
    if (other && other.bucket !== 'waiting_pickup') return 'Nothing to send: this order already went out. Its piece is free for someone else';
    if (/non serviceable/i.test(e)) return 'Send with another courier (also on Shipping > Non-serviceable pincodes)';
    if (/already has AWB/i.test(e)) return 'Pack it with that existing label; no new AWB needed';
    if (/address|phone|pincode/i.test(e)) return 'Fix the details with "Add details" in Shipping, then press Prepare again';
    if (/hold/i.test(e)) return 'Release the hold, then press Prepare again';
    if (/cancelled/i.test(e)) return 'Don\'t ship; the piece is free for someone else';
    return 'Check the order, then press Prepare again';
}

/**
 * Plain words for each failed row. "Already has AWB" is looked up: an AWB still waiting is the
 * parcel to pack; one that already went out means there is nothing to send.
 */
async function explainFailures(rows) {
    const failed = rows.filter(r => r.state === 'failed');
    const awbs = failed.map(r => (String(r.error || '').match(/already has AWB (\d+)/i) || [])[1]).filter(Boolean);
    const ships = new Map((awbs.length ? (await db.query('SELECT awb, bucket, status FROM shipments WHERE awb = ANY($1)', [awbs])).rows : []).map(x => [x.awb, x]));
    for (const r of failed) {
        const other = ships.get((String(r.error || '').match(/already has AWB (\d+)/i) || [])[1]) || null;
        r.fail_reason = failReason(r.error, other);
        r.fail_fix = failFix(r.error, other);
    }
    return rows;
}

/** Rows for the pick list download, in packing order. */
async function pickList(batchId, tiers = null) {
    const { rows } = await get(batchId);   // failures already explained
    const t = tiersOf(tiers);
    return rows.filter(r => r.allocated && (!t || t.includes(r.tier)));
}

/**
 * The grouped pick list (garment type, design, colour, size, qty, with the orders) for a batch's
 * parcels, the same sheet Ready to ship and Ready for pickup have. `tiers` limits it to the groups
 * chosen. Items are the parcel's own: the pieces given, plus the rest of the order's items.
 */
async function pickSheet(batchId, tiers = null) {
    const { batch, rows } = await get(batchId);
    const t = tiersOf(tiers);
    const given = rows.filter(r => r.allocated && (!t || t.includes(r.tier)));
    const orders = given.length ? (await db.query(
        `SELECT order_number, line_items_json FROM orders WHERE order_number = ANY($1)`, [[...new Set(given.map(r => r.order_number))]])).rows : [];
    const byOrder = new Map(orders.map(o => [o.order_number, parseLines(o.line_items_json).map(li => ({
        title: li.title, variant: variantOf(li), quantity: Number(li.quantity) || 1, price: Number(li.price) || 0, shopify_product_id: li.shopify_product_id || null,
    }))]));
    const parcels = given.map(r => ({ order_number: r.order_number, items: labelItems(r, byOrder.get(r.order_number) || []) }));
    const names = { 1: 'Top priority', 2: 'Support tickets', 5: 'Auto-cancelled', 3: 'Waiting labels', 4: 'Pending AWB' };
    const groups = [...new Set(given.map(r => r.tier))].sort((a, b) => tierPos(a) - tierPos(b)).map(x => names[x]).join(', ');
    return require('./pick-list').buildForItems(parcels, {
        label: `Stock batch #${batch.id} · ${given.length} parcel${given.length === 1 ? '' : 's'}`,
        note: `${groups || 'No parcels'}${t ? ' (the groups chosen)' : ''}. Items as on each parcel, size changes included.`,
    });
}

module.exports = {
    pickSheet, undo, undoPreview, setUrgent, priorityWaiting,
    ensureSchema, preview, save, setCancelWhy, failReason, failFix, list, get, discard, setRowNeeds, prepare, moveToPickup, duplicateCheck, productChoices, pickList,
    // for tests
    _internal: { sizeSwap, ticketNeeds, allocate, sizeOf },
};
