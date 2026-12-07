/**
 * The production pick list: what has been ordered and not yet sent.
 *
 * Grouped by design, colour and size rather than listed per order, because that is the shape the
 * work actually takes — twelve orders for the same tee in Black / L is one print run of twelve,
 * not twelve jobs. The orders each group came from are carried along so a piece can still be
 * traced back to the customer waiting for it.
 *
 * Only orders that are genuinely waiting to go out: anything fulfilled, cancelled, refunded,
 * voided or ON HOLD is left out. A held order is one somebody deliberately stopped, and printing
 * for it is the mistake this list exists to prevent.
 */

const db = require('../db/connection');
const inv = require('./inventory');
const myxture = require('./myxture');

// The blank names the warehouse uses, in the words the floor uses for them.
const TYPE_LABEL = {
    'Oversized Tee': 'Oversized',
    Hoodie: 'Hoodie',
    'Track Pant': 'Joggers',
    Tank: 'Tanks',
    Accessories: 'Accessories',
};

// Sizes read in wearing order, not alphabetically — 2XL after XL, never between 2 and L.
const SIZE_RANK = (s) => {
    const i = inv.SIZE_ORDER.findIndex(x => x.toUpperCase() === String(s || '').toUpperCase());
    return i === -1 ? 99 : i;
};

/**
 * Orders still waiting to go out, in [from, to] by creation date (IST) when given.
 *
 * `created_at` is a naive timestamp holding the IST wall clock Shopify reports, so its date part
 * is already the day the shop means.
 */
async function openOrders(from, to) {
    const where = [
        `UPPER(COALESCE(fulfillment_status,'')) NOT IN ('FULFILLED','RESTOCKED')`,
        `UPPER(COALESCE(financial_status,'')) NOT IN ('VOIDED','REFUNDED')`,
        'cancelled_at IS NULL',
        'COALESCE(on_hold, false) = false',
    ];
    const vals = [];
    if (from) { vals.push(from); where.push(`created_at::date >= $${vals.length}`); }
    if (to) { vals.push(to); where.push(`created_at::date <= $${vals.length}`); }

    const r = await db.query(
        `SELECT order_number, line_items_json, TO_CHAR(created_at,'YYYY-MM-DD') AS date
           FROM orders WHERE ${where.join(' AND ')}
          ORDER BY created_at`, vals);
    return r.rows;
}

/**
 * One row per design + colour + size, with the quantity to make and who it is for.
 *
 * A line whose product is not in the cache still appears — with an unknown type — because a
 * garment missing from the list is a garment nobody prints.
 */
async function build({ from, to } = {}) {
    const orders = await openOrders(from, to);
    return group(orders.map(o => ({ order_number: o.order_number, items: inv.safeItems(o) })), { from, to });
}

/**
 * The pick list for parcels in Shipping (Ready to ship, Packed, Ready for pickup, as filtered):
 * what is on each parcel. A parcel whose items were changed in its shipment details (another
 * size, another quantity) is read from those; otherwise from the order. `rows` = shipments with
 * products_desc, line_items_json (the order's) and edited (the edited products, if any).
 */
async function buildForShipments(rows, period = {}) {
    const index = await inv.productIndex();
    const byTitle = new Map([...index.values()].map(p => [String(p.title || '').trim().toLowerCase(), p]));
    const orders = rows.map(r => {
        let lines = [];
        try { lines = typeof r.line_items_json === 'string' ? JSON.parse(r.line_items_json || '[]') : (r.line_items_json || []); } catch { lines = []; }
        const text = r.edited || (!lines.length ? r.products_desc : null);
        if (!text) return { order_number: r.order_number || r.awb, items: lines };
        // "Dr Doom Hoodie - Green / L x1, Doomsday Mask x2"
        const items = String(text).split(',').map(x => x.trim()).filter(Boolean).map(part => {
            const m = part.match(/^(.*?)\s*x\s*(\d+)\s*$/i);
            const body = (m ? m[1] : part).trim();
            const cut = body.lastIndexOf(' - ');
            const title = cut > 0 ? body.slice(0, cut).trim() : body;
            const variant = cut > 0 ? body.slice(cut + 3).trim() : '';
            const known = lines.find(l => String(l.title || '').trim().toLowerCase() === title.toLowerCase());
            const product = known ? null : byTitle.get(title.toLowerCase());
            return { title, variant, quantity: m ? Number(m[2]) : 1, shopify_product_id: known?.shopify_product_id || product?.shopify_id || null };
        });
        return { order_number: r.order_number || r.awb, items };
    });
    return group(orders, period);
}

