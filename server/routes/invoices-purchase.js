/**
 * GST purchase register — supplier master and hand-entered bills.
 *
 * Mounted under /api/invoices/purchase, so the permission gate on the parent router applies here
 * too. Sales lives in invoices.js; the two only share the gst_reports download history, keyed by
 * its `kind` column.
 */

const express = require('express');
const db = require('../db/connection');
const purchase = require('../services/gst-purchase');
const { tableParams, pagination } = require('../utils/table');

const router = express.Router();

// Client column key → SQL expression. Only these can be sorted on.
const PURCHASE_SORTS = {
    purchase_date: 'purchase_date', company_name: 'LOWER(company_name)', invoice_no: 'invoice_no',
    particulars: 'particulars', taxable: 'taxable', gst_amount: 'gst_amount', gross: 'gross',
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isAdmin = (req) => req.user?.role === 'owner' || req.user?.role === 'admin';

const ROW_COLUMNS = `id, TO_CHAR(purchase_date, 'YYYY-MM-DD') AS purchase_date, particulars,
    company_name, invoice_no, location, gstin, gst_pct, qty, rate, taxable, gst_amount, gross,
    cgst, sgst, igst, supplier_id, source, created_by, created_at`;

/** Validate an incoming bill. Returns an error string or null. */
function validateBill(body) {
    if (!DATE_RE.test(body.purchase_date || '')) return 'A valid bill date is required';
    if (!String(body.company_name || '').trim()) return 'Supplier name is required';
    if (!String(body.invoice_no || '').trim()) return 'Invoice number is required';
    const pct = Number(body.gst_pct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 1) return 'GST percentage must be between 0 and 1 (e.g. 0.18)';
    const hasAmount = [body.taxable, body.gross, body.qty].some(v => Number(v) > 0);
    if (!hasAmount) return 'Enter a taxable value, a gross total, or a quantity and rate';
    return null;
}

// GET /api/invoices/purchase — bills, newest first, optionally filtered
router.get('/', async (req, res) => {
    try {
        const { from, to, search } = req.query;
        const where = [], vals = [];
        if (DATE_RE.test(from || '')) { vals.push(from); where.push(`purchase_date >= $${vals.length}`); }
        if (DATE_RE.test(to || '')) { vals.push(to); where.push(`purchase_date <= $${vals.length}`); }
        if (search) {
            vals.push(`%${search}%`);
            where.push(`(company_name ILIKE $${vals.length} OR invoice_no ILIKE $${vals.length} OR particulars ILIKE $${vals.length})`);
        }
        const t = tableParams(req.query, { sortable: PURCHASE_SORTS, defaultSort: 'purchase_date' });
        const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

        const rows = (await db.query(
            `SELECT ${ROW_COLUMNS} FROM gst_purchases ${whereSql} ${t.orderBy} LIMIT ${t.limit} OFFSET ${t.offset}`,
            vals
        )).rows;
        // The GST totals have to describe the whole filtered period, not the page in view —
        // they're what gets filed, so a figure that changed as you paged would be wrong.
        const allRows = (await db.query(`SELECT ${ROW_COLUMNS} FROM gst_purchases ${whereSql}`, vals)).rows;
        res.json({ rows, summary: purchase.summarise(allRows), pagination: pagination(allRows.length, t) });
    } catch (err) {
        console.error('Error loading purchases:', err);
        res.status(500).json({ error: 'Failed to load purchases' });
    }
});

// POST /api/invoices/purchase — record a bill
router.post('/', async (req, res) => {
    const bad = validateBill(req.body || {});
    if (bad) return res.status(400).json({ error: bad });

    try {
        const r = purchase.computeLine(req.body);
        const result = await db.query(
            `INSERT INTO gst_purchases (purchase_date, particulars, company_name, invoice_no, location, gstin,
                 gst_pct, qty, rate, taxable, gst_amount, gross, cgst, sgst, igst, supplier_id, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
             RETURNING ${ROW_COLUMNS}`,
            [r.purchase_date, r.particulars, r.company_name, r.invoice_no, r.location, r.gstin || null,
             r.gst_pct, r.qty, r.rate, r.taxable, r.gst_amount, r.gross, r.cgst, r.sgst, r.igst,
             req.body.supplier_id || null, req.user?.username || null]
        );
        res.json({ success: true, row: result.rows[0] });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'That invoice number is already recorded for this supplier.' });
        }
        console.error('Error creating purchase:', err);
        res.status(500).json({ error: 'Failed to save purchase' });
    }
});

