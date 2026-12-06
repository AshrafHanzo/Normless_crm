import { useState, useEffect, useCallback, useRef } from 'react'
import { useApi, useAuth } from '../../App'
import { useToast } from '../../components/Toast'
import { BUCKET_BADGE, money, dayTime } from '../shipping/common'

const ACTIONS = [
  { key: 'cancel', label: 'Cancel & refund' },
  { key: 'refund', label: 'Refund' },
  { key: 'return', label: 'Return & replace' },
  { key: 'reship', label: 'Reship' },
  { key: 'track', label: 'Track' },
]
// The action that fits what the customer asked for opens first.
const firstFor = (nature = '', reason = '') => {
  const n = `${nature} ${reason}`.toLowerCase()
  if (/cancel/.test(n)) return 'cancel'
  if (/replacement|return & replacement|damaged|wrong product|initiate return/.test(n)) return 'return'
  if (/reship|failed shipment/.test(n)) return 'reship'
  if (/refund/.test(n)) return /return/.test(n) ? 'return' : 'refund'
  return 'track'
}
const sub = { maxWidth: 'none', margin: 0 }

function Field({ label, value, onChange, wide, type = 'text', disabled }) {
  return (
    <div className="input-group" style={wide ? { gridColumn: '1 / -1' } : undefined}>
      <label>{label}</label>
      <input type={type} value={value ?? ''} disabled={disabled} onChange={e => onChange(e.target.value)} />
    </div>
  )
}

function AddressFields({ v, set, disabled }) {
  const f = (k) => (x) => set({ ...v, [k]: x })
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
      <Field label="Name" value={v.name} onChange={f('name')} disabled={disabled} />
      <Field label="Phone" value={v.phone} onChange={f('phone')} disabled={disabled} />
      <Field label="Pincode" value={v.pincode} onChange={f('pincode')} disabled={disabled} />
      <Field label="Address" value={v.address} onChange={f('address')} wide disabled={disabled} />
      <Field label="City" value={v.city} onChange={f('city')} disabled={disabled} />
      <Field label="State" value={v.state} onChange={f('state')} disabled={disabled} />
    </div>
  )
}

