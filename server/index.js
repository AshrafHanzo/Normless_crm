const express = require('express');
const fs = require('fs');
const cors = require('cors');
const path = require('path');
const dotenv = require('dotenv');
const db = require('./db/connection');

// Load .env from the root directory
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const app = express();
// share.normless.store answers only what is shared with customers and vendors (utils/public-urls).
app.use(require('./utils/public-urls').shareGuard());
const PORT = process.env.PORT || 5000;

// Middleware
// Content-Disposition is not a CORS-safelisted header, so without this a cross-origin download
// (the Vite dev server talking to :5001) cannot read the filename we set and falls back to a
// generic one. Same-origin in production never noticed.
app.use(cors({ exposedHeaders: ['Content-Disposition'] }));
// The scheduled Claude run posts each morning's marketing report here with a shared key. It is
// mounted ahead of express.json below because it brings its own, larger body limit — the app-wide
// parser would otherwise refuse a report over 100kb before the route ever saw it.
app.use('/api/marketing/reports/ingest', require('./routes/marketing-reports').ingest);
// Team guides bring their own parser too: a replaced guide is a whole HTML page.
app.use('/api/guides', require('./middleware/auth'), require('./routes/guides'));
// Stash the raw bytes alongside the parsed body — the Razorpay webhook needs to HMAC-verify
// the exact raw payload against its signature header, which is lost once JSON.parse runs.
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
 
// LOUD LOGGER
app.use((req, res, next) => {
    const log = `🚀 [HIT] ${req.method} ${req.url} (Path: ${req.path}) at ${new Date().toISOString()}\n`;
    try {
        const logPath = path.join(__dirname, 'debug.log');
        fs.appendFileSync(logPath, log);
    } catch (e) {
        console.error('Logging failed:', e.message);
    }
    console.log(log);
    next();
});

// Auth middleware
const authMiddleware = require('./middleware/auth');

/**
 * What the packer has to read off the screen to pull the right garment: the colour and the size.
 *
 * Both live in the variant Shopify sends ("Green / 2XL"). `options` carries the line's custom
 * properties instead, which for most orders is an empty array — and an empty array is truthy, so
 * the old "fill these in if there are no options" test never fired and every scanned order showed
 * its specs blank. Properties whose name starts with an underscore are apps talking to themselves
 * (the upsell funnel writes two per line) and are not for the bench.
 */
function specsFor(item) {
    const parts = String(item.variant || '').split('/').map(p => p.trim()).filter(Boolean);
    const specs = [];
    if (parts.length >= 2) {
        specs.push({ name: 'Color', value: parts[0] }, { name: 'Size', value: parts.slice(1).join(' / ') });
    } else if (parts.length === 1 && parts[0].toLowerCase() !== 'default') {
        // One-part variants are accessories and the like — "Default" says nothing worth printing.
        specs.push({ name: 'Variant', value: parts[0] });
    }
    for (const opt of item.options || []) {
        if (!opt?.name || String(opt.name).startsWith('_')) continue;
        if (opt.value == null || opt.value === '' || opt.value === 'N/A') continue;
        specs.push({ name: opt.name, value: String(opt.value) });
    }
    return specs;
}

// --- THE VIP SCANNER ROUTE (HARDCODED HERE FOR MAX RELIABILITY) ---
app.get('/api/scanner/lookup/:id', authMiddleware, async (req, res) => {
    const id = req.params.id;
    console.log(`🎯 [VIP SCAN HIT] Looking for order: "${id}"`);
    
    try {
        // Which parcel the code means: an AWB, a re-made "13584A", a support "13584S", a manual or
        // marketing "M1001", or an order number. Each is packed and counted on its own.
        let parcel = null;
        try { parcel = await require('./routes/packing').resolveParcel(id); } catch (e) { console.error('parcel resolve failed:', e.message); }
        // A manual or marketing parcel has no Shopify order: shown from the shipment itself.
        if (parcel && !parcel.order && parcel.ship) {
            const s = parcel.ship;
            const st = await require('./services/shipping').statusOf({ awbs: [s.awb] }).catch(() => ({ by_awb: {} }));
            return res.json({
                id: `parcel-${s.id}`, order_number: parcel.ref, first_name: s.consignee_name || '', last_name: '',
                created_at: s.created_at, fulfillment_status: 'UNFULFILLED', total_price: s.total_amount,
                line_items: [{ title: s.products_desc || 'Parcel', quantity: Number(s.pieces) || 1, variant: '', options: [] }],
                rto_matches: [], packed: await require('./routes/packing').packedRow(parcel.ref),
                shipment: st.by_awb[s.awb] || null,
                parcel: { ref: parcel.ref, kind: parcel.kind, awb: s.awb, source_ref: s.source_ref }, parcel_warning: parcel.warning,
            });
        }
        // Search logic (Try exact, then try with/without #)
        let order = await db.prepare(`
            SELECT o.*, c.first_name, c.last_name, c.email as customer_email
            FROM orders o
            LEFT JOIN customers c ON o.customer_shopify_id = c.shopify_id
            WHERE o.order_number = ?
        `).get(id);

        if (!order && parcel?.order) {
            order = await db.prepare(`
                SELECT o.*, c.first_name, c.last_name, c.email as customer_email
                FROM orders o
                LEFT JOIN customers c ON o.customer_shopify_id = c.shopify_id
                WHERE o.order_number = ?
            `).get(parcel.order.order_number);
        }
        // A Delhivery label carries the AWB, not the order number: find the order through it.
        let scannedShipment = null;
        if (!order && /^\d{10,16}$/.test(id)) {
            scannedShipment = (await db.query('SELECT order_number FROM shipments WHERE awb = $1', [id])).rows[0] || null;
            if (scannedShipment?.order_number) {
                order = await db.prepare(`
                    SELECT o.*, c.first_name, c.last_name, c.email as customer_email
                    FROM orders o
                    LEFT JOIN customers c ON o.customer_shopify_id = c.shopify_id
                    WHERE o.order_number = ?
                `).get(scannedShipment.order_number);
            }
        }

        if (!order) {
            const altId = id.startsWith('#') ? id.substring(1) : `#${id}`;
            order = await db.prepare(`
                SELECT o.*, c.first_name, c.last_name, c.email as customer_email
                FROM orders o
                LEFT JOIN customers c ON o.customer_shopify_id = c.shopify_id
                WHERE o.order_number = ?
            `).get(altId);
        }

        if (order) {
            // Dynamically fetch product images for the line items
            try {
                let lineItems = JSON.parse(order.line_items_json || '[]');
                const token = process.env.SHOPIFY_ACCESS_TOKEN;
                const domain = process.env.SHOPIFY_STORE_DOMAIN;
                
                if (token && domain) {
                    let updated = false;
                    for (let li of lineItems) {
                        console.log(`Checking image for: ${li.title}`);
                        // Fetch if main image is missing OR if gallery (all_images) is empty
                        if ((!li.image || !li.all_images || li.all_images.length === 0) && li.title) {
                            const url = `https://${domain}/admin/api/2026-04/products.json?title=${encodeURIComponent(li.title)}`;
                            const pRes = await fetch(url, { headers: { 'X-Shopify-Access-Token': token } });
                            if (pRes.ok) {
                                const pData = await pRes.json();
                                console.log(`API returned ${pData.products?.length || 0} products`);
                                if (pData.products && pData.products.length > 0) {
                                    const prod = pData.products[0];
                                    if (prod.image) {
                                        li.image = prod.image.src;
                                        updated = true;
                                    }
                                    if (prod.images && prod.images.length > 0) {
                                        // Extract color from variant title (e.g. "Black / M" -> "Black")
                                        const colorPart = li.variant ? li.variant.split(' / ')[0].trim().toLowerCase() : '';
                                        const knownColors = ['black', 'white', 'beige', 'brown', 'blue', 'green', 'red', 'grey', 'yellow', 'pink', 'purple', 'orange', 'navy'];

                                        li.all_images = prod.images
                                            .filter(img => {
                                                // 1. Check if image is explicitly linked to this variant ID
                                                if (li.shopify_variant_id && img.variant_ids && img.variant_ids.includes(li.shopify_variant_id)) return true;

                                                // 2. Check if image alt text matches the color
                                                const alt = img.alt ? img.alt.toLowerCase().trim() : '';
                                                if (colorPart && alt === colorPart) return true;

                                                // 3. If image has a different color in alt text, exclude it
                                                const hasOtherColor = knownColors.some(c => c !== colorPart && alt.includes(c));
                                                if (hasOtherColor) return false;

                                                // 4. If no color information, include it (e.g. size charts, generic close-ups)
                                                return true;
                                            })
                                            .map(img => img.src);

                                        updated = true;
                                        console.log(`Set ${li.all_images.length} filtered images for gallery (Color: ${colorPart})`);
                                    }
                                }
                            } else {
                                console.log(`API Error: ${pRes.status}`);
                            }
                        }
                    }
                    
                    if (updated) {
                        order.line_items_json = JSON.stringify(lineItems);
                        await db.prepare('UPDATE orders SET line_items_json = ? WHERE id = ?').run(order.line_items_json, order.id);
                        console.log('Saved updated line_items_json to DB');
                    }
                } else {
                    console.log('Missing token or domain for dynamic fetch');
                }
            } catch (imgErr) {
                console.error('Failed to fetch images dynamically:', imgErr.message);
            }

            // Process Line Items (Parse JSON and format variants for the UI)
            if (order.line_items_json) {
                try {
                    const rawItems = JSON.parse(order.line_items_json);
                    order.line_items = rawItems.map(item => ({ ...item, options: specsFor(item) }));
                } catch (e) {
                    order.line_items = [];
                }
            }
            // Does the RTO shelf already hold one of these? Asked here rather than from the page,
            // because the packer scanning to dispatch may not have inventory access at all — and
            // this is the last moment before a fresh garment is printed for nothing.
            try {
                const inv = require('./services/inventory');
                order.rto_matches = await inv.rtoForOrderNumber(order.order_number);
            } catch (rtoErr) {
                console.error('RTO check failed:', rtoErr.message);
                order.rto_matches = [];
            }

            // Has this parcel already gone out? Said on the lookup so a second scan of the same
            // label shows who packed it instead of quietly logging a dispatch twice.
            try {
                order.packed = await require('./routes/packing').packedRow(order.order_number);
            } catch (packErr) {
                console.error('packed lookup failed:', packErr.message);
                order.packed = null;
            }

            // Where its Delhivery parcel stands, so a cancelled label is caught at the packing table
            // rather than at the pickup. The scanned AWB if a label was scanned, else the order's.
            try {
                const st = await require('./services/shipping').statusOf({ awbs: /^\d{10,16}$/.test(id) ? [id] : [], orders: [order.order_number] });
                order.shipment = st.by_awb[id] || st.by_order[order.order_number] || null;
                if (st.by_awb[id] && st.by_order[order.order_number] && st.by_order[order.order_number].awb !== id) order.shipment.current = st.by_order[order.order_number];
            } catch (shipErr) {
                console.error('shipment status failed:', shipErr.message);
                order.shipment = null;
            }

            // The parcel scanned (re-made, support…): its own packed line, status and warning.
            if (parcel) {
                const s = parcel.ship;
                order.parcel = { ref: parcel.ref, kind: parcel.kind, awb: s?.awb || null, source_ref: s?.source_ref || null, products: s?.products_desc || null };
                order.parcel_warning = parcel.warning;
                order.shiprocket = parcel.sr ? { awb: parcel.sr.awb, courier: parcel.sr.courier, status: parcel.sr.status } : null;
                if (parcel.kind !== 'order') {
                    try { order.packed = await require('./routes/packing').packedRow(parcel.ref); } catch { /* keep the order's */ }
                    if (s?.awb) {
                        try {
                            const st = await require('./services/shipping').statusOf({ awbs: [s.awb] });
                            if (st.by_awb[s.awb]) order.shipment = st.by_awb[s.awb];
                        } catch { /* keep the order's */ }
                    }
                }
            }
            console.log(`✅ [FOUND] Order ${order.order_number}${parcel && parcel.ref !== order.order_number ? ` (parcel ${parcel.ref})` : ''} with ${(order.line_items || []).length} items`);
            return res.json(order);
        } else {
            console.log(`❌ [NOT FOUND] No order matches "${id}"`);
            return res.status(404).json({ error: `Order "${id}" not found in local database.` });
        }
    } catch (err) {
        console.error('🔥 [DB ERROR]', err);
        res.status(500).json({ error: 'Database error' });
    }
});

// Routes
const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const customerRoutes = require('./routes/customers');
const orderRoutes = require('./routes/orders');
const interactionRoutes = require('./routes/interactions');
const dashboardRoutes = require('./routes/dashboard');
const syncRoutes = require('./routes/sync');
const invoiceRoutes = require('./routes/invoices');
const crewfitRoutes = require('./routes/crewfit');
const crewfitQuotesRoutes = require('./routes/crewfit-quotes');
const { convertQuoteToOrder } = crewfitQuotesRoutes;
const razorpayConfig = require('./config/razorpay');
const crewfitPaymentsRoutes = require('./routes/crewfit-payments');
const { settlePayment } = crewfitPaymentsRoutes;
const crewfitCustomersRoutes = require('./routes/crewfit-customers');
const vendorOrderRoutes = require('./routes/vendor-orders');
const marketingRoutes = require('./routes/marketing');
const marketingSampleRoutes = require('./routes/marketing-samples');
const offlineSalesRoutes = require('./routes/offline-sales');

// Public routes
app.use('/api/auth', authRoutes);

