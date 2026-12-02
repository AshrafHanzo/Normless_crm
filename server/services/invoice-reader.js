/**
 * Reads a supplier's invoice (a photo or a PDF) with Claude and returns the fields of a purchase
 * bill, for the team to check in the "Record purchase bill" form before saving. Nothing is saved
 * here: a misread figure would go straight into the GST filing, so a person always confirms.
 */

const Anthropic = require('@anthropic-ai/sdk');
const usage = require('./ai-usage');

const MODEL = 'claude-sonnet-5-5';
const OUR_GSTIN = '33AAYFN3674M1ZF';   // Normless: the buyer on these bills, never the supplier
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

let client = null;
const anthropic = () => {
    if (!client) client = new (Anthropic.default || Anthropic)({ timeout: 120_000, maxRetries: 2 });
    return client;
};

const BILL_TOOL = {
    name: 'record_bill',
    description: 'Record what the purchase invoice says.',
    input_schema: {
        type: 'object',
        properties: {
            is_invoice: { type: 'boolean', description: 'False if this is not a bill or invoice at all.' },
            supplier_name: { type: 'string', description: 'The seller / supplier who issued the bill (not Normless, the buyer).' },
            supplier_gstin: { type: 'string', description: "The supplier's 15-character GSTIN, or empty if none is printed." },
            supplier_city: { type: 'string', description: "The supplier's city or town." },
            invoice_no: { type: 'string' },
            invoice_date: { type: 'string', description: 'YYYY-MM-DD. Indian bills write the day first (24/11/2026 is 24 November).' },
            particulars: { type: 'string', description: 'What was bought, in a few words (e.g. "Cotton tee blanks", "Courier charges").' },
            gst_rate_percent: { type: 'number', description: 'The GST rate, e.g. 5, 12 or 18 (CGST 9% + SGST 9% is 18). 0 if no GST.' },
            several_rates: { type: 'boolean', description: 'True if the bill has items at different GST rates.' },
            qty: { type: ['number', 'null'], description: 'Total quantity, only if all lines are the same kind of item; else null.' },
            rate: { type: ['number', 'null'], description: 'Price per unit before GST, only if qty is given; else null.' },
            taxable_value: { type: ['number', 'null'], description: 'Total before GST (after discounts).' },
            gst_amount: { type: ['number', 'null'], description: 'Total GST charged: CGST + SGST, or IGST.' },
            grand_total: { type: ['number', 'null'], description: 'The bill total payable, including GST and round-off.' },
            notes: { type: 'string', description: 'Anything unclear, unreadable or worth checking, in one short sentence. Empty if all clear.' },
        },
        required: ['is_invoice', 'supplier_name', 'invoice_no', 'invoice_date', 'gst_rate_percent', 'several_rates', 'notes'],
    },
};

/** file = { buffer, mimetype, originalname }. Returns { bill, notes, several_rates } or throws. */
async function readInvoice(file) {
    if (!process.env.ANTHROPIC_API_KEY) throw Object.assign(new Error('No Anthropic API key is set on the server.'), { status: 503 });
    const type = String(file.mimetype || '').toLowerCase();
    const isPdf = type === 'application/pdf' || /\.pdf$/i.test(file.originalname || '');
    if (!isPdf && !IMAGE_TYPES.includes(type)) {
        throw Object.assign(new Error('Upload a PDF or a JPG / PNG / WEBP photo. An iPhone HEIC photo can be shared as JPG or taken as a screenshot.'), { status: 400 });
    }
    const data = file.buffer.toString('base64');
    const doc = isPdf
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
        : { type: 'image', source: { type: 'base64', media_type: type, data } };

    const response = await anthropic().messages.create({
        model: MODEL,
        max_tokens: 1200,
        system: `You read purchase invoices for Normless, an Indian clothing brand (GSTIN ${OUR_GSTIN}). Normless is the BUYER on these bills; the supplier is whoever issued the bill. Read the figures exactly as printed, never guess a figure you can't read (use null and say so in notes). Amounts are in rupees, as plain numbers without commas.`,
        tools: [BILL_TOOL],
        messages: [{ role: 'user', content: [doc, { type: 'text', text: 'Read this purchase invoice and call record_bill with what it says. Reply with nothing else.' }] }],
    });
    await usage.record('invoice_reader', response, { ref: String(file.originalname || '').slice(0, 120) || null });

    const out = response.content.find(b => b.type === 'tool_use')?.input;
    if (!out) throw Object.assign(new Error('Couldn\'t read that file. Try a clearer photo.'), { status: 422 });
    if (out.is_invoice === false) throw Object.assign(new Error('That doesn\'t look like an invoice.'), { status: 422 });

    const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? '' : Math.round(Number(v) * 100) / 100);
    let gstin = String(out.supplier_gstin || '').replace(/\s+/g, '').toUpperCase();
    if (!/^\d{2}[A-Z0-9]{13}$/.test(gstin) || gstin === OUR_GSTIN) gstin = '';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(out.invoice_date || '')) ? out.invoice_date : '';
    const pct = Number(out.gst_rate_percent);
    const bill = {
        purchase_date: date,
        company_name: String(out.supplier_name || '').trim(),
        invoice_no: String(out.invoice_no || '').trim(),
        gstin,
        location: String(out.supplier_city || '').trim(),
        particulars: String(out.particulars || '').trim(),
        gst_pct: Number.isFinite(pct) ? Math.round(pct * 100) / 10000 : '',
        qty: num(out.qty), rate: num(out.rate),
        taxable: num(out.taxable_value), gst_amount: num(out.gst_amount), gross: num(out.grand_total),
    };
    // A grand total with a round-off differs from taxable + GST: keep the bill's own GST and taxable.
    if (bill.taxable === '' && bill.gross !== '' && bill.gst_amount !== '') bill.taxable = Math.round((bill.gross - bill.gst_amount) * 100) / 100;
    if (bill.taxable !== '' && bill.gst_amount !== '') bill.gross = Math.round((bill.taxable + bill.gst_amount) * 100) / 100;
    const notes = [
        String(out.notes || '').trim(),
        out.several_rates ? 'This bill has items at different GST rates: record one bill line per rate.' : '',
        !date ? 'The date couldn\'t be read.' : '',
    ].filter(Boolean).join(' ');
    return { bill, notes, several_rates: !!out.several_rates };
}

module.exports = { readInvoice };
