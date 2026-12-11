/**
 * Support work the AI agents (WhatsApp and email) do themselves instead of only raising a ticket:
 *
 *  - change_size: before Delhivery picks the parcel up, the size is changed in the shipment details
 *    (the CRM's copy before an AWB, Delhivery's with an AWB waiting for pickup). The Shopify order is
 *    NOT edited (the app has no write access). The Size Change ticket keeps the new items, so the
 *    stock allocation and the packers send the new size; it stays open until the parcel ships.
 *  - change_address: the same for the delivery address, after checking Delhivery serves the pincode.
 *    The Address update ticket is recorded and closed.
 *  - payment_details: what the customer paid, what is due on delivery and what was refunded, read
 *    from Shopify, so the agent can answer "why did I get only ₹X back" without the team.
 *  - propose_refund: works out a cancellation refund (80% before the AWB, 50% after, none once
 *    picked up; a partial COD advance is never refunded) or the ₹198 exchange fee, and puts it on
 *    the ticket for a person to approve. No money moves until someone approves it (approveRefund).
 *
 * Every action only works on an order that belongs to the chat or email thread it came from.
 */

const db = require('../db/connection');
const shop = require('./nl-shop');

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const ref = (n) => `CS-${String(n).padStart(4, '0')}`;
const orderKey = (v) => { const d = String(v || '').match(/\d{3,}/)?.[0]; return d ? `#${d}` : null; };
const money = (n) => Math.round(Number(n || 0) * 100) / 100;
const SIZES = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', '3XL', 'XXXL', '4XL', '5XL'];
const normSize = (s) => { const u = clean(s).toUpperCase(); return u === 'XXL' ? '2XL' : u === 'XXXL' ? '3XL' : u; };
const sameSize = (a, b) => normSize(a) === normSize(b);
const sizeOf = (variant) => clean(String(variant || '').split('/').pop());
const lines = (j) => {
    try { const a = typeof j === 'string' ? JSON.parse(j || '[]') : (j || []); return Array.isArray(a) ? a.filter(li => (Number(li.quantity) || 0) > 0) : []; } catch { return []; }
};
const variantOf = (li) => { const v = clean(li.variant || li.variant_title); return v === 'Default Title' ? '' : v; };
const descOf = (ls) => ls.map(l => `${l.title}${l.variant ? ` - ${l.variant}` : ''} x${l.quantity}`).join(', ').slice(0, 480);

/* ── Whose order, and where its parcel is ─────────────────────────────────────────────────── */

/** The order, if it belongs to this chat or email thread. */
async function ownOrder(orderNumber, owner) {
    const num = orderKey(orderNumber);
    if (!num) return { error: 'Give the order number' };
    // The ticket review works on tickets the team already has: the order on the ticket is the one.
    const check = owner.trusted ? {} : await shop.orderByNumber({ phone: owner.phone || '' }, num, { email: owner.email || null });
    if (check.error) return { error: check.error };
    if (check.needs_verification) return { error: `${num} isn't on this customer's phone number or email. Verify it with find_orders first, or raise a ticket for the team.` };
    const o = (await db.query(
        `SELECT order_number, shopify_id, line_items_json, total_price, financial_status, fulfillment_status, cancelled_at, tags, email, created_at
           FROM orders WHERE order_number = $1`, [num])).rows[0];
    if (!o) return { error: `${num} isn't in the CRM yet; raise a ticket for the team` };
    if (o.cancelled_at) return { error: `${num} is cancelled` };
    return { order: o, num };
}

/** The live forward parcel for an order: null (no AWB yet), or its row with `picked` set. */
async function parcelOf(num) {
    const s = (await db.query(
        `SELECT id, awb, bucket, status, picked_up_at, consignee_pincode, products_desc FROM shipments
          WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward' AND bucket <> 'cancelled'
          ORDER BY COALESCE(manifested_at, created_at) DESC LIMIT 1`, [num])).rows[0];
    if (!s) {
        // A Shiprocket label can't be edited from here, so the parcel counts as gone.
        const sr = await require('./sr-parcel').srParcel(num);
        return sr && { ...sr, id: null, picked: true };
    }
    return { ...s, picked: s.bucket !== 'waiting_pickup' || !!s.picked_up_at };
}

/** The customer's open ticket of this reason on the order, or a new one (raised by the agent). */
async function ticketFor(num, reason, request, owner, { extra = {}, checkRepeat = false } = {}) {
    const open = (await db.query(
        `SELECT * FROM support_tickets WHERE order_number = $1 AND reason = $2 AND status NOT IN ('Closed','Cancelled') ORDER BY id DESC LIMIT 1`,
        [num, reason])).rows[0];
    if (open) return { ticket: open, created: false };
    // A closed ticket the team marked "don't raise again": the caller explains it instead.
    if (checkRepeat && !owner.trusted) {
        const blocked = await require('./nl-agent').repeatBlocked({ order_number: num, reason, phone: owner.phone, email: owner.email, convId: owner.convId, threadId: owner.threadId });
        if (blocked) return { blocked };
    }
    const agent = require('./nl-agent');
    // A chat's name and phone live on its contact (and the Shopify customer behind it).
    const conv = owner.convId ? (await db.query(
        `SELECT NULLIF(TRIM(CONCAT(cu.first_name, ' ', cu.last_name)), '') AS customer_name, k.profile_name, k.phone
           FROM wa_conversations c JOIN wa_contacts k ON k.id = c.contact_id LEFT JOIN customers cu ON cu.id = k.customer_id
          WHERE c.id = $1`, [owner.convId])).rows[0] : null;
    const thread = owner.threadId ? (await db.query(`SELECT customer_email, customer_name FROM email_threads WHERE id = $1`, [owner.threadId])).rows[0] : null;
    const order = (await db.query(`SELECT email FROM orders WHERE order_number = $1`, [num])).rows[0];
    const id = await agent.createTicket({
        actor: 'ai-agent', source: owner.convId ? 'WhatsApp' : 'Email', order_number: num, reason, request,
        customer_name: conv?.customer_name || String(conv?.profile_name || '').replace(/^~/, '') || thread?.customer_name || null,
        customer_phone: conv?.phone || null, customer_email: thread?.customer_email || order?.email || null,
        wa_conversation_id: owner.convId || null, email_thread_id: owner.threadId || null, ...extra,
    });
    const t = (await db.query('SELECT * FROM support_tickets WHERE id = $1', [id])).rows[0];
    if (owner.convId) {
        await db.query(`INSERT INTO wa_activity (conversation_id, kind, body, actor) VALUES ($1,'ticket',$2,'ai-agent')`,
            [owner.convId, `AI agent raised ${ref(t.ref_no)} (${reason}) for ${num}`]).catch(() => {});
    }
    return { ticket: t, created: true };
}