// Razorpay webhook — unauthenticated (Razorpay calls this directly, not a logged-in CRM user),
// so it's registered ahead of the authMiddleware-gated /api/crewfit mount below. Verifies the
// HMAC signature itself instead of relying on a bearer token. On a paid payment link, marks the
// quote Paid and auto-creates the real order from it.
app.post('/api/crewfit/webhooks/razorpay', async (req, res) => {
    const crypto = require('crypto');
    try {
        // Must be the secret for the active mode — a Test-mode webhook is signed with the
        // Test secret and would fail verification against the Live one.
        const secret = razorpayConfig.webhookSecret;
        const signature = req.headers['x-razorpay-signature'];
        if (!secret || !signature || !req.rawBody) return res.status(400).json({ error: 'Missing webhook secret/signature' });
        const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
        if (expected !== signature) return res.status(400).json({ error: 'Invalid signature' });

        const event = req.body;
        if (event.event !== 'payment_link.paid') return res.json({ received: true });

        const linkId = event.payload?.payment_link?.entity?.id;
        if (!linkId) return res.json({ received: true });
        const rzpPaymentId = event.payload?.payment?.entity?.id;

        // Normless's ₹198 manual-exchange fee links (same Razorpay account): raise the exchange ticket.
        if (await require('./services/exchange-fee').fromWebhook(linkId, rzpPaymentId)) return res.json({ received: true });

        // Order payments (advance / balance / custom) — settling one moves the order's
        // payment_status and, where relevant, its pipeline status.
        const pr = await db.query('SELECT * FROM crewfit_payments WHERE razorpay_payment_link_id = $1', [linkId]);
        if (pr.rows[0]) {
            const result = await settlePayment(pr.rows[0], { razorpayPaymentId: rzpPaymentId });
            if (result.alreadySettled) console.log(`↩️  Razorpay re-delivery for payment #${pr.rows[0].id} — already settled`);
            return res.json({ received: true });
        }

        const qr = await db.query('SELECT * FROM crewfit_quotes WHERE razorpay_payment_link_id = $1', [linkId]);
        const quote = qr.rows[0];
        if (!quote || quote.converted_order_id) return res.json({ received: true }); // already converted / unknown link

        quote.status = 'Paid'; // so convertQuoteToOrder marks the resulting order Fully Paid
        const orderId = await convertQuoteToOrder(quote);

        await db.query(
            `UPDATE crewfit_quotes SET status = 'Paid', converted_order_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
            [orderId, quote.id]
        );

        console.log(`✅ Razorpay payment_link.paid — quote #${quote.id} converted to order #${orderId}`);
        res.json({ received: true });
    } catch (err) {
        console.error('Razorpay webhook error:', err);
        res.status(500).json({ error: 'Webhook processing failed' });
    }
});

// Admin routes (require auth)
app.use('/api/admin', authMiddleware, adminRoutes);

// Protected routes
app.use('/api/customers', authMiddleware, customerRoutes);
app.use('/api/orders', authMiddleware, orderRoutes);
app.use('/api/interactions', authMiddleware, interactionRoutes);
app.use('/api/dashboard', authMiddleware, dashboardRoutes);
app.use('/api/sync', authMiddleware, syncRoutes);
app.use('/api/invoices', authMiddleware, invoiceRoutes);
app.use('/api/crewfit/quotes', authMiddleware, crewfitQuotesRoutes);
app.use('/api/crewfit/payments', authMiddleware, crewfitPaymentsRoutes);
app.use('/api/crewfit/customers', authMiddleware, crewfitCustomersRoutes);
// Vendor orders are shared by both brands now; the old Crewfit address still answers.
app.use(['/api/vendor-orders', '/api/crewfit/vendor-orders'], authMiddleware, vendorOrderRoutes);
app.use('/api/crewfit/invoices', authMiddleware, require('./routes/crewfit-invoices'));
// The catalogue PDF customers are sent, and the sample photo library behind it. Mounted above
// the general crewfit router for the same reason marketing/samples is: that one owns
// '/api/crewfit/*' and would answer for these paths itself.
app.use('/api/crewfit/catalog', authMiddleware, require('./routes/crewfit-catalog'));
// The design studio: a logo in, a stitch file out. Proxies to the converter on localhost.
app.use('/api/crewfit/embroidery', authMiddleware, require('./routes/embroidery'));
app.use('/api/inventory', authMiddleware, require('./routes/inventory'));
app.use('/api/crewfit', authMiddleware, crewfitRoutes);
// Mounted before the marketing router: that one owns '/api/marketing/*' and would answer for
// /samples itself, with a 404 from inside its own route table.
app.use('/api/marketing/samples', authMiddleware, marketingSampleRoutes);
app.use('/api/marketing/reports', authMiddleware, require('./routes/marketing-reports'));
app.use('/api/marketing', authMiddleware, marketingRoutes);
app.use('/api/offline-sales', authMiddleware, offlineSalesRoutes);
// Resized copies of the uploaded images. Deliberately without authMiddleware, for the same reason
// /uploads is public: an <img> tag cannot carry a bearer token, so a thumbnail behind auth is a
// thumbnail that never loads. Nothing new is exposed — every path it serves, /uploads already
// serves in full. Mounted here rather than beside the static handler because that sits below the
// "API route not found" catch-all, which would swallow it.
app.use('/api/thumb', require('./routes/thumbs'));
// The packing bench: confirming an order packed, and the dispatch log that comes out of it.
app.use('/api/scanner', authMiddleware, require('./routes/packing'));
// The company's bank statements. Gated inside the router as well — it is the most sensitive
// page in the CRM, and nothing it stores is served off /uploads.
app.use('/api/banking', authMiddleware, require('./routes/banking'));
// Customer support: returns, replacements and refunds arranged by hand.
app.use('/api/support-email', authMiddleware, require('./routes/support-email'));
app.use('/api/support', authMiddleware, require('./routes/support'));
app.use('/api/jobs', authMiddleware, require('./routes/jobs'));
// Shipping with Delhivery: shipments, pickups, failed deliveries and auto-cancel alerts
app.use('/api/shipping', authMiddleware, require('./routes/shipping'));
app.use('/api/stock-allocation', authMiddleware, require('./routes/stock-allocation'));
app.use('/api/myxture', authMiddleware, require('./routes/myxture'));
// Purchasing — vendors shared by Normless and Crewfit.
app.use('/api/vendors', authMiddleware, require('./routes/vendors'));
app.use('/api/vendor-payments', authMiddleware, require('./routes/vendor-payments'));
app.use('/api/vendor-quotations', authMiddleware, require('./routes/vendor-quotations'));
app.use('/api/vendor-invoices', authMiddleware, require('./routes/vendor-invoices'));
app.use('/api/vendor-import', authMiddleware, require('./routes/vendor-import'));
// A vendor's own page: public, no login — the token in the address is the whole key.
app.use('/api/portal/vendor', require('./routes/vendor-portal'));
// WhatsApp. The webhook is public because Meta calls it with no credentials of ours — it proves
// itself with a signature over the raw body instead, which is why it is mounted here, after the
// JSON parser that stashes those bytes but ahead of the sign-in the inbox routes sit behind.
app.use('/api/whatsapp/webhook', require('./routes/whatsapp').webhook);
// Public, no login: Razorpay's abandoned carts (the address carries its own secret), and our
// short links for template buttons, which are what a customer taps.
// Razorpay's dashboard refuses a webhook address with "razorpay" in it, so carts come in on
// /api/hooks/carts; the first address stays answering in case it was saved anywhere.
app.use(['/api/hooks/carts', '/api/hooks/razorpay'], require('./routes/nl-razorpay'));
app.use('/go', require('./services/nl-links').router());
// One inbox router, mounted once per brand: Crewfit's number and Normless's, each scoped to its
// own line so neither can read or answer the other's customers. One webhook serves both — Meta
// says in every call which number it is for.
app.use('/api/whatsapp', authMiddleware, require('./services/wa-line').scope('crewfit'), require('./routes/whatsapp'));
app.use('/api/nl-whatsapp', authMiddleware, require('./services/wa-line').scope('normless'), require('./routes/whatsapp'));
// Your own inbox: mentions and replies. Scoped to the caller inside the route.
app.use('/api/notifications', authMiddleware, require('./routes/notifications'));
// Team: people, payroll, leave and claims, and the task boards — shared by both brands.
app.use('/api/team', authMiddleware, require('./routes/team'));
app.use('/api/tasks', authMiddleware, require('./routes/tasks'));
// One comment thread implementation for every kind of thing that has one.
app.use('/api/comments', authMiddleware, require('./routes/comments'));
// Off-server backups to Telegram. Gated again inside the router: the page needs
// can_view_backups, and anything destructive needs to be an owner.
app.use('/api/backup', authMiddleware, require('./routes/backup'));

// Health check
app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', message: 'Normless CRM Backend is running!' });
});

// JSON 404 for missing API routes
app.use('/api', (req, res) => {
    console.log(`🚨 [API 404] No route matched for ${req.url}`);
    res.status(404).json({ error: `API route not found: ${req.url}` });
});

// Uploaded design mocks / production photos (Crewfit orders).
//
// An upload is immutable — every file is written under a timestamped, random name and a replaced
// photo is a new name — so a browser that has one never needs to ask about it again. Without this
// every thumbnail on a page costs a round trip to be told "not modified", which on a gallery of
// fifty is fifty round trips for nothing.
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
    maxAge: '30d',
    immutable: true,
}));

// Serve React frontend in production
const clientBuildPath = path.join(__dirname, '..', 'client', 'dist');
// The built assets carry a content hash in their names, so they can be held for a year: a new
// build is a new filename. index.html is the one file that must never be cached, since it is what
// points at those names — it is served by the catch-all below with no max-age.
app.use('/assets', express.static(path.join(clientBuildPath, 'assets'), {
    maxAge: '1y',
    immutable: true,
}));
app.use(express.static(clientBuildPath, { index: false, maxAge: '1h' }));

// Catch-all for SPA routing
app.use((req, res, next) => {
  // On the share address the app shell is only the vendor page; a missing file there is a plain
  // 404, never the CRM's screens.
  if (req.isShareHost && !/^\/v\//.test(req.path)) return res.status(404).type('text/plain').send('Not found');
  if (!req.path.startsWith('/api')) {
    // Never cached: it names the hashed bundles, so a stale copy pins everyone to the old build.
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(clientBuildPath, 'index.html'), (err) => {
      if (err) next();
    });
  } else {
    next();
  }
});

// Auto-Sync Service - Starts automatically
const syncService = require('./services/sync');
let autoSyncInterval = null;
let isSyncing = false;

function startAutoSync() {
    const intervalSeconds = 30; // Default 30 seconds

    // Two servers syncing into one database is not a duplicate, it is a hazard: both read "this
    // order has no movement yet", both deduct the blank, and the unique index keeps only one
    // movement row — a silent double deduction. A dev machine pointed at the production database
    // therefore needs a way to run the app without becoming a second syncer.
    if (String(process.env.AUTO_SYNC || '').toLowerCase() === 'off') {
        console.log('⏸  Auto-sync is OFF (AUTO_SYNC=off) — this server will not pull from Shopify.');
        return;
    }

    console.log(`⏱️  Starting auto-sync (every ${intervalSeconds} seconds)...`);

    autoSyncInterval = setInterval(() => {
        if (!isSyncing) {
            isSyncing = true;
            syncService.syncAll()
                .then(async () => {
                    isSyncing = false;
                    // A new order that wants something already on the RTO shelf is flagged here,
                    // so the notice exists whether or not anyone has the page open.
                    try {
                        const { raised } = await require('./services/inventory').syncRtoAlerts();
                        if (raised) console.log(`↩  ${raised} RTO notice${raised > 1 ? 's' : ''} raised`);
                    } catch (e) { console.error('RTO alert sync failed:', e.message); }
                    console.log(`✨ Auto-sync completed at ${new Date().toLocaleTimeString()}`);
                })
                .catch(err => {
                    isSyncing = false;
                    console.error('❌ Auto-sync failed:', err.message);
                });
        }
    }, intervalSeconds * 1000);

    console.log(`✅ Auto-sync is ACTIVE! Syncing every ${intervalSeconds} seconds`);
}

// Initialize database on startup (for PostgreSQL recovery)
async function ensureAdminUser() {
    try {
        const username = process.env.ADMIN_USERNAME || 'normlessfashion@gmail.com';
        const result = await db.query('SELECT id FROM admin_users WHERE username = $1', [username]);
        if (result.rows.length === 0) {
            console.log('🔄 Admin user missing - creating owner...');
            const bcrypt = require('bcryptjs');
            const crypto = require('crypto');
            // Password comes from env; if unset, generate a random one and print it once.
            const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64');
            const hash = bcrypt.hashSync(password, bcrypt.genSaltSync(10));
            await db.query(
                `INSERT INTO admin_users (username, password_hash, role, is_active,
                    can_view_dashboard, can_view_customers, can_view_orders, can_scan_orders, can_sync_data)
                 VALUES ($1, $2, 'owner', true, true, true, true, true, true)`,
                [username, hash]
            );
            console.log(process.env.ADMIN_PASSWORD
                ? `✅ Owner admin created: ${username}`
                : `✅ Owner admin created: ${username} / ${password}  (set ADMIN_PASSWORD in .env to control this)`);
        }
    } catch (error) {
        console.error('Error ensuring admin user:', error);
    }
}

