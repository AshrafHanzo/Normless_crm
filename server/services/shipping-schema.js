/**
 * Shipping with Delhivery from the CRM: the shipments, the pickups booked, the jobs run, and the
 * settings that drive them.
 *
 * `shipments` holds every Delhivery waybill we know about: the ones the CRM created, and the ones
 * created in the Delhivery portal (or by its Shopify channel), which the tracking sync finds by
 * order number. One row per waybill, so an order that was auto-cancelled and created again has two
 * rows, the old one pointing at the new one.
 *
 * Safe to run on every start. Granting the new permissions to owners and admins happens once, on
 * the start that adds the columns.
 */

const db = require('../db/connection');

const DEFAULT_SETTINGS = {
    // Delhivery's own name for the warehouse. Taken from tracking (every shipment carries it), so
    // this is only the fallback before any shipment has been seen.
    pickup_location: 'Normless Warehouse',
    origin_pincode: '',                      // optional: only the charge estimate needs it
    return_address: { name: '', address: '', city: '', state: '', pincode: '', phone: '' },
    seller_name: 'Normless',
    default_mode: 'Surface',
    // Products or product types that always ship Express (air): [{ match, value, label }].
    mode_rules: [],
    // Packaging the warehouse uses. `pack_g` is the empty packaging; `max_items` is how many pieces
    // fit. Which one an order gets comes from the packing rules below.
    boxes: [
        { key: 'poly_s', name: 'Small polybag', kind: 'polybag', l: 30, b: 25, h: 3, pack_g: 20, max_items: 2 },
        { key: 'poly_l', name: 'Large polybag', kind: 'polybag', l: 40, b: 35, h: 5, pack_g: 30, max_items: 4 },
        { key: 'box_m', name: 'Medium box', kind: 'box', l: 30, b: 25, h: 10, pack_g: 150, max_items: 4 },
        { key: 'box_l', name: 'Large box', kind: 'box', l: 40, b: 30, h: 15, pack_g: 250, max_items: 8 },
    ],
    default_box: 'poly_s',          // for products no rule mentions
    default_item_g: 300,            // per piece, when Shopify has no weight for the variant
    // Rules for whole orders, checked first, top to bottom; the first that fits decides.
    // [{ label, when: [{ match: 'type'|'product', value, label, min_qty }], items_min, items_max, box, weight_g }]
    combo_rules: [],
    // [{ match: 'type' | 'product', value: 'Hoodie' | '<product id>', label, box, item_g }]
    // A product rule beats a type rule.
    pack_rules: [],
    // What happens around a shipment.
    shopify_fulfil: true,           // mark the order fulfilled in Shopify with the AWB
    sync_enabled: true,             // pull tracking from Delhivery on a timer
    sync_days: 120,                 // how far back to look for orders shipped from the portal
    auto_pickup: false,             // book the daily pickup automatically
    pickup_time: '18:00:00',
    // Alerts
    alert_risk_days: 2,             // waiting for pickup longer than this is "at risk"
    alert_whatsapp: false,
    ops_phone: '',
    // Shiprocket: orders Delhivery can't take go out through its bulk upload.
    shiprocket_order_prefix: 'SR',      // goes before the order number on the sheet: Shiprocket refuses ids it already has (its Shopify copy)
    shiprocket_order_tag: 'CRMSR',      // Order Tag on the sheet, to filter these orders in Shiprocket and manifest them together
    shiprocket_pickup_id: '39981639',   // the "Pickup Address Id" of warehouse-1 in Shiprocket
};

