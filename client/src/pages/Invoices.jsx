import { useState, useEffect } from 'react'
import useServerTable from '../hooks/useServerTable'
import SortTh from '../components/SortTh'
import Pagination from '../components/Pagination'
import { useApi, useAuth } from '../App'
import { useToast } from '../components/Toast'
import DateRangeFilter from '../components/DateRangeFilter'
import Icon from '../components/Icon'
import useDirtyGuard from '../hooks/useDirtyGuard'

const money = (v) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(Number(v) || 0)
const num = (v) => new Intl.NumberFormat('en-IN').format(Number(v) || 0)
const day = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—')
const dt = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—')

const pad = (n) => String(n).padStart(2, '0')
const key = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const todayStr = () => key(new Date())

// GST is filed monthly, so both tabs open on last month — the period you almost always want.
function lastMonth() {
  const now = new Date()
  return [key(new Date(now.getFullYear(), now.getMonth() - 1, 1)), key(new Date(now.getFullYear(), now.getMonth(), 0))]
}

/** Download through the authorised endpoint; the files are not reachable as static assets. */
function useDownloader(apiFetch, toast) {
  return async (url, fallbackName) => {
    const r = await apiFetch(url, { responseType: 'blob' })
    if (!r) return false
    if (r.error) { toast.error(r.error); return false }
    const href = URL.createObjectURL(r.blob)
    const a = document.createElement('a')
    a.href = href
    a.download = r.filename || fallbackName
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(href)
    return true
  }
}

/* ────────────────────────────── shared history table ────────────────────────────── */