/**
 * The items as they will ship, in the shape of `ordered` ([{ title, variant, quantity }]): the order's
 * lines with any earlier change to the shipment details. The Shopify order is never edited, so after
 * one size change it still shows the old size; a second change (or changing back) starts from here.
 * Falls back to the order when the details can't be matched to it line by line.
 */
async function shippingLines(num, ordered, parcel) {
    const desc = clean(parcel ? parcel.products_desc
        : (await db.query('SELECT products_desc FROM shipping_overrides WHERE order_number = $1', [num])).rows[0]?.products_desc);
    if (!desc) return ordered;
    const parts = desc.split(/,\s*(?=[^,]+ x\d+\s*(?:,|$))/).map(clean).filter(Boolean);
    if (parts.length !== ordered.length) return ordered;
    const left = [...parts];
    const out = ordered.map(l => {
        const same = descOf([l]).toLowerCase();
        let i = left.findIndex(p => p.toLowerCase() === same);
        if (i < 0) i = left.findIndex(p => p.toLowerCase().startsWith(`${l.title.toLowerCase()} `));
        if (i < 0) return null;
        const m = left.splice(i, 1)[0].slice(l.title.length).match(/^(?:\s+-\s+(.*?))?\s+x(\d+)$/);
        return m ? { title: l.title, variant: m[1] ? clean(m[1]) : l.variant, quantity: Number(m[2]) || l.quantity } : null;
    });
    return out.some(x => !x) ? ordered : out;
}