/** A parcel with its scans, newest first. */
function Parcel({ p }) {
  const [open, setOpen] = useState(false)
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '10px 12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <b className="ship-mono">{p.awb}</b>
        <span className={`status-badge ${BUCKET_BADGE[p.bucket] || 'pending'}`}>{p.label}</span>
        <span className="packed-sub" style={sub}>{p.direction === 'return' ? 'Return from the customer' : 'To the customer'}{p.delhivery_order ? ` · ${p.delhivery_order}` : ''}</span>
        <span style={{ flex: 1 }} />
        <a href={p.tracking_url} target="_blank" rel="noreferrer" style={{ fontSize: 12.5 }}>Delhivery ↗</a>
        {p.scans?.length > 0 && <button type="button" className="mini-btn" onClick={() => setOpen(o => !o)}>{open ? 'Hide scans' : `${p.scans.length} scans`}</button>}
      </div>
      <p className="packed-sub" style={{ ...sub, marginTop: 4 }}>
        {[p.instructions || p.status, p.status_location, p.status_at && dayTime(p.status_at)].filter(Boolean).join(' · ')}
        {p.expected_delivery && !p.delivered_at && p.direction !== 'return' ? ` · expected ${dayTime(p.expected_delivery)}` : ''}
      </p>
      {open && (
        <ol style={{ margin: '8px 0 0', paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
          {p.scans.map((s, i) => (
            <li key={i} style={{ fontSize: 12.5 }}>
              <b>{s.scan}</b>{s.text ? ` — ${s.text}` : ''} <span className="packed-sub" style={{ ...sub, display: 'inline' }}>{[s.place, s.at && dayTime(s.at)].filter(Boolean).join(' · ')}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

/**
 * Handle the ticket from the ticket: cancel and refund, refund, a return pickup with the
 * replacement held until QC passes, a reship once the parcel is back, and tracking.
 */
export default function TicketDesk({ ticket, onSaved }) {
  // useApi() hands back a new function on every render; reading it through a ref keeps the
  // loaders below stable, so the panel reads the order once per ticket and not in a loop.
  const apiRef = useRef(null)
  apiRef.current = useApi()
  const apiFetch = (...a) => apiRef.current(...a)
  const toast = useToast()
  const { user } = useAuth()
  const canAct = ['owner', 'admin'].includes(user?.role)
  const [d, setD] = useState(null)
  const [tab, setTab] = useState(() => firstFor(ticket?.nature, ticket?.reason))
  const [busy, setBusy] = useState(false)
  const [amount, setAmount] = useState('')
  const [why, setWhy] = useState('')
  const [pickup, setPickup] = useState({})
  const [items, setItems] = useState('')
  const [qty, setQty] = useState(1)
  const [value, setValue] = useState('')
  const [replace, setReplace] = useState(true)
  const [repItems, setRepItems] = useState('')
  const [elsewhere, setElsewhere] = useState(false)
  const [repTo, setRepTo] = useState({})
  const [pay, setPay] = useState('')
  const [cod, setCod] = useState('')
  const [track, setTrack] = useState(null)

  const load = useCallback(async () => {
    const r = await apiFetch(`/api/support/tickets/${ticket.id}/desk`)
    if (!r || r.error) { setD({ error: r?.error || 'Could not read the order' }); return }
    setD(r)
    setAmount(a => a === '' ? String(r.cancel?.allowed ? r.cancel.amount ?? '' : '') : a)
    if (r.address) {
      setPickup(p => (p.pincode ? p : r.address))
      setRepTo(p => (p.pincode ? p : r.address))
      setItems(x => x || r.address.products || '')
      setRepItems(x => x || r.address.products || '')
      setValue(x => x || String(r.address.value || ''))
    }
    if (r.reship?.from) { setPay(p => p || r.reship.from.payment_mode || 'Prepaid'); setCod(c => c || String(r.reship.from.cod_amount || '')) }
  }, [ticket.id])   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load() }, [load])

  const loadTrack = useCallback(async (live) => {
    setTrack(t => ({ ...(t || {}), loading: true }))
    const r = await apiFetch(`/api/support/tickets/${ticket.id}/track${live ? '?live=1' : ''}`)
    setTrack(r && !r.error ? r : { error: r?.error || 'Could not track' })
  }, [ticket.id])   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (tab === 'track' && !track) loadTrack(true) }, [tab, track, loadTrack])

  const act = async (path, body, confirmText, done) => {
    if (confirmText && !(await toast.confirm({ title: 'Are you sure?', message: confirmText, confirmLabel: 'Yes, go ahead' }))) return
    setBusy(true)
    const r = await apiFetch(`/api/support/tickets/${ticket.id}/desk/${path}`, { method: 'POST', body: JSON.stringify(body || {}) })
    setBusy(false)
    if (!r || r.error) return toast.error(r?.error || 'That did not work')
    toast.success(done(r))
    for (const w of r.warnings || []) toast.warning(w)
    if (r.label_url) window.open(r.label_url, '_blank', 'noreferrer')
    onSaved?.(r.ticket)
    setTrack(null)
    load()
  }

  if (!d) return <section className="ship-card" style={{ margin: 0 }}><p className="packed-sub" style={sub}>Reading the order…</p></section>
  if (d.error) return <section className="ship-card" style={{ margin: 0 }}><p className="packed-sub" style={sub}>{d.error}</p></section>

  const m = d.money
  const num = d.order?.number || ticket.order_number
  const ro = !canAct || busy

  return (
    <section className="ship-card" style={{ margin: 0 }}>
      <div>
        <h3 style={{ fontSize: 14, margin: 0 }}>Handle this ticket</h3>
        <p className="packed-sub" style={{ ...sub, marginTop: 2 }}>
          {num ? `${num}` : 'No order on this ticket'}
          {m ? ` · paid online ${money(m.paid_online)} · ${money(m.refundable)} left to refund${m.partial_cod ? ' · partial COD' : ''}${m.has_payment ? '' : ' · no Razorpay payment'}` : d.money_error ? ` · payment not read (${d.money_error})` : ''}
          {d.order?.cancelled ? ' · cancelled' : d.order?.on_hold ? ' · on hold' : ''}
        </p>
        {!canAct && <p className="packed-sub" style={sub}>Owners and admins can act from here; you can track.</p>}
      </div>

      <div className="chip-picker">
        {ACTIONS.map(a => (
          <button key={a.key} type="button" className={`chip ${tab === a.key ? 'chip-on' : ''}`} onClick={() => setTab(a.key)}>{a.label}</button>
        ))}
      </div>

      {tab === 'cancel' && (
        d.cancel.allowed ? (
          <>
            <p className="packed-sub" style={sub}>Our policy: {d.cancel.basis}. The order is cancelled in Shopify (or held in the CRM until Shopify allows it), an AWB not yet picked up is cancelled, the ticket closes and the customer is told.</p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>Refund ₹
                <input className="input" type="number" min="0" step="0.01" style={{ width: 120 }} value={amount} disabled={ro} onChange={e => setAmount(e.target.value)} />
              </label>
              <button type="button" className="btn btn-danger btn-sm" disabled={ro || amount === ''}
                onClick={() => act('refund', { amount: Number(amount), cancel_order: true, note: d.cancel.basis },
                  `Cancel ${num}${Number(amount) > 0 ? ` and send ${money(amount)} back through Razorpay` : ' without a refund'}? This can't be undone.`,
                  (r) => `Cancelled${r.refunded ? ` and refunded ${money(r.refunded)}` : ''}. The customer is told.`)}>
                {busy ? 'Working…' : Number(amount) > 0 ? `Cancel & refund ${money(amount)}` : 'Cancel without refund'}</button>
            </div>
          </>
        ) : <p className="packed-sub" style={sub}>Can't cancel: {d.cancel.why}.</p>
      )}

      {tab === 'refund' && (
        d.refund_done ? <p className="packed-sub" style={sub}>{money(d.refund_done.amount)} already refunded on this ticket {dayTime(d.refund_done.at)} by {String(d.refund_done.by || '').split('@')[0]} (Razorpay {d.refund_done.id}).</p> : (
          <>
            <p className="packed-sub" style={sub}>Sends money back to the customer's original payment through Razorpay, closes the ticket and tells the customer. A return refunds 50% of the item price.</p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>₹
                <input className="input" type="number" min="1" step="0.01" style={{ width: 120 }} value={amount} disabled={ro} onChange={e => setAmount(e.target.value)} />
              </label>
              <input className="input" style={{ flex: 1, minWidth: 180 }} placeholder="Why (goes on the ticket)" value={why} disabled={ro} onChange={e => setWhy(e.target.value)} />
              <button type="button" className="btn btn-primary btn-sm" disabled={ro || !(Number(amount) > 0) || !m?.has_payment}
                onClick={() => act('refund', { amount: Number(amount), kind: /return/i.test(ticket.nature || '') ? 'return' : 'refund', note: why },
                  `Send ${money(amount)} back to the customer through Razorpay? This can't be undone.`, (r) => `Refunded ${money(r.refunded)}. The customer is told.`)}>
                {busy ? 'Working…' : 'Refund'}</button>
            </div>
            {m && !m.has_payment && <p className="packed-sub" style={sub}>No Razorpay payment on this order: refund it by hand.</p>}
          </>
        )
      )}

      {tab === 'return' && (
        d.return_parcel ? (
          <>
            <p className="packed-sub" style={sub}>
              Return pickup AWB <b className="ship-mono">{d.return_parcel.awb}</b>: <span className={`status-badge ${BUCKET_BADGE[d.return_parcel.bucket] || 'pending'}`}>{d.return_parcel.label}</span>
              {d.replacement?.status === 'waiting_qc' && <> · replacement held: <b>{d.replacement.plan?.items}</b></>}
              {d.replacement?.status === 'sent' && ' · replacement sent'}
              {d.replacement?.status === 'dropped' && ' · replacement dropped'}
            </p>
            {d.replacement?.status === 'waiting_qc' ? (
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                <button type="button" className="btn btn-primary btn-sm" disabled={ro}
                  onClick={() => act('qc-passed', {}, `${d.return_parcel.back ? '' : 'The return has not reached us yet by Delhivery\'s tracking. '}QC passed: create the replacement AWB for ${d.replacement.plan?.items} and tell the customer?`,
                    (r) => `Replacement AWB ${r.awb} created. The customer is told.`)}>{busy ? 'Working…' : 'QC passed: send replacement'}</button>
                <button type="button" className="btn btn-secondary btn-sm" disabled={ro}
                  onClick={() => act('drop-replacement', { note: window.prompt('Why? (QC failed, customer changed their mind…)') || '' }, null, () => 'Replacement dropped')}>Drop replacement</button>
              </div>
            ) : !d.qc_at && (
              <button type="button" className="btn btn-secondary btn-sm" style={{ alignSelf: 'flex-start' }} disabled={ro}
                onClick={() => act('qc-passed', {}, null, () => 'QC passed recorded. The customer is told.')}>QC passed</button>
            )}
          </>
        ) : (
          <>
            <p className="packed-sub" style={sub}>Books a Delhivery pickup from the customer. A replacement is saved here and sent automatically when you press QC passed, because an AWB made now would be cancelled by Delhivery before the return arrives.</p>
            <div className="form-section" style={{ margin: 0 }}>Pick up from</div>
            <AddressFields v={pickup} set={setPickup} disabled={ro} />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px 120px', gap: 10 }}>
              <Field label="What comes back" value={items} onChange={setItems} disabled={ro} />
              <Field label="Pieces" type="number" value={qty} onChange={setQty} disabled={ro} />
              <Field label="Value ₹" type="number" value={value} onChange={setValue} disabled={ro} />
            </div>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={replace} disabled={ro} onChange={e => setReplace(e.target.checked)} /> Send a replacement after QC
            </label>
            {replace && (
              <>
                <Field label="Replacement (product and size)" value={repItems} onChange={setRepItems} disabled={ro} />
                <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input type="checkbox" checked={elsewhere} disabled={ro} onChange={e => setElsewhere(e.target.checked)} /> Send it to a different address
                </label>
                {elsewhere && <AddressFields v={repTo} set={setRepTo} disabled={ro} />}
              </>
            )}
            <button type="button" className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }} disabled={ro || !pickup.pincode || (replace && !repItems.trim())}
              onClick={() => act('return', {
                pickup, return_items: items, quantity: qty, value: Number(value) || 0,
                replacement: replace ? { items: repItems, quantity: qty, value: Number(value) || 0, same_address: !elsewhere, ...(elsewhere ? repTo : {}) } : null,
              }, `Book a Delhivery pickup from ${pickup.city || pickup.pincode}${replace ? ` and hold ${repItems} until QC` : ''}?`, (r) => `Pickup booked: AWB ${r.awb}${r.held ? '. Replacement held for QC' : ''}. The customer is told.`)}>
              {busy ? 'Working…' : replace ? 'Book pickup & hold replacement' : 'Book return pickup'}</button>
          </>
        )
      )}

      {tab === 'reship' && (
        d.reship.allowed ? (
          <>
            <p className="packed-sub" style={sub}>AWB <b className="ship-mono">{d.reship.from.awb}</b> is back with us. Reship makes a new AWB for the same order, updates Shopify's tracking and sends the customer the new number.</p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <select className="input" style={{ width: 130 }} value={pay} disabled={ro} onChange={e => setPay(e.target.value)}>
                <option value="Prepaid">Prepaid</option><option value="COD">COD</option>
              </select>
              {pay === 'COD' && <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>Collect ₹
                <input className="input" type="number" min="0" style={{ width: 110 }} value={cod} disabled={ro} onChange={e => setCod(e.target.value)} /></label>}
              <button type="button" className="btn btn-primary btn-sm" disabled={ro || (pay === 'COD' && !(Number(cod) > 0))}
                onClick={() => act('reship', { payment_mode: pay, cod_amount: Number(cod) || 0 }, `Make a new AWB for ${num} (${pay}${pay === 'COD' ? ` ${money(cod)}` : ''})?`, (r) => `Reshipped on AWB ${r.awb}. The customer is told.`)}>
                {busy ? 'Working…' : 'Reship'}</button>
            </div>
          </>
        ) : <p className="packed-sub" style={sub}>Can't reship yet: {d.reship.why}.</p>
      )}

      {tab === 'track' && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <p className="packed-sub" style={{ ...sub, flex: 1 }}>Every parcel for {num || 'this ticket'}, by order number and by the ticket's AWBs.{track?.live_error ? ` Delhivery didn't answer (${track.live_error}); showing the last sync.` : ''}</p>
            <button type="button" className="mini-btn" disabled={track?.loading} onClick={() => loadTrack(true)}>{track?.loading ? 'Asking Delhivery…' : 'Refresh'}</button>
          </div>
          {track?.error && <p className="packed-sub" style={sub}>{track.error}</p>}
          {track?.parcels?.length === 0 && <p className="packed-sub" style={sub}>No parcels found for this order yet.</p>}
          {(track?.parcels || []).map(p => <Parcel key={p.awb} p={p} />)}
        </>
      )}
    </section>
  )
}