// PUT /api/invoices/purchase/:id
router.put('/:id', async (req, res) => {
    const bad = validateBill(req.body || {});
    if (bad) return res.status(400).json({ error: bad });

    try {
        const r = purchase.computeLine(req.body);
        const result = await db.query(
            `UPDATE gst_purchases SET purchase_date=$1, particulars=$2, company_name=$3, invoice_no=$4,
                 location=$5, gstin=$6, gst_pct=$7, qty=$8, rate=$9, taxable=$10, gst_amount=$11,
                 gross=$12, cgst=$13, sgst=$14, igst=$15, supplier_id=$16, updated_at=CURRENT_TIMESTAMP
             WHERE id=$17 RETURNING ${ROW_COLUMNS}`,
            [r.purchase_date, r.particulars, r.company_name, r.invoice_no, r.location, r.gstin || null,
             r.gst_pct, r.qty, r.rate, r.taxable, r.gst_amount, r.gross, r.cgst, r.sgst, r.igst,
             req.body.supplier_id || null, req.params.id]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Purchase not found' });
        res.json({ success: true, row: result.rows[0] });
    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({ error: 'That invoice number is already recorded for this supplier.' });
        }
        console.error('Error updating purchase:', err);
        res.status(500).json({ error: 'Failed to update purchase' });
    }
});

// DELETE /api/invoices/purchase/:id
router.delete('/:id', async (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Access denied' });
    try {
        const r = await db.query('DELETE FROM gst_purchases WHERE id = $1 RETURNING id', [req.params.id]);
        if (!r.rows.length) return res.status(404).json({ error: 'Purchase not found' });
        res.json({ success: true });
    } catch (err) {
        console.error('Error deleting purchase:', err);
        res.status(500).json({ error: 'Failed to delete purchase' });
    }
});

/* ── Import and export: the same columns both ways, so an export can be edited and imported ── */

const multer = require('multer');
const ExcelJS = require('exceljs');
const { toCsv, parseCsv } = require('../utils/csv');
const sheetUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// Column → the bill field it fills, with the header words people actually write for it.
const SHEET_COLUMNS = [
    { key: 'purchase_date', label: 'Date', width: 13, also: ['bill date', 'invoice date', 'purchase date'] },
    { key: 'company_name', label: 'Supplier name', width: 30, also: ['supplier', 'company', 'company name', 'vendor', 'party'] },
    { key: 'invoice_no', label: 'Invoice no', width: 16, also: ['invoice', 'invoice number', 'bill no', 'bill number'] },
    { key: 'particulars', label: 'Particulars', width: 30, also: ['description', 'item', 'items', 'details'] },
    { key: 'gstin', label: 'Supplier GSTIN', width: 18, also: ['gstin', 'gst no', 'gst number'] },
    { key: 'location', label: 'Location', width: 16, also: ['place', 'city', 'state'] },
    { key: 'gst_pct', label: 'GST %', width: 8, also: ['gst', 'gst rate', 'tax %', 'gst percent'] },
    { key: 'qty', label: 'Qty', width: 8, also: ['quantity'] },
    { key: 'rate', label: 'Rate', width: 10, also: ['unit price', 'price'] },
    { key: 'taxable', label: 'Taxable value', width: 14, also: ['taxable', 'taxable amount', 'value', 'amount before tax'] },
    { key: 'gst_amount', label: 'GST amount', width: 12, also: ['gst value', 'tax amount', 'tax'] },
    { key: 'gross', label: 'Gross total', width: 13, also: ['gross', 'total', 'bill total', 'invoice total', 'amount'] },
];
const squash = (v) => String(v || '').toLowerCase().replace(/[^a-z%]/g, '');
const HEADER_FOR = new Map(SHEET_COLUMNS.flatMap(c => [c.label, c.key, ...c.also].map(h => [squash(h), c.key])));

