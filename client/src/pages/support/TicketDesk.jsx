import { useState, useEffect, useCallback, useRef } from 'react'
import { Link } from 'react-router-dom'
import { useApi, useAuth } from '../../App'
import { useToast } from '../../components/Toast'
import { BUCKET_BADGE, money, dayTime } from '../shipping/common'

const ACTIONS = [
  { key: 'order', label: 'Order' },
  { key: 'cancel', label: 'Cancel & refund' },
  { key: 'refund', label: 'Refund' },
  { key: 'return', label: 'Return' },
  { key: 'reship', label: 'Reship' },
  { key: 'track', label: 'Shipments' },
]
// The action that fits what the customer asked for opens first.
const firstFor = (nature = '', reason = '') => {
  const n = `${nature} ${reason}`.toLowerCase()
  if (/cancel/.test(n)) return 'cancel'
  if (/replacement|return & replacement|damaged|wrong product|initiate return/.test(n)) return 'return'
  if (/reship|failed shipment/.test(n)) return 'reship'
  if (/refund/.test(n)) return /return/.test(n) ? 'return' : 'refund'
  return 'order'
}
const dateOf = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—')
const cap = (v) => String(v || '').toLowerCase().replace(/_/g, ' ').replace(/^./, c => c.toUpperCase())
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

/**
 * The items a parcel carries: each order line with its size (every variant Shopify has, with
 * stock) and quantity; a line can be left out or duplicated (a second piece, another size).
 */
function ItemLines({ lines, setLines, disabled }) {
  const set = (k, patch) => setLines(ls => ls.map((x, i) => (i === k ? { ...x, ...patch } : x)))
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {lines.map((l, k) => (
        <div key={k} style={{ display: 'grid', gridTemplateColumns: '18px minmax(0,1fr) 220px 76px 150px', gap: 10, alignItems: 'center' }}>
          <input type="checkbox" checked={l.include} disabled={disabled} title="Send this item" onChange={e => set(k, { include: e.target.checked })} />
          {l.custom ? (
            <input className="input" value={l.title} placeholder="Item name, e.g. Doom Legacy Tee" disabled={disabled || !l.include} onChange={e => set(k, { title: e.target.value })} />
          ) : <span style={{ fontSize: 13, opacity: l.include ? 1 : 0.5 }}><b>{l.title}</b>{l.copy ? <span className="packed-sub" style={{ ...sub, display: 'inline' }}> · extra</span> : <span className="packed-sub" style={{ ...sub, display: 'inline' }}> · ordered {l.variant || '—'} × {l.ordered_qty}</span>}</span>}
          {(l.variants || []).length ? (
            <select className="input" value={l.variant_id || ''} disabled={disabled || !l.include} onChange={e => set(k, { variant_id: e.target.value })}>
              {(l.variants || []).map(v => <option key={v.id} value={v.id}>{v.title}{v.stock != null ? ` · ${v.stock} in stock` : ''}</option>)}
            </select>
          ) : (
            <input className="input" value={l.variant_title || ''} placeholder="Size / variant" disabled={disabled || !l.include} onChange={e => set(k, { variant_title: e.target.value })} />
          )}
          <input className="input" type="number" min="1" value={l.quantity} disabled={disabled || !l.include} onChange={e => set(k, { quantity: e.target.value })} />
          <span style={{ display: 'flex', gap: 4 }}>
            <button type="button" className="mini-btn" disabled={disabled} title="Add another of this product" onClick={() => setLines(ls => [...ls.slice(0, k + 1), { ...l, copy: true, include: true, quantity: 1 }, ...ls.slice(k + 1)])}>+ Duplicate</button>
            {(l.copy || l.custom) && <button type="button" className="mini-btn" disabled={disabled} onClick={() => setLines(ls => ls.filter((_, i) => i !== k))}>Remove</button>}
          </span>
        </div>
      ))}
      <button type="button" className="mini-btn" style={{ alignSelf: 'flex-start' }} disabled={disabled}
        onClick={() => setLines(ls => [...ls, { custom: true, include: true, title: '', variant_title: '', variants: [], quantity: 1 }])}>+ Add a custom item</button>
    </div>
  )
}
const chosenItems = (lines) => lines.filter(l => l.include && Number(l.quantity) > 0 && String(l.title || '').trim())
  .map(l => ({ title: l.title, quantity: Number(l.quantity), variant_title: (l.variants || []).find(v => v.id === l.variant_id)?.title || l.variant_title || l.variant || '' }))
