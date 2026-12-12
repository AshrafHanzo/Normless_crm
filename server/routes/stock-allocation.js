/**
 * /api/stock-allocation — Shipping → Stock allocation.
 *
 * Seeing the list needs `can_view_shipping`. Saving a batch, preparing it (which makes AWBs and
 * spends from the Delhivery wallet), booking its pickup and cancelling a duplicate need
 * `can_manage_shipping`, the same as the rest of Shipping.
 */

const express = require('express');
const { hasPermission } = require('../utils/permissions');
const { toCsv } = require('../utils/csv');
const alloc = require('../services/stock-allocation');

const router = express.Router();
const me = (req) => req.user?.username || null;
const view = async (req, res, next) => ((await hasPermission(req, 'can_view_shipping')) ? next() : res.status(403).json({ error: 'Access denied' }));
const manage = async (req, res, next) => ((await hasPermission(req, 'can_manage_shipping')) ? next() : res.status(403).json({ error: 'You can see the allocation but not act on it' }));
const fail = (res, err, what) => {
    console.error(`stock allocation ${what}:`, err.message);
    res.status(err.status && err.status < 600 ? err.status : 500).json({ error: err.message || `Could not ${what}` });
};
const id = (v) => parseInt(v, 10) || 0;

router.use(view);

/** GET /products — products with unshipped orders, and their sizes, for the stock form. */
router.get('/products', async (req, res) => {
    try { res.json({ products: await alloc.productChoices() }); } catch (err) { fail(res, err, 'list the products'); }
});

/** GET /priority — who in the top group is waiting, and for which pieces. Reads only. */
router.get('/priority', async (req, res) => {
    try { res.json(await alloc.priorityWaiting()); } catch (err) { fail(res, err, 'list the priority orders'); }
});

/** POST /preview { stock } — who would get the pieces, nothing saved. */
router.post('/preview', async (req, res) => {
    try { res.json(await alloc.preview(req.body?.stock)); } catch (err) { fail(res, err, 'work out the allocation'); }
});

router.get('/batches', async (req, res) => {
    try { res.json({ batches: await alloc.list() }); } catch (err) { fail(res, err, 'list the batches'); }
});

/** POST /batches { stock } — save the allocation as a batch. */
router.post('/batches', manage, async (req, res) => {
    try { res.status(201).json({ id: await alloc.save(req.body?.stock, me(req)) }); } catch (err) { fail(res, err, 'save the batch'); }
});

router.get('/batches/:id', async (req, res) => {
    try { res.json(await alloc.get(id(req.params.id))); } catch (err) { fail(res, err, 'read the batch'); }
});

router.post('/batches/:id/discard', manage, async (req, res) => {
    try { await alloc.discard(id(req.params.id)); res.json({ ok: true }); } catch (err) { fail(res, err, 'discard the batch'); }
});

/** PUT /tickets/:id/urgent { urgent: false | true | null } — the team overrules the AI on urgency. */
router.put('/tickets/:id/urgent', manage, async (req, res) => {
    try { await alloc.setUrgent(id(req.params.id), req.body?.urgent ?? null, me(req)); res.json({ ok: true }); }
    catch (err) { fail(res, err, 'save the decision'); }
});

/** Undo a prepared batch: look first, then cancel its AWBs (runs in the background). */
router.get('/batches/:id/undo', manage, async (req, res) => {
    try {
        const p = await alloc.undoPreview(id(req.params.id));
        res.json({ awbs: p.rows.length, orders: p.rows.filter(r => r.how === 'create').length, blockers: p.blockers });
    } catch (err) { fail(res, err, 'check the batch'); }
});
router.post('/batches/:id/undo', manage, async (req, res) => {
    try { res.json(await alloc.undo(id(req.params.id), me(req))); } catch (err) { fail(res, err, 'undo the batch'); }
});

/** PUT /batches/:id/rows/:row/needs { items } — correct what a row needs (a ticket's new size). */
router.put('/batches/:id/rows/:row/needs', manage, async (req, res) => {
    try { res.json({ needs: await alloc.setRowNeeds(id(req.params.id), id(req.params.row), req.body?.items) }); } catch (err) { fail(res, err, 'save the items'); }
});

/** PUT /tickets/:id/cancel-why { why: 'delay' | 'other' | null } — the team overrules the AI. */
router.put('/tickets/:id/cancel-why', manage, async (req, res) => {
    try {
        const why = req.body?.why ?? null;
        await alloc.setCancelWhy(id(req.params.id), why, me(req));
        res.json({ ok: true });
    } catch (err) { fail(res, err, 'save the decision'); }
});