const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
// A real calendar day only (no 31 February).
const ymd = (y, m, d) => {
    const t = new Date(Date.UTC(y, m - 1, d));
    return y > 1900 && t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
        ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null;
};
/** A date as a sheet writes it: a real date, an Excel day number, 2026-11-24, 24-11-2026, 24/11/26, 24-Nov-2026. */
function sheetDate(v) {
    if (v == null || v === '') return null;
    if (v instanceof Date) return ymd(v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate());
    if (typeof v === 'number') return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10);
    const t = String(v).trim();
    let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (m) return ymd(+m[1], +m[2], +m[3]);
    m = t.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2,4})$/);
    if (m) return ymd(+m[3] < 100 ? 2000 + +m[3] : +m[3], +m[2], +m[1]);
    m = t.match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[A-Za-z]*[-/ ,]+(\d{2,4})$/);
    if (m && MON[m[2].toLowerCase()]) return ymd(+m[3] < 100 ? 2000 + +m[3] : +m[3], MON[m[2].toLowerCase()], +m[1]);
    return null;
}
function sheetNum(v) {
    if (v == null || v === '' || v === '-') return null;
    if (typeof v === 'number') return v;
    if (typeof v === 'object' && v.result !== undefined) return sheetNum(v.result);
    const n = Number(String(v).replace(/[₹,%\s]/g, '').replace(/^rs\.?/i, ''));
    return Number.isFinite(n) ? n : null;
}
function sheetText(v) {
    if (v == null) return '';
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === 'object') {
        if (v.richText) return v.richText.map(t => t.text).join('').trim();
        if (v.result !== undefined) return String(v.result).trim();
        if (v.text) return String(v.text).trim();
    }
    return String(v).trim();
}

/** The uploaded sheet as rows of raw cells: [header, ...rows]. CSV or the first worksheet of an .xlsx. */
async function readSheet(file) {
    const name = String(file.originalname || '').toLowerCase();
    if (name.endsWith('.csv') || /text\/csv|text\/plain/.test(file.mimetype || '')) return parseCsv(file.buffer.toString('utf8'));
    if (!name.endsWith('.xlsx')) throw Object.assign(new Error('Upload an Excel (.xlsx) or CSV file. An old .xls file can be saved as .xlsx from Excel.'), { status: 400 });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.buffer);
    const ws = wb.worksheets.find(w => w.name.toLowerCase() !== 'how to fill') || wb.worksheets[0];
    if (!ws) return [];
    const out = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
        const cells = [];
        for (let i = 1; i <= Math.max(row.cellCount, SHEET_COLUMNS.length); i++) cells.push(row.getCell(i).value);
        out.push(cells);
    });
    return out;
}