async function note(t, body) {
    await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, 'ai-agent', '[]')`,
        [t.id, String(body).slice(0, 2000)]);
}

/* ── change_size ──────────────────────────────────────────────────────────────────────────── */

async function changeSize(input, owner) {
    const found = await ownOrder(input.order_number, owner);
    if (found.error) return found;
    const { order, num } = found;
    const to = normSize(input.to_size);
    if (!SIZES.includes(to) && !SIZES.includes(clean(input.to_size).toUpperCase())) return { error: 'Give the new size, e.g. XL' };
    const parcel = await parcelOf(num);
    if (parcel?.picked) {
        return { error: `${num} has already been picked up by Delhivery (AWB ${parcel.awb}), so the size can't be changed now. After delivery it is a size exchange (see the exchange lessons).` };
    }

    const ordered = lines(order.line_items_json).map(li => ({ title: clean(li.title), variant: variantOf(li), quantity: Number(li.quantity) || 1 }));
    const ls = await shippingLines(num, ordered, parcel);
    const words = clean(input.product).toLowerCase();
    const from = input.from_size ? normSize(input.from_size) : null;
    const fits = ls.filter(l => (!from || sameSize(sizeOf(l.variant), from)) && (!words || l.title.toLowerCase().includes(words.split(/\s+/)[0] || '')));
    const line = fits.length === 1 ? fits[0] : fits.find(l => words && l.title.toLowerCase().includes(words));
    if (!line) return { error: `Couldn't tell which item on ${num} to change. What ships now: ${ls.map(l => `${l.title} / ${l.variant}`).join('; ')}. Give the product and its current size.` };
    const old = sizeOf(line.variant);
    if (sameSize(old, to)) return { error: `${line.title} on ${num} is already ${old} in the shipment details, so it ships in ${old}. Nothing to change; tell the customer that.` };

    // The new size must be in stock on the website.
    const product = (await shop.searchProducts(line.title, 5)).find(p => clean(p.title).toLowerCase() === line.title.toLowerCase())
        || (await shop.searchProducts(line.title, 1))[0];
    if (product && !product.sizes_in_stock.some(s => sameSize(s, to))) {
        return { not_in_stock: true, sizes_in_stock: product.sizes_in_stock, note: `${line.title} in ${to} is out of stock, so the size can't be changed. Offer the sizes in stock.` };
    }

    const newVariant = line.variant ? line.variant.replace(new RegExp(`\\b${old.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'), to) : to;
    const newLines = ls.map(l => (l === line ? { ...l, variant: newVariant } : l));
    const request = `Change size of ${line.title} from ${old} to ${to}`;
    const { ticket, created } = await ticketFor(num, 'Size Change', request, owner);

    // The shipment details: the CRM's copy before an AWB, Delhivery's while it waits for pickup.
    const shipping = require('./shipping');
    let applied;
    try {
        applied = await shipping.changeForCustomer(num, { products_desc: descOf(newLines), note: `${ref(ticket.ref_no)}: ${request} (AI agent)` }, 'ai-agent');
    } catch (err) {
        await note(ticket, `AI agent couldn't change the size in the shipment details: ${err.message}. Please change it by hand.`);
        return { raised: ref(ticket.ref_no), error: `The size change couldn't be saved (${err.message}); the team will do it on ${ref(ticket.ref_no)}.` };
    }

    // Done: the shipment details carry the new size, which the stock allocation, the label and the
    // packers go by; the ticket keeps the items as a record and closes.
    const items = newLines.map((l, i) => ({ product: l.title, size: sizeOf(l.variant) || 'One size', qty: l.quantity, from_size: ls[i] === line ? old : null }));
    await db.query(
        `UPDATE support_tickets SET items = $2, request = $3, action = 'Size Updated', status = 'Closed', progress = 'Completed',
                resolved_on = (now() AT TIME ZONE 'Asia/Kolkata')::date,
                ops_note = TRIM(BOTH ' ' FROM CONCAT(ops_note, ' ', $4::text)), updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [ticket.id, JSON.stringify(items), request,
            `[AI agent] ${old} → ${to} changed in the shipment details${applied.applied === 'delhivery' ? ` and on AWB ${applied.awb}` : ''}. Shopify order not edited.`]);
    await note(ticket, `Size changed by the AI agent: ${line.title} ${old} → ${to}. ${applied.message}${parcel ? ` AWB ${parcel.awb} already exists: pack the ${to}, not the ${old}.` : ''} The Shopify order still shows ${old}.`);
    return {
        size_changed: `${line.title} ${old} → ${to}`, ticket: ref(ticket.ref_no), new_ticket: created || undefined,
        note: `Done. Tell the customer the size is changed to ${to} in their shipment details, with ticket ${ref(ticket.ref_no)}. Their Shopify order page and confirmation email will still show ${old}; that is expected, and the parcel goes out in ${to}.`,
    };
}

/**
 * The team changed an order's products in the shipment details (Shipping → details, or the
 * ticket's "Change details"). When that changes a size, the order's open Size Change ticket is
 * brought in line: its items (which the stock allocation and packers go by), action Size Updated,
 * a comment, and the customer is told. Returns the ticket ref it updated, or null.
 */
async function syncSizeTicket(orderNumber, productsDesc, actor) {
    const num = orderKey(orderNumber);
    if (!num || !clean(productsDesc)) return null;
    const order = (await db.query('SELECT line_items_json FROM orders WHERE order_number = $1', [num])).rows[0];
    const ls = lines(order?.line_items_json).map(li => ({ title: clean(li.title), size: sizeOf(variantOf(li)) || 'One size', quantity: Number(li.quantity) || 1 }));
    const wanted = String(productsDesc).split(/,\s*(?=[^,]+ x\d+\s*(?:,|$))/).map(part => {
        const m = clean(part).match(/^(.*?)(?:\s+-\s+(.*?))?\s+x(\d+)$/);
        return m ? { title: clean(m[1]), size: sizeOf(m[2] || '') || 'One size', qty: Number(m[3]) || 1 } : null;
    }).filter(Boolean);
    if (!wanted.length) return null;
    const items = wanted.map(w => {
        const was = ls.find(l => l.title.toLowerCase() === w.title.toLowerCase());
        return { product: w.title, size: w.size, qty: w.qty, from_size: was && !sameSize(was.size, w.size) ? was.size : null };
    });
    const changed = items.filter(i => i.from_size);
    if (!changed.length) return null;
    const t = (await db.query(
        `SELECT * FROM support_tickets WHERE order_number = $1 AND reason = 'Size Change' AND status NOT IN ('Closed','Cancelled') ORDER BY id DESC LIMIT 1`, [num])).rows[0];
    if (!t) return null;
    const what = changed.map(i => `${i.product} ${i.from_size} → ${i.size}`).join(', ');
    await db.query(
        `UPDATE support_tickets SET items = $2, action = 'Size Updated', status = 'Closed', progress = 'Completed',
                resolved_on = (now() AT TIME ZONE 'Asia/Kolkata')::date,
                ops_note = TRIM(BOTH ' ' FROM CONCAT(ops_note, ' ', $3::text)), updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [t.id, JSON.stringify(items), `[${String(actor || 'team').split('@')[0]}] ${what} changed in the shipment details. Shopify order not edited.`]);
    await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, $3, '[]')`,
        [t.id, `Size changed in the shipment details: ${what}. Closed: the parcel ships in the new size (the stock allocation and the label use the shipment details).`, actor || 'team']);
    const after = (await db.query('SELECT * FROM support_tickets WHERE id = $1', [t.id])).rows[0];
    require('./nl-agent').ticketUpdated(t, after).catch(() => {});
    return ref(t.ref_no);
}

/* ── change_address ───────────────────────────────────────────────────────────────────────── */

async function changeAddress(input, owner) {
    const found = await ownOrder(input.order_number, owner);
    if (found.error) return found;
    const { num } = found;
    const address = clean(input.address);
    const pincode = String(input.pincode || '').replace(/\D/g, '');
    if (address.length < 8) return { error: 'Get the full new address (house, street, area) first' };
    if (!/^[1-9]\d{5}$/.test(pincode)) return { error: 'Get the 6-digit pincode first' };
    const parcel = await parcelOf(num);
    if (parcel?.picked) {
        return { error: `${num} has already been picked up by Delhivery (AWB ${parcel.awb}), so the address can't be changed now. It goes to the old address; if nobody takes it, it comes back to us as an RTO.` };
    }
    const pin = await require('./delhivery').pincode(pincode).catch(() => null);
    if (pin && !pin.serviceable) return { error: `Delhivery doesn't deliver to ${pincode}. Ask the customer for another address.` };

    const request = `Change delivery address to: ${[input.name, address, input.city, input.state, pincode, input.phone].map(clean).filter(Boolean).join(', ')}`;
    const { ticket } = await ticketFor(num, 'Address update', request, owner);
    if (parcel && String(parcel.consignee_pincode || '') !== pincode) {
        await note(ticket, `Customer wants a new pincode (${pincode}) but AWB ${parcel.awb} is already made for ${parcel.consignee_pincode}. Cancel that AWB and re-create it with: ${request}.`);
        return { raised: ref(ticket.ref_no), note: `The parcel's label is already made for the old pincode, so the team has to re-make it. Tell the customer the request is with the team on ${ref(ticket.ref_no)} and the new address will be used.` };
    }
    let applied;
    try {
        applied = await require('./shipping').changeForCustomer(num, {
            name: input.name, phone: input.phone, address, city: input.city, state: input.state, pincode,
            note: `${ref(ticket.ref_no)}: address changed by the AI agent`,
        }, 'ai-agent');
    } catch (err) {
        await note(ticket, `AI agent couldn't change the address: ${err.message}. Please change it by hand: ${request}.`);
        return { raised: ref(ticket.ref_no), error: `The address couldn't be saved (${err.message}); the team will do it on ${ref(ticket.ref_no)}.` };
    }
    await db.query(
        `UPDATE support_tickets SET request = $2, action = 'Address Changed', status = 'Closed', progress = 'Completed',
                resolved_on = (now() AT TIME ZONE 'Asia/Kolkata')::date,
                ops_note = TRIM(BOTH ' ' FROM CONCAT(ops_note, ' ', $3::text)), updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [ticket.id, request, `[AI agent] ${applied.message} Shopify order not edited.`]);
    await note(ticket, `Address changed by the AI agent. ${applied.message} The Shopify order still shows the old address.`);
    return {
        address_changed: true, ticket: ref(ticket.ref_no),
        note: `Done. Tell the customer the delivery address is updated in their shipment details (ticket ${ref(ticket.ref_no)}). Their Shopify order page may still show the old address; the parcel goes to the new one.`,
    };
}

/* ── payment_details ──────────────────────────────────────────────────────────────────────── */

const restId = (gid) => String(gid || '').match(/(\d+)\s*$/)?.[1] || null;

async function shopifyGet(path) {
    const res = await require('../utils/shopify-fetch').shopifyFetch(`https://${process.env.SHOPIFY_STORE_DOMAIN}/admin/api/2026-04/${path}`, {
        headers: { 'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN },
    });
    if (res.status === 404) throw Object.assign(new Error('Shopify no longer returns this order (older than 60 days)'), { tooOld: true });
    if (!res.ok) throw new Error(`Shopify request failed (${res.status})`);
    return res.json();
}