/** POST /batches/:id/prepare — make the AWBs (runs in the background). */
router.post('/batches/:id/prepare', manage, async (req, res) => {
    try { res.json(await alloc.prepare(id(req.params.id), me(req), req.body?.tiers)); } catch (err) { fail(res, err, 'prepare the batch'); }
});

/** POST /batches/:id/ready { date, time, book } — book the pickup, close the tickets, check for duplicates. */
router.post('/batches/:id/ready', manage, async (req, res) => {
    try {
        const b = req.body || {};
        res.json(await alloc.moveToPickup(id(req.params.id), { date: b.date, time: b.time, book: b.book !== false, tiers: b.tiers }, me(req)));
    } catch (err) { fail(res, err, 'move the batch to Ready for pickup'); }
});

/**
 * GET /batches/:id/pick-sheet.pdf and .csv?tiers= — the pick list grouped by garment type, design,
 * colour and size with the orders, the same sheet as Ready to ship and Ready for pickup, for the
 * batch's parcels (or the groups chosen).
 */
router.get('/batches/:id/pick-sheet.pdf', async (req, res) => {
    try {
        const { rows, summary, period } = await alloc.pickSheet(id(req.params.id), req.query.tiers);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="pick-list-batch-${id(req.params.id)}.pdf"`);
        require('../services/pick-list-pdf')({ rows, summary, period }).pipe(res);
    } catch (err) { if (!res.headersSent) fail(res, err, 'make the pick list'); }
});
router.get('/batches/:id/pick-sheet.csv', async (req, res) => {
    try {
        const { rows } = await alloc.pickSheet(id(req.params.id), req.query.tiers);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="pick-list-batch-${id(req.params.id)}.csv"`);
        res.send(toCsv(rows.map(r => ({ type: r.type, edition: r.edition, color: r.color, size: r.size, qty: r.qty, rto: r.rto, print: r.qty - r.rto, orders: r.orders.join(' ') })), [
            { key: 'type', label: 'Product type' }, { key: 'edition', label: 'Edition' }, { key: 'color', label: 'Colour' }, { key: 'size', label: 'Size' },
            { key: 'qty', label: 'Qty' }, { key: 'rto', label: 'From RTO shelf' }, { key: 'print', label: 'To print' }, { key: 'orders', label: 'Orders' }]));
    } catch (err) { fail(res, err, 'make the pick list'); }
});

/** POST /batches/:id/qc — run the duplicate check again. */
router.post('/batches/:id/qc', async (req, res) => {
    try { res.json(await alloc.duplicateCheck(id(req.params.id))); } catch (err) { fail(res, err, 'check for duplicates'); }
});

/**
 * GET /batches/:id/picklist.csv — the given rows in packing order. ?only=failed gives just the
 * ones Prepare couldn't make an AWB for, with why and what to do about it.
 */
router.get('/batches/:id/picklist.csv', async (req, res) => {
    try {
        const failed = req.query.only === 'failed';
        const rows = (await alloc.pickList(id(req.params.id), req.query.tiers)).filter(r => !failed || r.state === 'failed');
        const out = rows.map(r => ({
            Rank: r.rank, Group: r.tier, Order: r.order_number, Ticket: r.ticket_ref ? `CS-${String(r.ticket_ref).padStart(4, '0')}` : '',
            Customer: r.customer || '', City: r.city || '', ...(failed ? { Pincode: r.pincode || '' } : {}),
            Pieces: (r.needs || []).map(n => `${n.product} ${n.size}${n.qty > 1 ? ` x${n.qty}` : ''}${n.from_size ? ` (was ${n.from_size})` : ''}`).join('; '),
            'Other items': (r.others || []).join('; '),
            AWB: r.awb || r.awb_before || '', Action: r.how, State: r.state,
            ...(failed ? { 'Why it failed': r.fail_reason || alloc.failReason(r.error), 'What to do': r.fail_fix || alloc.failFix(r.error), 'Delhivery said': r.error || '' } : {}),
        }));
        const columns = Object.keys(out[0] || { Rank: 1 }).map(k => ({ key: k, label: k }));
        res.type('text/csv').attachment(`stock-batch-${id(req.params.id)}${failed ? '-failed' : ''}.csv`).send(toCsv(out, columns));
    } catch (err) { fail(res, err, 'make the pick list'); }
});

module.exports = router;