function ReportHistory({ kind, reports, loading, onDownload, onDelete, isAdmin, downloading, table }) {
  return (
    <>
      <div className="dash-toolbar" style={{ marginBottom: 12 }}>
        <div>
          <h2 style={{ fontSize: 17 }}>Downloaded GST {kind}</h2>
          <p style={{ color: 'var(--text-muted)', fontSize: 12.5 }}>Every report generated, re-downloadable as filed</p>
        </div>
      </div>

      <div className="data-table-wrapper">
        {loading ? <div className="loader"><div className="spinner" /></div> : !reports.length ? (
          <div className="empty-state"><div className="empty-icon">🧾</div><p>No GST {kind} reports generated yet.</p></div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <SortTh label="Period" col="from_date" sort={table.sort} onSort={table.toggle} />
                {kind === 'sales' && <SortTh label="Invoice range" />}
                <SortTh label={kind === 'sales' ? 'Orders' : 'Bills'} col="row_count" sort={table.sort} onSort={table.toggle} align="right" />
                <SortTh label="Taxable" col="taxable_value" sort={table.sort} onSort={table.toggle} align="right" />
                <SortTh label="GST" col="gst_total" sort={table.sort} onSort={table.toggle} align="right" />
                <SortTh label="Gross" col="gross_total" sort={table.sort} onSort={table.toggle} align="right" />
                <SortTh label="Generated" col="created_at" sort={table.sort} onSort={table.toggle} />
                <SortTh label="" />
              </tr>
            </thead>
            <tbody>
              {reports.map(r => (
                <tr key={r.id}>
                  <td className="cell-primary">
                    <div style={{ fontWeight: 600 }}>{r.period_label}</div>
                    {/* Whole months get a label like "Jul 26-27", so the dates add something.
                        A custom range labels itself, and repeating it would just be noise. */}
                    {!/\d{2} \w{3} \d{4}/.test(r.period_label) && (
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{day(r.from_date)} — {day(r.to_date)}</div>
                    )}
                  </td>
                  {kind === 'sales' && (
                    <td data-label="Invoice range" style={{ fontSize: 12 }}>
                      {r.invoice_from ? <><div>{r.invoice_from}</div><div style={{ color: 'var(--text-muted)' }}>→ {r.invoice_to}</div></> : '—'}
                    </td>
                  )}
                  <td data-label="Count" style={{ textAlign: 'right' }}>{num(r.row_count)}</td>
                  <td data-label="Taxable" style={{ textAlign: 'right' }}>{money(r.taxable_value)}</td>
                  <td data-label="GST" style={{ textAlign: 'right' }}>{money(r.gst_total)}</td>
                  <td data-label="Gross" style={{ textAlign: 'right', fontWeight: 700 }}>{money(r.gross_total)}</td>
                  <td data-label="Generated" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    <div>{dt(r.created_at)}</div>
                    {r.generated_by && <div>by {r.generated_by}</div>}
                  </td>
                  <td className="cell-actions" data-label="Actions">
                    <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                      <button className="btn-icon" title="Download again" disabled={downloading === r.id} onClick={() => onDownload(r)}>
                        <Icon name="download" size={14} />
                      </button>
                      {isAdmin && (
                        <button className="btn-icon" title="Remove from history" style={{ color: 'var(--danger)' }} onClick={() => onDelete(r)}>
                          <Icon name="trash" size={14} />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {!loading && <Pagination table={table} noun="reports" />}
      </div>
    </>
  )
}

/* ────────────────────────────── sales ────────────────────────────── */

function SalesTab({ apiFetch, toast, isAdmin, download }) {
  const [[from, to], setRange] = useState(lastMonth)
  const [preview, setPreview] = useState(null)
  const [checking, setChecking] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [warning, setWarning] = useState('')
  const [reports, setReports] = useState([])
  const [loadingReports, setLoadingReports] = useState(true)
  const [downloading, setDownloading] = useState(null)
  const salesReports = useServerTable({ sort: 'created_at', dir: 'desc', limit: 10 })

  const loadReports = async () => {
    const r = await apiFetch('/api/invoices/reports?' + salesReports.query({ kind: 'sales' }))
    if (r && !r.error) { setReports(r.reports || []); salesReports.setPagination(r.pagination) }
    setLoadingReports(false)
  }

  // Both setState calls in loadReports run after an await, so nothing updates synchronously here
  // — the rule flags any call that eventually setStates and can't see through the async hop.
  // eslint-disable-next-line react-hooks/set-state-in-effect, react-hooks/exhaustive-deps
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { loadReports() }, [salesReports.key])

  // A preview belongs to the dates it was run for; keeping it on screen after the range changes
  // would invite generating one period while reading another period's totals.
  const applyRange = (s, e) => { setRange([s, e]); setPreview(null); setWarning('') }

  const runPreview = async () => {
    setChecking(true); setWarning('')
    const r = await apiFetch(`/api/invoices/preview?from=${from}&to=${to}`)
    setChecking(false)
    if (!r) return
    if (r.error) { setPreview(null); setWarning(r.error); return }
    setPreview(r)
    if (!r.row_count) toast.error('No fulfilled orders in this period')
  }

  const generate = async () => {
    setGenerating(true); setWarning('')
    const res = await apiFetch('/api/invoices/generate', { method: 'POST', body: JSON.stringify({ from, to }) })
    if (!res) { setGenerating(false); return }
    if (res.error) { setWarning(res.error); setGenerating(false); return }
    await download(`/api/invoices/reports/${res.id}/download`, res.filename)
    toast.success(`${res.filename} — ${num(res.row_count)} orders, ${res.invoice_from} → ${res.invoice_to}`)
    setPreview(null)
    await loadReports()
    setGenerating(false)
  }

  const removeReport = async (r) => {
    if (!confirm(`Remove "${r.filename}" from the history?\n\nThe invoice numbers it issued stay assigned, so regenerating the period reproduces the same file.`)) return
    const res = await apiFetch(`/api/invoices/reports/${r.id}`, { method: 'DELETE' })
    if (res?.error) { toast.error(res.error); return }
    toast.success('Report removed')
    loadReports()
  }

  const stats = preview ? [
    { label: 'Register rows', value: num(preview.row_count), icon: 'box' },
    { label: 'Crewfit B2C invoices', value: num(preview.crewfit_count), icon: 'invoice' },
    { label: 'Total quantity', value: num(preview.total_qty), icon: 'shirt' },
    { label: 'Taxable value', value: money(preview.taxable_value), icon: 'wallet' },
    { label: 'GST @ 5%', value: money(preview.gst_total), icon: 'trending' },
    { label: 'Gross total', value: money(preview.gross_total), icon: 'card' },
  ] : []

  return (
    <>
      {/* Controls live on the right of the toolbar, as on every other page: the date picker's
          panel is anchored right:0, so a left-hand trigger would open it off-screen. */}
      <div className="dash-toolbar">
        <div>
          <p style={{ color: 'var(--text-muted)' }}>
            Fulfilled Shopify orders plus Crewfit invoices to customers without a GSTIN, on the shared NL series
            {(checking || generating) && <span style={{ marginLeft: 8 }}>· reading orders from Shopify, a full month takes a few seconds…</span>}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <DateRangeFilter startDate={from} endDate={to}
            onApply={(s, e) => { if (s && e) applyRange(s, e) }}
            onClear={() => applyRange(...lastMonth())} />
          <button className="btn" onClick={runPreview} disabled={checking || generating}>{checking ? 'Checking…' : 'Preview'}</button>
          <button className="btn btn-primary" onClick={generate} disabled={generating || checking}>
            <Icon name="download" size={15} style={{ marginRight: 6, verticalAlign: '-2px' }} />
            {generating ? 'Generating…' : 'Generate & Download'}
          </button>
        </div>
      </div>

      {warning && <div className="calc-warning" style={{ marginBottom: 18 }}>{warning}</div>}

      {preview && !!preview.row_count && (
        <div className="card" style={{ marginBottom: 18 }}>
          <div className="kpi-grid">
            {stats.map(s => (
              <div className="kpi-card" key={s.label}>
                <div className="kpi-head"><div className="kpi-icon"><Icon name={s.icon} size={20} /></div></div>
                <div className="kpi-value">{s.value}</div>
                <div className="kpi-label">{s.label}</div>
              </div>
            ))}
          </div>
          <p style={{ color: 'var(--text-muted)', fontSize: 12.5 }}>
            Preview only — nothing is filed until you generate.
            {preview.unnumbered > 0 && ` ${num(preview.unnumbered)} order${preview.unnumbered === 1 ? '' : 's'} still without a number — the sync issues one as each order is fulfilled; generating now issues the rest.`}
          </p>
        </div>
      )}

      <ReportHistory kind="sales" table={salesReports} reports={reports} loading={loadingReports} isAdmin={isAdmin}
        downloading={downloading}
        onDownload={async (r) => { setDownloading(r.id); await download(`/api/invoices/reports/${r.id}/download`, r.filename); setDownloading(null) }}
        onDelete={removeReport} />
    </>
  )
}

/* ────────────────────────────── purchase entry form ────────────────────────────── */

const GST_RATES = [0.05, 0.12, 0.18, 0.28]

const blankBill = () => ({
  purchase_date: todayStr(), particulars: '', company_name: '', invoice_no: '',
  location: '', gstin: '', gst_pct: 0.18, qty: '', rate: '',
  taxable: '', gst_amount: '', gross: '', supplier_id: '', intra_state: true,
})

const n = (v) => { const x = Number(v); return Number.isFinite(x) && v !== '' ? x : null }
const round2 = (v) => Math.round(v * 100) / 100

/** Is this bill intra-state? Read from the GSTIN's state code; 33 is Tamil Nadu. */
const intraFrom = (gstin, fallback) => {
  const code = String(gstin || '').trim().slice(0, 2)
  return /^\d{2}$/.test(code) ? code === '33' : fallback
}

/**
 * Adding a vendor without leaving the bill you are recording.
 *
 * The supplier list was whatever had been seeded, so a new fabric house or courier meant typing
 * its name, GSTIN and address again on every bill — and the register ended up with four spellings
 * of one supplier. Saved once here, it is in the list from then on, and its usual particulars,
 * GST rate and rate per unit come with it the next time it is picked.
 *
 * Opens prefilled from whatever has already been typed on the bill, since that is usually the
 * vendor being added.
 */
function VendorForm({ seed, onClose, onSaved, apiFetch, toast }) {
  const [form, setForm] = useState({
    name: seed?.company_name || '', gstin: seed?.gstin || '', location: seed?.location || '',
    default_particulars: seed?.particulars || '', default_gst_pct: seed?.gst_pct ?? '', default_rate: seed?.rate ?? '',
    intra_state: seed?.intra_state !== false,
  })
  const [busy, setBusy] = useState(false)
  const set = (patch) => setForm(f => ({ ...f, ...patch }))
  const intra = intraFrom(form.gstin, form.intra_state !== false)

  const save = async () => {
    if (!form.name.trim()) { toast.error("The vendor's name is required"); return }
    setBusy(true)
    const res = await apiFetch('/api/invoices/purchase/suppliers', {
      method: 'POST',
      body: JSON.stringify({
        ...form,
        name: form.name.trim(),
        default_gst_pct: form.default_gst_pct === '' ? null : Number(form.default_gst_pct),
        default_rate: form.default_rate === '' ? null : Number(form.default_rate),
      }),
    })
    setBusy(false)
    if (!res || res.error) { toast.error(res?.error || 'Could not save that vendor'); return }
    toast.success(`${res.supplier.name} saved — it will be in the list from now on`)
    onSaved(res.supplier)
  }

  return (
    <div className="confirm-overlay" onClick={onClose}>
      <div className="confirm-card" style={{ maxWidth: 620 }} onClick={e => e.stopPropagation()} role="dialog" aria-modal="true">
        <h3 className="confirm-title">Add a vendor</h3>
        <p className="confirm-message">Saved to the supplier list, with its usual bill details filled in for next time.</p>
        <div className="support-form">
          <div className="input-group">
            <label>Vendor name *</label>
            <input value={form.name} autoFocus placeholder="Registered name, as it appears on the bill"
              onChange={e => set({ name: e.target.value })} />
          </div>
          <div className="form-row">
            <div className="input-group">
              <label>GST number <span className="label-hint">optional</span></label>
              <input value={form.gstin} maxLength={15} placeholder="33AAICI1044H1ZX"
                onChange={e => set({ gstin: e.target.value.toUpperCase() })} />
              <div className={`gst-hint${!form.gstin ? ' warn' : ''}`}>
                {form.gstin
                  ? `State code ${form.gstin.slice(0, 2)} → ${intra ? 'within Tamil Nadu (CGST + SGST)' : 'outside Tamil Nadu (IGST)'}`
                  : 'Unregistered — say which it is below'}
              </div>
            </div>
            <div className="input-group">
              <label>Location <span className="label-hint">optional</span></label>
              <input value={form.location} placeholder="Madhavaram, Chennai - 600060"
                onChange={e => set({ location: e.target.value })} />
            </div>
          </div>
          {!form.gstin && (
            <div className="input-group">
              <label>Supply type</label>
              <select value={form.intra_state ? 'intra' : 'inter'} onChange={e => set({ intra_state: e.target.value === 'intra' })}>
                <option value="intra">Within Tamil Nadu — CGST + SGST</option>
                <option value="inter">Outside Tamil Nadu — IGST</option>
              </select>
            </div>
          )}
          {/* What this vendor usually bills for. Filled into the next bill the moment they are
              picked, which is the whole saving. */}
          <div className="input-group">
            <label>Usually bills for <span className="label-hint">optional</span></label>
            <input value={form.default_particulars} placeholder="Fabric — 240 GSM cotton"
              onChange={e => set({ default_particulars: e.target.value })} />
          </div>
          <div className="form-row">
            <div className="input-group">
              <label>Usual GST <span className="label-hint">as a decimal, e.g. 0.18</span></label>
              <input type="number" step="0.01" min="0" max="1" value={form.default_gst_pct}
                onChange={e => set({ default_gst_pct: e.target.value })} />
            </div>
            <div className="input-group">
              <label>Usual rate <span className="label-hint">optional</span></label>
              <input type="number" step="0.01" min="0" value={form.default_rate}
                onChange={e => set({ default_rate: e.target.value })} />
            </div>
          </div>
        </div>
        <div className="confirm-actions">
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !form.name.trim()} onClick={save}>
            {busy ? 'Saving…' : 'Save vendor'}
          </button>
        </div>
      </div>
    </div>
  )
}

function PurchaseDrawer({ bill, suppliers, onClose, onSaved, onSupplierAdded, apiFetch, toast }) {
  const [form, setForm] = useState(bill)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const guard = useDirtyGuard({
    snapshot: form,
    identity: form.id ?? 'new',
    onDiscard: onClose,
    confirm: toast.confirm,
    title: form.id ? 'Discard your edits?' : 'Discard this bill?',
    message: 'This bill has unsaved details. Closing now will lose them.',
  })

  const set = (patch) => setForm(f => ({ ...f, ...patch }))

  // Amounts cascade from whichever figure the user is actually reading off the bill. Editing a
  // later field never rewrites an earlier one, so a stated GST that isn't exactly taxable × rate
  // — Delhivery rounds to whole rupees — survives instead of being "corrected".
  const setQtyRate = (patch) => {
    const next = { ...form, ...patch }
    const qty = n(next.qty), rate = n(next.rate), pct = n(next.gst_pct) || 0
    if (qty != null && rate != null) {
      const taxable = round2(qty * rate)
      const gst = round2(taxable * pct)
      set({ ...patch, taxable, gst_amount: gst, gross: round2(taxable + gst) })
    } else set(patch)
  }
  const setTaxable = (v) => {
    const taxable = n(v), pct = n(form.gst_pct) || 0
    if (taxable == null) { set({ taxable: v }); return }
    const gst = round2(taxable * pct)
    set({ taxable: v, gst_amount: gst, gross: round2(taxable + gst) })
  }
  const setGst = (v) => {
    const gst = n(v), taxable = n(form.taxable)
    set(gst != null && taxable != null ? { gst_amount: v, gross: round2(taxable + gst) } : { gst_amount: v })
  }
  // Entering the gross is the common case for round-figure bills, so it works backwards.
  const setGross = (v) => {
    const gross = n(v), pct = n(form.gst_pct) || 0
    if (gross == null) { set({ gross: v }); return }
    const taxable = round2(gross / (1 + pct))
    set({ gross: v, taxable, gst_amount: round2(gross - taxable) })
  }
  const setPct = (v) => {
    const pct = n(v) || 0, taxable = n(form.taxable)
    if (taxable == null) { set({ gst_pct: v }); return }
    const gst = round2(taxable * pct)
    set({ gst_pct: v, gst_amount: gst, gross: round2(taxable + gst) })
  }

  const [addingVendor, setAddingVendor] = useState(false)
  // Fill the form from a photo or PDF of the invoice: Claude reads it, the team checks and saves.
  const [reading, setReading] = useState(false)
  const [readNote, setReadNote] = useState(null)   // { notes, already, file } after a read
  const readInvoice = async (file) => {
    if (!file) return
    setReading(true); setError(''); setReadNote(null)
    const fd = new FormData()
    fd.append('file', file)
    const r = await apiFetch('/api/invoices/purchase/read', { method: 'POST', body: fd })
    setReading(false)
    if (!r || r.error) { setError(r?.error || 'Could not read the invoice'); return }
    const b = r.bill
    const keep = (v, old) => (v === '' || v == null ? old : v)
    setForm(f => ({
      ...f,
      purchase_date: keep(b.purchase_date, f.purchase_date), company_name: keep(r.supplier?.name || b.company_name, f.company_name),
      invoice_no: keep(b.invoice_no, f.invoice_no), gstin: keep(b.gstin || r.supplier?.gstin, f.gstin),
      location: keep(b.location || r.supplier?.location, f.location), particulars: keep(b.particulars, f.particulars),
      gst_pct: b.gst_pct === '' ? f.gst_pct : b.gst_pct, qty: b.qty, rate: b.rate,
      taxable: b.taxable, gst_amount: b.gst_amount, gross: b.gross,
      supplier_id: r.supplier?.id || '', ...(r.supplier ? { intra_state: r.supplier.intra_state } : {}),
    }))
    setReadNote({ notes: r.notes, already: r.already_recorded, file: file.name })
  }

  const pickSupplier = (id) => {
    const s = suppliers.find(x => String(x.id) === String(id))
    if (!s) { set({ supplier_id: '' }); return }
    set({
      supplier_id: s.id, company_name: s.name, gstin: s.gstin || '', location: s.location || '',
      particulars: form.particulars || s.default_particulars || '',
      gst_pct: s.default_gst_pct != null ? Number(s.default_gst_pct) : form.gst_pct,
      rate: form.rate || (s.default_rate != null ? Number(s.default_rate) : ''),
      intra_state: s.intra_state,
    })
  }

  const intra = intraFrom(form.gstin, form.intra_state !== false)
  const gstVal = n(form.gst_amount) || 0
  const split = intra
    ? { cgst: round2(gstVal / 2), sgst: round2(gstVal / 2), igst: 0 }
    : { cgst: 0, sgst: 0, igst: round2(gstVal) }

  const computedGst = round2((n(form.taxable) || 0) * (n(form.gst_pct) || 0))
  const gstDiffers = n(form.gst_amount) != null && Math.abs(computedGst - gstVal) > 0.01

  const save = async () => {
    setSaving(true); setError('')
    const body = {
      ...form,
      qty: form.qty === '' ? null : Number(form.qty),
      rate: form.rate === '' ? null : Number(form.rate),
      taxable: form.taxable === '' ? null : Number(form.taxable),
      gst_amount: form.gst_amount === '' ? null : Number(form.gst_amount),
      gross: form.gross === '' ? null : Number(form.gross),
      gst_pct: Number(form.gst_pct) || 0,
      supplier_id: form.supplier_id || null,
      intra_state: intra,
    }
    const res = form.id
      ? await apiFetch(`/api/invoices/purchase/${form.id}`, { method: 'PUT', body: JSON.stringify(body) })
      : await apiFetch('/api/invoices/purchase', { method: 'POST', body: JSON.stringify(body) })
    setSaving(false)
    if (!res) return
    if (res.error) { setError(res.error); return }
    toast.success(form.id ? 'Bill updated' : 'Bill recorded')
    guard.reset()
    onSaved()
  }

  return (
    <div className="drawer-overlay" onClick={guard.requestClose}>
      <div className="drawer drawer-wide" onClick={e => e.stopPropagation()}>
        <div className="drawer-header">
          <h2 style={{ fontSize: 17 }}>{form.id ? 'Edit bill' : 'Record purchase bill'}</h2>
          <button className="btn-icon" onClick={guard.requestClose}><Icon name="close" size={16} /></button>
        </div>

        <div className="drawer-body">
          {!form.id && (
            <div className="card" style={{ padding: 12, marginBottom: 14, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <label className="btn btn-secondary btn-sm" style={{ cursor: reading ? 'wait' : 'pointer', margin: 0 }}>
                <Icon name="upload" size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />
                {reading ? 'Reading the invoice…' : 'Fill from invoice photo or PDF'}
                <input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" hidden disabled={reading}
                  onChange={e => { readInvoice(e.target.files?.[0]); e.target.value = '' }} />
              </label>
              <span style={{ fontSize: 12.5, color: 'var(--text-muted)', flex: '1 1 240px' }}>
                The details are read from the bill and filled in below. Check every figure before saving.
              </span>
            </div>
          )}
          {readNote && (
            <div className={readNote.already ? 'calc-warning' : 'card'} style={{ padding: 10, marginBottom: 14, fontSize: 13 }}>
              {readNote.already && <b style={{ display: 'block' }}>This invoice number is already recorded for this supplier.</b>}
              Filled from {readNote.file}. Please check the date, invoice number, GST rate and amounts against the bill.
              {readNote.notes && <div style={{ marginTop: 4, color: 'var(--warning)' }}>{readNote.notes}</div>}
            </div>
          )}
          {error && <div className="calc-warning">{error}</div>}

          <div className="form-section">Supplier</div>
          <div className="input-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              Pick a saved supplier
              {/* The list is not fixed: a vendor billing us for the first time is added here and
                  is in it from then on. */}
              <button type="button" className="mini-btn" style={{ marginLeft: 'auto' }}
                onClick={() => setAddingVendor(true)}>+ Add vendor</button>
            </label>
            <select value={form.supplier_id || ''} onChange={e => pickSupplier(e.target.value)}>
              <option value="">— New / one-off supplier —</option>
              {suppliers.map(s => (
                <option key={s.id} value={s.id}>{s.name}{s.bill_count > 0 ? ` (${s.bill_count})` : ''}</option>
              ))}
            </select>
          </div>
          <div className="form-row">
            <div className="input-group">
              <label>Company name *</label>
              <input value={form.company_name} onChange={e => set({ company_name: e.target.value })} placeholder="Supplier's registered name" />
            </div>
            <div className="input-group">
              <label>GST number</label>
              <input value={form.gstin} onChange={e => set({ gstin: e.target.value.toUpperCase() })} placeholder="33AAICI1044H1ZX" maxLength={15} />
              <div className={`gst-hint${!form.gstin ? ' warn' : ''}`}>
                {form.gstin
                  ? `State code ${form.gstin.slice(0, 2)} → ${intra ? 'within Tamil Nadu (CGST + SGST)' : 'outside Tamil Nadu (IGST)'}`
                  : 'Unregistered supplier — set the supply type below'}
              </div>
            </div>
          </div>
          <div className="input-group">
            <label>Location</label>
            <input value={form.location} onChange={e => set({ location: e.target.value })} placeholder="Madhavaram, Chennai - 600060" />
          </div>
          {!form.gstin && (
            <div className="input-group">
              <label>Supply type</label>
              <select value={form.intra_state !== false ? 'intra' : 'inter'} onChange={e => set({ intra_state: e.target.value === 'intra' })}>
                <option value="intra">Within Tamil Nadu — CGST + SGST</option>
                <option value="inter">Outside Tamil Nadu — IGST</option>
              </select>
            </div>
          )}

          <div className="form-section">Bill</div>
          <div className="form-row">
            <div className="input-group">
              <label>Bill date *</label>
              <input type="date" value={form.purchase_date} onChange={e => set({ purchase_date: e.target.value })} />
            </div>
            <div className="input-group">
              <label>Invoice no. *</label>
              <input value={form.invoice_no} onChange={e => set({ invoice_no: e.target.value })} placeholder="INK2026-27/A153" />
            </div>
          </div>
          <div className="input-group">
            <label>Particulars</label>
            <input value={form.particulars} onChange={e => set({ particulars: e.target.value })} placeholder="Printed PET Sheet" />
          </div>

          <div className="form-section">Amounts</div>
          <div className="form-row">
            <div className="input-group">
              <label>GST %</label>
              <select value={String(form.gst_pct)} onChange={e => setPct(e.target.value)}>
                {GST_RATES.map(r => <option key={r} value={r}>{Math.round(r * 100)}%</option>)}
              </select>
            </div>
            <div className="input-group">
              <label>Quantity</label>
              <input type="number" step="any" value={form.qty} onChange={e => setQtyRate({ qty: e.target.value })} />
            </div>
            <div className="input-group">
              <label>Rate</label>
              <input type="number" step="any" value={form.rate} onChange={e => setQtyRate({ rate: e.target.value })} />
            </div>
          </div>
          <div className="form-row gst-derived">
            <div className="input-group">
              <label>Taxable value</label>
              <input type="number" step="any" value={form.taxable} onChange={e => setTaxable(e.target.value)} />
            </div>
            <div className="input-group">
              <label>GST amount</label>
              <input type="number" step="any" value={form.gst_amount} onChange={e => setGst(e.target.value)} />
              {gstDiffers && <div className="gst-hint warn">Bill states {money(gstVal)}; {Math.round((n(form.gst_pct) || 0) * 100)}% would be {money(computedGst)}. Kept as entered.</div>}
            </div>
            <div className="input-group">
              <label>Gross total</label>
              <input type="number" step="any" value={form.gross} onChange={e => setGross(e.target.value)} />
            </div>
          </div>
          <p className="gst-hint">
            Enter whichever figures the bill shows — quantity and rate, or just the gross. The rest fill in,
            and anything you type by hand is kept exactly as the supplier billed it.
          </p>

          <div className="card" style={{ padding: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
              <span style={{ color: 'var(--text-muted)' }}>CGST</span><strong>{money(split.cgst)}</strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, marginTop: 6 }}>
              <span style={{ color: 'var(--text-muted)' }}>SGST</span><strong>{money(split.sgst)}</strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, marginTop: 6 }}>
              <span style={{ color: 'var(--text-muted)' }}>IGST</span><strong>{money(split.igst)}</strong>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', paddingTop: 4 }}>
            <button className="btn" onClick={guard.requestClose}>Cancel</button>
            <button className="btn btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save bill'}</button>
          </div>

          {addingVendor && (
            <VendorForm seed={form} apiFetch={apiFetch} toast={toast}
              onClose={() => setAddingVendor(false)}
              onSaved={async (supplier) => {
                setAddingVendor(false)
                // The picker's list belongs to the page, so it reloads there; the bill in hand
                // takes the new vendor straight away rather than waiting for a second click.
                await onSupplierAdded?.()
                set({
                  supplier_id: supplier.id, company_name: supplier.name, gstin: supplier.gstin || '',
                  location: supplier.location || '',
                  particulars: form.particulars || supplier.default_particulars || '',
                  gst_pct: supplier.default_gst_pct != null ? Number(supplier.default_gst_pct) : form.gst_pct,
                  rate: form.rate || (supplier.default_rate != null ? Number(supplier.default_rate) : ''),
                  intra_state: supplier.intra_state,
                })
              }} />
          )}
        </div>
      </div>
    </div>
  )
}

/* ────────────────────────────── purchase import ────────────────────────────── */

/**
 * Bills from an Excel or CSV sheet: download the template, choose the file, check it (nothing is
 * saved), then import the new bills. Bills already recorded (same supplier and invoice number) are
 * skipped, so importing the same sheet twice is safe.
 */
function PurchaseImport({ onClose, onDone, apiFetch, toast, download }) {
  const [file, setFile] = useState(null)
  const [check, setCheck] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const send = async (dry) => {
    setBusy(true); setError('')
    const fd = new FormData()
    fd.append('file', file)
    fd.append('dry', dry ? '1' : '0')
    const r = await apiFetch('/api/invoices/purchase/import', { method: 'POST', body: fd })
    setBusy(false)
    if (!r || r.error) { setError(r?.error || 'Could not read that sheet'); return null }
    return r
  }
  const runCheck = async () => { const r = await send(true); if (r) setCheck(r) }
  const runImport = async () => {
    const r = await send(false)
    if (!r) return
    toast.success(`${num(r.added)} bill${r.added === 1 ? '' : 's'} imported${r.duplicates ? ` · ${num(r.duplicates)} already recorded, skipped` : ''}${r.errors ? ` · ${num(r.errors)} with problems, skipped` : ''}`)
    if (r.failed?.length) toast.error(`${r.failed.length} could not be saved: ${r.failed.slice(0, 3).map(f => `line ${f.line} ${f.error}`).join('; ')}`)
    onDone()
  }
  const label = { new: 'New', duplicate: 'Already recorded', error: 'Problem' }
  const badge = { new: 'fulfilled', duplicate: 'pending', error: 'cancelled' }

  return (
    <div className="drawer-overlay" onClick={onClose}>
      <div className="drawer drawer-wide" onClick={e => e.stopPropagation()}>
        <div className="drawer-header">
          <h2 style={{ fontSize: 17 }}>Import purchase bills</h2>
          <button className="btn-icon" onClick={onClose}><Icon name="close" size={16} /></button>
        </div>
        <div className="drawer-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="card" style={{ padding: 14 }}>
            <p style={{ margin: '0 0 10px', color: 'var(--text-secondary)', fontSize: 13.5 }}>
              Fill the template (one row per bill) and upload it as Excel (.xlsx) or CSV. Date, supplier name, invoice number and GST % are
              required, plus either Qty and Rate, the taxable value or the gross total. The template's second sheet explains every column.
            </p>
            <button className="btn btn-secondary btn-sm" onClick={() => download('/api/invoices/purchase/template.xlsx', 'purchase-bills-template.xlsx')}>
              <Icon name="download" size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />Download the template
            </button>
          </div>

          <div className="input-group">
            <label htmlFor="pi-file">Excel or CSV file</label>
            <input id="pi-file" type="file" accept=".xlsx,.csv" disabled={busy}
              onChange={e => { setFile(e.target.files?.[0] || null); setCheck(null); setError('') }} />
          </div>
          {error && <div className="calc-warning">{error}</div>}

          {check && (
            <>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 13.5 }}>
                <span className="status-badge fulfilled">{num(check.new)} new</span>
                <span className="status-badge pending">{num(check.duplicates)} already recorded</span>
                <span className="status-badge cancelled">{num(check.errors)} with problems</span>
              </div>
              <div className="data-table-wrapper" style={{ maxHeight: 380, overflow: 'auto' }}>
                <table className="data-table">
                  <thead><tr><th>Line</th><th>Date</th><th>Supplier</th><th>Invoice</th><th>GST</th><th>Gross</th><th>Check</th></tr></thead>
                  <tbody>
                    {check.lines.map(l => (
                      <tr key={l.line}>
                        <td data-label="Line">{l.line}</td>
                        <td data-label="Date" style={{ whiteSpace: 'nowrap' }}>{l.bill.purchase_date ? day(l.bill.purchase_date) : '—'}</td>
                        <td data-label="Supplier">{l.bill.company_name || '—'}</td>
                        <td data-label="Invoice">{l.bill.invoice_no || '—'}</td>
                        <td data-label="GST">{l.bill.gst_pct != null ? `${Math.round(Number(l.bill.gst_pct) * 10000) / 100}%` : '—'}</td>
                        <td data-label="Gross">{l.bill.gross != null && l.status !== 'error' ? money(l.bill.gross) : '—'}</td>
                        <td data-label="Check"><span className={`status-badge ${badge[l.status]}`}>{label[l.status]}</span>
                          {l.error && <div style={{ fontSize: 12, color: 'var(--danger)', marginTop: 2 }}>{l.error}</div>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {!check ? (
              <button className="btn btn-primary" disabled={!file || busy} onClick={runCheck}>{busy ? 'Checking…' : 'Check the file'}</button>
            ) : (
              <button className="btn btn-primary" disabled={busy || !check.new} onClick={runImport}>
                {busy ? 'Importing…' : check.new ? `Import ${num(check.new)} new bill${check.new === 1 ? '' : 's'}` : 'Nothing new to import'}
              </button>
            )}
            <button className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          </div>
          {check && check.errors > 0 && <p style={{ margin: 0, fontSize: 12.5, color: 'var(--text-muted)' }}>Rows with problems are skipped. Fix them in the sheet and import it again: bills already imported are skipped then.</p>}
        </div>
      </div>
    </div>
  )
}

/* ────────────────────────────── purchase ────────────────────────────── */

function PurchaseTab({ apiFetch, toast, isAdmin, download }) {
  const [[from, to], setRange] = useState(lastMonth)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [suppliers, setSuppliers] = useState([])
  const [editing, setEditing] = useState(null)
  const [exporting, setExporting] = useState(false)
  const [warning, setWarning] = useState('')
  const [reports, setReports] = useState([])
  const [loadingReports, setLoadingReports] = useState(true)
  const [downloading, setDownloading] = useState(null)
  const [importing, setImporting] = useState(false)
  const billsTable = useServerTable({ sort: 'purchase_date', dir: 'desc' })
  const purchaseReports = useServerTable({ sort: 'created_at', dir: 'desc', limit: 10 })

  const loadBills = async (f = from, t = to) => {
    const r = await apiFetch('/api/invoices/purchase?' + billsTable.query({ from: f, to: t }))
    if (r && !r.error) { setData(r); if (r.pagination) billsTable.setPagination(r.pagination) }
    setLoading(false)
  }
  const loadSuppliers = async () => {
    const r = await apiFetch('/api/invoices/purchase/suppliers')
    if (r && !r.error) setSuppliers(r)
  }
  const loadReports = async () => {
    const r = await apiFetch('/api/invoices/reports?' + purchaseReports.query({ kind: 'purchase' }))
    if (r && !r.error) { setReports(r.reports || []); purchaseReports.setPagination(r.pagination) }
    setLoadingReports(false)
  }

  // eslint-disable-next-line react-hooks/set-state-in-effect, react-hooks/exhaustive-deps
  useEffect(() => { loadBills(); loadSuppliers(); loadReports() }, [])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { loadBills() }, [billsTable.key])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { loadReports() }, [purchaseReports.key])

  const applyRange = (s, e) => { setRange([s, e]); setWarning(''); setLoading(true); loadBills(s, e) }

  const exportPeriod = async () => {
    setExporting(true); setWarning('')
    const res = await apiFetch('/api/invoices/purchase-export', { method: 'POST', body: JSON.stringify({ from, to }) })
    if (!res) { setExporting(false); return }
    if (res.error) { setWarning(res.error); setExporting(false); return }
    await download(`/api/invoices/reports/${res.id}/download`, res.filename)
    toast.success(`${res.filename} — ${num(res.row_count)} bills`)
    await loadReports()
    setExporting(false)
  }

  const removeBill = async (b) => {
    if (!confirm(`Delete bill ${b.invoice_no} from ${b.company_name}?`)) return
    const res = await apiFetch(`/api/invoices/purchase/${b.id}`, { method: 'DELETE' })
    if (res?.error) { toast.error(res.error); return }
    toast.success('Bill deleted')
    loadBills()
  }

  // Duplicating carries the supplier and amounts over but never the invoice number — that is the
  // one field that must differ, and a copied one would be rejected as a duplicate anyway.
  const duplicate = (b) => setEditing({
    ...b, id: undefined, invoice_no: '', purchase_date: todayStr(), source: 'manual',
    qty: b.qty ?? '', rate: b.rate ?? '', taxable: b.taxable ?? '', gst_amount: b.gst_amount ?? '',
    gross: b.gross ?? '', gst_pct: Number(b.gst_pct), gstin: b.gstin || '',
    intra_state: Number(b.cgst) > 0 || !b.gstin,
  })

  const edit = (b) => setEditing({
    ...b, qty: b.qty ?? '', rate: b.rate ?? '', taxable: b.taxable ?? '', gst_amount: b.gst_amount ?? '',
    gross: b.gross ?? '', gst_pct: Number(b.gst_pct), gstin: b.gstin || '',
    intra_state: Number(b.cgst) > 0 || !b.gstin,
  })

  const s = data?.summary
  const bills = data?.rows || []
  const stats = s ? [
    { label: 'Bills', value: num(s.row_count), icon: 'invoice' },
    { label: 'Taxable value', value: money(s.taxable_value), icon: 'wallet' },
    { label: 'Input GST', value: money(s.gst_total), icon: 'trending' },
    { label: 'CGST + SGST', value: money(s.cgst_total + s.sgst_total), icon: 'shield' },
    { label: 'IGST', value: money(s.igst_total), icon: 'truck' },
    { label: 'Gross total', value: money(s.gross_total), icon: 'card' },
  ] : []

  return (
    <>
      <div className="dash-toolbar">
        <div>
          <p style={{ color: 'var(--text-muted)' }}>
            Supplier bills entered by hand — GST is added on top of the billed value
          </p>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <DateRangeFilter startDate={from} endDate={to}
            onApply={(a, b) => { if (a && b) applyRange(a, b) }}
            onClear={() => applyRange(...lastMonth())} />
          <button className="btn" onClick={() => setEditing(blankBill())}>+ Record bill</button>
          <button className="btn btn-secondary" onClick={() => setImporting(true)}>
            <Icon name="upload" size={15} style={{ marginRight: 6, verticalAlign: '-2px' }} />Import
          </button>
          <button className="btn btn-secondary" disabled={!bills.length} title="The bills in this period, in the import template's columns"
            onClick={() => download(`/api/invoices/purchase/export?from=${from}&to=${to}`, `purchase-bills-${from}-to-${to}.xlsx`)}>
            <Icon name="download" size={15} style={{ marginRight: 6, verticalAlign: '-2px' }} />Export data
          </button>
          <button className="btn btn-primary" onClick={exportPeriod} disabled={exporting || !bills.length}>
            <Icon name="download" size={15} style={{ marginRight: 6, verticalAlign: '-2px' }} />
            {exporting ? 'Exporting…' : 'Export & Download'}
          </button>
        </div>
      </div>

      {warning && <div className="calc-warning" style={{ marginBottom: 18 }}>{warning}</div>}

      {!!bills.length && (
        <div className="card" style={{ marginBottom: 18 }}>
          <div className="kpi-grid">
            {stats.map(x => (
              <div className="kpi-card" key={x.label}>
                <div className="kpi-head"><div className="kpi-icon"><Icon name={x.icon} size={20} /></div></div>
                <div className="kpi-value">{x.value}</div>
                <div className="kpi-label">{x.label}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="data-table-wrapper" style={{ marginBottom: 26 }}>
        {loading ? <div className="loader"><div className="spinner" /></div> : !bills.length ? (
          <div className="empty-state"><div className="empty-icon">📥</div><p>No bills recorded for {day(from)} — {day(to)}.</p></div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <SortTh label="Date" col="purchase_date" sort={billsTable.sort} onSort={billsTable.toggle} />
                <SortTh label="Supplier" col="company_name" sort={billsTable.sort} onSort={billsTable.toggle} />
                <SortTh label="Invoice no." col="invoice_no" sort={billsTable.sort} onSort={billsTable.toggle} />
                <SortTh label="Particulars" col="particulars" sort={billsTable.sort} onSort={billsTable.toggle} />
                <SortTh label="Taxable" col="taxable" sort={billsTable.sort} onSort={billsTable.toggle} align="right" />
                <SortTh label="GST" col="gst_amount" sort={billsTable.sort} onSort={billsTable.toggle} align="right" />
                <SortTh label="Gross" col="gross" sort={billsTable.sort} onSort={billsTable.toggle} align="right" />
                <SortTh label="Split" /><SortTh label="" />
              </tr>
            </thead>
            <tbody>
              {bills.map(b => (
                <tr key={b.id}>
                  <td data-label="Date" style={{ whiteSpace: 'nowrap' }}>{day(b.purchase_date)}</td>
                  <td className="cell-primary">
                    <div style={{ fontWeight: 600 }}>{b.company_name}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{b.gstin || 'unregistered'}</div>
                  </td>
                  <td data-label="Invoice no." style={{ fontSize: 12.5 }}>{b.invoice_no}</td>
                  <td data-label="Particulars" style={{ fontSize: 12.5 }}>{b.particulars || '—'}</td>
                  <td data-label="Taxable" style={{ textAlign: 'right' }}>{money(b.taxable)}</td>
                  <td data-label="GST" style={{ textAlign: 'right' }}>
                    {money(b.gst_amount)}
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{Math.round(Number(b.gst_pct) * 100)}%</div>
                  </td>
                  <td data-label="Gross" style={{ textAlign: 'right', fontWeight: 700 }}>{money(b.gross)}</td>
                  <td data-label="Split">
                    <span className={Number(b.igst) > 0 ? 'badge-secondary' : 'badge-primary'}>
                      {Number(b.igst) > 0 ? 'IGST' : 'CGST+SGST'}
                    </span>
                  </td>
                  <td className="cell-actions" data-label="Actions">
                    <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                      <button className="btn-icon" title="Edit" onClick={() => edit(b)}><Icon name="edit" size={14} /></button>
                      <button className="btn-icon" title="Duplicate for a new bill" onClick={() => duplicate(b)}><Icon name="copy" size={14} /></button>
                      {isAdmin && <button className="btn-icon" title="Delete" style={{ color: 'var(--danger)' }} onClick={() => removeBill(b)}><Icon name="trash" size={14} /></button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {!loading && <Pagination table={billsTable} noun="bills" />}
      </div>

      <ReportHistory kind="purchase" table={purchaseReports} reports={reports} loading={loadingReports} isAdmin={isAdmin}
        downloading={downloading}
        onDownload={async (r) => { setDownloading(r.id); await download(`/api/invoices/reports/${r.id}/download`, r.filename); setDownloading(null) }}
        onDelete={async (r) => {
          if (!confirm(`Remove "${r.filename}" from the history?`)) return
          const res = await apiFetch(`/api/invoices/reports/${r.id}`, { method: 'DELETE' })
          if (res?.error) { toast.error(res.error); return }
          toast.success('Report removed')
          loadReports()
        }} />

      {editing && (
        <PurchaseDrawer bill={editing} suppliers={suppliers} apiFetch={apiFetch} toast={toast}
          onClose={() => setEditing(null)}
          onSupplierAdded={loadSuppliers}
          onSaved={() => { setEditing(null); loadBills(); loadSuppliers() }} />
      )}
      {importing && (
        <PurchaseImport apiFetch={apiFetch} toast={toast} download={download}
          onClose={() => setImporting(false)}
          onDone={() => { setImporting(false); loadBills(); loadSuppliers() }} />
      )}
    </>
  )
}

/* ────────────────────────────── page ────────────────────────────── */

export default function Invoices() {
  const apiFetch = useApi()
  const { user } = useAuth()
  const toast = useToast()
  const [tab, setTab] = useState('sales')
  const download = useDownloader(apiFetch, toast)
  const isAdmin = user?.role === 'owner' || user?.role === 'admin'

  return (
    <div className="page-enter">
      <div className="dash-toolbar" style={{ marginBottom: 6 }}>
        <div>
          <h1>Normless · Invoices</h1>
        </div>
      </div>

      <div className="gst-tabs">
        <button className={tab === 'sales' ? 'active' : ''} onClick={() => setTab('sales')}>Sales</button>
        <button className={tab === 'purchase' ? 'active' : ''} onClick={() => setTab('purchase')}>Purchase</button>
      </div>

      {/* Keyed so switching tabs starts each side from a clean load rather than showing the
          other register's stale totals for a frame. */}
      {tab === 'sales'
        ? <SalesTab key="sales" apiFetch={apiFetch} toast={toast} isAdmin={isAdmin} download={download} />
        : <PurchaseTab key="purchase" apiFetch={apiFetch} toast={toast} isAdmin={isAdmin} download={download} />}
    </div>
  )
}
