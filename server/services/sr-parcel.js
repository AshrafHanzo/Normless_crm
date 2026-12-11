/**
 * An order's Shiprocket parcel, in the shape of a `shipments` row, so tickets, the AI agents and the
 * ticket review see it the way they see Delhivery's. Shiprocket parcels live in shiprocket_orders.
 */
const db = require('../db/connection');

const trackUrl = (awb) => `https://shiprocket.co/tracking/${encodeURIComponent(awb)}`;

/** Shiprocket's status words → the CRM's buckets. Null for a cancelled shipment. */
function bucketOf(status) {
    const s = String(status || '').trim().toUpperCase();
    if (s.startsWith('CANCEL')) return null;
    if (/^(RTO|RETURN).*DELIVERED/.test(s)) return 'rto_returned';
    if (/^(RTO|RETURN)/.test(s)) return 'rto_transit';
    if (s.startsWith('DELIVERED')) return 'delivered';
    if (s.startsWith('OUT FOR DELIVERY')) return 'out_for_delivery';
    if (/^(PICKED UP|SHIPPED|IN TRANSIT|REACHED|MISROUTED|DELAYED|UNDELIVERED)/.test(s)) return 'in_transit';
    if (/^(LOST|DAMAGED|DESTROYED)/.test(s)) return 'lost';
    return 'waiting_pickup';
}

async function srParcel(orderNumber) {
    if (!orderNumber) return null;
    // No shiprocket_orders table (an old copy of the database) means no Shiprocket parcels.
    const r = (await db.query('SELECT * FROM shiprocket_orders WHERE order_number = $1', [orderNumber])
        .catch(() => ({ rows: [] }))).rows[0];
    const bucket = r?.awb ? bucketOf(r.status) : null;
    if (!bucket) return null;
    return {
        awb: r.awb, order_number: r.order_number, direction: 'forward', bucket, status: r.status,
        courier: r.courier || null, carrier: 'shiprocket', tracking_url: trackUrl(r.awb), made_at: r.seen_at,
        label: `Shiprocket${r.courier ? ` · ${r.courier}` : ''}`, picked: bucket !== 'waiting_pickup',
    };
}

module.exports = { srParcel, bucketOf, trackUrl };
