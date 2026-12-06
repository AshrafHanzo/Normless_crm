/**
 * The replacement for a return, as a Shopify order held until the return passes QC: the way the
 * AfterShip returns centre does it (an "Exchange order" tagged with the original order number and
 * held in Shopify), so it shows on hold in Shipping and can't be packed, or picked up by
 * Delhivery's Shopify channel, before QC. "QC passed" releases the hold and the order goes to
 * Pending AWB like any other. Needs the app's write_orders permission (granted 6 Dec 2026).
 */

const db = require('../db/connection');
const { shopifyGraphQL } = require('./shopify');

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const HOLD_HANDLE = 'normless-crm-return-qc';
const SIZES = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', '3XL', 'XXXL', '4XL', '5XL'];
const normSize = (s) => { const u = clean(s).toUpperCase(); return u === 'XXL' ? '2XL' : u === 'XXXL' ? '3XL' : u; };
const sizeOf = (variant) => clean(String(variant || '').split('/').pop());
const gid = (kind, id) => (String(id || '').startsWith('gid://') ? String(id) : id ? `gid://shopify/${kind}/${id}` : null);

/* ── The size the customer asked for ────────────────────────────────────────────────────── */

const SIZE = '(XXS|XS|XXXL|XXL|XL|S|M|L|2XL|3XL|4XL|5XL)';
/** { from?, to } read from the customer's words, e.g. "M instead of L", "from L to M". */
function wantedSize(text) {
    const s = ` ${String(text || '').toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ')} `;
    const tries = [
        [new RegExp(` FROM ${SIZE} TO ${SIZE} `), 1, 2],
        [new RegExp(` ${SIZE} (?:INSTEAD OF|IN PLACE OF|NOT) ${SIZE} `), 2, 1],
        [new RegExp(` ${SIZE} TO ${SIZE} `), 1, 2],
        [new RegExp(` (?:WANT(?:S|ED)?|NEEDS?|NEEDED|REQUIRES?|EXCHANGE (?:TO|FOR)|CHANGE TO|SIZE) (?:SIZE |A |AN )?${SIZE} `), null, 1],
    ];
    for (const [re, from, to] of tries) {
        const m = s.match(re);
        if (m) return { from: from ? normSize(m[from]) : null, to: normSize(m[to]) };
    }
    return null;
}

/* ── Variants, to pick the replacement size ─────────────────────────────────────────────── */

const variantCache = new Map();   // product gid → { at, variants }
async function variantsOf(productId) {
    const id = gid('Product', productId);
    if (!id) return [];
    const hit = variantCache.get(id);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.variants;
    const d = await shopifyGraphQL(`query($id: ID!) { product(id: $id) { title variants(first: 100) { nodes { id title inventoryQuantity price } } } }`, { id });
    const variants = (d?.product?.variants?.nodes || []).map(v => ({ id: v.id, title: v.title, stock: v.inventoryQuantity, price: Number(v.price) || 0 }));
    variantCache.set(id, { at: Date.now(), variants });
    return variants;
}

/**
 * The order's lines with every size they come in and the one the customer seems to want: the
 * replacement form starts from this.
 */
async function replacementLines(orderRow, requestText) {
    let items = [];
    try { items = typeof orderRow?.line_items_json === 'string' ? JSON.parse(orderRow.line_items_json) : (orderRow?.line_items_json || []); } catch { items = []; }
    const want = wantedSize(requestText);
    const out = [];
    for (const li of items) {
        let variants = [];
        try { variants = await variantsOf(li.shopify_product_id); } catch { variants = []; }
        const current = variants.find(v => String(v.id).endsWith(`/${li.shopify_variant_id}`)) || null;
        let suggested = current;
        // The wanted size, in the same colour (everything before the size in the variant title).
        if (want?.to && (!want.from || normSize(sizeOf(li.variant)) === want.from || items.length === 1)) {
            const stem = String(li.variant || '').split('/').slice(0, -1).join('/').trim().toLowerCase();
            suggested = variants.find(v => normSize(sizeOf(v.title)) === want.to
                && String(v.title).split('/').slice(0, -1).join('/').trim().toLowerCase() === stem) || suggested;
        }
        out.push({
            title: li.title, variant: li.variant || '', quantity: Number(li.quantity) || 1, price: Number(li.price) || 0,
            product_id: li.shopify_product_id ? gid('Product', li.shopify_product_id) : null,
            current_variant_id: current?.id || (li.shopify_variant_id ? gid('ProductVariant', li.shopify_variant_id) : null),
            suggested_variant_id: suggested?.id || null,
            variants,
        });
    }
    return { lines: out, wanted: want };
}