/**
 * The pick list for parcels given as items: [{ order_number, items: [{ title, variant, quantity,
 * shopify_product_id? }] }]. A line with no product id is matched to its product by title, so its
 * garment type is still known. Used for a stock allocation batch.
 */
async function buildForItems(parcels, period = {}) {
    const index = await inv.productIndex();
    const byTitle = new Map([...index.values()].map(p => [String(p.title || '').trim().toLowerCase(), p]));
    const orders = parcels.map(p => ({
        order_number: p.order_number,
        items: (p.items || []).map(it => ({
            ...it,
            shopify_product_id: it.shopify_product_id || byTitle.get(String(it.title || '').trim().toLowerCase())?.shopify_id || null,
        })),
    }));
    return group(orders, period);
}

/** One row per type + design + colour + size from [{ order_number, items }]. */
async function group(orders, { from, to, label, note } = {}) {
    const index = await inv.productIndex();
    // Made by Myxture and delivered finished — nothing for our print floor to do.
    const outsourced = await myxture.productIds();

    const groups = new Map();
    for (const order of orders) {
        for (const item of order.items || []) {
            const qty = parseInt(item.quantity, 10) || 0;
            if (qty <= 0) continue;
            if (outsourced.has(String(item.shopify_product_id))) continue;
            const product = index.get(String(item.shopify_product_id));
            const parts = inv.splitVariant(item.variant);
            const type = TYPE_LABEL[inv.blankTypeFor(product)] || 'Other';
            const edition = item.title || '—';
            const color = parts?.color || (item.variant || '').trim() || '—';
            const size = parts?.size || 'One size';

            const key = `${type}|${edition}|${color}|${size}`;
            const g = groups.get(key) || {
                type, edition, color, size, qty: 0, orders: [],
                // Kept so the group can be matched against the RTO shelf afterwards — the shelf is
                // keyed by variant id where there is one, and by product + variant text otherwise.
                shopify_variant_id: item.shopify_variant_id || null,
                shopify_product_id: item.shopify_product_id || null,
                variant: item.variant || '',
            };
            g.qty += qty;
            if (!g.orders.includes(order.order_number)) g.orders.push(order.order_number);
            groups.set(key, g);
        }
    }

    // What is already in the building. A garment that came back and can go straight out again is
    // the one thing on this list that must not be printed, so it is answered here rather than left
    // to whoever happens to remember the shelf exists.
    const shelf = inv.availabilityIndex(await inv.rtoAvailable());
    for (const g of groups.values()) {
        const hit = inv.matchLine(g, shelf);
        // What to fetch, not what the shelf holds: a shelf with four of something an order needs
        // two of still only saves two.
        g.rto = hit ? Math.min(hit.available, g.qty) : 0;
        g.rto_available = hit ? hit.available : 0;
    }

    // Read down the page the way the floor works: a garment type at a time, then the design, then
    // its colours, then sizes in wearing order.
    const rows = [...groups.values()].sort((a, b) =>
        a.type.localeCompare(b.type)
        || a.edition.localeCompare(b.edition)
        || a.color.localeCompare(b.color)
        || SIZE_RANK(a.size) - SIZE_RANK(b.size));

    return {
        rows,
        summary: {
            orders: orders.length,
            units: rows.reduce((n, r) => n + r.qty, 0),
            lines: rows.length,
            editions: new Set(rows.map(r => `${r.type}|${r.edition}`)).size,
            // How much of the work is already done, sitting on a shelf.
            from_shelf: rows.reduce((n, r) => n + r.rto, 0),
        },
        period: { from: from || null, to: to || null, label: label || null, note: note || null },
    };
}

const COLUMNS = ['Product type', 'Edition', 'Colour', 'Size', 'Qty', 'From RTO shelf', 'To print', 'Orders'];
const toRow = (r) => [r.type, r.edition, r.color, r.size, r.qty, r.rto, r.qty - r.rto, r.orders.join(' ')];

module.exports = { build, buildForShipments, buildForItems, COLUMNS, toRow, TYPE_LABEL, SIZE_RANK };