// Ensure the Crewfit products catalog table exists + is seeded, and that the
// orders table has the `product` column. Idempotent; safe on every boot.
async function ensureCrewfitSchema() {
    try {
        await db.exec(`
            CREATE TABLE IF NOT EXISTS crewfit_products (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                name TEXT, category TEXT, fit TEXT, gsm TEXT, material TEXT,
                from_price NUMERIC, blurb TEXT,
                features TEXT, colors TEXT, tiers TEXT,
                active BOOLEAN DEFAULT true, sort_order INTEGER DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- HSN drives the tax register's HSN-wise summary, and polos, tees and sweatshirts
            -- are genuinely different headings.
            ALTER TABLE crewfit_products ADD COLUMN IF NOT EXISTS hsn TEXT;
        `);
        // Per-brand + per-page access columns on admin_users
        try {
            await db.exec(`
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_access_normless BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_access_crewfit BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_crewfit_followups BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_crewfit_orders BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_crewfit_catalog BOOLEAN DEFAULT false;
                -- Uploading is separate from looking: the catalogue PDF is what goes out to every
                -- customer, and the sample library is what gets sent as "this is our work". Two
                -- grants because the two are usually owned by different people.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_upload_crewfit_catalog BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_upload_crewfit_samples BOOLEAN DEFAULT false;
                -- The design studio: turning a customer's logo into a stitch file. Its own grant
                -- because each conversion is a few seconds of the server's whole attention.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_use_design_studio BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_crewfit_analytics BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_crewfit_calculator BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_crewfit_payments BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_crewfit_customers BOOLEAN DEFAULT false;
                -- Not a page permission: gates the money totals shown across Payments, Customers
                -- and the dashboard, so staff can work orders without seeing overall revenue.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_revenue BOOLEAN DEFAULT false;
                -- Normless GST sales invoicing (the Invoices menu).
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_invoices BOOLEAN DEFAULT false;
                -- Crewfit purchase orders raised to manufacturing vendors.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_crewfit_vendors BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_crewfit_invoices BOOLEAN DEFAULT false;
                -- Write access to bulk orders, separate from seeing them: a read-only operator
                -- can open every order but change none.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_edit_crewfit_orders BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_approve_marketing BOOLEAN DEFAULT false;
                -- Normless influencer marketing: the roster and the seeding orders raised against it.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_marketing BOOLEAN DEFAULT false;
                -- Separate from the page itself: only production fills in AWB/tracking and marks
                -- an influencer order dispatched. Marketing sees those fields but can't edit them.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_dispatch_marketing BOOLEAN DEFAULT false;
                -- The daily Meta Ads + Shopify report carries spend and revenue, so being on the
                -- Marketing page does not by itself mean seeing it.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_marketing_reports BOOLEAN DEFAULT false;
                -- Customer support: the returns, replacements and refunds handled by hand.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_support BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_edit_support BOOLEAN DEFAULT false;
                -- The company's bank statements. Off for everyone by default: this is the one page
                -- that shows what the business earns and what it pays out, down to the rupee.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_banking BOOLEAN DEFAULT false;
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_edit_banking BOOLEAN DEFAULT false;
                -- Myxture print-on-demand: exporting jersey orders to their portal and checking
                -- what they deliver back into the warehouse.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_myxture BOOLEAN DEFAULT false;
                -- The Jobs page: background work (AI ticket review, shipping runs) as it happens.
                ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_jobs BOOLEAN DEFAULT false;
            `);
            await db.query(`UPDATE admin_users SET can_access_normless=true, can_access_crewfit=true,
                can_view_crewfit_followups=true, can_view_crewfit_orders=true, can_view_crewfit_catalog=true,
                can_view_crewfit_analytics=true, can_view_crewfit_calculator=true, can_view_crewfit_payments=true,
                can_view_crewfit_customers=true, can_view_revenue=true, can_view_invoices=true,
                can_view_crewfit_vendors=true, can_view_crewfit_invoices=true, can_edit_crewfit_orders=true,
                can_view_marketing=true, can_dispatch_marketing=true, can_view_marketing_reports=true,
                can_view_inventory=true, can_edit_inventory=true, can_approve_marketing=true,
                can_import_rto=true, can_view_myxture=true, can_view_jobs=true
                WHERE role IN ('owner','admin')`);
        } catch (e) { console.error('admin perms ensure:', e.message); }

        try {
            await db.exec(`
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS product TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS printing TEXT;
                -- How the artwork is applied (DTF or embroidery), beside where it goes. Both are
                -- summaries of the line items, kept flat for orders keyed in before line items
                -- existed and for anything reading the row rather than the JSON.
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS printing_type TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS delivery_location TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS billing_name TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS contact_person TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS billing_mobile TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS billing_email TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS gst_number TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS billing_address TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS unit_price NUMERIC;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS line_items TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS invoices TEXT;
                CREATE SEQUENCE IF NOT EXISTS crewfit_invoice_seq START 1;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS whatsapp_number TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS tracking_sent_at TIMESTAMP;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS product_total NUMERIC;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS shipping NUMERIC;
                -- What the embroidery designer is paid to digitise the artwork. A real cost on
                -- nearly every embroidered order, charged on to the customer and taxed with the
                -- rest of the order, so it is a column rather than a number buried in a note.
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS designer_charge NUMERIC;
                -- Extra printing, a rush fee, courier, design changes: a JSON list of charges
                -- taxed with the order. See services/crewfit-charges.js.
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS extra_charges TEXT;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS gst_amount NUMERIC;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS grand_total NUMERIC;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS advance NUMERIC;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS balance NUMERIC;
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS photos_sent_at TIMESTAMP;
                -- Place of supply decides CGST+SGST vs IGST on the tax invoice and in the register.
                -- The billing address is free text, so the state has to be held on its own.
                ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS place_of_supply TEXT;
            `);
        } catch { /* orders table may not exist yet */ }

        // Crewfit quotes — priced + sent on WhatsApp; becomes a real order once the customer
        // confirms (manual, via the prefilled order form) or, optionally, once a Razorpay
        // payment link is paid (see the /api/crewfit/webhooks/razorpay handler).
        try {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS crewfit_quotes (
                    id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                    customer_name TEXT, contact_number TEXT,
                    zone_id TEXT, zone_label TEXT,
                    line_items TEXT, product_total NUMERIC, shipping_charge NUMERIC, gst_amount NUMERIC, grand_total NUMERIC,
                    notes TEXT, status TEXT DEFAULT 'Draft',
                    razorpay_payment_link_id TEXT, razorpay_short_url TEXT,
                    converted_order_id INTEGER, created_by TEXT,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
                ALTER TABLE crewfit_quotes ADD COLUMN IF NOT EXISTS gst_amount NUMERIC;
                -- Everything a printed quotation says about the buyer beyond a name and a phone
                -- number. All optional: a quote is often raised before the paperwork exists, and a
                -- blank field is left off the PDF rather than printed empty.
                ALTER TABLE crewfit_quotes ADD COLUMN IF NOT EXISTS contact_person TEXT;
                ALTER TABLE crewfit_quotes ADD COLUMN IF NOT EXISTS email TEXT;
                ALTER TABLE crewfit_quotes ADD COLUMN IF NOT EXISTS gstin TEXT;
                ALTER TABLE crewfit_quotes ADD COLUMN IF NOT EXISTS company_name TEXT;
                ALTER TABLE crewfit_quotes ADD COLUMN IF NOT EXISTS delivery_address TEXT;
                ALTER TABLE crewfit_quotes ADD COLUMN IF NOT EXISTS delivery_date DATE;
            `);
        } catch (e) { console.error('crewfit_quotes ensure:', e.message); }

        // Crewfit tax documents, promoted out of crewfit_orders.invoices (JSONB) so a tax register
        // can be built from them: queryable by date, indexable, and — unlike a column on the order
        // — able to outlive the order it belongs to. Six issued numbers (0001–0006) were already
        // lost when their orders were deleted; nothing here may go the same way.
        //
        // Two independent series. A proforma acknowledges an advance and carries no GST, so it must
        // never consume a tax invoice number; the tax invoice is issued once for the full order
        // value when the balance lands. `status` records reclassification: the advance documents
        // issued before this split existed were sent as tax invoices and are proformas in truth.
        try {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS crewfit_invoices (
                    id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                    order_id INTEGER,
                    doc_type TEXT NOT NULL,            -- 'tax_invoice' | 'proforma'
                    number TEXT NOT NULL,
                    series TEXT NOT NULL,              -- 'CREWFIT' | 'PRO'
                    fy TEXT NOT NULL,
                    seq INTEGER,
                    issue_date DATE NOT NULL,
                    status TEXT NOT NULL DEFAULT 'issued',  -- 'issued' | 'reclassified' | 'cancelled'
                    note TEXT,
                    qty INTEGER,
                    taxable NUMERIC, gst_pct NUMERIC, gst_amount NUMERIC, gross NUMERIC,
                    place_of_supply TEXT, gstin TEXT,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
                CREATE UNIQUE INDEX IF NOT EXISTS crewfit_invoices_number_idx ON crewfit_invoices (number);
                CREATE INDEX IF NOT EXISTS crewfit_invoices_order_idx ON crewfit_invoices (order_id);
                CREATE INDEX IF NOT EXISTS crewfit_invoices_date_idx ON crewfit_invoices (issue_date);
                CREATE SEQUENCE IF NOT EXISTS crewfit_proforma_seq START 1;
            `);
        } catch (e) { console.error('crewfit_invoices ensure:', e.message); }

        // Razorpay payment links. One row per link ever generated — the advance and balance
        // halves of an order, plus standalone "custom" links not tied to any order. Kept in
        // its own table (rather than columns on the order) so the Payments tab can show the
        // full transaction history, including cancelled and superseded links.
        try {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS crewfit_payments (
                    id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                    order_id INTEGER, kind TEXT NOT NULL DEFAULT 'custom',
                    customer_name TEXT, contact_number TEXT, email TEXT,
                    amount NUMERIC NOT NULL, description TEXT, notes TEXT,
                    status TEXT NOT NULL DEFAULT 'Created',
                    razorpay_payment_link_id TEXT, razorpay_short_url TEXT,
                    razorpay_payment_id TEXT, razorpay_mode TEXT,
                    paid_at TIMESTAMP, cancelled_at TIMESTAMP,
                    sent_at TIMESTAMP, created_by TEXT,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
                ALTER TABLE crewfit_payments ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMP;
                CREATE INDEX IF NOT EXISTS crewfit_payments_link_idx ON crewfit_payments (razorpay_payment_link_id);
                CREATE INDEX IF NOT EXISTS crewfit_payments_order_idx ON crewfit_payments (order_id);
            `);
        } catch (e) { console.error('crewfit_payments ensure:', e.message); }

        // Purchase orders to vendors now live in `vendor_orders`, shared by both brands — see
        // services/vendor-schema.js, which renamed this table into it. Only the old remembered
        // vendor list is still made here, until the vendor list has been in use for a while.
        try {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS crewfit_vendors (
                    id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                    name TEXT NOT NULL,
                    phone TEXT,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
                CREATE UNIQUE INDEX IF NOT EXISTS crewfit_vendors_name_idx ON crewfit_vendors (LOWER(name));
            `);
        } catch (e) { console.error('crewfit_vendors ensure:', e.message); }

        await db.exec(`
            -- The catalogue as customers receive it: a PDF, replaced whenever prices or products
            -- move. Kept as versions rather than overwritten, because a quote sent last month was
            -- priced off last month's catalogue and somebody will ask.
            CREATE TABLE IF NOT EXISTS crewfit_catalog_files (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                version INTEGER NOT NULL,
                title TEXT,
                note TEXT,
                file_name TEXT NOT NULL,
                file_path TEXT NOT NULL,     -- under server/storage/crewfit/catalog, never served publicly
                size_bytes BIGINT,
                uploaded_by TEXT,
                uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS crewfit_catalog_files_version_idx ON crewfit_catalog_files (version);

            -- Sample photographs uploaded on purpose, as opposed to the ones that happen to be on
            -- an order. Named by product so the library can be searched the way anyone asks for
            -- one: "do we have polo pictures".
            CREATE TABLE IF NOT EXISTS crewfit_samples (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                product TEXT,
                title TEXT,
                file_path TEXT NOT NULL,     -- under server/uploads, so a thumbnail can be drawn
                size_bytes BIGINT,
                uploaded_by TEXT,
                uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS crewfit_samples_product_idx ON crewfit_samples (LOWER(product));
            -- Which colour a sample shows, so a customer can be sent one of each colour.
            ALTER TABLE crewfit_samples ADD COLUMN IF NOT EXISTS color TEXT;

            -- Every logo that has been digitised, with what came out of it.
            --
            -- The stitch count and thread colours are kept beside the file because a DST carries
            -- no colour information of its own: the machine operator needs to be told which
            -- threads to load, and the job sheet is the only place that can say so.
            CREATE TABLE IF NOT EXISTS embroidery_designs (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                name TEXT NOT NULL,
                note TEXT,
                width_mm NUMERIC,
                height_mm NUMERIC,
                stitch_count INTEGER,
                thread_colors TEXT,          -- JSON array of hex colours, in stitching order
                colors_setting TEXT,         -- what was asked for: a number, or 'auto'
                underlay BOOLEAN DEFAULT true,
                warnings TEXT,               -- JSON array, straight from the converter
                source_name TEXT,            -- the logo as it was uploaded
                source_path TEXT,            -- all three under server/storage/embroidery
                dst_path TEXT,
                preview_path TEXT,
                dst_bytes INTEGER,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- What was asked for, and what the engine actually did. They differ whenever a shape
            -- was too wide for satin, and the difference is what the machine operator sees.
            ALTER TABLE embroidery_designs ADD COLUMN IF NOT EXISTS stitch_type TEXT;
            ALTER TABLE embroidery_designs ADD COLUMN IF NOT EXISTS fill_used TEXT;
            ALTER TABLE embroidery_designs ADD COLUMN IF NOT EXISTS underlay_used TEXT;
            -- How much of the artwork the thread actually reaches, measured off the finished file.
            ALTER TABLE embroidery_designs ADD COLUMN IF NOT EXISTS coverage_pct NUMERIC;
            -- Who may open the WhatsApp inbox, and who may run it: a rep answers the
            -- conversations they are given, a manager sees every thread and moves them about.
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_whatsapp BOOLEAN DEFAULT false;
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_manage_whatsapp BOOLEAN DEFAULT false;
            CREATE INDEX IF NOT EXISTS embroidery_designs_name_idx ON embroidery_designs (LOWER(name));
            CREATE INDEX IF NOT EXISTS embroidery_designs_made_idx ON embroidery_designs (created_at DESC);
        `);

        /* ── WhatsApp ────────────────────────────────────────────────────────────────────────
           Enquiries arrive on WhatsApp and are answered on a phone, which means they are not
           in the CRM at all: nobody knows which rep replied, what was promised, or how many
           asked this week. These four tables put that conversation where the orders are.

           A contact is a phone number. A conversation is the thread with it, and carries who it
           belongs to and whether a person, a menu or the AI is answering. A message is one
           WhatsApp message, kept with the id WhatsApp gave it so a retried delivery cannot be
           written down twice. A lead is what an enquiry becomes — its own record rather than a
           quote, because most enquiries never reach a quotation and a quote list that is really
           an enquiry list can answer neither question. */
        await db.exec(`
            CREATE TABLE IF NOT EXISTS wa_contacts (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                phone TEXT UNIQUE NOT NULL,          -- E.164, no '+': what WhatsApp sends
                profile_name TEXT,                   -- the name they set on WhatsApp
                lead_id INTEGER,
                customer_id INTEGER,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS wa_conversations (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                contact_id INTEGER NOT NULL REFERENCES wa_contacts(id) ON DELETE CASCADE,
                assigned_to TEXT,                    -- admin_users.username, as the rest of the CRM does it
                status TEXT NOT NULL DEFAULT 'open', -- 'open' | 'closed'
                mode TEXT NOT NULL DEFAULT 'human',  -- 'human' | 'flow' | 'ai'
                flow_id TEXT, flow_step TEXT, flow_data TEXT,
                -- The 24-hour window WhatsApp allows free replies in is counted from this.
                last_inbound_at TIMESTAMP,
                last_message_at TIMESTAMP,
                last_message_preview TEXT,
                unread_count INTEGER NOT NULL DEFAULT 0,
                ad_referral TEXT,                    -- the Click-to-WhatsApp ad, where there was one
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS wa_messages (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                conversation_id INTEGER NOT NULL REFERENCES wa_conversations(id) ON DELETE CASCADE,
                -- WhatsApp's own id. Unique, because Meta resends anything it is not sure we
                -- received, and a resend must never become a second message in the thread.
                wamid TEXT UNIQUE,
                direction TEXT NOT NULL,             -- 'in' | 'out'
                sender_type TEXT NOT NULL,           -- 'customer' | 'user' | 'bot' | 'ai'
                sender_user TEXT,
                type TEXT NOT NULL DEFAULT 'text',
                body TEXT,
                media_url TEXT, media_mime TEXT, media_name TEXT,
                interactive_payload TEXT,
                status TEXT,                         -- 'sent' | 'delivered' | 'read' | 'failed'
                error TEXT,
                sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS crewfit_leads (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                name TEXT, company TEXT, phone TEXT, email TEXT,
                source TEXT DEFAULT 'whatsapp',      -- where the enquiry came from
                ad_referral TEXT,
                product_interest TEXT, quantity TEXT, branding TEXT,
                -- 'new' until somebody has read it; the rest are moved by hand.
                status TEXT NOT NULL DEFAULT 'new',  -- 'new' | 'working' | 'quoted' | 'won' | 'lost'
                assigned_to TEXT,
                notes TEXT,
                quote_id INTEGER,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE INDEX IF NOT EXISTS wa_messages_thread_idx ON wa_messages (conversation_id, id);
            -- One thread per number. Four messages arriving together each found no conversation
            -- and each made one, so a single customer appeared five times in the inbox; the
            -- constraint is what makes the insert that follows safe to run concurrently.
            CREATE UNIQUE INDEX IF NOT EXISTS wa_conversations_contact_idx ON wa_conversations (contact_id);
            CREATE INDEX IF NOT EXISTS wa_conversations_recent_idx ON wa_conversations (last_message_at DESC);
            CREATE INDEX IF NOT EXISTS wa_conversations_mine_idx ON wa_conversations (LOWER(assigned_to));
            CREATE INDEX IF NOT EXISTS crewfit_leads_phone_idx ON crewfit_leads (phone);

            -- Who new enquiries are shared out between. Separate from "may open the inbox":
            -- a manager watches every thread without wanting a share of the new ones.
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS is_sales_agent BOOLEAN DEFAULT false;

            -- The sentences that get typed twenty times a week: the quote format, the bank
            -- details, the lead time. Kept as rows rather than in each rep's head, so every
            -- customer is told the same thing.
            CREATE TABLE IF NOT EXISTS wa_quick_replies (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                sort_order INTEGER DEFAULT 0,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- What the team says to each other about a conversation. Deliberately a different
            -- table from wa_messages: nothing here can ever be sent to a customer by accident,
            -- because the sending code reads the other table.
            CREATE TABLE IF NOT EXISTS wa_notes (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                conversation_id INTEGER NOT NULL REFERENCES wa_conversations(id) ON DELETE CASCADE,
                author TEXT,
                body TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS wa_notes_thread_idx ON wa_notes (conversation_id, id DESC);

            -- The menu, as data. Kept in a row rather than in code so the wording and the order
            -- of the questions can change without a deploy, and so a second flow can sit beside
            -- the first without either knowing about the other.
            CREATE TABLE IF NOT EXISTS wa_flows (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                key TEXT UNIQUE NOT NULL,
                name TEXT NOT NULL,
                definition TEXT NOT NULL,         -- JSON: { start, steps }
                is_active BOOLEAN DEFAULT false,  -- off until somebody turns it on
                updated_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- Where the logo a customer sends during the menu ends up.
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS logo_url TEXT;

            -- Switches that belong to the module rather than to a person: whether the assistant
            -- is answering, chiefly. A row, so it survives a restart and is one place to look.
            -- The messages Meta has approved, copied here so the inbox can offer them without
            -- asking Meta every time a rep opens a thread. Synced on demand, never edited here:
            -- the approved text is Meta's, and editing it locally would mean offering a rep
            -- something the send would then be refused for.
            CREATE TABLE IF NOT EXISTS wa_templates (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                name TEXT NOT NULL,
                language TEXT NOT NULL,
                category TEXT,
                status TEXT,
                body_text TEXT,
                variables INTEGER DEFAULT 0,
                header_kind TEXT,
                synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (name, language)
            );

            CREATE TABLE IF NOT EXISTS wa_settings (
                key TEXT PRIMARY KEY,
                value TEXT,
                updated_by TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Embroidery became ₹150 a piece more than printing. Saved bot answers still word for
            -- word the old defaults say so too; ones the team rewrote are theirs and left alone.
            UPDATE wa_settings SET value = replace(replace(value,
                'Our prices include printing your logo. Embroidery has a one-off ₹800 digitising charge for the logo.',
                'Our prices include printing your logo. Embroidery is ₹150 more a piece than printing, plus a one-off ₹800 digitising charge for the logo.'),
                'We do both printing and embroidery. Embroidery has a one-off ₹800 digitising charge for your logo; printing is included in the price.',
                'We do both printing and embroidery. Printing is included in the price; embroidery is ₹150 more a piece, plus a one-off ₹800 digitising charge for your logo.')
             WHERE key = 'cf_bot_answers' AND value LIKE '%Embroidery has a one-off%';

            -- The stages an enquiry moves through, as rows: the shop names them, colours them
            -- and puts them in order, and the inbox filters by them. A lead stores the key, so
            -- renaming a status relabels every lead in it without touching them.
            CREATE TABLE IF NOT EXISTS wa_lead_statuses (
                key TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                color TEXT NOT NULL DEFAULT '#60a5fa',
                description TEXT,
                stage TEXT NOT NULL DEFAULT 'open',   -- 'open' | 'won' | 'lost'
                sort_order INTEGER NOT NULL DEFAULT 0,
                is_default BOOLEAN NOT NULL DEFAULT false
            );

            -- What the side panel tracks on an enquiry beyond what the menu asks.
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS needed_by DATE;
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS quoted_amount NUMERIC;
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS received_amount NUMERIC;

            -- Teams a conversation can be routed to: sales, design, accounts. Membership is by
            -- username, the way the rest of the CRM refers to people.
            CREATE TABLE IF NOT EXISTS wa_teams (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                name TEXT UNIQUE NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS wa_team_members (
                team_id INTEGER NOT NULL REFERENCES wa_teams(id) ON DELETE CASCADE,
                username TEXT NOT NULL,
                PRIMARY KEY (team_id, username)
            );
            -- A team that sees every chat on the line, not only its own and unassigned ones: the
            -- designers, who work in whichever salesperson's chat needs a mockup.
            ALTER TABLE wa_teams ADD COLUMN IF NOT EXISTS sees_all BOOLEAN;
            UPDATE wa_teams SET sees_all = (name ILIKE '%design%') WHERE sees_all IS NULL;
            -- How many open chats a person can carry before the rota skips them. Null is no cap.
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS wa_max_open INTEGER;

            -- Which team a new or changing conversation goes to. Checked top to bottom; the
            -- first match wins. field: 'source' (ad | direct), 'menu_option' (a button or row
            -- id from the menu), 'lead_status' (a status key).
            CREATE TABLE IF NOT EXISTS wa_assign_rules (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                field TEXT NOT NULL,
                value TEXT NOT NULL,
                team_id INTEGER NOT NULL REFERENCES wa_teams(id) ON DELETE CASCADE,
                is_active BOOLEAN NOT NULL DEFAULT true,
                sort_order INTEGER NOT NULL DEFAULT 0
            );

            -- What fills each {{n}} of a template when a rep picks it: the customer's name, the
            -- quantity, the quote. JSON array, position n-1 for {{n}}. Kept through a sync.
            ALTER TABLE wa_templates ADD COLUMN IF NOT EXISTS var_map TEXT;

            -- The enquiry an order came from, so the lead panel can list its orders and the order
            -- can find its chat to send the payment links, invoices and tracking through.
            ALTER TABLE crewfit_orders ADD COLUMN IF NOT EXISTS wa_lead_id INTEGER;
            CREATE INDEX IF NOT EXISTS crewfit_orders_wa_lead_idx ON crewfit_orders (wa_lead_id);

            -- What happened to an enquiry, in order: status moves, hand-offs, orders raised,
            -- money in, and every message the CRM sent on its own. The lead panel's timeline.
            CREATE TABLE IF NOT EXISTS wa_activity (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                conversation_id INTEGER REFERENCES wa_conversations(id) ON DELETE CASCADE,
                order_id INTEGER,
                kind TEXT NOT NULL,
                body TEXT NOT NULL,
                actor TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS wa_activity_thread_idx ON wa_activity (conversation_id, id DESC);

            -- When the "we are closed" message last went to this chat, so it goes once, not on
            -- every message a customer sends at night.
            ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS away_sent_at TIMESTAMP;
            -- The billing details collected in the chat, for the order form to pick up.
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS billing_name TEXT;
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS billing_address TEXT;
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS delivery_address TEXT;
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS contact_person TEXT;
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS billing_mobile TEXT;
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS billing_email TEXT;
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS gst_number TEXT;
            -- Design mockups a designer uploads against an enquiry, to send for approval. Kept per
            -- lead rather than per order: the mockup usually comes before there is an order.
            CREATE TABLE IF NOT EXISTS wa_mockups (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                conversation_id INTEGER NOT NULL REFERENCES wa_conversations(id) ON DELETE CASCADE,
                url TEXT NOT NULL,
                file_name TEXT,
                mime TEXT,
                uploaded_by TEXT,
                sent_at TIMESTAMP,
                sent_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS wa_mockups_thread_idx ON wa_mockups (conversation_id, id);
            -- Past the 24-hour window the customer is asked to reply first; these wait for it.
            ALTER TABLE wa_mockups ADD COLUMN IF NOT EXISTS pending_at TIMESTAMP;
            ALTER TABLE wa_mockups ADD COLUMN IF NOT EXISTS pending_by TEXT;
            -- The mockup(s) picked as the design for the order: the order form's design mock.
            ALTER TABLE wa_mockups ADD COLUMN IF NOT EXISTS for_order BOOLEAN NOT NULL DEFAULT false;
            -- The chat a quote was built in, so the inbox lists it beside the orders.
            ALTER TABLE crewfit_quotes ADD COLUMN IF NOT EXISTS wa_lead_id INTEGER;
            -- Which order message an activity line records, so the inbox can say "already sent".
            ALTER TABLE wa_activity ADD COLUMN IF NOT EXISTS detail TEXT;
            -- A photo per product, sent with its details when a rep shares it from a chat.
            ALTER TABLE crewfit_products ADD COLUMN IF NOT EXISTS image_url TEXT;
            -- The size chart: the product's catalogue page (sizes, colours, prices), sent on request.
            -- A minute somebody was using the CRM (the app pings while it is in front of them and they
            -- have clicked or typed lately): how long each person worked, on the dashboard.
            CREATE TABLE IF NOT EXISTS wa_user_minutes (
                username TEXT NOT NULL,
                minute TIMESTAMP NOT NULL,
                PRIMARY KEY (username, minute)
            );
            CREATE INDEX IF NOT EXISTS wa_user_minutes_day_idx ON wa_user_minutes (minute);
            -- A team guide an admin replaced with their own HTML file (routes/guides.js); without a
            -- row the guide shipped in server/guides is shown.
            CREATE TABLE IF NOT EXISTS team_guides (
                key TEXT PRIMARY KEY,
                html TEXT NOT NULL,
                file_name TEXT,
                updated_by TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            ALTER TABLE crewfit_products ADD COLUMN IF NOT EXISTS chart_url TEXT;

            -- Whether a product can be sent from a chat. Hiding one keeps it in the catalog
            -- page and the quotes, just not in the inbox.
            ALTER TABLE crewfit_products ADD COLUMN IF NOT EXISTS wa_visible BOOLEAN DEFAULT true;
        `);
        // The six stages the shop works in, seeded once and then the shop's to change.
        const seeded = await db.query('SELECT COUNT(*)::int AS n FROM wa_lead_statuses');
        if (!seeded.rows[0].n) {
            const STATUSES = [
                ['new', 'New', '#60a5fa', 'First message in, nobody has replied yet', 'open', true],
                ['enquiry', 'Enquiry', '#c3c9d4', 'Asking about products or prices, no order in mind yet', 'open', false],
                ['qualified', 'Qualified', '#a89dff', 'Has a real order: product, quantity and a date', 'open', false],
                ['need_mockup', 'Need mockup', '#fbbf24', 'Waiting on design to show their logo on the product', 'open', false],
                ['partially_paid', 'Partially paid', '#fb923c', 'Advance received, balance due before dispatch', 'won', false],
                ['paid', 'Paid', '#34d399', 'Fully paid', 'won', false],
            ];
            for (const [i, s] of STATUSES.entries()) {
                await db.query(
                    `INSERT INTO wa_lead_statuses (key, name, color, description, stage, is_default, sort_order)
                     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (key) DO NOTHING`, [...s, i]);
            }
            // The statuses this table replaces, moved to their nearest stage.
            await db.query(`UPDATE crewfit_leads SET status = CASE status
                                WHEN 'working' THEN 'enquiry' WHEN 'quoted' THEN 'qualified'
                                WHEN 'won' THEN 'paid' ELSE status END
                             WHERE status IN ('working','quoted','won')`);
        }

        const c = await db.query('SELECT COUNT(*) AS n FROM crewfit_products');
        if (parseInt(c.rows[0].n, 10) === 0) {
            const products = require('./data/crewfitProducts');
            for (let i = 0; i < products.length; i++) {
                const p = products[i];
                await db.query(
                    `INSERT INTO crewfit_products (name, category, fit, gsm, material, from_price, blurb, features, colors, tiers, sort_order)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                    [p.name, p.category, p.fit, String(p.gsm), p.material, p.from, p.blurb,
                     JSON.stringify(p.features), JSON.stringify(p.colors), JSON.stringify(p.tiers), i]
                );
            }
            console.log(`✅ Seeded ${products.length} Crewfit products`);
        }
    } catch (err) {
        console.error('ensureCrewfitSchema error:', err.message);
    }
}

// Who changed what on a Crewfit order, and when.
//
// One row per field per change, rather than a snapshot of the order: the questions this has to
// answer are "who moved this to Dispatched" and "how long did it sit in production", and both are
// about a single field's history, not the whole record's.
async function ensureOrderAuditSchema() {
    try {
        await db.exec(`
            -- What the team says to each other about one thing — a bulk order, a seeding order.
            -- Replaces the single shared "internal notes" box, which had no author and no date:
            -- the second person to write in it either overwrote the first or left a wall of text
            -- nobody could attribute.
            --
            -- It began as crewfit_order_comments and is renamed in place rather than copied, so
            -- there is one table and one truth. The rename runs once; after it, the CREATE below
            -- is the no-op it looks like.
            DO $$
            BEGIN
                IF to_regclass('public.comments') IS NULL
                   AND to_regclass('public.crewfit_order_comments') IS NOT NULL THEN
                    ALTER TABLE crewfit_order_comments RENAME TO comments;
                    ALTER TABLE comments RENAME COLUMN order_id TO entity_id;
                END IF;
            END $$;

            CREATE TABLE IF NOT EXISTS comments (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                entity_id INTEGER NOT NULL,
                body TEXT NOT NULL,
                created_by TEXT,                 -- NULL for the notes imported from the old box
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- What the comment is about. Defaulted, because every row that existed before this
            -- column did was about a Crewfit order.
            ALTER TABLE comments ADD COLUMN IF NOT EXISTS entity TEXT NOT NULL DEFAULT 'crewfit_order';
            -- A reply hangs off the comment it answers; one level deep, because a thread that
            -- nests further stops being readable in a drawer.
            ALTER TABLE comments ADD COLUMN IF NOT EXISTS parent_id INTEGER;
            -- Who was named in it, resolved when it was posted rather than re-parsed on every
            -- read: usernames can change, and what matters is who was meant at the time.
            ALTER TABLE comments ADD COLUMN IF NOT EXISTS mentions TEXT;
            CREATE INDEX IF NOT EXISTS comments_entity_idx ON comments (entity, entity_id, created_at);
            CREATE INDEX IF NOT EXISTS comments_parent_idx ON comments (parent_id);

            -- Told to one person: you were named in a comment, or someone answered yours. Kept as
            -- rows rather than derived on read, because "have I seen this" is a fact about the
            -- person, not about the comment.
            CREATE TABLE IF NOT EXISTS notifications (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                username TEXT NOT NULL,          -- who it is for
                kind TEXT NOT NULL,              -- 'mention' | 'reply'
                title TEXT NOT NULL,
                body TEXT,
                link TEXT,                       -- where to go when it is clicked
                actor TEXT,                      -- who caused it
                read_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS notifications_inbox_idx ON notifications (username, read_at, created_at DESC);

            CREATE TABLE IF NOT EXISTS crewfit_order_audit (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                order_id INTEGER NOT NULL,
                sl_no INTEGER,
                customer_name TEXT,
                field TEXT NOT NULL,
                old_value TEXT,
                new_value TEXT,
                action TEXT NOT NULL DEFAULT 'update',  -- 'create' | 'update' | 'delete'
                changed_by TEXT,
                changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS crewfit_audit_order_idx ON crewfit_order_audit (order_id, changed_at);
            CREATE INDEX IF NOT EXISTS crewfit_audit_when_idx ON crewfit_order_audit (changed_at DESC);
            CREATE INDEX IF NOT EXISTS crewfit_audit_who_idx ON crewfit_order_audit (changed_by);
        `);
    } catch (e) { console.error('crewfit audit schema ensure:', e.message); }
}

// Blank-garment inventory (Normless → Inventory menu).
//
// Stock is held per BLANK — a plain garment in one colour and size — not per design. Seventy-odd
// Oversize designs are all printed on the same blank, so "Oversized Tee / Black / L" is a single
// pool that any of them draws from. Shopify's own per-variant counts track finished designs and
// will never agree with these, by design.
async function ensureInventorySchema() {
    try {
        await db.exec(`
            -- Orders the packing bench has confirmed as packed and handed to the courier.
            --
            -- A snapshot, not a join: the courier's AWB, who the parcel went to and what was in it
            -- are the facts of a dispatch, and they have to stay readable even after the order is
            -- edited, the customer changes their address, or Shopify stops serving an order older
            -- than sixty days. One row per order — a second scan of the same label is the same
            -- parcel, not a second one.
            CREATE TABLE IF NOT EXISTS packed_orders (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                order_number TEXT NOT NULL,
                shopify_order_id TEXT,
                awb TEXT,
                courier TEXT,
                tracking_url TEXT,
                customer_name TEXT,
                customer_phone TEXT,
                customer_email TEXT,
                ship_address TEXT,
                ship_city TEXT,
                ship_state TEXT,
                ship_pincode TEXT,
                total_price NUMERIC,
                total_qty INTEGER,
                items_json TEXT,
                note TEXT,
                packed_by TEXT,
                packed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS packed_orders_order_idx ON packed_orders (order_number);
            CREATE INDEX IF NOT EXISTS packed_orders_at_idx ON packed_orders (packed_at DESC);

            CREATE TABLE IF NOT EXISTS inventory_items (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                blank_type TEXT NOT NULL,
                color TEXT NOT NULL,
                size TEXT NOT NULL,
                qty INTEGER NOT NULL DEFAULT 0,
                reorder_level INTEGER NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS inventory_items_key_idx
                ON inventory_items (blank_type, color, size);

            -- Every change to a count, with what caused it. An order contributes exactly one row
            -- per (order, variant): the sync re-imports the same orders every 30 seconds, so the
            -- unique key below is what stops a sale being deducted twice. Re-processing an edited
            -- order updates the row and moves stock by the difference.
            CREATE TABLE IF NOT EXISTS inventory_movements (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                item_id INTEGER NOT NULL,
                delta INTEGER NOT NULL,
                reason TEXT NOT NULL,           -- 'order' | 'restock' | 'adjustment' | 'opening'
                source_ref TEXT,                -- '<shopify_order_id>:<variant_id>' for orders
                order_number TEXT,
                note TEXT,
                needs_review BOOLEAN DEFAULT false,
                review_reason TEXT,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS inventory_movements_source_idx
                ON inventory_movements (source_ref) WHERE source_ref IS NOT NULL;
            CREATE INDEX IF NOT EXISTS inventory_movements_item_idx ON inventory_movements (item_id);

            -- Local cache of what each Shopify product IS, so an order line can be resolved to a
            -- blank without calling Shopify per order. Refreshed on demand from the Products API.
            CREATE TABLE IF NOT EXISTS shopify_products (
                shopify_id BIGINT PRIMARY KEY,
                title TEXT,
                product_type TEXT,
                sku_prefix TEXT,
                blank_type TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- Every blank the Shopify catalogue implies, whether or not any has been counted yet.
            -- Without this the grid could only show blanks that already have stock, and a shop
            -- starting from zero would have no cell to type its first count into.
            CREATE TABLE IF NOT EXISTS inventory_catalog (
                blank_type TEXT NOT NULL,
                color TEXT NOT NULL,
                size TEXT NOT NULL,
                PRIMARY KEY (blank_type, color, size)
            );

            -- Order lines we could not resolve to a blank, kept rather than dropped: silently
            -- ignoring a sale is how an inventory drifts away from the shelf.
            CREATE TABLE IF NOT EXISTS inventory_unmapped (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                source_ref TEXT UNIQUE,
                order_number TEXT,
                product_title TEXT,
                product_type TEXT,
                variant TEXT,
                qty INTEGER,
                reason TEXT,
                dismissed BOOLEAN DEFAULT false,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            ALTER TABLE inventory_unmapped ADD COLUMN IF NOT EXISTS dismissed BOOLEAN DEFAULT false;

            -- Every colour/size a product is sold in. The blank grid only needs the garment, but
            -- an RTO piece is a printed one — it belongs to a design, so putting one on the shelf
            -- by hand means picking a product and one of its variants.
            CREATE TABLE IF NOT EXISTS shopify_variants (
                variant_id BIGINT PRIMARY KEY,
                shopify_product_id BIGINT NOT NULL,
                variant TEXT,
                color TEXT,
                size TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS shopify_variants_product_idx ON shopify_variants (shopify_product_id);
            -- What Shopify sells it for. An offline sale starts from this and may be discounted,
            -- so the shop price is worth having beside the one actually charged.
            ALTER TABLE shopify_variants ADD COLUMN IF NOT EXISTS price NUMERIC;

            -- Printed garments that came back — RTO, refused, undelivered. Not blank stock: the
            -- piece carries a design and can only go out again to an order for that same design
            -- and variant, which is what makes matching it to open orders worth doing.
            --
            -- Counts rather than a row per garment: a parcel of three comes back as one line, and
            -- pieces leave it one at a time. available = qty - qty_used - qty_written_off.
            CREATE TABLE IF NOT EXISTS inventory_rto (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                shopify_product_id BIGINT,
                variant_id BIGINT,             -- what an order line is matched on; exact, unlike text
                product_title TEXT NOT NULL,
                variant TEXT,
                color TEXT,
                size TEXT,
                blank_type TEXT,               -- where the blank credit goes when the piece is reused
                qty INTEGER NOT NULL DEFAULT 1,
                qty_used INTEGER NOT NULL DEFAULT 0,
                qty_written_off INTEGER NOT NULL DEFAULT 0,
                source_order_number TEXT,
                -- '<shopify_order_id>:<variant_id>', so scanning the same returned parcel twice
                -- cannot put the same garments on the shelf twice.
                source_ref TEXT,
                reason TEXT,
                note TEXT,
                location TEXT,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS inventory_rto_source_idx
                ON inventory_rto (source_ref) WHERE source_ref IS NOT NULL;

            -- What happened to each returned piece, so "where did that one go" has an answer.
            CREATE TABLE IF NOT EXISTS inventory_rto_events (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                rto_id INTEGER NOT NULL,
                kind TEXT NOT NULL,            -- 'in' | 'used' | 'damaged' | 'removed'
                qty INTEGER NOT NULL,
                order_number TEXT,             -- the order it went out to, for 'used'
                note TEXT,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS inventory_rto_events_rto_idx ON inventory_rto_events (rto_id);

            -- Write-offs. A ruined blank and a ruined printed piece cost different things and come
            -- off different shelves, so which one it was is recorded rather than assumed.
            CREATE TABLE IF NOT EXISTS inventory_damaged (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                kind TEXT NOT NULL,            -- 'blank' | 'finished'
                blank_type TEXT, color TEXT, size TEXT,
                shopify_product_id BIGINT, variant_id BIGINT, product_title TEXT, variant TEXT,
                rto_id INTEGER,                -- set when the piece came off the RTO shelf
                qty INTEGER NOT NULL,
                stage TEXT,                    -- printing | stitching | packing | courier | other
                reason TEXT,
                note TEXT,
                movement_id INTEGER,           -- the blank deduction this caused, so it can be undone
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS inventory_damaged_created_idx ON inventory_damaged (created_at DESC);

            -- A standing "you already have this one" notice, raised once when an order is first
            -- seen to want something the RTO shelf holds.
            --
            -- Kept as a row rather than recomputed from the order's status, because the prompt has
            -- to outlive the condition that raised it: an order is marked fulfilled at handover,
            -- which is around when it gets printed, so a notice that vanished on fulfilment
            -- disappeared at the moment it still mattered. It goes only when a person says what
            -- they did — sent the returned piece, or printed a fresh one anyway — and that answer
            -- is the history of how often the shelf actually saved a garment.
            CREATE TABLE IF NOT EXISTS inventory_rto_alerts (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                source TEXT NOT NULL,               -- 'shop' | 'seeding'
                order_ref TEXT NOT NULL,            -- '#10634' or 'M005'
                shopify_order_id TEXT,
                marketing_id INTEGER,
                customer TEXT,
                order_date TIMESTAMP,
                shopify_product_id BIGINT,
                variant_id BIGINT,
                product_title TEXT NOT NULL,
                variant TEXT,
                color TEXT,
                size TEXT,
                blank_type TEXT,
                qty INTEGER NOT NULL DEFAULT 1,
                -- One notice per order and garment, whatever else changes about either.
                match_key TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'open',  -- open | used | skipped
                rto_id INTEGER,                       -- the shelf entry it was served from
                resolution_note TEXT,
                resolved_by TEXT,
                resolved_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS inventory_rto_alerts_key_idx ON inventory_rto_alerts (match_key);
            CREATE INDEX IF NOT EXISTS inventory_rto_alerts_status_idx ON inventory_rto_alerts (status);

            -- CREATE TABLE IF NOT EXISTS leaves an existing table alone, so anything added to the
            -- definitions above after they first ran has to arrive as its own ALTER.
            -- Shopify knows an order is cancelled or on hold; we did not, so the RTO shelf kept
            -- offering pieces to orders that are never going out.
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS on_hold BOOLEAN DEFAULT false;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS tags TEXT;
            -- on_hold is what everything checks: Shopify's hold OR the team's own. The sync writes
            -- shopify_hold and recomputes on_hold, so a hold the team placed survives every sync.
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS shopify_hold BOOLEAN;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS held_at TIMESTAMPTZ;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS held_by TEXT;
            -- Where the order goes (Shopify's shipping address), so Shipping can check the pincode with
            -- Delhivery and show the address for another courier without asking Shopify each time.
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS ship_name TEXT;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS ship_phone TEXT;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS ship_address TEXT;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS ship_city TEXT;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS ship_state TEXT;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS ship_pincode TEXT;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS hold_reason TEXT;
            UPDATE orders SET shopify_hold = COALESCE(on_hold, false) WHERE shopify_hold IS NULL;
            -- Every phone on an order (the order's own, shipping, billing, the customer's), last ten
            -- digits each, and its email: how a WhatsApp chat finds its orders when the Shopify
            -- customer profile has no phone (Razorpay checkouts put it on the order, not the profile).
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS phones TEXT[];
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS email TEXT;
            CREATE INDEX IF NOT EXISTS orders_phones_idx ON orders USING GIN (phones);

            ALTER TABLE inventory_rto ADD COLUMN IF NOT EXISTS variant_id BIGINT;
            ALTER TABLE inventory_damaged ADD COLUMN IF NOT EXISTS variant_id BIGINT;
            CREATE INDEX IF NOT EXISTS inventory_rto_variant_idx ON inventory_rto (variant_id);
        `);
        await db.exec(`
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_inventory BOOLEAN DEFAULT false;
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_edit_inventory BOOLEAN DEFAULT false;
            -- Bulk import rewrites the shelf from a file. Editing one entry at a time is a
            -- different level of trust from editing two hundred at once, so it is its own flag.
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_import_rto BOOLEAN DEFAULT false;
        `);

        // When an order was fulfilled — which Shopify's payload does not say, only that it was.
        // The sync stamps it the first time it sees the order fulfilled. The RTO shelf needs it to
        // tell "fulfilled this morning, being packed now" from "fulfilled last week, in transit".
        // Done in code rather than as a bare ALTER because the one-time backfill must run exactly
        // once: on later boots the sync is the only thing allowed to set it.
        const hasFulfilledAt = (await db.query(
            `SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'fulfilled_at'`)).rows.length;
        if (!hasFulfilledAt) {
            await db.exec(`ALTER TABLE orders ADD COLUMN fulfilled_at TIMESTAMP`);
            // The order date is the best available guess for everything already fulfilled — and,
            // more to the point, it keeps three thousand old parcels from all looking like today's.
            await db.query(
                `UPDATE orders SET fulfilled_at = created_at
                  WHERE fulfilled_at IS NULL AND UPPER(COALESCE(fulfillment_status,'')) IN ('FULFILLED','RESTOCKED')`);
            console.log('🗓  orders.fulfilled_at added and backfilled from the order date');
        }
    } catch (e) { console.error('inventory schema ensure:', e.message); }
}

// GST sales invoicing (Normless → Invoices menu)
async function ensureGstSchema() {
    try {
        await db.exec(`
            -- One row per Shopify order that has ever appeared on a GST sales report. The invoice
            -- number is assigned once and never recomputed: regenerating a period must reproduce
            -- the exact numbers already filed, so this table — not the report — is the record.
            CREATE TABLE IF NOT EXISTS gst_invoice_numbers (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                fy TEXT NOT NULL,
                seq INTEGER NOT NULL,
                invoice_no TEXT NOT NULL,
                order_name TEXT NOT NULL,
                order_date DATE,
                assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS gst_invoice_order_idx ON gst_invoice_numbers (fy, order_name);
            CREATE UNIQUE INDEX IF NOT EXISTS gst_invoice_seq_idx ON gst_invoice_numbers (fy, seq);

            -- Where each financial year's numbering starts. Needed because FY 26-27 was invoiced
            -- by hand in "GST Sales FY 26-27.xlsx" up to NL/2594 before this module existed, and
            -- those orders are past Shopify's 60-day read window so they can't be back-filled.
            CREATE TABLE IF NOT EXISTS gst_sequences (
                fy TEXT PRIMARY KEY,
                seed INTEGER NOT NULL DEFAULT 0,
                note TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            INSERT INTO gst_sequences (fy, seed, note)
            VALUES ('26-27', 2594, 'Continues the hand-kept workbook, which ended at NL/2594/26-27 on 30 Jun 2026')
            ON CONFLICT (fy) DO NOTHING;

            -- Download history shown under the generator.
            CREATE TABLE IF NOT EXISTS gst_reports (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                period_label TEXT,
                from_date DATE NOT NULL,
                to_date DATE NOT NULL,
                filename TEXT NOT NULL,
                stored_name TEXT NOT NULL,
                row_count INTEGER DEFAULT 0,
                total_qty INTEGER DEFAULT 0,
                taxable_value NUMERIC DEFAULT 0,
                gst_total NUMERIC DEFAULT 0,
                gross_total NUMERIC DEFAULT 0,
                invoice_from TEXT,
                invoice_to TEXT,
                generated_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS gst_reports_created_idx ON gst_reports (created_at DESC);
            -- Sales and purchase registers share this history table.
            ALTER TABLE gst_reports ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'sales';

            -- Suppliers exist purely to autofill the purchase form: three vendors account for
            -- 74 of the first 102 bills, so retyping their GSTIN and address every time is the
            -- bulk of the data entry. Purchases snapshot these values rather than joining to
            -- them (see below), so editing a supplier never rewrites a filed return.
            CREATE TABLE IF NOT EXISTS gst_suppliers (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                name TEXT NOT NULL,
                gstin TEXT,
                location TEXT,
                default_particulars TEXT,
                default_gst_pct NUMERIC,
                default_rate NUMERIC,
                intra_state BOOLEAN DEFAULT true,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS gst_suppliers_key_idx
                ON gst_suppliers (LOWER(name), COALESCE(NULLIF(gstin, ''), ''));

            -- One row per supplier bill, entered by hand — there is no upstream system holding
            -- purchases the way Shopify holds sales.
            --
            -- Money is stored as entered, not recomputed on read: 22 of the first 102 bills have
            -- a GST value that isn't taxable x rate (Delhivery rounds to whole rupees), and input
            -- tax credit is claimed on what the vendor actually charged. The figures on the bill
            -- win over the formula.
            CREATE TABLE IF NOT EXISTS gst_purchases (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                purchase_date DATE NOT NULL,
                particulars TEXT,
                company_name TEXT NOT NULL,
                invoice_no TEXT NOT NULL,
                location TEXT,
                gstin TEXT,
                gst_pct NUMERIC NOT NULL DEFAULT 0,
                qty NUMERIC,
                rate NUMERIC,
                taxable NUMERIC NOT NULL DEFAULT 0,
                gst_amount NUMERIC NOT NULL DEFAULT 0,
                gross NUMERIC NOT NULL DEFAULT 0,
                cgst NUMERIC NOT NULL DEFAULT 0,
                sgst NUMERIC NOT NULL DEFAULT 0,
                igst NUMERIC NOT NULL DEFAULT 0,
                supplier_id INTEGER REFERENCES gst_suppliers(id) ON DELETE SET NULL,
                source TEXT DEFAULT 'manual',
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- The realistic entry error is booking the same bill twice. Unregistered suppliers
            -- have no GSTIN, so fall back to the company name as the identity.
            CREATE UNIQUE INDEX IF NOT EXISTS gst_purchases_bill_idx ON gst_purchases
                (LOWER(COALESCE(NULLIF(gstin, ''), company_name)), LOWER(invoice_no));
            CREATE INDEX IF NOT EXISTS gst_purchases_date_idx ON gst_purchases (purchase_date);
        `);
    } catch (err) {
        console.error('ensureGstSchema error:', err.message);
    }
}

// Influencer marketing (Normless → Marketing menu): the roster of creators we collab with, and
// the seeding orders raised against them. Orders are deliberately not Shopify orders — most go
// out as barter with no transaction — but they carry the Shopify order number when one exists.
async function ensureMarketingSchema() {
    try {
        await db.exec(`
            CREATE TABLE IF NOT EXISTS marketing_influencers (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                name TEXT NOT NULL,
                content_type TEXT,
                platform TEXT DEFAULT 'Instagram',
                profile_url TEXT,
                collab_type TEXT DEFAULT 'Barter',
                location TEXT,
                payment_per_video TEXT,
                total_content INTEGER DEFAULT 0,
                email TEXT,
                contact_number TEXT,
                address TEXT,
                notes TEXT,
                active BOOLEAN DEFAULT true,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS marketing_influencers_name_idx ON marketing_influencers (LOWER(name));

            CREATE TABLE IF NOT EXISTS marketing_orders (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                ref_no INTEGER,
                influencer_id INTEGER REFERENCES marketing_influencers(id) ON DELETE SET NULL,
                -- Snapshot of where this parcel actually went. Kept on the order rather than read
                -- through the influencer, so correcting a creator's current address later never
                -- rewrites the address a past parcel was sent to.
                name TEXT, email TEXT, contact_number TEXT, address TEXT,
                collab_type TEXT,
                -- [{ product, variant, sku, qty, image, shopify_product_id, shopify_variant_id }]
                items TEXT,
                total_qty INTEGER DEFAULT 0,
                order_date DATE NOT NULL,
                status TEXT DEFAULT 'Pending Approval',
                notes TEXT,
                -- Production & dispatch half of the sheet
                fulfilled_date DATE,
                shopify_order_number TEXT,
                shipping_partner TEXT,
                awb TEXT,
                tracking_link TEXT,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- Who released this order for dispatch. An order is raised by marketing and only
            -- leaves once someone signs it off, so the approval is recorded on the order rather
            -- than inferred from its status.
            ALTER TABLE marketing_orders ADD COLUMN IF NOT EXISTS approved_by TEXT;
            ALTER TABLE marketing_orders ADD COLUMN IF NOT EXISTS approved_at TIMESTAMP;
            -- Did the creator actually post? Separate from the dispatch status on purpose: a
            -- parcel is Delivered long before the video goes up, and the whole point of seeding
            -- is the content. 'Pending' until someone marks it posted with the link.
            ALTER TABLE marketing_orders ADD COLUMN IF NOT EXISTS post_status TEXT DEFAULT 'Pending';
            ALTER TABLE marketing_orders ADD COLUMN IF NOT EXISTS video_link TEXT;
            ALTER TABLE marketing_orders ADD COLUMN IF NOT EXISTS posted_at TIMESTAMP;
            ALTER TABLE marketing_orders ADD COLUMN IF NOT EXISTS posted_by TEXT;
            UPDATE marketing_orders SET post_status = 'Pending' WHERE post_status IS NULL;
            -- The sheet's original vocabulary predates the approval step; these are the same two
            -- stages named for what they are now waiting on.
            UPDATE marketing_orders SET status = 'Pending Approval' WHERE status = 'Requested';
            UPDATE marketing_orders SET status = 'Dispatch Pending' WHERE status = 'Packed';
            CREATE UNIQUE INDEX IF NOT EXISTS marketing_orders_ref_idx ON marketing_orders (ref_no);
            CREATE INDEX IF NOT EXISTS marketing_orders_date_idx ON marketing_orders (order_date DESC);
            CREATE INDEX IF NOT EXISTS marketing_orders_influencer_idx ON marketing_orders (influencer_id);

            -- The daily HTML report a scheduled Claude run builds from Meta Ads and Shopify.
            -- content_hash lets a retried upload land once instead of twice.
            CREATE TABLE IF NOT EXISTS marketing_reports (
                id SERIAL PRIMARY KEY,
                title TEXT NOT NULL,
                report_date DATE NOT NULL,
                source TEXT,
                html TEXT NOT NULL,
                size_bytes INTEGER,
                content_hash TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS marketing_reports_hash_idx ON marketing_reports (content_hash);
            CREATE INDEX IF NOT EXISTS marketing_reports_date_idx ON marketing_reports (report_date DESC);
        `);
    } catch (err) {
        console.error('ensureMarketingSchema error:', err.message);
    }
}

// Shoot samples (Marketing → Samples) and offline sales (its own menu)
/**
 * Customer support — what a customer asked for after the order was placed.
 *
 * This work is done by hand, on WhatsApp mostly: a customer says the size is wrong, somebody
 * arranges a return, a replacement goes out, and days later it is closed. It lived in a
 * spreadsheet, which is why it is a table and not a column on the order — a request is its own
 * thing with its own clock, one order can raise several, and the request outlives the sixty-day
 * window Shopify will still serve an order inside.
 *
 * The customer's name, phone and email are snapshotted the way packed_orders does it, for the same
 * reason: the ticket has to still read correctly when the order is gone.
 *
 * Seeding orders are not in here. Marketing raises and tracks those on its own page, and the two
 * were only ever in one spreadsheet because it was one spreadsheet.
 */
/**
 * Bank statements, and every line inside them.
 *
 * Two tables because they answer two questions. A statement is a document somebody uploaded —
 * which account, which period, what the bank itself says the opening and closing balances were.
 * A transaction is one line of it, and the line is what the reporting is built from.
 *
 * The bank's own totals are kept on the statement so every upload can be checked against them:
 * opening + credits - debits has to equal closing, or the parse missed something. A report that
 * silently drops a line is worse than no report, so a statement that does not tie out is marked
 * rather than quietly used.
 *
 * Transactions are deduplicated on a fingerprint of the line itself, so re-uploading an
 * overlapping period — or the same statement twice — cannot double-count a rupee.
 */
async function ensureBankingSchema() {
    try {
        await db.exec(`
            CREATE TABLE IF NOT EXISTS bank_statements (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                bank TEXT,
                account_label TEXT,            -- what the bank calls the account, as printed
                account_last4 TEXT,
                period_from DATE,
                period_to DATE,
                opening_balance NUMERIC,
                closing_balance NUMERIC,
                -- The bank's own totals, as printed on the statement.
                stated_debits NUMERIC,
                stated_credits NUMERIC,
                txn_count INTEGER DEFAULT 0,
                -- Does the arithmetic tie out against those totals?
                reconciled BOOLEAN DEFAULT false,
                reconcile_note TEXT,
                file_name TEXT,
                file_path TEXT,                -- under server/storage/bank, never served publicly
                file_sha256 TEXT,              -- the same document uploaded twice is one statement
                page_count INTEGER,
                uploaded_by TEXT,
                uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS bank_statements_sha_idx ON bank_statements (file_sha256);
            CREATE INDEX IF NOT EXISTS bank_statements_period_idx ON bank_statements (period_from DESC);

            CREATE TABLE IF NOT EXISTS bank_transactions (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                statement_id INTEGER REFERENCES bank_statements(id) ON DELETE CASCADE,
                account_last4 TEXT,
                txn_date DATE NOT NULL,
                value_date DATE,
                -- Exactly what the bank printed, kept whole: it is the only description there is,
                -- and the one anybody reads to work out what a payment was.
                narration TEXT NOT NULL,
                ref_no TEXT,
                debit NUMERIC DEFAULT 0,
                credit NUMERIC DEFAULT 0,
                balance NUMERIC,
                -- What this line is, in business terms. Worked out from the narration on import and
                -- correctable by hand — the correction is what teaches the next import.
                category TEXT,
                counterparty TEXT,
                channel TEXT,                  -- UPI, NEFT, IMPS, ATM, card, charges...
                note TEXT,
                categorised_by TEXT,
                row_no INTEGER,                -- its place in the statement, for reading in order
                fingerprint TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS bank_transactions_fp_idx ON bank_transactions (fingerprint);
            CREATE INDEX IF NOT EXISTS bank_transactions_date_idx ON bank_transactions (txn_date DESC);
            CREATE INDEX IF NOT EXISTS bank_transactions_cat_idx ON bank_transactions (category);
            CREATE INDEX IF NOT EXISTS bank_transactions_stmt_idx ON bank_transactions (statement_id);

            -- How a narration gets its category. Seeded with the rules below, then added to every
            -- time somebody corrects a line: the correction is the rule.
            CREATE TABLE IF NOT EXISTS bank_rules (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                match TEXT NOT NULL,           -- matched case-insensitively against the narration
                category TEXT NOT NULL,
                counterparty TEXT,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS bank_rules_match_idx ON bank_rules (LOWER(match));
        `);
    } catch (err) {
        console.error('ensureBankingSchema error:', err.message);
    }
}

/**
 * Two WhatsApp numbers in one CRM: Crewfit's and Normless's.
 *
 * Until now there was one number, so a contact was simply a phone number. A customer can write to
 * both brands, though, and the two threads must never merge — Crewfit's reps should not read a
 * Normless refund chat, and a reply must leave from the number it was written to. So contacts,
 * conversations, saved replies and templates (which Meta approves per business account) each
 * belong to a line. Everything that existed before is Crewfit's.
 */
async function ensureWaLinesSchema() {
    try {
        await db.exec(`
            CREATE TABLE IF NOT EXISTS wa_lines (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                brand TEXT UNIQUE NOT NULL,          -- 'crewfit' | 'normless'
                name TEXT NOT NULL,
                -- The number connected from the CRM, as wa-connect writes it (token sealed), and
                -- the two one-off imports Coexistence allows after connecting.
                connection TEXT,
                history_import TEXT,
                contacts_import TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            INSERT INTO wa_lines (brand, name) VALUES ('crewfit', 'Crewfit'), ('normless', 'Normless')
                ON CONFLICT (brand) DO NOTHING;

            -- Crewfit's connection used to live in wa_settings; it moves onto its line once.
            UPDATE wa_lines l SET
                connection = COALESCE(l.connection, (SELECT value FROM wa_settings WHERE key = 'connection')),
                history_import = COALESCE(l.history_import, (SELECT value FROM wa_settings WHERE key = 'history_import')),
                contacts_import = COALESCE(l.contacts_import, (SELECT value FROM wa_settings WHERE key = 'contacts_import'))
             WHERE l.brand = 'crewfit';

            ALTER TABLE wa_contacts ADD COLUMN IF NOT EXISTS line_id INTEGER REFERENCES wa_lines(id);
            UPDATE wa_contacts SET line_id = (SELECT id FROM wa_lines WHERE brand = 'crewfit') WHERE line_id IS NULL;
            ALTER TABLE wa_contacts ALTER COLUMN line_id SET NOT NULL;
            -- One contact per number per line, instead of one per number.
            ALTER TABLE wa_contacts DROP CONSTRAINT IF EXISTS wa_contacts_phone_key;
            CREATE UNIQUE INDEX IF NOT EXISTS wa_contacts_line_phone_idx ON wa_contacts (line_id, phone);

            -- The line again on the thread, so every inbox query can filter without a join.
            ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS line_id INTEGER REFERENCES wa_lines(id);
            UPDATE wa_conversations c SET line_id = k.line_id FROM wa_contacts k
             WHERE k.id = c.contact_id AND c.line_id IS NULL;
            ALTER TABLE wa_conversations ALTER COLUMN line_id SET NOT NULL;
            CREATE INDEX IF NOT EXISTS wa_conversations_line_idx ON wa_conversations (line_id, last_message_at DESC);

            ALTER TABLE wa_quick_replies ADD COLUMN IF NOT EXISTS line_id INTEGER REFERENCES wa_lines(id);
            UPDATE wa_quick_replies SET line_id = (SELECT id FROM wa_lines WHERE brand = 'crewfit') WHERE line_id IS NULL;
            ALTER TABLE wa_quick_replies ALTER COLUMN line_id SET NOT NULL;

            -- Meta approves templates per business account, so each line has its own list.
            ALTER TABLE wa_templates ADD COLUMN IF NOT EXISTS line_id INTEGER REFERENCES wa_lines(id);
            UPDATE wa_templates SET line_id = (SELECT id FROM wa_lines WHERE brand = 'crewfit') WHERE line_id IS NULL;
            ALTER TABLE wa_templates ALTER COLUMN line_id SET NOT NULL;
            ALTER TABLE wa_templates DROP CONSTRAINT IF EXISTS wa_templates_name_language_key;
            CREATE UNIQUE INDEX IF NOT EXISTS wa_templates_line_name_idx ON wa_templates (line_id, name, language);

            -- Normless's inbox has its own pair of grants; Crewfit keeps can_view/manage_whatsapp.
            -- What a manager set for the line's inbox and bot (Normless's settings live here).
            ALTER TABLE wa_lines ADD COLUMN IF NOT EXISTS settings TEXT;
            -- The name a customer sees when a person takes a Normless chat ("this is Priya from the
            -- Normless team"); taken from the login when not set.
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS wa_display_name TEXT;
            -- When the Normless bot last handed a chat to the team, so it does not take the chat
            -- back while it waits for somebody to pick it up.
            ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS nl_handoff_at TIMESTAMP;
            -- A template's Meta id and its full parts, so it can be previewed and edited in the CRM.
            ALTER TABLE wa_templates ADD COLUMN IF NOT EXISTS meta_id TEXT;
            ALTER TABLE wa_templates ADD COLUMN IF NOT EXISTS components TEXT;
            ALTER TABLE wa_templates ADD COLUMN IF NOT EXISTS rejected_reason TEXT;
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_wa_normless BOOLEAN DEFAULT false;
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_manage_wa_normless BOOLEAN DEFAULT false;
            -- Each inbox's Dashboard and Settings are their own grants. They start as whoever
            -- could open them before (the inbox's managers), so nobody's access changes; after
            -- that they are set in Admin like any other permission.
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_wa_dashboard BOOLEAN;
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_manage_wa_settings BOOLEAN;
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_wa_nl_dashboard BOOLEAN;
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_manage_wa_nl_settings BOOLEAN;
            UPDATE admin_users SET can_view_wa_dashboard = COALESCE(can_manage_whatsapp, false) WHERE can_view_wa_dashboard IS NULL;
            UPDATE admin_users SET can_manage_wa_settings = COALESCE(can_manage_whatsapp, false) WHERE can_manage_wa_settings IS NULL;
            UPDATE admin_users SET can_view_wa_nl_dashboard = COALESCE(can_manage_wa_normless, false) WHERE can_view_wa_nl_dashboard IS NULL;
            UPDATE admin_users SET can_manage_wa_nl_settings = COALESCE(can_manage_wa_normless, false) WHERE can_manage_wa_nl_settings IS NULL;

            -- Our own short links for template buttons (ops.normless.store/go/abc123), so a
            -- checkout or tracking link never passes through a third party's redirector.
            CREATE TABLE IF NOT EXISTS nl_links (
                code TEXT PRIMARY KEY,
                url TEXT NOT NULL,
                kind TEXT,
                ref TEXT,
                clicks INTEGER NOT NULL DEFAULT 0,
                last_click_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            -- Checkouts Razorpay reports as abandoned, kept until they order or the reminders run out.
            CREATE TABLE IF NOT EXISTS nl_carts (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                line_id INTEGER NOT NULL REFERENCES wa_lines(id),
                token TEXT NOT NULL,
                phone TEXT,
                email TEXT,
                name TEXT,
                checkout_url TEXT,
                items TEXT,
                total NUMERIC(12,2),
                currency TEXT,
                payload TEXT,
                recovered_at TIMESTAMPTZ,
                order_name TEXT,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (line_id, token)
            );
            CREATE INDEX IF NOT EXISTS nl_carts_open_idx ON nl_carts (line_id, created_at) WHERE recovered_at IS NULL;
            -- Every automatic template: one row per event per order/cart/shipment, which is also
            -- what stops the same message going twice.
            CREATE TABLE IF NOT EXISTS nl_auto_sends (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                line_id INTEGER NOT NULL REFERENCES wa_lines(id),
                event TEXT NOT NULL,
                ref TEXT NOT NULL,
                label TEXT,
                phone TEXT,
                conversation_id INTEGER,
                template TEXT,
                status TEXT NOT NULL DEFAULT 'sending',
                wamid TEXT,
                error TEXT,
                reply TEXT,
                replied_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (line_id, event, ref)
            );
            CREATE INDEX IF NOT EXISTS nl_auto_sends_recent_idx ON nl_auto_sends (line_id, created_at DESC);
            -- Every Claude API call: tokens and what they cost, for the AI agent's spend page.
            CREATE TABLE IF NOT EXISTS ai_usage (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                feature TEXT NOT NULL,
                model TEXT,
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                cache_write_tokens INTEGER NOT NULL DEFAULT 0,
                cost_usd NUMERIC(12,6) NOT NULL DEFAULT 0,
                conversation_id INTEGER,
                ref TEXT,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS ai_usage_at_idx ON ai_usage (created_at);
            -- What the team taught the Normless AI agent: standing lessons, and announcements that
            -- run out on a date (a dispatch delay, Instagram being down).
            CREATE TABLE IF NOT EXISTS nl_ai_lessons (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                line_id INTEGER NOT NULL REFERENCES wa_lines(id),
                kind TEXT NOT NULL DEFAULT 'lesson',
                title TEXT,
                body TEXT NOT NULL,
                active BOOLEAN NOT NULL DEFAULT true,
                expires_at TIMESTAMPTZ,
                source TEXT NOT NULL DEFAULT 'manual',
                conversation_id INTEGER,
                created_by TEXT,
                used_count INTEGER NOT NULL DEFAULT 0,
                last_used_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            -- What the agent asked the team because it didn't know, and what they told it.
            CREATE TABLE IF NOT EXISTS nl_ai_questions (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                line_id INTEGER NOT NULL REFERENCES wa_lines(id),
                conversation_id INTEGER NOT NULL,
                question TEXT NOT NULL,
                context TEXT,
                status TEXT NOT NULL DEFAULT 'open',
                answer TEXT,
                answered_by TEXT,
                answered_at TIMESTAMPTZ,
                lesson_id INTEGER,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS nl_ai_questions_open_idx ON nl_ai_questions (line_id, status, created_at DESC);
            -- A person can stop the agent on one chat ("I'll handle this one").
            ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS ai_paused BOOLEAN NOT NULL DEFAULT false;
            -- Teaching the agent, answering its questions and seeing its spend: its own grant,
            -- starting as whoever can change Normless's WhatsApp settings.
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_manage_nl_ai BOOLEAN;
            UPDATE admin_users SET can_manage_nl_ai = COALESCE(can_manage_wa_nl_settings, false) WHERE can_manage_nl_ai IS NULL;
            -- Replied STOP: no marketing templates (cart reminders, offers); order updates still go.
            ALTER TABLE wa_contacts ADD COLUMN IF NOT EXISTS opted_out_at TIMESTAMPTZ;
            -- Their WhatsApp profile photo, where one was brought in (the Cloud API does not give them).
            ALTER TABLE wa_contacts ADD COLUMN IF NOT EXISTS avatar_url TEXT;
            -- The message this one answers, as WhatsApp's own id: a reply the customer made to one of
            -- ours, or one of ours to one of theirs.
            ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS reply_to TEXT;
            -- What Meta says each message we sent is charged as, from its status updates: the
            -- category (marketing, utility, authentication, service), whether it is billed, and
            -- why not (inside the customer-service window, or a lead from an ad).
            ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS pricing_category TEXT;
            ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS pricing_type TEXT;
            ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS billable BOOLEAN;
            -- "No reply needed": the customer's last word was a thank-you, and somebody said so. The
            -- chat stops counting as waiting up to that message.
            ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS settled_msg_id INTEGER;
            ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS settled_at TIMESTAMP;
            ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS settled_by TEXT;
            -- Crewfit: may the bot answer this chat? NULL follows the default — it answers while
            -- nobody has the chat and stays out once somebody does; true / false is a person's
            -- choice ("Hand to bot" / "Take over").
            ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS bot_on BOOLEAN;
            -- What the menu asks besides product, colour and quantity: where the logo goes.
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS printing_placement TEXT;
            -- When the customer was told their details are with the design team (once per lead).
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS mockup_notice_at TIMESTAMP;
            -- Every product an enquiry is for, with its quantity: [{ product, quantity }]. The single
            -- product_interest / quantity columns carry them joined, for everything that reads those.
            ALTER TABLE crewfit_leads ADD COLUMN IF NOT EXISTS products TEXT;
            -- "Who spoke last", by when it was said: the inbox asks it of every chat it lists.
            CREATE INDEX IF NOT EXISTS wa_messages_thread_time_idx ON wa_messages (conversation_id, (COALESCE(sent_at, created_at)) DESC, id DESC);
            CREATE TABLE IF NOT EXISTS nl_auto_state (
                line_id INTEGER NOT NULL REFERENCES wa_lines(id),
                key TEXT NOT NULL,
                value TEXT,
                PRIMARY KEY (line_id, key)
            );
            -- WhatsApp voice calls, both ways. The audio never touches the server; this is the
            -- record (and which browser picked up). The SDPs are kept only while the call is set up.
            CREATE TABLE IF NOT EXISTS wa_calls (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                line_id INTEGER NOT NULL REFERENCES wa_lines(id),
                conversation_id INTEGER REFERENCES wa_conversations(id) ON DELETE CASCADE,
                message_id INTEGER,
                wacid TEXT UNIQUE,                   -- WhatsApp's call id
                direction TEXT NOT NULL,             -- 'in' (customer called) | 'out' (we called)
                -- calling | ringing | connecting | accepted | completed | missed | rejected | no_answer | failed
                status TEXT NOT NULL DEFAULT 'ringing',
                started_by TEXT,                     -- who placed an outgoing call
                answered_by TEXT,                    -- who took an incoming one
                offer_sdp TEXT,
                answer_sdp TEXT,
                answered_at TIMESTAMPTZ,
                ended_at TIMESTAMPTZ,
                duration_sec INTEGER,
                error TEXT,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS wa_calls_live_idx ON wa_calls (line_id, created_at) WHERE ended_at IS NULL;
            -- The call's recording, made in the browser that took the call, and when the customer
            -- was told in the chat that it was being recorded.
            ALTER TABLE wa_calls ADD COLUMN IF NOT EXISTS recording_url TEXT;
            ALTER TABLE wa_calls ADD COLUMN IF NOT EXISTS recording_mime TEXT;
            ALTER TABLE wa_calls ADD COLUMN IF NOT EXISTS recording_bytes INTEGER;
            ALTER TABLE wa_calls ADD COLUMN IF NOT EXISTS recorded_by TEXT;
            ALTER TABLE wa_calls ADD COLUMN IF NOT EXISTS notice_sent_at TIMESTAMPTZ;
            -- Crewfit's lead statuses gain "Follow-up", once, and are put in the order the team
            -- works through them. After that the order is whatever is set in Settings.
            DO $$ BEGIN
                IF to_regclass('wa_lead_statuses') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM wa_lead_statuses WHERE key = 'followup') THEN
                    INSERT INTO wa_lead_statuses (key, name, color, stage, sort_order) VALUES ('followup', 'Follow-up', '#f59e0b', 'open', 5);
                    UPDATE wa_lead_statuses SET sort_order = CASE key WHEN 'new' THEN 0 WHEN 'enquiry' THEN 1 WHEN 'qualified' THEN 2
                        WHEN 'need_mockup' THEN 3 WHEN 'mock_completed' THEN 4 WHEN 'followup' THEN 5 WHEN 'paid' THEN 6
                        WHEN 'partially_paid' THEN 7 ELSE sort_order + 10 END;
                END IF;
            END $$;
            -- Marketing broadcasts: one approved template sent to a list of customers, in the
            -- background. Recipients are worked out when it is made; each row is one message.
            CREATE TABLE IF NOT EXISTS wa_broadcasts (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                line_id INTEGER NOT NULL REFERENCES wa_lines(id),
                name TEXT NOT NULL,
                template TEXT NOT NULL,
                language TEXT NOT NULL,
                vars TEXT,
                header_image TEXT,
                link_url TEXT,
                audience TEXT,
                status TEXT NOT NULL DEFAULT 'draft',      -- draft | sending | paused | done | cancelled
                total INTEGER NOT NULL DEFAULT 0,
                sent INTEGER NOT NULL DEFAULT 0,
                failed INTEGER NOT NULL DEFAULT 0,
                skipped INTEGER NOT NULL DEFAULT 0,
                error TEXT,
                created_by TEXT,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                started_at TIMESTAMPTZ,
                finished_at TIMESTAMPTZ
            );
            CREATE TABLE IF NOT EXISTS wa_broadcast_recipients (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                broadcast_id INTEGER NOT NULL REFERENCES wa_broadcasts(id) ON DELETE CASCADE,
                phone TEXT NOT NULL,
                name TEXT,
                status TEXT NOT NULL DEFAULT 'pending',     -- pending | sending | sent | failed | skipped | cancelled
                wamid TEXT,
                conversation_id INTEGER,
                error TEXT,
                sent_at TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS wa_broadcast_recipients_queue_idx ON wa_broadcast_recipients (broadcast_id, status, id);
            -- A batch: the broadcast pauses once this many recipients have been dealt with.
            ALTER TABLE wa_broadcasts ADD COLUMN IF NOT EXISTS batch_stop INTEGER;
            CREATE INDEX IF NOT EXISTS wa_calls_thread_idx ON wa_calls (conversation_id, id);
            -- A chat somebody has muted: no sound, no badge for them. Per person, not per chat.
            CREATE TABLE IF NOT EXISTS wa_conversation_mutes (
                conversation_id INTEGER NOT NULL REFERENCES wa_conversations(id) ON DELETE CASCADE,
                username TEXT NOT NULL,              -- lower-cased admin_users.username
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (conversation_id, username)
            );
        `);
    } catch (err) {
        console.error('ensureWaLinesSchema error:', err.message);
    }
}

async function ensureSupportSchema() {
    try {
        await db.exec(`
            CREATE TABLE IF NOT EXISTS support_tickets (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                ref_no INTEGER,
                -- The Shopify order this is about, as text: an old order may no longer be a row in
                -- orders, and the ticket still has to say which order it was.
                order_number TEXT,
                shopify_order_id TEXT,
                customer_name TEXT,
                customer_phone TEXT,
                customer_email TEXT,
                -- Where the customer reached out: WhatsApp, Email, Instagram, Phone.
                source TEXT,
                -- What they are asking for, and why. Both the spreadsheet's words.
                nature TEXT,
                reason TEXT,
                -- Whether the customer has paid for the replacement/reship where one is charged.
                payment_status TEXT,
                request TEXT,
                -- Open or Closed, and how far along it is. Two columns because the sheet had two:
                -- a ticket can be Closed with the work Completed, or still Open and In Progress.
                status TEXT DEFAULT 'Open',
                progress TEXT DEFAULT 'Pending',
                -- What operations actually did about it: Replacement Initiated, Refunded, ...
                action TEXT,
                ops_note TEXT,
                -- Forward and return waybills: the parcel going out, and the one coming back.
                forward_awb TEXT,
                return_awb TEXT,
                assigned_to TEXT,
                raised_on DATE NOT NULL,
                resolved_on DATE,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            -- Photographs of the problem: a torn seam, the wrong colour in the parcel, a
            -- screenshot of what the customer sent. Paths under /uploads/support/<ticket>/, the
            -- same shape the Crewfit order images use.
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS images TEXT;
            -- The Normless WhatsApp chat a ticket was raised from, so each opens the other.
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS wa_conversation_id INTEGER;
            -- The contact@normless.store email thread a ticket was raised from.
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS email_thread_id INTEGER;
            -- 'Top' for a customer who must not wait any longer (angry, or the delay is ours).
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS priority TEXT;
            -- Priority requests are their own kind of ticket, not an order edit.
            UPDATE support_tickets SET nature = 'Priority Request' WHERE reason = 'Priority order' AND nature IS DISTINCT FROM 'Priority Request';
            -- The last "Message to customer" the team sent from the ticket (passed on by WhatsApp/email).
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS customer_message TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS customer_message_at TIMESTAMPTZ;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS customer_message_by TEXT;
            -- What to send for a ticket (product, size, qty, from_size): set by the stock allocation or
            -- by the AI agent's size change, which the packers go by.
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS items JSONB;
            -- A refund the AI agent worked out, waiting for a person to approve it (then sent through Razorpay).
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_kind TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_amount NUMERIC(10,2);
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_basis TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_payment_id TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_status TEXT;
            -- How the money went back: 'razorpay' (onto the online payment), 'upi' (the team paid by UPI
            -- and recorded the UTR) or 'payout_link' (a RazorpayX payout link the customer claims).
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_method TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_upi TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_utr TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS payout_link_id TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS payout_link_url TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_proposed_at TIMESTAMP;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_id TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_by TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_at TIMESTAMP;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS refund_error TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS order_cancelled_at TIMESTAMP;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS order_cancelled_by TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS order_cancel_shopify TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS replacement_json JSONB;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS replacement_status TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS qc_at TIMESTAMP;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS qc_by TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS waiting_for TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS ready_at TIMESTAMP;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS ready_awb TEXT;
            -- The ticket's history: a trigger records every change of the columns that say where it
            -- stands, whoever makes it (the team, the AI agent, the automatic stages). changed_by
            -- is set by a save that knows who it is, and cleared again so it never sticks.
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS changed_by TEXT;
            -- "Don't let the AI raise this again": once the ticket is closed, the AI agent explains it
            -- instead of opening another ticket of the same kind for the same customer.
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS no_repeat BOOLEAN NOT NULL DEFAULT false;
            -- A case raised with Delhivery's support for this ticket (lost, marked delivered, damaged…):
            -- open while we wait for them, resolved once they answered and the customer was told.
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS courier_status TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS courier_issue TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS courier_awb TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS courier_ref TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS courier_details TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS courier_raised_at TIMESTAMPTZ;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS courier_raised_by TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS courier_reply TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS courier_reply_at TIMESTAMPTZ;
            -- Return & replace: the replacement as a Shopify order held until QC; return & refund: 50% after QC.
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS return_mode TEXT;
            -- A return for a refund pays this % of the order value after QC (50, or 100 when we decide so).
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS return_refund_pct INTEGER;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS replacement_order TEXT;
            ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS replacement_order_id TEXT;
            CREATE TABLE IF NOT EXISTS support_ticket_history (
                id SERIAL PRIMARY KEY,
                ticket_id INTEGER NOT NULL,
                field TEXT NOT NULL,
                old_value TEXT,
                new_value TEXT,
                changed_by TEXT,
                changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            CREATE INDEX IF NOT EXISTS support_ticket_history_ticket_idx ON support_ticket_history (ticket_id, changed_at);
            -- "Later": one person putting a ticket out of their own way, not the desk's. It stays
            -- open for everyone else, and comes back by itself when the customer writes again.
            CREATE TABLE IF NOT EXISTS support_ticket_later (
                ticket_id INTEGER NOT NULL,
                username TEXT NOT NULL,
                hidden_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (ticket_id, username)
            );
            CREATE OR REPLACE FUNCTION support_ticket_track() RETURNS trigger AS $fn$
            DECLARE who TEXT := NEW.changed_by;
            BEGIN
                NEW.changed_by := NULL;
                IF NEW.status IS DISTINCT FROM OLD.status THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'status', OLD.status, NEW.status, who); END IF;
                IF NEW.progress IS DISTINCT FROM OLD.progress THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'progress', OLD.progress, NEW.progress, who); END IF;
                IF NEW.action IS DISTINCT FROM OLD.action THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'action', OLD.action, NEW.action, who); END IF;
                IF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'assigned_to', OLD.assigned_to, NEW.assigned_to, who); END IF;
                IF NEW.no_repeat IS DISTINCT FROM OLD.no_repeat THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'no_repeat', CASE WHEN OLD.no_repeat THEN 'on' ELSE 'off' END, CASE WHEN NEW.no_repeat THEN 'on' ELSE 'off' END, who); END IF;
                IF NEW.priority IS DISTINCT FROM OLD.priority THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'priority', OLD.priority, NEW.priority, who); END IF;
                IF NEW.nature IS DISTINCT FROM OLD.nature THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'nature', OLD.nature, NEW.nature, who); END IF;
                IF NEW.reason IS DISTINCT FROM OLD.reason THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'reason', OLD.reason, NEW.reason, who); END IF;
                IF NEW.forward_awb IS DISTINCT FROM OLD.forward_awb THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'forward_awb', OLD.forward_awb, NEW.forward_awb, who); END IF;
                IF NEW.return_awb IS DISTINCT FROM OLD.return_awb THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'return_awb', OLD.return_awb, NEW.return_awb, who); END IF;
                IF NEW.payment_status IS DISTINCT FROM OLD.payment_status THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'payment_status', OLD.payment_status, NEW.payment_status, who); END IF;
                IF NEW.refund_status IS DISTINCT FROM OLD.refund_status THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'refund_status', OLD.refund_status, NEW.refund_status || COALESCE(' ₹' || NEW.refund_amount::text, ''), who); END IF;
                IF NEW.courier_status IS DISTINCT FROM OLD.courier_status THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'courier_status', OLD.courier_status, NEW.courier_status || COALESCE(': ' || NEW.courier_issue, ''), who); END IF;
                IF NEW.courier_ref IS DISTINCT FROM OLD.courier_ref THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'courier_ref', OLD.courier_ref, NEW.courier_ref, who); END IF;
                IF NEW.courier_reply_at IS DISTINCT FROM OLD.courier_reply_at AND NEW.courier_reply IS NOT NULL THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'courier_reply', NULL, LEFT(NEW.courier_reply, 500), who); END IF;
                IF NEW.replacement_status IS DISTINCT FROM OLD.replacement_status THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'replacement_status', OLD.replacement_status, NEW.replacement_status, who); END IF;
                IF NEW.customer_message_at IS DISTINCT FROM OLD.customer_message_at AND NEW.customer_message IS NOT NULL THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'customer_message', NULL, LEFT(NEW.customer_message, 500), COALESCE(who, NEW.customer_message_by)); END IF;
                IF (NEW.ready_at IS NOT NULL) AND (OLD.ready_at IS NULL) THEN INSERT INTO support_ticket_history (ticket_id, field, old_value, new_value, changed_by) VALUES (NEW.id, 'ready', NULL, COALESCE(NEW.waiting_for, ''), who); END IF;
                RETURN NEW;
            END $fn$ LANGUAGE plpgsql;
            DROP TRIGGER IF EXISTS support_ticket_track ON support_tickets;
            CREATE TRIGGER support_ticket_track BEFORE UPDATE ON support_tickets FOR EACH ROW EXECUTE FUNCTION support_ticket_track();
            -- The ₹198 manual-exchange fee: a Razorpay link the AI agent sends; once it is paid the
            -- exchange ticket is raised with the payment on it.
            CREATE TABLE IF NOT EXISTS nl_exchange_fees (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                order_number TEXT NOT NULL,
                request TEXT NOT NULL,
                amount NUMERIC(10,2) NOT NULL,
                customer_name TEXT, customer_phone TEXT, customer_email TEXT,
                wa_conversation_id INTEGER, email_thread_id INTEGER,
                razorpay_payment_link_id TEXT UNIQUE, razorpay_short_url TEXT, razorpay_mode TEXT,
                status TEXT NOT NULL DEFAULT 'Created',
                razorpay_payment_id TEXT, paid_at TIMESTAMPTZ,
                ticket_id INTEGER, created_by TEXT,
                last_checked_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            ALTER TABLE nl_exchange_fees ADD COLUMN IF NOT EXISTS kind TEXT DEFAULT 'exchange';
            CREATE INDEX IF NOT EXISTS nl_exchange_fees_order_idx ON nl_exchange_fees (order_number);
            -- Proof the team shares with the customer (what was raised with Delhivery, a QC result),
            -- sent to them by itself on WhatsApp and/or email.
            CREATE TABLE IF NOT EXISTS support_ticket_proofs (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                ticket_id INTEGER NOT NULL,
                url TEXT NOT NULL, name TEXT, mime TEXT, note TEXT,
                uploaded_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                wa_status TEXT, wa_sent_at TIMESTAMPTZ, wa_error TEXT,
                email_status TEXT, email_sent_at TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS support_ticket_proofs_ticket_idx ON support_ticket_proofs (ticket_id);

            -- contact@normless.store, read over IMAP and answered by the AI agent or the team.
            -- One row per Gmail conversation (X-GM-THRID), so a reply lands in its thread.
            CREATE TABLE IF NOT EXISTS email_threads (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                gm_thread TEXT UNIQUE,
                subject TEXT,
                customer_email TEXT NOT NULL,
                customer_name TEXT,
                status TEXT NOT NULL DEFAULT 'open',      -- 'open' | 'closed'
                ai_state TEXT,                            -- 'replied' | 'asked' | 'closed' | null
                ai_question TEXT,                         -- what it asked the team, while ai_state = 'asked'
                ai_paused BOOLEAN NOT NULL DEFAULT false,
                assigned_to TEXT,
                last_inbound_at TIMESTAMPTZ,
                last_message_at TIMESTAMPTZ,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS email_threads_last_idx ON email_threads (last_message_at DESC);
            CREATE TABLE IF NOT EXISTS email_messages (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                thread_id INTEGER NOT NULL REFERENCES email_threads(id) ON DELETE CASCADE,
                message_id TEXT UNIQUE,                   -- the Message-ID header
                direction TEXT NOT NULL,                  -- 'in' | 'out'
                sender_type TEXT NOT NULL,                -- 'customer' | 'ai' | 'user'
                sender_user TEXT,
                from_email TEXT, from_name TEXT, to_email TEXT,
                subject TEXT,
                body TEXT,
                attachments TEXT,                         -- JSON [{ url, name, mime, size }]
                status TEXT,                              -- 'received' | 'sent' | 'failed'
                error TEXT,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS email_messages_thread_idx ON email_messages (thread_id, id);
            -- Where the IMAP reader got to (UIDVALIDITY + last UID), so nothing is read twice.
            CREATE TABLE IF NOT EXISTS email_sync_state (
                mailbox TEXT PRIMARY KEY,
                uid_validity TEXT,
                last_uid BIGINT NOT NULL DEFAULT 0,
                last_run_at TIMESTAMPTZ,
                last_error TEXT
            );
            CREATE UNIQUE INDEX IF NOT EXISTS support_tickets_ref_idx ON support_tickets (ref_no);
            CREATE INDEX IF NOT EXISTS support_tickets_order_idx ON support_tickets (order_number);
            CREATE INDEX IF NOT EXISTS support_tickets_raised_idx ON support_tickets (raised_on DESC);
            CREATE INDEX IF NOT EXISTS support_tickets_status_idx ON support_tickets (status);
        `);
    } catch (err) {
        console.error('ensureSupportSchema error:', err.message);
    }
}

async function ensureMyxtureSchema() {
    try {
        await db.exec(`
            -- Which Shopify products Myxture makes for us, and what their portal calls them. A
            -- product not listed here never reaches a Myxture file.
            CREATE TABLE IF NOT EXISTS myxture_products (
                shopify_product_id BIGINT PRIMARY KEY,
                title TEXT,
                -- The template's Product type and Variant 1 columns.
                product_type TEXT NOT NULL,
                fabric TEXT,
                -- The template's Design file. May hold {color}, filled from the variant's colour,
                -- for a product sold in several colours of the same design.
                design_file TEXT NOT NULL,
                active BOOLEAN DEFAULT true,
                updated_by TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            -- One downloaded file = one batch. Lines in a batch that is not voided count as sent,
            -- which is what keeps an order from going to the portal twice.
            CREATE TABLE IF NOT EXISTS myxture_batches (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                batch_no INTEGER NOT NULL UNIQUE,
                -- 'export' from the tab, 'import' for a file uploaded to the portal before the tab.
                source TEXT DEFAULT 'export',
                note TEXT,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                voided_at TIMESTAMP,
                voided_by TEXT
            );

            -- What was sent, as it was written into the file — a snapshot, so re-downloading a batch
            -- gives back the same sheet even after the product mapping changes.
            CREATE TABLE IF NOT EXISTS myxture_batch_lines (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                batch_id INTEGER NOT NULL REFERENCES myxture_batches(id) ON DELETE CASCADE,
                order_shopify_id TEXT NOT NULL,
                order_number TEXT,
                -- Variant id, or product:variant title when Shopify gave no variant id.
                line_key TEXT NOT NULL,
                shopify_product_id BIGINT,
                shopify_variant_id BIGINT,
                title TEXT,
                variant TEXT,
                color TEXT,
                size TEXT,
                qty INTEGER NOT NULL,
                product_type TEXT,
                fabric TEXT,
                design_file TEXT,
                -- QC at the warehouse: how many actually arrived, and anything wrong with them.
                received_qty INTEGER,
                received_at TIMESTAMP,
                received_by TEXT,
                qc_note TEXT,
                -- A sent line whose order was later cancelled or cut down, once someone has dealt
                -- with it on the portal.
                attention_cleared_at TIMESTAMP,
                attention_cleared_by TEXT
            );
            CREATE INDEX IF NOT EXISTS myxture_lines_batch_idx ON myxture_batch_lines (batch_id);
            CREATE INDEX IF NOT EXISTS myxture_lines_order_idx ON myxture_batch_lines (order_shopify_id, line_key);

            -- Jerseys for orders that never came through the store — influencer seeding, offline
            -- sales — added by hand to Ready to send. Sent through batches like any other line.
            CREATE TABLE IF NOT EXISTS myxture_manual_lines (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                -- What goes in the sheet's Order number column: the influencer, the sale number.
                order_ref TEXT NOT NULL,
                source TEXT,
                shopify_product_id BIGINT NOT NULL,
                shopify_variant_id BIGINT,
                title TEXT,
                variant TEXT,
                qty INTEGER NOT NULL,
                note TEXT,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                deleted_at TIMESTAMP,
                deleted_by TEXT
            );
            ALTER TABLE myxture_manual_lines ADD COLUMN IF NOT EXISTS updated_by TEXT;
            ALTER TABLE myxture_manual_lines ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP;

            -- A store order line changed here before it was sent — the customer asked for another
            -- size. Replaces what Shopify says for that line until it goes into a batch.
            CREATE TABLE IF NOT EXISTS myxture_overrides (
                order_shopify_id TEXT NOT NULL,
                line_key TEXT NOT NULL,
                shopify_product_id BIGINT NOT NULL,
                shopify_variant_id BIGINT,
                title TEXT,
                variant TEXT,
                qty INTEGER NOT NULL,
                note TEXT,
                updated_by TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (order_shopify_id, line_key)
            );

            -- Store order lines taken off Myxture's list for good. A record, so a removed line
            -- can't come back on the next sync.
            CREATE TABLE IF NOT EXISTS myxture_removed (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                order_shopify_id TEXT NOT NULL,
                line_key TEXT NOT NULL,
                order_number TEXT,
                title TEXT,
                variant TEXT,
                qty INTEGER,
                reason TEXT,
                -- Set when it was taken out of a batch rather than off the ready list.
                batch_no INTEGER,
                removed_by TEXT,
                removed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS myxture_removed_order_idx ON myxture_removed (order_shopify_id);

            -- A sent line changed afterwards keeps what it said when it went.
            ALTER TABLE myxture_batch_lines ADD COLUMN IF NOT EXISTS original TEXT;
            ALTER TABLE myxture_batch_lines ADD COLUMN IF NOT EXISTS edited_by TEXT;
            ALTER TABLE myxture_batch_lines ADD COLUMN IF NOT EXISTS edited_at TIMESTAMP;
        `);
        // Myxture products never touch our blank stock, so any "unmapped" warnings the inventory
        // raised for them before they were set up as Myxture products are noise.
        await require('./services/myxture').clearInventoryNoise();
        await require('./services/myxture').linkManualLines().catch(e => console.error('myxture linkManualLines:', e.message));
    } catch (err) {
        console.error('ensureMyxtureSchema error:', err.message);
    }
}

async function ensureSalesSchema() {
    try {
        await db.exec(`
            -- A garment the marketing team needs for a shoot. It is printed like any other, lent
            -- out, and comes back — which is why it ends on the RTO shelf rather than being written
            -- off: it is a finished piece that can still go to a customer.
            CREATE TABLE IF NOT EXISTS marketing_samples (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                ref_no INTEGER,
                purpose TEXT NOT NULL,
                shoot_date DATE,
                requested_for TEXT,                 -- the shoot, campaign or creator it is for
                -- [{ product, variant, qty, shopify_product_id, shopify_variant_id, blank_type, color, size }]
                items TEXT,
                total_qty INTEGER DEFAULT 0,
                status TEXT DEFAULT 'Pending Approval',
                notes TEXT,
                -- Set when the request was filled from the RTO shelf instead of being printed, so
                -- no blank is ever deducted for it.
                from_rto BOOLEAN DEFAULT false,
                approved_by TEXT, approved_at TIMESTAMP,
                production_at TIMESTAMP,
                handed_over_at TIMESTAMP,
                returned_at TIMESTAMP, received_by TEXT,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS marketing_samples_ref_idx ON marketing_samples (ref_no);
            CREATE INDEX IF NOT EXISTS marketing_samples_status_idx ON marketing_samples (status);

            -- Sales made off Shopify — at the counter, at an event, over the phone. The products
            -- are the Shopify catalogue, but the money and the dispatch are ours to record.
            CREATE TABLE IF NOT EXISTS offline_sales (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                sale_no INTEGER,
                customer_name TEXT NOT NULL,
                contact_number TEXT,
                email TEXT,
                address TEXT,
                -- [{ product, variant, qty, unit_price, line_total, shopify_product_id,
                --    shopify_variant_id, shopify_price, blank_type, color, size }]
                items TEXT,
                total_qty INTEGER DEFAULT 0,
                subtotal NUMERIC DEFAULT 0,
                discount NUMERIC DEFAULT 0,
                shipping NUMERIC DEFAULT 0,
                total NUMERIC DEFAULT 0,
                status TEXT DEFAULT 'Draft',        -- Draft | Confirmed | In Production | Dispatched | Delivered | Cancelled
                payment_status TEXT DEFAULT 'Unpaid',
                -- Cash at the counter and a link sent on WhatsApp are both normal here, so both are
                -- recorded rather than one being made to look like the other.
                payment_method TEXT,                -- Cash | UPI | Card | Bank transfer | Payment link
                payment_ref TEXT,
                paid_amount NUMERIC DEFAULT 0,
                paid_at TIMESTAMP,
                razorpay_payment_link_id TEXT,
                razorpay_short_url TEXT,
                mot TEXT,                           -- courier, Porter, self pickup
                tracking_link TEXT,
                awb TEXT,
                dispatch_date DATE,
                notes TEXT,
                created_by TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS offline_sales_no_idx ON offline_sales (sale_no);
            CREATE INDEX IF NOT EXISTS offline_sales_status_idx ON offline_sales (status);
            CREATE INDEX IF NOT EXISTS offline_sales_date_idx ON offline_sales (created_at DESC);
        `);
        await db.exec(`
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_offline_sales BOOLEAN DEFAULT false;
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_edit_offline_sales BOOLEAN DEFAULT false;

            -- A sample that does not come back: kept by the model as the barter for the shoot.
            -- Recorded separately from a return because the garment is gone for good — it never
            -- reaches the RTO shelf, and the blank behind it stays spent.
            ALTER TABLE marketing_samples ADD COLUMN IF NOT EXISTS given_at TIMESTAMP;
            ALTER TABLE marketing_samples ADD COLUMN IF NOT EXISTS given_by TEXT;
        `);
    } catch (err) {
        console.error('ensureSalesSchema error:', err.message);
    }
}

/**
 * Where the sync remembers what it has already seen.
 *
 * One row per fact, not a log: the customer watermark is read on every cycle and only ever holds
 * one value, so appending to sync_logs would have meant scanning a growing table to answer a
 * question with a single answer.
 */
async function ensureSyncSchema() {
    try {
        await db.exec(`
            CREATE TABLE IF NOT EXISTS sync_state (
                key TEXT PRIMARY KEY,
                value TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
    } catch (err) {
        console.error('ensureSyncSchema error:', err.message);
    }
}

/**
 * Automatic off-server backups to Telegram (System → Backup).
 *
 * Three tables rather than one, because they answer different questions and die at different
 * times: what the account and schedule are (one row, long-lived), what happened on each run
 * (history, pruned by retention), and where each archive physically sits in Telegram (the thing a
 * restore reads).
 *
 * `backup_artifacts` is the only one a restore truly needs — and it is deliberately duplicated
 * into a plaintext manifest uploaded alongside every run, because an index that lives only in the
 * database is an index you cannot read on the day the database is what you lost.
 */
async function ensureBackupSchema() {
    try {
        await db.exec(`
            CREATE TABLE IF NOT EXISTS backup_config (
                id INTEGER PRIMARY KEY,
                -- Telegram application credentials, from my.telegram.org.
                tg_api_id TEXT,
                tg_api_hash TEXT,
                -- The signed-in user session, sealed with a key derived from JWT_SECRET so a
                -- stolen database dump cannot be used to take over the Telegram account.
                tg_session TEXT,
                tg_user_id TEXT, tg_username TEXT, tg_phone TEXT, tg_user_name TEXT,
                tg_premium BOOLEAN DEFAULT false,
                -- The private channel archives are posted to.
                channel_id TEXT, channel_access_hash TEXT, channel_title TEXT,
                -- scrypt verifier for the archive passphrase. Never the passphrase itself, and
                -- never the key: this only answers "is this the same passphrase as before".
                passphrase_verifier TEXT,
                -- Only set when scheduling is on; see services/backup/scheduler.js for the
                -- trade-off that involves.
                sched_passphrase TEXT,
                schedule_enabled BOOLEAN DEFAULT false,
                db_cron TEXT DEFAULT '30 2 * * *',
                files_cron TEXT DEFAULT '30 3 * * *',
                files_full_every_days INTEGER DEFAULT 7,
                include_uploads BOOLEAN DEFAULT true,
                include_storage BOOLEAN DEFAULT true,
                keep_daily INTEGER DEFAULT 14,
                keep_weekly INTEGER DEFAULT 8,
                keep_monthly INTEGER DEFAULT 6,
                timezone TEXT DEFAULT 'Asia/Kolkata',
                last_run_at TIMESTAMP,
                last_success_at TIMESTAMP,
                last_files_full_at TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS backup_runs (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                kind TEXT NOT NULL,                     -- 'full' | 'db' | 'files'
                trigger TEXT NOT NULL,                  -- 'manual' | 'schedule'
                status TEXT NOT NULL DEFAULT 'running', -- running | success | failed | empty | pruned
                started_by TEXT,
                plain_bytes BIGINT DEFAULT 0,
                cipher_bytes BIGINT DEFAULT 0,
                artifact_count INTEGER DEFAULT 0,
                manifest_message_id INTEGER,
                duration_ms INTEGER,
                error TEXT,
                started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                finished_at TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS backup_runs_started_idx ON backup_runs (started_at DESC);
            CREATE INDEX IF NOT EXISTS backup_runs_status_idx ON backup_runs (status);

            CREATE TABLE IF NOT EXISTS backup_artifacts (
                id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                run_id INTEGER NOT NULL,
                kind TEXT NOT NULL,                     -- 'database' | 'uploads' | 'storage'
                filename TEXT NOT NULL,
                plain_bytes BIGINT, cipher_bytes BIGINT,
                -- Both hashes: the ciphertext one proves the transfer was clean, the plaintext one
                -- proves the decryption produced the original bytes. A failure names which broke.
                plain_sha256 TEXT, cipher_sha256 TEXT,
                -- Telegram caps a document at 2GB, so one artifact can be several messages. The
                -- order of these ids IS the byte order — concatenate them to rebuild the file.
                part_count INTEGER DEFAULT 1,
                message_ids TEXT,
                file_count INTEGER,
                meta TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS backup_artifacts_run_idx ON backup_artifacts (run_id);
        `);

        await db.exec(`
            -- Backups hold every customer record and, once restored, the whole CRM. Seeing the
            -- page means seeing the Telegram account it uploads to, so this is off by default and
            -- the destructive half (restore, delete, disconnect) stays owner-only in the route.
            ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS can_view_backups BOOLEAN DEFAULT false;
        `);
        await db.query(`UPDATE admin_users SET can_view_backups = true WHERE role IN ('owner','admin')`);
    } catch (err) {
        console.error('ensureBackupSchema error:', err.message);
    }
}

// Start Server
app.listen(PORT, async () => {
    console.log(`🚀 Normless CRM Backend running on http://localhost:${PORT}`);

    // Ensure admin user exists
    await ensureAdminUser();
    // Ensure Crewfit catalog schema + seed
    await ensureCrewfitSchema();
    await require('./services/team-schema').ensureTeamSchema();
    // Purchasing: one vendor list for both brands. After the Crewfit schema, whose vendor orders
    // it links to.
    await require('./services/vendor-schema').ensureVendorSchema();
    require('./services/team-notify').start();
    require('./routes/tasks').startRepeats();
    // The WhatsApp menu, put in place once. Seeded switched off: nobody should discover that a
    // robot started answering their customers because a deploy happened.
    try { await require('./services/wa-flow').ensureStarterFlow(); }
    catch (e) { console.error('whatsapp flow seed:', e.message); }
    // Crewfit's and Normless's numbers, each its own inbox. Before the connection is loaded:
    // that reads from the table this makes.
    await ensureWaLinesSchema();
    // A number connected from the CRM (Coexistence) is used over the .env credentials.
    try { await require('./services/wa-line').load(); }
    catch (e) { console.error('whatsapp connection load:', e.message); }
    // Ensure GST sales invoicing schema
    await ensureGstSchema();
    await ensureInventorySchema();
    await ensureOrderAuditSchema();
    // Ensure influencer marketing schema
    await ensureMarketingSchema();
    await ensureSalesSchema();
    // Customer support tickets: returns, replacements and refunds handled by hand
    await ensureSupportSchema();
    // Delhivery shipping: shipments, pickups, jobs and settings
    await require('./services/shipping-schema').ensureShippingSchema();
    await require('./services/stock-allocation').ensureSchema().catch(err => console.error('stock allocation schema:', err.message));
    // Myxture print-on-demand: the batches exported to their portal
    await ensureMyxtureSchema();
    // Bank statements and the transactions parsed out of them
    await ensureBankingSchema();
    await ensureSyncSchema();
    await ensureBackupSchema();

    // Thumbnails rendered ahead of time, so opening a gallery never waits on a resize: once a
    // minute after start-up (the server has better things to do while it boots), then every half
    // hour for whatever was uploaded since. One photo at a time, behind anything somebody is
    // actually looking at.
    // Normless's automatic WhatsApp messages: abandoned-cart reminders and order updates.
    require('./services/nl-automations').start();
    // The Normless AI agent looks for chats waiting on the team every few minutes (when it's on).
    require('./services/nl-agent').start();
    require('./services/email-agent').start();
    require('./services/exchange-fee').start();
    // The AI agent closes support tickets the parcel has answered (shipped, delivered).
    require('./services/ticket-resolver').start();
    require('./services/ticket-desk').start();
    // ...and reviews every open ticket against its AWBs: tells the customer the news, closes what is done.
    require('./services/ticket-review').start();
    // WhatsApp updates to vendors, after their short hold.
    require('./services/vendor-wa').start();
    // Marketing broadcasts that were going when the server stopped carry on.
    require('./services/wa-marketing').startWorker();
    // Delhivery tracking every half hour: auto-cancels and parcels stuck waiting reach the bell.
    require('./services/shipping').start();

    const thumbs = require('./routes/thumbs');
    setTimeout(() => thumbs.warm().catch(e => console.error('thumb warm:', e.message)), 60 * 1000).unref();
    setInterval(() => thumbs.warm().catch(e => console.error('thumb warm:', e.message)), 30 * 60 * 1000).unref();

    // START AUTO-SYNC IMMEDIATELY (no user action needed!)
    startAutoSync();

    // Arm the backup schedule. Never allowed to stop the server coming up: a CRM that will not
    // boot because its backup cron is misconfigured is a far worse outcome than a missed backup.
    try {
        const s = await require('./services/backup/scheduler').reload();
        console.log(s.active
            ? `🗄  Backup schedule armed (${s.count} job${s.count > 1 ? 's' : ''})`
            : `🗄  Backup schedule idle — ${s.reason}`);
    } catch (e) {
        console.error('backup scheduler failed to start:', e.message);
    }
});