/* ── Creating, releasing and cancelling the held order ──────────────────────────────────── */

// Shopify's province codes for India.
const STATE_CODES = {
    'andaman and nicobar islands': 'AN', 'andhra pradesh': 'AP', 'arunachal pradesh': 'AR', 'assam': 'AS', 'bihar': 'BR', 'chandigarh': 'CH',
    'chhattisgarh': 'CG', 'dadra and nagar haveli': 'DN', 'daman and diu': 'DD', 'delhi': 'DL', 'new delhi': 'DL', 'goa': 'GA', 'gujarat': 'GJ',
    'haryana': 'HR', 'himachal pradesh': 'HP', 'jammu and kashmir': 'JK', 'jharkhand': 'JH', 'karnataka': 'KA', 'kerala': 'KL', 'ladakh': 'LA',
    'lakshadweep': 'LD', 'madhya pradesh': 'MP', 'maharashtra': 'MH', 'manipur': 'MN', 'meghalaya': 'ML', 'mizoram': 'MZ', 'nagaland': 'NL',
    'odisha': 'OR', 'orissa': 'OR', 'puducherry': 'PY', 'pondicherry': 'PY', 'punjab': 'PB', 'rajasthan': 'RJ', 'sikkim': 'SK', 'tamil nadu': 'TN',
    'telangana': 'TS', 'tripura': 'TR', 'uttar pradesh': 'UP', 'uttarakhand': 'UK', 'west bengal': 'WB',
};
const stateCode = (s) => { const v = clean(s); return v.length === 2 ? v.toUpperCase() : STATE_CODES[v.toLowerCase().replace(/&/g, 'and')] || null; };

/**
 * Create the replacement order (₹0, paid, the original customer, tagged like AfterShip's) and
 * hold it in Shopify until QC. `lines` = [{ variant_id, quantity }]. Returns { order_number, shopify_id }.
 */
async function createHeld({ ticketRef, returnAwb, original, lines, address, actor }) {
    const items = (lines || []).filter(l => l?.variant_id && Number(l.quantity) > 0);
    if (!items.length) throw Object.assign(new Error('Pick the replacement size'), { status: 400 });
    const name = clean(address.name).split(' ');
    const ship = {
        firstName: name[0] || 'Customer', lastName: name.slice(1).join(' ') || '.', address1: clean(address.address), city: clean(address.city),
        zip: clean(address.pincode), countryCode: 'IN', phone: clean(address.phone), ...(stateCode(address.state) ? { provinceCode: stateCode(address.state) } : {}),
    };
    const order = {
        lineItems: items.map(l => ({ variantId: gid('ProductVariant', l.variant_id), quantity: Number(l.quantity), priceSet: { shopMoney: { amount: '0', currencyCode: 'INR' } } })),
        financialStatus: 'PAID', shippingAddress: ship, billingAddress: ship, phone: ship.phone || undefined,
        email: original?.email || undefined,
        tags: [original?.order_number, 'Exchange order', 'CRM replacement', ticketRef].filter(Boolean),
        note: `Replacement for ${original?.order_number || ''} on ${ticketRef}, held until return ${returnAwb || ''} passes QC. Created from the CRM by ${String(actor || '').split('@')[0]}.`,
        ...(original?.customer_shopify_id ? { customer: { toAssociate: { id: original.customer_shopify_id } } } : {}),
    };
    const d = await shopifyGraphQL(`mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
        orderCreate(order: $order, options: $options) { order { id name fulfillmentOrders(first: 5) { nodes { id status } } } userErrors { field message } } }`,
    { order, options: { sendReceipt: false, sendFulfillmentReceipt: false, inventoryBehaviour: 'DECREMENT_OBEYING_POLICY' } });
    const errs = d?.orderCreate?.userErrors || [];
    if (errs.length || !d?.orderCreate?.order) throw new Error(`Shopify didn't create the replacement order: ${errs.map(e => e.message).join('; ') || 'no order returned'}`);
    const made = d.orderCreate.order;

    // Hold it until QC. If the hold fails the order still exists: say so loudly.
    let holdError = null;
    for (const fo of made.fulfillmentOrders?.nodes || []) {
        try {
            const h = await shopifyGraphQL(`mutation($id: ID!, $hold: FulfillmentOrderHoldInput!) {
                fulfillmentOrderHold(id: $id, fulfillmentHold: $hold) { fulfillmentHold { id } userErrors { message } } }`,
            { id: fo.id, hold: { reason: 'AWAITING_RETURN_ITEMS', reasonNotes: `Waiting for return ${returnAwb || ''} to pass QC (${ticketRef})`, handle: HOLD_HANDLE, notifyMerchant: false } });
            const e = h?.fulfillmentOrderHold?.userErrors || [];
            if (e.length) holdError = e.map(x => x.message).join('; ');
        } catch (err) { holdError = err.message; }
    }

    // In the CRM straight away (the sync would take up to 30 seconds), on hold either way.
    const li = items.map(l => ({ title: l.title || '', quantity: Number(l.quantity), price: '0', variant: l.variant_title || '', shopify_variant_id: String(l.variant_id).match(/(\d+)$/)?.[1], shopify_product_id: String(l.product_id || '').match(/(\d+)$/)?.[1], options: [], image: null, all_images: [] }));
    await db.query(
        `INSERT INTO orders (shopify_id, order_number, customer_shopify_id, total_price, currency, financial_status, fulfillment_status, line_items_json, created_at, phones, email, tags, on_hold, shopify_hold, held_at, held_by, hold_reason)
         VALUES ($1,$2,$3,0,'INR','PAID','UNFULFILLED',$4,now(),$5,$6,$7,true,$8,$9,$10,$11)
         ON CONFLICT (shopify_id) DO UPDATE SET on_hold = true`,
        [made.id, made.name, original?.customer_shopify_id || null, JSON.stringify(li), ship.phone ? [ship.phone.replace(/\D/g, '').slice(-10)] : null,
            original?.email || null, order.tags.join(', '), !holdError, holdError ? new Date() : null, holdError ? actor : null,
            holdError ? `Replacement on ${ticketRef}: waiting for return QC (Shopify hold failed)` : null]);
    return { order_number: made.name, shopify_id: made.id, hold_error: holdError };
}