const itemWords = (items) => items.map(i => `${i.title}${i.variant_title ? ` - ${i.variant_title}` : ''} x${i.quantity}`).join(', ')

/** A parcel with its scans, newest first. */
function Parcel({ p }) {
  const [open, setOpen] = useState(false)
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '10px 12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <b className="ship-mono">{p.awb}</b>
        <span className={`status-badge ${BUCKET_BADGE[p.bucket] || 'pending'}`}>{p.label}</span>
        <span className="packed-sub" style={sub}>{p.direction === 'return' ? 'Return from the customer' : 'To the customer'}{p.delhivery_order ? ` · ${p.delhivery_order}` : ''}{p.made_at ? ` · made ${dateOf(p.made_at)}` : ''}</span>
        {!p.this_order && p.order_number && <span className="status-badge pending" title="Another order from the same customer">Other order {p.order_number}</span>}
        <span style={{ flex: 1 }} />
        <a href={p.tracking_url} target="_blank" rel="noreferrer" style={{ fontSize: 12.5 }}>{p.carrier === 'shiprocket' ? 'Shiprocket' : 'Delhivery'} ↗</a>
        {p.scans?.length > 0 && <button type="button" className="mini-btn" onClick={() => setOpen(o => !o)}>{open ? 'Hide scans' : `${p.scans.length} scans`}</button>}
      </div>
      <p className="packed-sub" style={{ ...sub, marginTop: 4 }}>
        {[p.instructions || p.status, p.status_location, p.status_at && dayTime(p.status_at)].filter(Boolean).join(' · ')}
        {p.expected_delivery && !p.delivered_at && p.direction !== 'return' ? ` · expected ${dayTime(p.expected_delivery)}` : ''}
      </p>
      {p.products_desc && <p className="packed-sub" style={{ ...sub, marginTop: 2 }}>{p.products_desc}{p.payment_mode ? ` · ${p.payment_mode}${Number(p.cod_amount) > 0 ? ` ${money(p.cod_amount)}` : ''}` : ''}</p>}
      {p.rto_reason && ['rto_transit', 'rto_returned', 'ndr'].includes(p.bucket) && <p className="packed-sub" style={{ ...sub, marginTop: 2, color: 'var(--warning)' }}>Why: {p.rto_reason}</p>}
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
  const [byUpi, setByUpi] = useState(false)     // refund by UPI though the order has a Razorpay payment
  const [upiHow, setUpiHow] = useState('paid')  // 'paid': we paid by GPay, record the UTR · 'link': RazorpayX payout link
  const [upi, setUpi] = useState({ id: '', utr: '', phone: '' })
  const [lostWhy, setLostWhy] = useState('')
  const [pickup, setPickup] = useState({})
  const [items, setItems] = useState('')
  const [qty, setQty] = useState(1)
  const [value, setValue] = useState('')
  const [returnPct, setReturnPct] = useState(50)
  const [returnMode, setReturnMode] = useState(() => (/return & refund|refund/i.test(`${ticket?.nature || ''}`) && !/replacement/i.test(`${ticket?.nature || ''}`) ? 'refund' : 'replace'))
  const [repLines, setRepLines] = useState([])
  const [shipLines, setShipLines] = useState([])
  const [repItems, setRepItems] = useState('')
  const [elsewhere, setElsewhere] = useState(false)
  const [repTo, setRepTo] = useState({})
  const [pay, setPay] = useState('')
  const [cod, setCod] = useState('')
  const [track, setTrack] = useState(null)
  const [collect, setCollect] = useState(null)   // the new amount to collect, while it is being edited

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
    if (r.replacement_lines?.lines) {
      setRepLines(ls => ls.length ? ls : r.replacement_lines.lines.map(l => ({ ...l, include: true, variant_id: l.suggested_variant_id || l.current_variant_id || '' })))
      setShipLines(ls => ls.length ? ls : r.replacement_lines.lines.map(l => ({ ...l, include: true, ordered_qty: l.quantity, variant_title: l.variant, variant_id: l.current_variant_id || '' })))
    }
    if (r.reship?.from) { setPay(p => p || r.reship.from.payment_mode || 'Prepaid'); setCod(c => c || String(r.reship.from.cod_amount || '')) }
    else if (r.reship?.anyway) setPay(p => p || 'Prepaid')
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
        {d.stage?.ready_at && <p className="packed-sub" style={{ ...sub, marginTop: 4, color: 'var(--success, #2e9e5b)', fontWeight: 600 }}>
          {d.stage.waiting_for === 'rto' ? 'The RTO parcel is back with us' : 'The return reached us'} ({dayTime(d.stage.ready_at)}): check it, then refund, send the replacement or reship.</p>}
        {!d.stage?.ready_at && d.stage?.waiting_for && <p className="packed-sub" style={{ ...sub, marginTop: 4 }}>
          Waiting for {d.stage.waiting_for === 'rto' ? 'the RTO parcel' : 'the return pickup'} to reach us; this ticket moves to Approve & refund by itself when it does.</p>}
      </div>

      {d.shiprocket && !['Closed', 'Cancelled'].includes(d.ticket.status) && /reship|replacement|failed shipment/i.test(`${d.ticket.nature} ${d.ticket.reason}`) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 13, border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px' }}>
          <span>Sent through Shiprocket{d.shiprocket.courier ? ` · ${d.shiprocket.courier}` : ''} · AWB <b className="ship-mono">{d.shiprocket.awb}</b></span>
          <button type="button" className="btn btn-primary btn-sm" disabled={ro || busy}
            onClick={() => act('shiprocket-shipped', {}, `Close this ticket as shipped and send the customer the Shiprocket tracking for AWB ${d.shiprocket.awb}.`,
              (r) => `Closed. The customer is told: AWB ${r.awb}.`)}>{busy ? 'Working…' : 'Close and tell the customer'}</button>
        </div>
      )}

      {d.collect && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
          <span>To collect on delivery: <b>{d.collect.amount == null ? 'not known' : d.collect.amount > 0 ? money(d.collect.amount) : 'nothing (prepaid)'}</b></span>
          {!d.collect.allowed ? <span className="packed-sub" style={sub}>{d.collect.why}</span>
            : collect === null ? <button type="button" className="mini-btn" disabled={ro} onClick={() => setCollect(String(d.collect.amount ?? ''))}>Change</button>
              : <>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>₹
                    <input className="input" type="number" min="0" step="0.01" style={{ width: 110 }} value={collect} disabled={ro} autoFocus onChange={e => setCollect(e.target.value)} />
                  </label>
                  <button type="button" className="btn btn-primary btn-sm" disabled={ro || collect === '' || Number(collect) < 0}
                    onClick={async () => {
                      await act('collectable', { amount: Number(collect) },
                        `${Number(collect) > 0 ? `The courier will collect ${money(Number(collect))} for ${num}` : `Nothing will be collected for ${num}`}${d.collect.awb ? ` (AWB ${d.collect.awb})` : ', once the AWB is made'}. Shopify's balance is not changed. The customer is sent a message with the new amount.`,
                        (r) => `Amount to collect is now ${money(r.amount)}.${r.told ? ' The customer is told.' : ''}`)
                      setCollect(null)
                    }}>{busy ? 'Saving…' : 'Save'}</button>
                  <button type="button" className="mini-btn" disabled={busy} onClick={() => setCollect(null)}>Cancel</button>
                  <span className="packed-sub" style={sub}>0 makes it prepaid.</span>
                </>}
        </div>
      )}

      <div className="chip-picker">
        {ACTIONS.map(a => (
          <button key={a.key} type="button" className={`chip ${tab === a.key ? 'chip-on' : ''}`} onClick={() => setTab(a.key)}>{a.label}</button>
        ))}
      </div>

      {tab === 'order' && (
        <>
          {d.order ? (
            <>
              <p className="packed-sub" style={sub}>
                Placed {dateOf(d.order.created)} · {cap(d.order.financial_status)} · {cap(d.order.fulfillment_status)}
                {d.order.cancelled ? ' · cancelled' : ''}{d.order.on_hold ? ` · on hold${d.order.hold_reason ? ` (${d.order.hold_reason})` : ''}` : ''}
                {d.order.tags ? ` · tags: ${d.order.tags}` : ''}
                {d.order.shopify_url && <> · <a href={d.order.shopify_url} target="_blank" rel="noreferrer">Open in Shopify ↗</a></>}
              </p>
              <div style={{ border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden' }}>
                {(d.order.items || []).map((i, k) => (
                  <div key={k} style={{ display: 'flex', gap: 10, alignItems: 'baseline', padding: '8px 12px', fontSize: 13, borderTop: k ? '1px solid var(--border)' : 'none' }}>
                    <span style={{ flex: 1, minWidth: 0 }}><b>{i.title}</b>{i.variant ? <span className="packed-sub" style={{ ...sub, display: 'inline' }}> · {i.variant}</span> : null}</span>
                    <span className="packed-sub" style={sub}>× {i.quantity}</span>
                    <span style={{ minWidth: 70, textAlign: 'right' }}>{money(i.price)}</span>
                  </div>
                ))}
              </div>
              <p className="packed-sub" style={sub}>
                Order total {money(d.order.total)}
                {m ? ` · paid online ${money(m.paid_online)}${m.due_on_delivery > 0 ? ` · due on delivery ${money(m.due_on_delivery)}` : ''}${m.partial_cod ? ' (partial COD)' : ''} · refunded ${money((m.refunded_in_shopify || 0) + (m.refunded_on_tickets || 0))} · ${money(m.refundable)} left to refund` : d.money_error ? ` · payment not read (${d.money_error})` : ''}
              </p>
              {d.address && (
                <p className="packed-sub" style={sub}>
                  Deliver to: <b>{d.address.name}</b>, {d.address.phone} · {[d.address.address, d.address.city, d.address.state, d.address.pincode].filter(Boolean).join(', ')}
                </p>
              )}
            </>
          ) : <p className="packed-sub" style={sub}>This order isn't in the CRM.</p>}
          {d.other_orders?.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <span className="packed-sub" style={{ ...sub, fontWeight: 600 }}>Their other orders ({d.phone})</span>
              {d.other_orders.map(o => (
                <span key={o.order_number} className="packed-sub" style={sub}>
                  <b>{o.order_number}</b> · {dateOf(o.created)} · {money(o.total_price)} · {cap(o.financial_status)} · {o.cancelled ? 'cancelled' : cap(o.fulfillment_status)}
                </span>
              ))}
            </div>
          )}
        </>
      )}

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
        d.refund_done ? (
          <p className="packed-sub" style={sub}>{money(d.refund_done.amount)} already refunded on this ticket {dayTime(d.refund_done.at)} by {String(d.refund_done.by || '').split('@')[0]}
            {d.refund_done.method === 'upi' ? <> by UPI{d.refund_done.upi ? <> to <b>{d.refund_done.upi}</b></> : ''} (UTR <b className="ship-mono">{d.refund_done.utr}</b>)</>
              : d.refund_done.method === 'payout_link' ? <> through a RazorpayX payout link ({d.refund_done.id})</> : <> (Razorpay {d.refund_done.id})</>}.</p>
        ) : d.upi_refund?.link ? (
          <p className="packed-sub" style={sub}>Payout link for <b>{money(d.upi_refund.link.amount)}</b> sent {dayTime(d.upi_refund.link.at)} by {String(d.upi_refund.link.by || '').split('@')[0]}: waiting for the customer to claim it.
            {d.upi_refund.link.url && <> <a href={d.upi_refund.link.url} target="_blank" rel="noreferrer">Open link</a></>} The ticket closes by itself once they are paid.</p>
        ) : m?.has_payment && !byUpi ? (
          <>
            <p className="packed-sub" style={sub}>Sends money back to the customer's original payment through Razorpay, closes the ticket and tells the customer. A return refunds 50% of the item price.</p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>₹
                <input className="input" type="number" min="1" step="0.01" style={{ width: 120 }} value={amount} disabled={ro} onChange={e => setAmount(e.target.value)} />
              </label>
              <input className="input" style={{ flex: 1, minWidth: 180 }} placeholder="Why (goes on the ticket)" value={why} disabled={ro} onChange={e => setWhy(e.target.value)} />
              <button type="button" className="btn btn-primary btn-sm" disabled={ro || !(Number(amount) > 0)}
                onClick={() => act('refund', { amount: Number(amount), kind: /return/i.test(ticket.nature || '') ? 'return' : 'refund', note: why },
                  `Send ${money(amount)} back to the customer through Razorpay? This can't be undone.`, (r) => `Refunded ${money(r.refunded)}. The customer is told.`)}>
                {busy ? 'Working…' : 'Refund'}</button>
            </div>
            <button type="button" className="mini-btn" style={{ alignSelf: 'flex-start' }} disabled={ro} onClick={() => setByUpi(true)}>Refund by UPI instead</button>
          </>
        ) : (
          <>
            <p className="packed-sub" style={sub}>
              {m && !m.has_payment ? 'COD order: there is no online payment to refund onto, so the money goes to the customer\'s UPI. ' : ''}
              Pay them from GPay and record the UTR here, or send a Razorpay payout link where they enter their own UPI ID. The customer is told either way.
              {d.upi_refund?.failed ? <> The last payout link failed ({d.upi_refund.failed}).</> : ''}
            </p>
            <div className="chip-picker" style={{ margin: 0 }}>
              <button type="button" className={`chip ${upiHow === 'paid' ? 'chip-on' : ''}`} disabled={ro} onClick={() => setUpiHow('paid')}>I paid by UPI: record it</button>
              <button type="button" className={`chip ${upiHow === 'link' ? 'chip-on' : ''}`} disabled={ro || !d.upi_refund?.payouts}
                title={d.upi_refund?.payouts ? '' : 'Needs RazorpayX activated on the Razorpay account'} onClick={() => setUpiHow('link')}>
                Send a payout link{d.upi_refund?.payouts ? '' : ' (needs RazorpayX)'}</button>
              {m?.has_payment && <button type="button" className="chip" onClick={() => setByUpi(false)}>Back to Razorpay refund</button>}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>₹
                <input className="input" type="number" min="1" step="0.01" style={{ width: 120 }} value={amount} disabled={ro} onChange={e => setAmount(e.target.value)} />
              </label>
              {upiHow === 'paid' ? (
                <>
                  <input className="input" style={{ width: 210 }} placeholder="Customer's UPI ID or GPay number" value={upi.id} disabled={ro} onChange={e => setUpi(u => ({ ...u, id: e.target.value }))} />
                  <input className="input ship-mono" style={{ width: 190 }} placeholder="UTR / UPI reference" value={upi.utr} disabled={ro} onChange={e => setUpi(u => ({ ...u, utr: e.target.value }))} />
                </>
              ) : (
                <input className="input" style={{ width: 190 }} placeholder={`Phone for the SMS${d.phone ? ` (${d.phone})` : ''}`} value={upi.phone} disabled={ro} onChange={e => setUpi(u => ({ ...u, phone: e.target.value }))} />
              )}
              <input className="input" style={{ flex: 1, minWidth: 160 }} placeholder="Why (goes on the ticket)" value={why} disabled={ro} onChange={e => setWhy(e.target.value)} />
            </div>
            <button type="button" className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }}
              disabled={ro || busy || !(Number(amount) > 0) || (upiHow === 'paid' && !upi.utr.trim())}
              onClick={() => act('refund-upi', { amount: Number(amount), mode: upiHow, upi: upi.id, utr: upi.utr, phone: upi.phone, kind: /return/i.test(ticket.nature || '') ? 'return' : 'refund', note: why },
                upiHow === 'paid'
                  ? `Record that you paid ${money(amount)} by UPI${upi.id ? ` to ${upi.id}` : ''} (UTR ${upi.utr.trim()}), close the ticket and tell the customer?`
                  : `Send a Razorpay payout link for ${money(amount)} to the customer? RazorpayX pays it out from your balance once they enter their UPI ID.`,
                (r) => r.link_sent ? `Payout link for ${money(r.link_sent)} sent. The ticket closes when they claim it.` : `Refund of ${money(r.refunded)} recorded. The customer is told.`)}>
              {busy ? 'Working…' : upiHow === 'paid' ? 'Record UPI refund' : 'Send payout link'}</button>
          </>
        )
      )}

      {tab === 'return' && (
        d.return_parcel ? (
          <>
            <p className="packed-sub" style={sub}>
              Return pickup AWB <b className="ship-mono">{d.return_parcel.awb}</b>: <span className={`status-badge ${BUCKET_BADGE[d.return_parcel.bucket] || 'pending'}`}>{d.return_parcel.label}</span>
              {d.return_mode === 'refund' && <> · refund {d.return_refund?.pct || 50}% after QC{d.return_refund ? ` (${money(d.return_refund.amount)})` : ''}</>}
              {d.replacement?.status === 'waiting_qc' && <> · replacement {d.replacement.order ? <>order <b>{d.replacement.order}</b> on hold in Shipping</> : 'held on this ticket'}: <b>{d.replacement.plan?.items}</b></>}
              {d.replacement?.status === 'released' && <> · replacement order <b>{d.replacement.order}</b> released to Pending AWB</>}
              {d.replacement?.status === 'sent' && ' · replacement sent'}
              {d.replacement?.status === 'dropped' && ' · replacement dropped'}
            </p>
            {d.return_mode === 'refund' && !d.refund_done && !d.qc_at && (
              <button type="button" className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }} disabled={ro}
                onClick={() => act('qc-passed', {}, `${d.return_parcel.back ? '' : 'The return has not reached us yet by Delhivery\'s tracking. '}QC passed: refund ${money(d.return_refund?.amount)} (${d.return_refund?.pct || 50}% of the order value) through Razorpay and close the ticket?`,
                  (r) => r.refunded ? `Refunded ${money(r.refunded)}. The customer is told.` : `QC recorded. Refund ${money(r.by_hand)} by hand: no Razorpay payment on this order.`)}>
                {busy ? 'Working…' : `QC passed: refund ${money(d.return_refund?.amount)}`}</button>
            )}
            {d.replacement?.status === 'waiting_qc' && (
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                <button type="button" className="btn btn-primary btn-sm" disabled={ro}
                  onClick={() => act('qc-passed', {}, `${d.return_parcel.back ? '' : 'The return has not reached us yet by Delhivery\'s tracking. '}QC passed: ${d.replacement.order ? `release replacement order ${d.replacement.order} to Pending AWB` : `create the replacement parcel for ${d.replacement.plan?.items}`} and tell the customer?`,
                    (r) => r.released ? `Order ${r.released} released to Pending AWB. The customer is told.` : `Replacement AWB ${r.awb} created. The customer is told.`)}>
                  {busy ? 'Working…' : d.replacement.order ? 'QC passed: release replacement' : 'QC passed: send replacement'}</button>
                <button type="button" className="btn btn-secondary btn-sm" disabled={ro}
                  onClick={() => act('drop-replacement', { note: window.prompt('Why? (QC failed, customer changed their mind…)') || '' },
                    d.replacement.order ? `Cancel replacement order ${d.replacement.order} in Shopify? Its stock goes back.` : null, () => 'Replacement dropped')}>Drop replacement</button>
              </div>
            )}
            {d.return_mode !== 'refund' && d.replacement?.status !== 'waiting_qc' && !d.qc_at && (
              <button type="button" className="btn btn-secondary btn-sm" style={{ alignSelf: 'flex-start' }} disabled={ro}
                onClick={() => act('qc-passed', {}, null, () => 'QC passed recorded. The customer is told.')}>QC passed</button>
            )}
          </>
        ) : (
          <>
            <div className="chip-picker">
              <button type="button" className={`chip ${returnMode === 'replace' ? 'chip-on' : ''}`} onClick={() => setReturnMode('replace')}>Return &amp; replace</button>
              <button type="button" className={`chip ${returnMode === 'refund' && returnPct === 50 ? 'chip-on' : ''}`} onClick={() => { setReturnMode('refund'); setReturnPct(50) }}>Return &amp; refund 50%</button>
              <button type="button" className={`chip ${returnMode === 'refund' && returnPct === 100 ? 'chip-on' : ''}`} onClick={() => { setReturnMode('refund'); setReturnPct(100) }}>Return &amp; refund 100%</button>
            </div>
            <p className="packed-sub" style={sub}>
              {returnMode === 'replace'
                ? 'Books a Delhivery pickup from the customer and creates the replacement as a Shopify order on hold, like the returns centre does. It sits under On hold in Shipping until you press QC passed, then goes to Pending AWB.'
                : `Books a Delhivery pickup. Once the piece is back and passes QC, the customer is refunded ${returnPct === 100 ? 'the full order value' : '50% of the order value'}${d.return_refund ? ` (${money(returnPct === 100 ? d.return_refund.full : d.return_refund.half)})` : ''}: through Razorpay, or by UPI from the Refund tab for a COD order.${returnPct === 100 ? ' Use 100% for a wrong or faulty product.' : ''}`}
            </p>
            <div className="form-section" style={{ margin: 0 }}>Pick up from</div>
            <AddressFields v={pickup} set={setPickup} disabled={ro} />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px 120px', gap: 10 }}>
              <Field label="What comes back" value={items} onChange={setItems} disabled={ro} />
              <Field label="Pieces" type="number" value={qty} onChange={setQty} disabled={ro} />
              <Field label="Value ₹" type="number" value={value} onChange={setValue} disabled={ro} />
            </div>
            {returnMode === 'replace' && (
              <>
                <div className="form-section" style={{ margin: 0 }}>Replacement</div>
                {d.replacement_lines?.wanted?.to && <p className="packed-sub" style={sub}>The customer asked for size <b>{d.replacement_lines.wanted.to}</b>{d.replacement_lines.wanted.from ? ` instead of ${d.replacement_lines.wanted.from}` : ''}; it is picked below. Check it.</p>}
                {repLines.length ? repLines.map((l, k) => (
                  <div key={k} style={{ display: 'grid', gridTemplateColumns: 'auto 1fr 220px 80px', gap: 10, alignItems: 'center' }}>
                    <input type="checkbox" checked={l.include} disabled={ro} onChange={e => setRepLines(ls => ls.map((x, i) => i === k ? { ...x, include: e.target.checked } : x))} />
                    <span style={{ fontSize: 13 }}><b>{l.title}</b> <span className="packed-sub" style={{ ...sub, display: 'inline' }}>ordered {l.variant || '—'}</span></span>
                    <select className="input" value={l.variant_id || ''} disabled={ro || !l.include} onChange={e => setRepLines(ls => ls.map((x, i) => i === k ? { ...x, variant_id: e.target.value } : x))}>
                      <option value="">Pick size</option>
                      {(l.variants || []).map(v => <option key={v.id} value={v.id}>{v.title}{v.stock != null ? ` · ${v.stock} in stock` : ''}</option>)}
                    </select>
                    <input className="input" type="number" min="1" value={l.quantity} disabled={ro || !l.include} onChange={e => setRepLines(ls => ls.map((x, i) => i === k ? { ...x, quantity: e.target.value } : x))} />
                  </div>
                )) : <Field label="Replacement (product and size)" value={repItems} onChange={setRepItems} disabled={ro} />}
                <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <input type="checkbox" checked={elsewhere} disabled={ro} onChange={e => setElsewhere(e.target.checked)} /> Send it to a different address
                </label>
                {elsewhere && <AddressFields v={repTo} set={setRepTo} disabled={ro} />}
              </>
            )}
            {(() => {
              const chosen = repLines.filter(l => l.include && l.variant_id && Number(l.quantity) > 0)
              const words = chosen.map(l => `${l.title} - ${(l.variants || []).find(v => v.id === l.variant_id)?.title || ''} x${l.quantity}`).join(', ')
              const ok = returnMode === 'refund' || (repLines.length ? chosen.length > 0 : repItems.trim())
              return (
                <button type="button" className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }} disabled={ro || !pickup.pincode || !ok}
                  onClick={() => act('return', {
                    mode: returnMode, refund_pct: returnPct, pickup, return_items: items, quantity: qty, value: Number(value) || 0,
                    replacement: returnMode === 'replace' ? {
                      lines: chosen.map(l => ({ variant_id: l.variant_id, quantity: Number(l.quantity), title: l.title, product_id: l.product_id, variant_title: (l.variants || []).find(v => v.id === l.variant_id)?.title || '' })),
                      items: repLines.length ? words : repItems, same_address: !elsewhere, ...(elsewhere ? repTo : {}),
                    } : null,
                  }, returnMode === 'replace'
                    ? `Book a Delhivery pickup from ${pickup.city || pickup.pincode} and create replacement order ${words || repItems} on hold until QC?`
                    : `Book a Delhivery pickup from ${pickup.city || pickup.pincode}? After QC the customer gets ${returnPct}% back (${money(returnPct === 100 ? d.return_refund?.full : d.return_refund?.half)}).`,
                  (r) => r.replacement_order ? `Pickup ${r.awb} booked; replacement order ${r.replacement_order} on hold in Shipping. The customer is told.` : `Pickup booked: AWB ${r.awb}. The customer is told.`)}>
                  {busy ? 'Working…' : returnMode === 'replace' ? 'Book pickup & create replacement order' : 'Book return pickup'}</button>
              )
            })()}
          </>
        )
      )}

      {tab === 'reship' && (
        d.reship.allowed ? (
          <>
            <p className="packed-sub" style={sub}>
              AWB <b className="ship-mono">{d.reship.from.awb}</b> {d.reship.early ? 'is still on its way back to us' : 'is back with us'}
              {d.reship.from.rto_reason ? ` (why: ${d.reship.from.rto_reason})` : ''}. Reship makes a new AWB for the same order, updates Shopify's tracking and sends the customer the new number.
            </p>
            {d.reship.early && <p className="packed-sub" style={{ ...sub, color: 'var(--warning)' }}>Reshipping before the RTO arrives sends a second piece from stock; the returning one goes back on the shelf when it lands.</p>}
            {shipLines.length > 0 && (
              <>
                <div className="form-section" style={{ margin: 0 }}>Items to send</div>
                <ItemLines lines={shipLines} setLines={setShipLines} disabled={ro} />
              </>
            )}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <select className="input" style={{ width: 130 }} value={pay} disabled={ro} onChange={e => setPay(e.target.value)}>
                <option value="Prepaid">Prepaid</option><option value="COD">COD</option>
              </select>
              {pay === 'COD' && <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>Collect ₹
                <input className="input" type="number" min="0" style={{ width: 110 }} value={cod} disabled={ro} onChange={e => setCod(e.target.value)} /></label>}
              <button type="button" className="btn btn-primary btn-sm" disabled={ro || (pay === 'COD' && !(Number(cod) > 0)) || (shipLines.length > 0 && !chosenItems(shipLines).length)}
                onClick={() => act('reship', { payment_mode: pay, cod_amount: Number(cod) || 0, lines: shipLines.length ? chosenItems(shipLines) : undefined }, `${d.reship.early ? 'The parcel is not back yet. ' : ''}Make a new AWB for ${num} with ${shipLines.length ? itemWords(chosenItems(shipLines)) : 'the same items'} (${pay}${pay === 'COD' ? ` ${money(cod)}` : ''})?`, (r) => `Reshipped on AWB ${r.awb}. The customer is told.`)}>
                {busy ? 'Working…' : 'Reship'}</button>
            </div>
          </>
        ) : d.reship.anyway ? (
          <>
            <p className="packed-sub" style={sub}>
              Delhivery shows AWB <b className="ship-mono">{d.reship.anyway.from.awb}</b> as <b>{d.reship.anyway.from.label.toLowerCase()}</b>.
              If the parcel was lost, never reached the customer, or was damaged on the way, reship it: a new AWB replaces the old one in Shopify and the customer gets the new number.
            </p>
            {shipLines.length > 0 && (
              <>
                <div className="form-section" style={{ margin: 0 }}>Items to send</div>
                <ItemLines lines={shipLines} setLines={setShipLines} disabled={ro} />
              </>
            )}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <select className="input" style={{ width: 260 }} value={lostWhy || d.reship.anyway.suggested || ''} disabled={ro} onChange={e => setLostWhy(e.target.value)}>
                <option value="">Why reship?</option>
                {d.reship.anyway.reasons.map(r => <option key={r} value={r}>{r}</option>)}
              </select>
              <select className="input" style={{ width: 130 }} value={pay === 'COD' ? 'COD' : 'Prepaid'} disabled={ro} onChange={e => setPay(e.target.value)}>
                <option value="Prepaid">Prepaid</option><option value="COD">COD</option>
              </select>
              {pay === 'COD' && <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>Collect ₹
                <input className="input" type="number" min="0" style={{ width: 110 }} value={cod} disabled={ro} onChange={e => setCod(e.target.value)} /></label>}
              <button type="button" className="btn btn-primary btn-sm" disabled={ro || !(lostWhy || d.reship.anyway.suggested) || (pay === 'COD' && !(Number(cod) > 0)) || (shipLines.length > 0 && !chosenItems(shipLines).length)}
                onClick={() => act('reship', { payment_mode: pay === 'COD' ? 'COD' : 'Prepaid', cod_amount: Number(cod) || 0, anyway_reason: lostWhy || d.reship.anyway.suggested, lines: shipLines.length ? chosenItems(shipLines) : undefined },
                  `Send ${num} again on a new AWB (${shipLines.length ? itemWords(chosenItems(shipLines)) : 'the same items'}) because the parcel was ${String(lostWhy || d.reship.anyway.suggested).toLowerCase()}? It goes from stock.`,
                  (r) => `Reshipped on AWB ${r.awb}. The customer is told.`)}>
                {busy ? 'Working…' : 'Reship anyway'}</button>
            </div>
          </>
        ) : <p className="packed-sub" style={sub}>Can't reship yet: {d.reship.why}.</p>
      )}

      {tab === 'track' && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <p className="packed-sub" style={{ ...sub, flex: 1 }}>Every parcel we sent or collected for this customer: this order, the ticket's AWBs and anything to the same phone.{track?.live_error ? ` Delhivery didn't answer (${track.live_error}); showing the last sync.` : ''}</p>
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