/** Each sheet row checked and turned into a bill (or the reason it can't be one). */
async function sheetBills(rows) {
    // The header is the first row that names a date, supplier and invoice column.
    const hIndex = rows.findIndex(r => {
        const keys = r.map(c => HEADER_FOR.get(squash(sheetText(c))));
        return ['purchase_date', 'company_name', 'invoice_no'].every(k => keys.includes(k));
    });
    if (hIndex < 0) throw Object.assign(new Error('Couldn\'t find the header row. The sheet needs at least Date, Supplier name and Invoice no columns: download the template to see them.'), { status: 400 });
    const keys = rows[hIndex].map(c => HEADER_FOR.get(squash(sheetText(c))) || null);
    const existing = new Set((await db.query(
        `SELECT LOWER(COALESCE(NULLIF(gstin, ''), company_name)) || '|' || LOWER(invoice_no) AS k FROM gst_purchases`)).rows.map(r => r.k));
    const seen = new Set();
    const out = [];
    rows.slice(hIndex + 1).forEach((cells, i) => {
        const raw = {};
        keys.forEach((k, j) => { if (k) raw[k] = cells[j]; });
        if (!Object.values(raw).some(v => sheetText(v))) return;   // blank line
        const line = hIndex + i + 2;
        const pctIn = sheetNum(raw.gst_pct);
        const bill = {
            purchase_date: sheetDate(raw.purchase_date),
            company_name: sheetText(raw.company_name), invoice_no: sheetText(raw.invoice_no),
            particulars: sheetText(raw.particulars), gstin: sheetText(raw.gstin).toUpperCase(), location: sheetText(raw.location),
            // "18", "18%" and 0.18 all mean 18%.
            gst_pct: pctIn == null ? 0 : pctIn > 1 ? pctIn / 100 : pctIn,
            // Blank stays blank (undefined), so computeLine works it out rather than reading 0.
            qty: sheetNum(raw.qty) ?? undefined, rate: sheetNum(raw.rate) ?? undefined, taxable: sheetNum(raw.taxable) ?? undefined,
            gst_amount: sheetNum(raw.gst_amount) ?? undefined, gross: sheetNum(raw.gross) ?? undefined,
        };
        let error = !bill.purchase_date && sheetText(raw.purchase_date) ? `the date "${sheetText(raw.purchase_date)}" isn't a date` : validateBill(bill);
        if (!error && bill.gstin && !/^\d{2}[A-Z0-9]{13}$/.test(bill.gstin)) error = `the GSTIN "${bill.gstin}" isn't 15 characters`;
        const key = `${(bill.gstin || bill.company_name).toLowerCase()}|${bill.invoice_no.toLowerCase()}`;
        let status = error ? 'error' : 'new';
        if (!error && existing.has(key)) status = 'duplicate';
        else if (!error && seen.has(key)) { status = 'error'; error = 'the same supplier and invoice number appears twice in the sheet'; }
        seen.add(key);
        const computed = error ? null : purchase.computeLine(bill);
        out.push({ line, status, error: error || null, bill: computed || bill });
    });
    return out;
}

// GET /api/invoices/purchase/template.xlsx — the columns to fill, two example bills, and how to fill them
router.get('/template.xlsx', async (req, res) => {
    try {
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Purchases');
        ws.columns = SHEET_COLUMNS.map(c => ({ header: c.label, key: c.key, width: c.width }));
        ws.getRow(1).font = { bold: true };
        ws.addRow({ purchase_date: '2026-11-24', company_name: 'ABC Garments', invoice_no: 'ABC/1024', particulars: 'Oversized tee blanks',
            gstin: '33ABCDE1234F1Z5', location: 'Tiruppur', gst_pct: 5, qty: 200, rate: 180 });
        ws.addRow({ purchase_date: '2026-11-25', company_name: 'Delhivery Ltd', invoice_no: 'DEL-55871', particulars: 'Courier charges',
            gstin: '27AAPCS9575E1ZR', location: 'Mumbai', gst_pct: 18, taxable: 12500, gst_amount: 2250, gross: 14750 });
        ws.getColumn('purchase_date').numFmt = '@';
        const help = wb.addWorksheet('How to fill');
        help.columns = [{ header: 'Column', key: 'c', width: 18 }, { header: 'Required?', key: 'r', width: 11 }, { header: 'What to write', key: 'w', width: 90 }];
        help.getRow(1).font = { bold: true };
        [
            ['Date', 'Yes', 'The bill date: 2026-11-24, 24-11-2026, 24/11/2026 or 24-Nov-2026.'],
            ['Supplier name', 'Yes', 'As on the bill.'],
            ['Invoice no', 'Yes', 'The supplier\'s invoice number. The same supplier + invoice number is only recorded once, so importing the same sheet twice is safe.'],
            ['Particulars', 'No', 'What was bought (fabric, printing, courier charges…).'],
            ['Supplier GSTIN', 'No', '15 characters. Leave blank for an unregistered supplier. A Tamil Nadu GSTIN (33…) splits GST into CGST + SGST, any other state is IGST.'],
            ['Location', 'No', 'The supplier\'s city.'],
            ['GST %', 'Yes', '5, 12 or 18 (or 18%, or 0.18). 0 for no GST.'],
            ['Qty, Rate', 'One of these', 'Either Qty and Rate (taxable = qty x rate)…'],
            ['Taxable value', 'One of these', '…or the taxable value (before GST)…'],
            ['Gross total', 'One of these', '…or the bill total (after GST). Whatever you leave blank is worked out from the rest.'],
            ['GST amount', 'No', 'Only if the bill shows a GST figure that differs from the rate (rounded by the supplier); it is then kept exactly as written.'],
            ['', '', 'Delete the two example rows before importing. Keep the header row as it is.'],
        ].forEach(([c, r, w]) => help.addRow({ c, r, w }));
        res.setHeader('Content-Type', XLSX);
        res.setHeader('Content-Disposition', 'attachment; filename="purchase-bills-template.xlsx"');
        await wb.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('purchase template error:', err);
        res.status(500).json({ error: 'Could not make the template' });
    }
});