/** QC passed: release our hold in Shopify (and any CRM hold), so the order goes to Pending AWB. */
async function release(shopifyId) {
    const d = await shopifyGraphQL(`query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 5) { nodes { id fulfillmentHolds { id handle } } } } }`, { id: shopifyId });
    let released = 0;
    for (const fo of d?.order?.fulfillmentOrders?.nodes || []) {
        const ours = (fo.fulfillmentHolds || []).filter(h => h.handle === HOLD_HANDLE).map(h => h.id);
        if (!ours.length) continue;
        const r = await shopifyGraphQL(`mutation($id: ID!, $holdIds: [ID!]) { fulfillmentOrderReleaseHold(id: $id, holdIds: $holdIds) { userErrors { message } } }`, { id: fo.id, holdIds: ours });
        const e = r?.fulfillmentOrderReleaseHold?.userErrors || [];
        if (e.length) throw new Error(`Shopify didn't release the hold: ${e.map(x => x.message).join('; ')}`);
        released += ours.length;
    }
    const others = (d?.order?.fulfillmentOrders?.nodes || []).some(fo => (fo.fulfillmentHolds || []).some(h => h.handle !== HOLD_HANDLE));
    await db.query(`UPDATE orders SET held_at = NULL, held_by = NULL, hold_reason = NULL, shopify_hold = $2, on_hold = $2 WHERE shopify_id = $1`, [shopifyId, others]);
    return { released, still_held: others };
}

/** The replacement isn't going: cancel its order (nothing was paid, stock goes back). */
async function cancel(shopifyId, why) {
    const d = await shopifyGraphQL(`mutation($id: ID!, $note: String) {
        orderCancel(orderId: $id, reason: CUSTOMER, restock: true, notifyCustomer: false, staffNote: $note, refundMethod: { originalPaymentMethodsRefund: false }) {
            orderCancelUserErrors { message } } }`, { id: shopifyId, note: why || 'Replacement not needed' });
    const e = d?.orderCancel?.orderCancelUserErrors || [];
    if (e.length) throw new Error(e.map(x => x.message).join('; '));
    await db.query(`UPDATE orders SET cancelled_at = COALESCE(cancelled_at, now()), held_at = NULL, held_by = NULL, hold_reason = NULL WHERE shopify_id = $1`, [shopifyId]);
}

module.exports = { wantedSize, replacementLines, variantsOf, createHeld, release, cancel, HOLD_HANDLE, SIZES };