async function ensureShippingSchema() {
    try {
        const hadPerm = !!(await db.query(
            `SELECT 1 FROM information_schema.columns WHERE table_name = 'admin_users' AND column_name = 'can_view_shipping'`)).rows[0];

        await db.exec(`
            -- Seeing shipments, and acting on them (creating, cancelling, booking pickups, failed
            -- deliveries). Acting spends money on the Delhivery wallet, so it is its own grant.
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_shipping BOOLEAN DEFAULT false;
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_manage_shipping BOOLEAN DEFAULT false;

            CREATE TABLE IF NOT EXISTS shipments (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                awb TEXT NOT NULL UNIQUE,
                order_number TEXT,              -- "#13584", as Shopify names it
                delhivery_order TEXT,           -- the order id sent to Delhivery ("#13584-R1" for a re-create)
                shopify_order_id TEXT,
                created_via TEXT NOT NULL DEFAULT 'crm',   -- crm | portal
                -- Where the parcel is, as Delhivery last said, and our bucket for it.
                bucket TEXT NOT NULL DEFAULT 'waiting_pickup',
                status_type TEXT,               -- UD, DL, RT, CN, PP, PU
                status TEXT,                    -- Manifested, Not Picked, In Transit, Pending, Dispatched, Delivered, RTO …
                status_code TEXT,               -- NSL: X-UCI, FMEOD-152, EOD-11 …
                instructions TEXT,
                status_location TEXT,
                status_at TIMESTAMP,
                scans JSONB,
                -- The parcel.
                payment_mode TEXT,              -- COD | Prepaid
                cod_amount NUMERIC(12,2),
                total_amount NUMERIC(12,2),
                box TEXT,
                weight_g INTEGER,
                length_cm NUMERIC(8,2), width_cm NUMERIC(8,2), height_cm NUMERIC(8,2),
                shipping_mode TEXT,
                products_desc TEXT,
                consignee_name TEXT,
                consignee_city TEXT,
                consignee_state TEXT,
                consignee_pincode TEXT,
                destination TEXT,
                pickup_location TEXT,
                charge_estimate NUMERIC(10,2),
                -- Dates from Delhivery.
                manifested_at TIMESTAMP,
                picked_up_at TIMESTAMP,
                expected_delivery TIMESTAMP,
                delivered_at TIMESTAMP,
                rto_started_at TIMESTAMP,
                first_attempt_at TIMESTAMP,
                -- Failed deliveries.
                ndr_attempts INTEGER DEFAULT 0,
                ndr_reason TEXT,
                ndr_action TEXT,
                ndr_action_at TIMESTAMP,
                ndr_action_by TEXT,
                -- Cancellation. cancel_kind is 'manual' when someone here cancelled it, 'auto' when
                -- Delhivery did. An auto-cancel stays on the list until it is re-created or marked
                -- as not shipping (cancel_handled).
                cancelled_at TIMESTAMP,
                cancel_kind TEXT,
                cancel_handled TEXT,            -- recreated | not_shipping
                cancel_handled_by TEXT,
                cancel_handled_at TIMESTAMP,
                recreated_from TEXT,            -- the AWB this one replaced
                recreated_as TEXT,              -- the AWB that replaced this one
                at_risk_alerted_at TIMESTAMP,
                -- Shopify.
                shopify_fulfilled BOOLEAN DEFAULT false,
                shopify_error TEXT,
                label_url TEXT,
                created_by TEXT,
                last_tracked_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- forward = to the customer; return = a return or exchange pickup from the customer
            -- (Delhivery's OrderType "Pickup"). NULL until tracking has said which.
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS direction TEXT;
            -- When the bell was told about this auto-cancel (once per cancel).
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS cancel_alerted_at TIMESTAMP;
            -- shopify: an order's shipment; manual: typed in (a replacement, a marketing parcel, a
            -- support re-send). source_ref says where a manual one came from: support:<ticket id>,
            -- marketing:<order id>.
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'shopify';
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS source_ref TEXT;
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS consignee_phone TEXT;
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS consignee_address TEXT;
            -- When the customer was sent the new tracking number after a re-create.
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS customer_notified_at TIMESTAMP;
            CREATE INDEX IF NOT EXISTS shipments_source_ref_idx ON shipments (source_ref);
            -- What Delhivery weighed it at, and the CRM's estimate of the freight (from Delhivery's
            -- rate calculator: the wallet itself isn't open to the API).
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS charged_weight_g INTEGER;
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS charge_zone TEXT;
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS charge_cod NUMERIC(10,2);
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS charge_checked_at TIMESTAMP;
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS pieces INTEGER;
            -- Delivery details changed in the CRM for an order that has no AWB yet (a wrong phone,
            -- a new address, a different size). Used instead of Shopify's when the AWB is made.
            CREATE TABLE IF NOT EXISTS shipping_overrides (
                order_number TEXT PRIMARY KEY,
                name TEXT, phone TEXT, address TEXT, city TEXT, state TEXT, pincode TEXT,
                products_desc TEXT, note TEXT,
                updated_by TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- Surface or Express chosen for one order by the team, over the Express rules.
            ALTER TABLE shipping_overrides ADD COLUMN IF NOT EXISTS shipping_mode TEXT;
            ALTER TABLE shipping_overrides ADD COLUMN IF NOT EXISTS quantity INTEGER;
            -- What the courier is to collect, changed by hand (an amount dispute). 0 = prepaid. NULL = Shopify's.
            ALTER TABLE shipping_overrides ADD COLUMN IF NOT EXISTS collect_amount NUMERIC;
            -- Packed: the packing bench scanned this AWB (Ready to ship → Packed → Ready for pickup).
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS packed_at TIMESTAMPTZ;
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS packed_by TEXT;
            -- Moved back from Ready for pickup to Ready to ship in the CRM (Delhivery's API can't cancel
            -- a booked pickup, so their status still says pickup scheduled). Cleared by the next booking.
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS back_to_ready_at TIMESTAMPTZ;
            ALTER TABLE shipments ADD COLUMN IF NOT EXISTS back_to_ready_by TEXT;
            DO $pk$ BEGIN
                IF to_regclass('packed_orders') IS NOT NULL THEN
                    UPDATE shipments s SET packed_at = p.packed_at, packed_by = p.packed_by
                      FROM packed_orders p WHERE p.awb = s.awb AND s.packed_at IS NULL;
                END IF;
            END $pk$;

            -- Delhivery order ids for manual shipments: M1001, M1002…
            CREATE SEQUENCE IF NOT EXISTS shipments_manual_seq START 1001;
            CREATE INDEX IF NOT EXISTS shipments_order_idx ON shipments (order_number);
            CREATE INDEX IF NOT EXISTS shipments_bucket_idx ON shipments (bucket);
            CREATE INDEX IF NOT EXISTS shipments_created_idx ON shipments (created_at DESC);

            -- Pickups booked from the CRM. Delhivery has no API to list pickups, so what the CRM
            -- booked is all it can show, and what each one took is worked out from tracking.
            CREATE TABLE IF NOT EXISTS shipping_pickups (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                pickup_id TEXT,
                pickup_date DATE NOT NULL,
                pickup_time TEXT,
                location TEXT,
                expected_count INTEGER,
                awbs TEXT[] DEFAULT '{}',       -- what was waiting when it was booked
                status TEXT DEFAULT 'scheduled',
                response JSONB,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Every bulk action and automatic job, with what failed and why.
            CREATE TABLE IF NOT EXISTS shipping_jobs (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                kind TEXT NOT NULL,             -- create | recreate | cancel | pickup | ndr | sync | edit
                title TEXT,
                actor TEXT,
                status TEXT DEFAULT 'running',  -- running | done | done_with_errors | failed
                total INTEGER DEFAULT 0,
                ok INTEGER DEFAULT 0,
                failed INTEGER DEFAULT 0,
                summary TEXT,
                errors JSONB DEFAULT '[]',      -- [{ order_number, awb, error, fixed }]
                started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                finished_at TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS shipping_jobs_started_idx ON shipping_jobs (started_at DESC);
            -- A failed job someone has seen and dismissed from the Shipping page.
            ALTER TABLE shipping_jobs ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMP;

            -- Orders Delhivery refused because it doesn't deliver to the pincode. They stay on the
            -- Shipping page's "Non-serviceable pincodes" tab until a new AWB is made for the order
            -- or someone records how it went out instead.
            CREATE TABLE IF NOT EXISTS shipping_unserviceable (
                order_number TEXT PRIMARY KEY,
                pincode TEXT,
                error TEXT,
                shipment_id INTEGER,            -- the cancelled parcel it was a re-create of, if any
                job_id INTEGER,
                first_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                last_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                last_by TEXT,
                resolved_at TIMESTAMP,
                resolved_by TEXT,
                resolution TEXT                 -- 'shipped' (a new AWB) or the team's note
            );
            -- 'pincode' = Delhivery doesn't serve it; 'other' = Delhivery refused the order for another reason.
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'pincode';
            -- When the order was put in a Shiprocket bulk-upload sheet, and by whom.
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS shiprocket_at TIMESTAMP;
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS shiprocket_by TEXT;
            -- What Shiprocket's own orders export said: new (fetched, not shipped) · shipped · self (fulfilled outside) · canceled · none.
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS sr_state TEXT;
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS sr_status TEXT;
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS sr_courier TEXT;
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS sr_awb TEXT;
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS sr_checked_at TIMESTAMP;
            -- Orders Shiprocket's own export says it shipped (any courier of its): they never show as Pending AWB or get stock.
            CREATE TABLE IF NOT EXISTS shiprocket_orders (
                order_number TEXT PRIMARY KEY,
                state TEXT NOT NULL DEFAULT 'shipped',
                status TEXT,
                courier TEXT,
                awb TEXT,
                seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- Shiprocket's shipment id: what its label call takes.
            ALTER TABLE shiprocket_orders ADD COLUMN IF NOT EXISTS shipment_id BIGINT;
            -- Cancelled and refunded from this list: running (claimed, so it can't be done twice) · done.
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS cancel_state TEXT;
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS cancel_refund_amount NUMERIC(12,2);
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS cancel_refund_id TEXT;
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS cancel_shopify TEXT;
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS cancel_notice TEXT;       -- sent · failed · skipped
            ALTER TABLE shipping_unserviceable ADD COLUMN IF NOT EXISTS cancel_notice_error TEXT;
            -- Refusals from before this list existed (the last 30 days of job errors).
            INSERT INTO shipping_unserviceable (order_number, pincode, error, job_id, first_at, last_at, last_by)
            SELECT DISTINCT ON (e->>'order_number') e->>'order_number', substring(e->>'error' from '([0-9]{6})'), LEFT(e->>'error', 400),
                   j.id, j.started_at, j.started_at, j.actor
              FROM shipping_jobs j, jsonb_array_elements(COALESCE(j.errors, '[]'::jsonb)) e
             WHERE j.started_at > NOW() - INTERVAL '30 days' AND e->>'order_number' IS NOT NULL
               AND e->>'error' ~* 'non[ -]?serviceable'
             ORDER BY e->>'order_number', j.started_at DESC
            ON CONFLICT (order_number) DO NOTHING;
            UPDATE shipping_unserviceable u SET shipment_id = (
                SELECT s.id FROM shipments s WHERE s.order_number = u.order_number AND COALESCE(s.direction, 'forward') = 'forward'
                  AND s.created_at <= u.last_at ORDER BY s.created_at DESC LIMIT 1)
             WHERE u.shipment_id IS NULL;

            CREATE TABLE IF NOT EXISTS shipping_settings (
                id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
                data JSONB NOT NULL DEFAULT '{}',
                updated_by TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await db.query(`INSERT INTO shipping_settings (id, data) VALUES (1, $1) ON CONFLICT (id) DO NOTHING`,
            [JSON.stringify(DEFAULT_SETTINGS)]);
        // 45 days left most of the portal's history out of the counts; look back four months.
        await db.query(`UPDATE shipping_settings SET data = jsonb_set(data, '{sync_days}', '120') WHERE id = 1 AND data->>'sync_days' = '45'`);
        // Not Picked became Cancelled on 2026-11-23. The ones already known were reported then, so
        // they don't ping the bell again as the first sync re-files them (done once).
        const flag = await db.query(`UPDATE shipping_settings SET data = data || '{"xpnp_backlog_quiet": true}'
                                      WHERE id = 1 AND NOT (data ? 'xpnp_backlog_quiet') RETURNING id`);
        if (flag.rows[0]) await db.query(`UPDATE shipments SET cancel_alerted_at = CURRENT_TIMESTAMP WHERE status_code = 'X-PNP' AND cancel_alerted_at IS NULL`);

        if (!hadPerm) {
            await db.query(`UPDATE admin_users SET can_view_shipping = true, can_manage_shipping = true
                             WHERE role IN ('owner','admin')`);
        }
    } catch (err) {
        console.error('ensureShippingSchema error:', err.message);
    }
}

module.exports = { ensureShippingSchema, DEFAULT_SETTINGS };