/** Money on an order, from Shopify: paid online, due on delivery, refunded, and the Razorpay payment. */
const moneyCache = new Map();   // Shopify id → { at, value }: a ticket opened then acted on reads it once
async function moneyOf(order, { fresh = false } = {}) {
    const key = restId(order.shopify_id);
    const hit = moneyCache.get(key);
    if (!fresh && hit && Date.now() - hit.at < 60000) return hit.value;
    const value = await readMoney(order);
    moneyCache.set(key, { at: Date.now(), value });
    if (moneyCache.size > 500) moneyCache.delete(moneyCache.keys().next().value);
    return value;
}

async function readMoney(order) {
    const id = restId(order.shopify_id);
    if (!id) throw new Error('This order has no Shopify id');
    const o = (await shopifyGet(`orders/${id}.json?fields=id,total_price,current_total_price,total_outstanding,financial_status,payment_gateway_names,tags,refunds`)).order;
    const tx = (await shopifyGet(`orders/${id}/transactions.json`)).transactions || [];
    const ok = tx.filter(t => t.status === 'success');
    const paid = ok.filter(t => ['sale', 'capture'].includes(t.kind)).reduce((n, t) => n + Number(t.amount || 0), 0);
    const refunded = ok.filter(t => t.kind === 'refund').reduce((n, t) => n + Number(t.amount || 0), 0);
    const paymentId = JSON.stringify(ok.filter(t => ['sale', 'capture', 'authorization'].includes(t.kind))).match(/pay_[A-Za-z0-9]{10,20}/)?.[0] || null;
    const partialCod = /partial_cod/i.test(o.tags || '') || Number(o.total_outstanding) > 0;
    return {
        order_total: money(o.total_price), current_total: money(o.current_total_price),
        paid_online: money(paid), refunded: money(refunded), due_on_delivery: money(o.total_outstanding),
        partial_cod: partialCod, status: o.financial_status, payment_id: paymentId,
        refunds: ok.filter(t => t.kind === 'refund').map(t => ({ amount: money(t.amount), date: String(t.processed_at || t.created_at || '').slice(0, 10) })),
    };
}

async function paymentDetails(input, owner) {
    const found = await ownOrder(input.order_number, owner);
    if (found.error) return found;
    let m;
    try { m = await moneyOf(found.order); } catch (err) {
        return { error: `Couldn't read the payments (${err.message}). If the customer disputes an amount, raise an "Amount dispute" ticket.` };
    }
    const fees = (await db.query(
        `SELECT amount, status, razorpay_payment_id, paid_at FROM nl_exchange_fees WHERE order_number = $1 AND status = 'Paid'`, [found.num])).rows;
    const { payment_id: _p, ...shown } = m;
    return {
        order: found.num, ...shown,
        exchange_fee_paid: fees.length ? fees.map(f => ({ amount: Number(f.amount), paid: String(f.paid_at || '').slice(0, 10) })) : undefined,
        how_to_read: 'paid_online is what reached us online; due_on_delivery is the partial COD balance paid to Delhivery; refunded is what we sent back. A cancellation refunds 80% (before AWB) or 50% (after AWB) of paid_online; a return refunds 50% of the item price; the partial COD advance is never refunded. If the customer\'s numbers still don\'t match these, raise an "Amount dispute" ticket.',
    };
}