// GET /api/invoices/purchase/export?from=&to=&search=&format=xlsx|csv — the bills, in the template's columns
router.get('/export', async (req, res) => {
    try {
        const { from, to, search } = req.query;
        const where = [], vals = [];
        if (DATE_RE.test(from || '')) { vals.push(from); where.push(`purchase_date >= $${vals.length}`); }
        if (DATE_RE.test(to || '')) { vals.push(to); where.push(`purchase_date <= $${vals.length}`); }
        if (search) {
            vals.push(`%${search}%`);
            where.push(`(company_name ILIKE $${vals.length} OR invoice_no ILIKE $${vals.length} OR particulars ILIKE $${vals.length})`);
        }
        const rows = (await db.query(
            `SELECT ${ROW_COLUMNS} FROM gst_purchases ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY purchase_date, id`, vals)).rows
            .map(r => ({ ...r, gst_pct: Math.round(Number(r.gst_pct) * 10000) / 100,
                ...Object.fromEntries(['qty', 'rate', 'taxable', 'gst_amount', 'gross'].map(k => [k, r[k] == null ? null : Number(r[k])])) }));
        const span = [from, to].filter(Boolean).join('-to-');
        const base = `purchase-bills${span ? `-${span}` : ''}`;
        if (req.query.format === 'csv') {
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
            return res.send(toCsv(rows, SHEET_COLUMNS));
        }
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Purchases');
        ws.columns = SHEET_COLUMNS.map(c => ({ header: c.label, key: c.key, width: c.width }));
        ws.getRow(1).font = { bold: true };
        rows.forEach(r => ws.addRow(r));
        res.setHeader('Content-Type', XLSX);
        res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
        await wb.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('purchase export error:', err);
        res.status(500).json({ error: 'Could not export the bills' });
    }
});

// POST /api/invoices/purchase/import (file, dry=1) — check a sheet (dry) or record its new bills
router.post('/import', sheetUpload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'Choose an Excel or CSV file' });
        const lines = await sheetBills(await readSheet(req.file));
        if (!lines.length) return res.status(400).json({ error: 'The sheet has no bills under its header row' });
        const counts = (st) => lines.filter(l => l.status === st).length;
        if (String(req.body?.dry || req.query.dry) === '1') {
            return res.json({ dry: true, lines, new: counts('new'), duplicates: counts('duplicate'), errors: counts('error') });
        }
        const suppliers = (await db.query('SELECT id, name, gstin FROM gst_suppliers')).rows;
        let added = 0;
        const failed = [];
        for (const l of lines.filter(x => x.status === 'new')) {
            const r = l.bill;
            const sup = suppliers.find(x => (r.gstin && x.gstin && x.gstin.toUpperCase() === r.gstin) || x.name.trim().toLowerCase() === r.company_name.toLowerCase());
            try {
                await db.query(
                    `INSERT INTO gst_purchases (purchase_date, particulars, company_name, invoice_no, location, gstin,
                         gst_pct, qty, rate, taxable, gst_amount, gross, cgst, sgst, igst, supplier_id, source, created_by)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'import',$17)`,
                    [r.purchase_date, r.particulars, r.company_name, r.invoice_no, r.location, r.gstin || null,
                     r.gst_pct, r.qty, r.rate, r.taxable, r.gst_amount, r.gross, r.cgst, r.sgst, r.igst,
                     sup?.id || null, req.user?.username || null]);
                added++;
            } catch (err) {
                failed.push({ line: l.line, error: err.code === '23505' ? 'already recorded' : err.message });
            }
        }
        res.json({ added, duplicates: counts('duplicate'), errors: counts('error'), failed });
    } catch (err) {
        console.error('purchase import error:', err);
        res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not read that sheet' });
    }
});