/* ── propose_refund ───────────────────────────────────────────────────────────────────────── */

async function proposeRefund(input, owner) {
    const found = await ownOrder(input.order_number, owner);
    if (found.error) return found;
    const { order, num } = found;
    const kind = input.kind === 'exchange_fee' ? 'exchange_fee' : 'cancel';
    const why = clean(input.reason) || (kind === 'cancel' ? 'Customer cancelled the order' : 'Customer cancelled the size exchange');
    let amount, paymentId, basis;

    if (kind === 'exchange_fee') {
        const fee = (await db.query(
            `SELECT * FROM nl_exchange_fees WHERE order_number = $1 AND status = 'Paid' ORDER BY id DESC LIMIT 1`, [num])).rows[0];
        const back = (await db.query(
            `SELECT awb FROM shipments WHERE order_number = $1 AND direction = 'return' AND (picked_up_at IS NOT NULL OR bucket NOT IN ('return_pickup','scheduled','pending','cancelled')) LIMIT 1`, [num])).rows[0];
        if (back) return { error: `The return for ${num} has already been picked up (AWB ${back.awb}), so the exchange goes ahead and the ₹198 isn't refunded.` };
        if (fee) { amount = Number(fee.amount); paymentId = fee.razorpay_payment_id; basis = `₹198 manual exchange fee (Razorpay link)`; }
        else if (Number(order.total_price) > 0 && Number(order.total_price) <= 200) {
            // A returns-centre exchange order: the fee was paid on its own Shopify order.
            const m = await moneyOf(order).catch(() => null);
            amount = m?.paid_online || Number(order.total_price); paymentId = m?.payment_id || null; basis = `exchange order ${num} paid on the website`;
        } else return { error: `No paid ₹198 exchange fee found on ${num}. Give the exchange order number (the ₹198 order), or raise a ticket.` };
    } else {
        const parcel = await parcelOf(num);
        const rto = ['rto_transit', 'rto_returned'].includes(parcel?.bucket);
        if (parcel?.picked && !rto) return { error: `${num} has been picked up by Delhivery (AWB ${parcel.awb}), so it can't be cancelled.` };
        let m;
        try { m = await moneyOf(order); } catch (err) { return { error: `Couldn't read the payment (${err.message}); raise a "Cancel & Refund" ticket instead.` }; }
        if (m.partial_cod) {
            return { nothing_to_refund: true, note: 'This is a partial COD order: the advance paid online is never refunded, so cancelling it refunds nothing. Tell the customer kindly; if they still want to cancel, raise a "Cancel & Refund" ticket so the team cancels it.' };
        }
        // 80% before the AWB, 50% after. A Dr Doom Hoodie order is 50% either way: it is cancelled over
        // a delay the website announced (owner's decision, 5 Dec 2026).
        const doom = lines(order.line_items_json).some(li => /dr doom hoodie/i.test(li.title || ''));
        const pct = parcel || doom ? 50 : 80;
        amount = money((m.paid_online - m.refunded) * pct / 100);
        paymentId = m.payment_id;
        basis = `${pct}% of ₹${money(m.paid_online - m.refunded)} paid online (${rto ? `came back to us (RTO, AWB ${parcel.awb})` : parcel ? `AWB ${parcel.awb} created, not picked up` : doom ? 'Dr Doom Hoodie order: 50% while it waits for the announced 8 Dec dispatch' : 'no AWB yet'})`;
        if (amount <= 0) return { nothing_to_refund: true, note: 'Nothing was paid online on this order, so there is nothing to refund.' };
    }

    const got = await ticketFor(num, 'Cancel & Refund', `${why}. Refund ₹${amount}: ${basis}.`, owner, { checkRepeat: true });
    if (got.blocked) return got.blocked;
    const { ticket } = got;
    if (['proposed', 'done'].includes(ticket.refund_status)) {
        return { already: ticket.refund_status, ticket: ref(ticket.ref_no), amount: Number(ticket.refund_amount), note: ticket.refund_status === 'done' ? 'This refund has already been sent.' : 'This refund is already waiting for the team to approve.' };
    }
    if (kind === 'cancel') {
        // The order must not ship while the team decides.
        await require('./nl-agent').afterTicket(ticket.id, ref(ticket.ref_no), 'Cancel & Refund', num, { request: why }).catch(() => {});
    }
    await db.query(
        `UPDATE support_tickets SET refund_kind = $2, refund_amount = $3, refund_payment_id = $4, refund_basis = $5, refund_status = 'proposed',
                refund_proposed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [ticket.id, kind, amount, paymentId, basis]);
    await note(ticket, `AI agent proposed a refund of ₹${amount} (${basis}) for approval.${paymentId ? '' : ' No Razorpay payment ID was found, so it has to be refunded by hand.'}`);
    const team = (await db.query(`SELECT username FROM admin_users WHERE COALESCE(is_active, true) AND role IN ('owner','admin')`)).rows.map(r => r.username);
    await require('./notify').notify({
        usernames: team, kind: 'mention', actor: 'ai-agent', link: `/support?focus=${ticket.id}`,
        title: `Refund to approve: ₹${amount} on ${num}`, body: `${ref(ticket.ref_no)}: ${why}. ${basis}.`,
    }).catch(() => {});
    return {
        proposed: `₹${amount}`, ticket: ref(ticket.ref_no), basis,
        note: `Tell the customer the ${kind === 'cancel' ? 'cancellation' : 'exchange cancellation'} and a refund of ₹${amount} are with our team on ${ref(ticket.ref_no)}; once processed it reaches their bank account in 5 to 7 business days.`,
    };
}

/* ── rto_reship ───────────────────────────────────────────────────────────────────────────── */

/**
 * An order that came back to us (RTO). The scans say why: if it was the customer's side (not
 * available, refused, rescheduled), reshipping costs ₹198, paid by link, and the Reship ticket is
 * raised once paid; if they would rather cancel, it is a 50% refund (propose_refund). A parcel the
 * courier failed on is reshipped free: the Reship ticket is raised now.
 */
async function rtoReship(input, owner) {
    const found = await ownOrder(input.order_number, owner);
    if (found.error) return found;
    const { num } = found;
    const p = (await db.query(
        `SELECT awb, bucket, scans FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward' AND bucket <> 'cancelled'
          ORDER BY COALESCE(manifested_at, created_at) DESC NULLS LAST LIMIT 1`, [num])).rows[0];
    if (!p || !['rto_transit', 'rto_returned', 'ndr'].includes(p.bucket)) {
        return { error: `${num} isn't coming back to us${p ? ` (AWB ${p.awb} is ${p.bucket.replace(/_/g, ' ')})` : ''}. Use track_shipment to tell them where it is.` };
    }
    const why = require('./ticket-desk').rtoReason(p.scans);
    const state = p.bucket === 'rto_returned' ? 'back with us' : p.bucket === 'ndr' ? 'not delivered yet (a delivery attempt failed)' : 'on its way back to us';
    const facts = { order: num, awb: p.awb, parcel: state, reason: why?.text || 'not given by Delhivery', delivery_attempts: why?.attempts || 0, customer_side: !!why?.customer };
    const choice = clean(input.choice).toLowerCase();

    if (choice === 'cancel') return proposeRefund({ order_number: num, kind: 'cancel', reason: `Cancel after RTO (${facts.reason})` }, owner);
    if (choice !== 'reship') {
        return {
            ...facts,
            next: facts.customer_side
                ? 'It came back because of the customer\'s side. Offer: reship for ₹198 (call rto_reship with choice "reship" for the payment link), or cancel with a 50% refund (choice "cancel").'
                : 'It came back for a reason on the courier\'s side, so we reship it free: call rto_reship with choice "reship" when they want it.',
        };
    }
    if (facts.customer_side) {
        const conv = owner.convId ? (await db.query(
            `SELECT NULLIF(TRIM(CONCAT(cu.first_name, ' ', cu.last_name)), '') AS customer_name, k.profile_name, k.phone
               FROM wa_conversations c JOIN wa_contacts k ON k.id = c.contact_id LEFT JOIN customers cu ON cu.id = k.customer_id WHERE c.id = $1`, [owner.convId])).rows[0] : null;
        const thread = owner.threadId ? (await db.query(`SELECT customer_email, customer_name FROM email_threads WHERE id = $1`, [owner.threadId])).rows[0] : null;
        const link = await require('./exchange-fee').linkFor({
            kind: 'reship', order_number: num, request: `Reship ${num} after RTO (AWB ${p.awb}: ${facts.reason})`,
            wa_conversation_id: owner.convId || null, email_thread_id: owner.threadId || null,
            customer_name: conv?.customer_name || String(conv?.profile_name || '').replace(/^~/, '') || thread?.customer_name || null,
            customer_phone: conv?.phone || null, customer_email: thread?.customer_email || null,
        });
        return { ...facts, ...link };
    }
    const got = await ticketFor(num, 'Failed Shipment', `Reship ${num} after RTO (AWB ${p.awb}: ${facts.reason}). Courier side, so no fee.`, owner, { checkRepeat: true });
    if (got.blocked) return { ...facts, ...got.blocked };
    const { ticket, created } = got;
    return { ...facts, ticket: ref(ticket.ref_no), created, note: `Reship ticket ${ref(ticket.ref_no)} is raised, free of charge. Tell them the team ships it again once the parcel is back with us.` };
}

/** A person approves (or turns down) the refund the agent proposed on a ticket. */
async function decideRefund(ticketId, { approve, amount = null, note: why = '' }, actor) {
    const t = (await db.query('SELECT * FROM support_tickets WHERE id = $1', [ticketId])).rows[0];
    if (!t) throw Object.assign(new Error('That ticket is gone'), { status: 404 });
    if (t.refund_status !== 'proposed') throw Object.assign(new Error('There is no refund waiting for approval on this ticket'), { status: 409 });
    if (!approve) {
        await db.query(`UPDATE support_tickets SET refund_status = 'rejected', refund_by = $2, refund_at = CURRENT_TIMESTAMP WHERE id = $1`, [t.id, actor]);
        await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, $3, '[]')`,
            [t.id, `Refund of ₹${t.refund_amount} not approved${why ? `: ${clean(why)}` : ''}.`, actor]);
        return { rejected: true };
    }
    const value = money(amount ?? t.refund_amount);
    if (!(value > 0) || value > Number(t.refund_amount) * 1.25 + 1) throw Object.assign(new Error('That amount looks wrong'), { status: 400 });
    if (!t.refund_payment_id) throw Object.assign(new Error('No Razorpay payment ID on this ticket: refund it in Razorpay by hand, then mark the ticket Refunded'), { status: 409 });
    const razorpay = require('../config/razorpay');
    let refund;
    try {
        refund = await razorpay.client().payments.refund(t.refund_payment_id, {
            amount: Math.round(value * 100), speed: 'normal',
            notes: { ticket: ref(t.ref_no), order: t.order_number || '', approved_by: actor || '' },
        });
    } catch (err) {
        const msg = err?.error?.description || err.message;
        await db.query(`UPDATE support_tickets SET refund_error = $2 WHERE id = $1`, [t.id, String(msg).slice(0, 300)]);
        throw Object.assign(new Error(`Razorpay refused the refund: ${msg}. Refund it in the Razorpay dashboard by hand if needed.`), { status: 502 });
    }
    const before = { ...t };
    await db.query(
        `UPDATE support_tickets SET refund_status = 'done', refund_amount = $2, refund_id = $3, refund_by = $4, refund_at = CURRENT_TIMESTAMP, refund_error = NULL,
                action = 'Refunded', status = 'Closed', progress = 'Completed', resolved_on = (now() AT TIME ZONE 'Asia/Kolkata')::date,
                ops_note = TRIM(BOTH ' ' FROM CONCAT(ops_note, ' ', $5::text)), updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [t.id, value, refund.id, actor, `Refunded ₹${value} in Razorpay (${refund.id}).${t.refund_kind === 'cancel' ? ' Next: Cancel order on the ticket.' : ''}`]);
    await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, $3, '[]')`,
        [t.id, `Refund of ₹${value} sent through Razorpay (${refund.id}).${t.refund_kind === 'cancel' ? ' Next: press Cancel order on the ticket.' : ''}`, actor]);
    const row = (await db.query('SELECT * FROM support_tickets WHERE id = $1', [t.id])).rows[0];
    require('./nl-agent').ticketUpdated(before, row).catch(() => {});
    return { refunded: value, refund_id: refund.id };
}

/**
 * Cancel the order once its cancellation refund has gone out. Shopify cancels it without a second
 * refund when the app has write_orders; until then the order is held in the CRM so nobody ships or
 * allocates stock to it, and the team cancels it in Shopify by hand. An AWB not yet picked up is
 * cancelled with Delhivery; one already on its way is left for the customer to refuse.
 */
async function cancelOrderForTicket(ticketId, actor) {
    const t = (await db.query('SELECT * FROM support_tickets WHERE id = $1', [ticketId])).rows[0];
    if (!t) throw Object.assign(new Error('That ticket is gone'), { status: 404 });
    if (t.order_cancelled_at) throw Object.assign(new Error('This order is already cancelled from the ticket'), { status: 409 });
    const num = orderKey(t.order_number);
    const o = num && (await db.query('SELECT order_number, shopify_id, cancelled_at FROM orders WHERE order_number = $1', [num])).rows[0];
    if (!o) throw Object.assign(new Error(`${num || 'The order'} isn't in the CRM`), { status: 404 });
    const shipping = require('./shipping');
    const done = [];

    // 1. The parcel: cancel an AWB that hasn't been picked up; leave one on its way.
    let awbNote = '';
    const ships = (await db.query(
        `SELECT id, awb, bucket FROM shipments WHERE order_number = $1 AND COALESCE(direction, 'forward') = 'forward'
            AND bucket NOT IN ('cancelled', 'rto_transit', 'rto_returned') ORDER BY id DESC`, [num])).rows;
    for (const sh of ships) {
        if (sh.bucket === 'waiting_pickup') {
            try { await shipping.cancelOne(sh.id, actor); done.push(`AWB ${sh.awb} cancelled with Delhivery`); }
            catch (err) { awbNote = `AWB ${sh.awb} could not be cancelled (${err.message}); cancel it in the Delhivery portal.`; }
        } else {
            awbNote = `AWB ${sh.awb} is already ${sh.bucket.replace(/_/g, ' ')}, so it was left alone: the customer refuses it at the door and it comes back to us.`;
        }
    }

    const sr = await require('./sr-parcel').srParcel(num);
    if (sr && sr.bucket === 'waiting_pickup') awbNote = [awbNote, `AWB ${sr.awb} (${sr.label}) is not cancelled from here: cancel it in Shiprocket before it is picked up.`].filter(Boolean).join(' ');

    // 2. Shopify, without a second refund.
    let shopify = 'already';
    if (!o.cancelled_at) {
        try {
            const { shopifyGraphQL } = require('./shopify');
            const d = await shopifyGraphQL(`mutation($id: ID!, $note: String) {
                orderCancel(orderId: $id, reason: CUSTOMER, restock: true, notifyCustomer: false, staffNote: $note,
                            refundMethod: { originalPaymentMethodsRefund: false }) {
                    job { id } orderCancelUserErrors { message } } }`,
            { id: o.shopify_id, note: `${ref(t.ref_no)}: refunded ₹${t.refund_amount || 0} in Razorpay${t.refund_id ? ` (${t.refund_id})` : ''}` });
            const errs = d?.orderCancel?.orderCancelUserErrors || [];
            if (errs.length) throw new Error(errs.map(e => e.message).join('; '));
            shopify = 'cancelled';
            await db.query('UPDATE orders SET cancelled_at = COALESCE(cancelled_at, now()) WHERE order_number = $1', [num]);
            done.push('order cancelled in Shopify (no second refund, stock put back)');
        } catch (err) {
            shopify = /access|scope|denied|write_orders/i.test(err.message) ? 'no_access' : 'failed';
            const why = `Cancelled & refunded on ${ref(t.ref_no)}: cancel in Shopify without refunding`;
            await db.query(`UPDATE orders SET held_at = now(), held_by = $2, hold_reason = $3, on_hold = true WHERE order_number = $1`, [num, actor, why]);
            done.push('order held in the CRM so it is not shipped or given stock');
            if (shopify === 'failed') awbNote = `${awbNote} Shopify said: ${clean(err.message).slice(0, 160)}.`.trim();
        }
    }

    const summary = `Order ${num}: ${done.join('; ') || 'nothing to change'}.${shopify === 'cancelled' || shopify === 'already' ? '' : ' Cancel it in Shopify by hand without refunding.'}${awbNote ? ` ${awbNote}` : ''}`;
    await db.query(`UPDATE support_tickets SET order_cancelled_at = CURRENT_TIMESTAMP, order_cancelled_by = $2, order_cancel_shopify = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [t.id, actor, shopify]);
    await db.query(`INSERT INTO comments (entity, entity_id, body, created_by, mentions) VALUES ('support_ticket', $1, $2, $3, '[]')`, [t.id, summary, actor]);
    return { shopify, summary, shopify_url: `https://admin.shopify.com/store/${String(process.env.SHOPIFY_STORE_DOMAIN || '').replace('.myshopify.com', '')}/orders/${restId(o.shopify_id)}` };
}