// POST /api/invoices/purchase/read (file) — read a supplier invoice (photo or PDF) into the bill form's
// fields. Nothing is saved: the team checks the form and saves it themselves.
const invoiceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
router.post('/read', invoiceUpload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'Choose a photo or PDF of the invoice' });
        const out = await require('../services/invoice-reader').readInvoice(req.file);
        // The supplier as already on file, matched by GSTIN or name, so its defaults come along.
        const sup = (await db.query(
            `SELECT id, name, gstin, location, intra_state FROM gst_suppliers
              WHERE ($1 <> '' AND UPPER(gstin) = $1) OR LOWER(TRIM(name)) = LOWER(TRIM($2)) ORDER BY ($1 <> '' AND UPPER(gstin) = $1) DESC LIMIT 1`,
            [out.bill.gstin || '', out.bill.company_name || ''])).rows[0] || null;
        const dup = out.bill.invoice_no ? (await db.query(
            `SELECT id FROM gst_purchases WHERE LOWER(invoice_no) = LOWER($1)
               AND LOWER(COALESCE(NULLIF(gstin, ''), company_name)) = LOWER(COALESCE(NULLIF($2, ''), $3)) LIMIT 1`,
            [out.bill.invoice_no, out.bill.gstin || '', out.bill.company_name || ''])).rows[0] : null;
        res.json({ ...out, supplier: sup, already_recorded: !!dup });
    } catch (err) {
        if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'The file is over 10 MB' });
        console.error('invoice read error:', err.message);
        res.status(err.status || 502).json({ error: err.status ? err.message : `Couldn't read the invoice (${String(err.message).slice(0, 120)})` });
    }
});

// GET /api/invoices/purchase/suppliers — the autofill list, busiest first
router.get('/suppliers', async (req, res) => {
    try {
        const r = await db.query(
            `SELECT s.id, s.name, s.gstin, s.location, s.default_particulars, s.default_gst_pct,
                    s.default_rate, s.intra_state, COUNT(p.id) AS bill_count
             FROM gst_suppliers s
             LEFT JOIN gst_purchases p ON p.supplier_id = s.id
             GROUP BY s.id ORDER BY COUNT(p.id) DESC, s.name ASC`
        );
        res.json(r.rows);
    } catch (err) {
        console.error('Error loading suppliers:', err);
        res.status(500).json({ error: 'Failed to load suppliers' });
    }
});

// POST /api/invoices/purchase/suppliers — add or update a supplier
router.post('/suppliers', async (req, res) => {
    const { name, gstin, location, default_particulars, default_gst_pct, default_rate } = req.body || {};
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Supplier name is required' });
    if (gstin && !/^\d{2}[A-Z0-9]{13}$/i.test(String(gstin).trim())) {
        return res.status(400).json({ error: 'GSTIN must be 15 characters, starting with a 2-digit state code' });
    }
    try {
        // intra_state follows the GSTIN's state code; for unregistered suppliers the caller's
        // choice stands, since there is no code to read.
        const intra = gstin ? purchase.isIntraState(gstin) : req.body.intra_state !== false;
        const r = await db.query(
            `INSERT INTO gst_suppliers (name, gstin, location, default_particulars, default_gst_pct, default_rate, intra_state)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (LOWER(name), COALESCE(NULLIF(gstin, ''), '')) DO UPDATE SET
                 location = EXCLUDED.location,
                 default_particulars = EXCLUDED.default_particulars,
                 default_gst_pct = EXCLUDED.default_gst_pct,
                 default_rate = EXCLUDED.default_rate,
                 intra_state = EXCLUDED.intra_state,
                 updated_at = CURRENT_TIMESTAMP
             RETURNING *`,
            [String(name).trim(), gstin ? String(gstin).trim().toUpperCase() : null, location || '',
             default_particulars || null, default_gst_pct ?? null, default_rate ?? null, intra]
        );
        res.json({ success: true, supplier: r.rows[0] });
    } catch (err) {
        console.error('Error saving supplier:', err);
        res.status(500).json({ error: 'Failed to save supplier' });
    }
});

module.exports = router;
module.exports.ROW_COLUMNS = ROW_COLUMNS;