/* ── Tool definitions ─────────────────────────────────────────────────────────────────────── */

const TOOLS = [
    {
        name: 'rto_reship',
        description: 'For an order that came back to us (RTO) or failed delivery: why it came back (from Delhivery\'s scans) and the way forward. choice "check" first; then "reship" (a ₹198 payment link when it was the customer\'s side, the Reship ticket is raised by itself once paid; a free Reship ticket when the courier failed) or "cancel" (proposes the 50% refund). Use this instead of raising "Failed Shipment".',
        input_schema: {
            type: 'object',
            properties: {
                order_number: { type: 'string' },
                choice: { type: 'string', enum: ['check', 'reship', 'cancel'] },
            },
            required: ['order_number', 'choice'],
        },
    },
    {
        name: 'change_size',
        description: 'Change the size of an item on the customer\'s order before Delhivery picks it up. Also use it to change a size again, or back to the size first ordered (the order page still shows the first size; the tool goes by the shipment details). Checks the new size is in stock, changes it in the shipment details, and records it on a Size Change ticket. The Shopify order is not edited, so tell the customer the size is changed in their shipment details. Use this instead of raising a Size Change ticket.',
        input_schema: {
            type: 'object',
            properties: {
                order_number: { type: 'string' },
                product: { type: 'string', description: 'The product name as on the order, e.g. Dr Doom Hoodie' },
                from_size: { type: 'string', description: 'The size that ships now (after any earlier change)' },
                to_size: { type: 'string', description: 'The size they want' },
            },
            required: ['order_number', 'product', 'to_size'],
        },
    },
    {
        name: 'change_address',
        description: 'Change the delivery address of the customer\'s order before Delhivery picks it up. Get the full new address with pincode first. Checks Delhivery delivers there, changes it in the shipment details and records it on an Address update ticket. Use this instead of raising an Address update ticket.',
        input_schema: {
            type: 'object',
            properties: {
                order_number: { type: 'string' },
                address: { type: 'string', description: 'House, street and area' },
                city: { type: 'string' }, state: { type: 'string' }, pincode: { type: 'string' },
                name: { type: 'string', description: 'Only if the receiver changes' },
                phone: { type: 'string', description: 'Only if the phone changes' },
            },
            required: ['order_number', 'address', 'pincode'],
        },
    },
    {
        name: 'payment_details',
        description: 'What the customer paid on an order, what is due on delivery (partial COD balance), and what has been refunded, from Shopify. Use it before answering questions about amounts, balances, advances or refunds.',
        input_schema: { type: 'object', properties: { order_number: { type: 'string' } }, required: ['order_number'] },
    },
    {
        name: 'propose_refund',
        description: 'When a customer confirms they want to cancel (kind "cancel"), or cancel a size exchange and get the ₹198 back (kind "exchange_fee", only before the return is picked up): works out the refund by our policy and puts it on a Cancel & Refund ticket for the team to approve. Holds the order. Tell the customer the refund amount is with the team; never say it is done.',
        input_schema: {
            type: 'object',
            properties: {
                order_number: { type: 'string', description: 'The order to cancel, or for the exchange fee the original order (or the ₹198 exchange order)' },
                kind: { type: 'string', enum: ['cancel', 'exchange_fee'] },
                reason: { type: 'string', description: 'Why, in the customer\'s terms' },
            },
            required: ['order_number', 'kind'],
        },
    },
];
const NAMES = TOOLS.map(t => t.name);

// What the agents' instructions say about these tools (both the WhatsApp and the email agent).
const GUIDE = `- You can do these yourself, before Delhivery picks the parcel up. They replace raising a ticket:
  a size change: call change_size (it checks stock). Tell the customer the size is changed in their
  shipment details with the ticket number; their Shopify order page will still show the old size.
  An address change: get the full new address with pincode, then call change_address.
  If either tool returns an error, follow what it says (raise a ticket only when it tells you to).
- Amounts, balances, advances, refunds received: call payment_details first and answer from it. Raise
  an "Amount dispute" ticket only when the customer's numbers still don't match.
- An order that came back to us (RTO), or a customer asking to resend one: call rto_reship ("check")
  first. If it came back because they weren't available or refused it, reshipping costs ₹198: offer the
  reship (rto_reship "reship" gives the payment link; the Reship ticket is raised by itself once they pay)
  or cancelling with a 50% refund (rto_reship "cancel"). If the courier failed, reship it free
  (rto_reship "reship" raises the ticket). Don't raise "Failed Shipment" yourself for these.
- When a customer confirms they want to cancel, or to cancel a size exchange and get the ₹198 back:
  call propose_refund (kind "cancel" or "exchange_fee") instead of raising "Cancel & Refund". It works
  out the refund by our policy and puts it on a ticket for the team to approve. Tell them the amount is
  with the team and reaches their bank in 5 to 7 business days once processed; never say it is done.
`;

async function run(name, input, owner) {
    if (name === 'change_size') return changeSize(input || {}, owner);
    if (name === 'change_address') return changeAddress(input || {}, owner);
    if (name === 'payment_details') return paymentDetails(input || {}, owner);
    if (name === 'propose_refund') return proposeRefund(input || {}, owner);
    if (name === 'rto_reship') return rtoReship(input || {}, owner);
    return null;
}

module.exports = { TOOLS, NAMES, GUIDE, run, decideRefund, cancelOrderForTicket, moneyOf, syncSizeTicket, changeSize, changeAddress };
