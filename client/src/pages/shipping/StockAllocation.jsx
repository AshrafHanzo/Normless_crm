import { useState, useEffect, useCallback } from 'react'
import { useApi } from '../../App'
import { useToast } from '../../components/Toast'
import Icon from '../../components/Icon'
import { day, plural, openLabels, statusText, confirmWallet } from './common'
import PickListExport from '../../components/PickListExport'

const istToday = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10)
const HOW = {
  label: { text: 'Has label', title: 'Already has an AWB waiting for pickup: print and pack' },
  recreate: { text: 'Re-create', title: 'Delhivery auto-cancelled it: a new AWB is made' },
  create: { text: 'New AWB', title: 'No AWB yet: one is made' },
  support: { text: 'Re-send', title: 'A support parcel (<order>S) is made for the ticket' },
}
const STATE = {
  unfulfil: ['cancelled', 'AWB cancelled, Shopify not yet'], undone: ['cancelled', 'Undone'],
  waiting: ['pending', 'Not prepared'], prepared: ['partial', 'AWB ready'], failed: ['cancelled', 'Failed'], closed: ['fulfilled', 'Ticket closed'],
}
// Group numbers in the order they are served; 5 is auto-cancelled.
const TIERS = [1, 2, 5, 3, 4]
const ticketRef = (n) => (n ? `CS-${String(n).padStart(4, '0')}` : '')

/**
 * Shipping → Stock allocation. New stock came in and more people are waiting than there are
 * pieces: enter what came, see who gets it (top-priority tickets, tickets, waiting labels, then
 * orders with no AWB), save it as a batch, make the AWBs, print, hand it to Delhivery. Moving it to
 * Ready for pickup closes the support tickets in it and tells those customers, then the batch is
 * checked for duplicate parcels.
 */
export default function StockAllocation({ canManage, changed, open }) {
  const apiFetch = useApi()
  const toast = useToast()
  const [products, setProducts] = useState([])
  const [lines, setLines] = useState([{ product: '', size: '', qty: '' }])
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState('')
  const [batches, setBatches] = useState(null)
  const [batchId, setBatchId] = useState(null)

  const loadBatches = useCallback(() => {
    apiFetch('/api/stock-allocation/batches').then(r => { if (r && !r.error) setBatches(r.batches) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    apiFetch('/api/stock-allocation/products').then(r => { if (r && !r.error) setProducts(r.products) })
    loadBatches()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const sizesOf = (product) => products.find(p => p.product === product)?.sizes || []
  const setLine = (i, patch) => { setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...patch } : l))); setPreview(null) }
  // One line per size people are waiting for, keeping any quantity already typed.
  const addSizes = (product) => {
    const sizes = sizesOf(product).map(s => s.size)
    setLines(ls => {
      const mine = ls.filter(x => x.product === product)
      const rest = ls.filter(x => x.combo || (x.product !== product && x.product))
      return [...rest, ...sizes.map(size => ({ product, size, qty: mine.find(x => x.size === size)?.qty || '' }))]
    })
    setPreview(null)
  }
  const multiSize = [...new Set(lines.filter(l => !l.combo).map(l => l.product))].filter(p => sizesOf(p).length > 1)
  const stock = lines.filter(l => Number(l.qty) > 0 && (l.combo ? l.combo.filter(p => p.product).length > 1 : l.product))
    .map(l => (l.combo
      ? { combo: l.combo.filter(p => p.product).map(p => ({ product: p.product, size: p.size || 'One size' })), qty: Number(l.qty) }
      : { product: l.product, size: l.size || 'One size', qty: Number(l.qty) }))
  const blankPart = () => ({ product: '', size: '' })
  const setPart = (i, k, patch) => setLine(i, { combo: lines[i].combo.map((p, j) => (j === k ? { ...p, ...patch } : p)) })
  const removeLine = (i) => { setLines(ls => ls.filter((_, j) => j !== i)); setPreview(null) }

  const runPreview = async () => {
    if (!stock.length) return toast.warning('Enter a product and how many pieces came in')
    setBusy('preview')
    const r = await apiFetch('/api/stock-allocation/preview', { method: 'POST', body: JSON.stringify({ stock }) })
    setBusy('')
    if (!r || r.error) return toast.error(r?.error || 'Could not work it out')
    setPreview(r)
  }
  // The team overrules the AI on a cancellation, then the list is worked out again.
  const setWhy = async (ticketId, why) => {
    const r = await apiFetch(`/api/stock-allocation/tickets/${ticketId}/cancel-why`, { method: 'PUT', body: JSON.stringify({ why }) })
    if (!r || r.error) return toast.error(r?.error || 'Could not save')
    toast.success(why === 'delay' ? 'Saved: ship it' : why === 'other' ? 'Saved: refund, no stock' : 'The AI decides again')
    runPreview()
  }
  const setUrgent = async (ticketId, urgent) => {
    const r = await apiFetch(`/api/stock-allocation/tickets/${ticketId}/urgent`, { method: 'PUT', body: JSON.stringify({ urgent }) })
    if (!r || r.error) return toast.error(r?.error || 'Could not save')
    toast.success(urgent === false ? 'Saved: not urgent' : 'The AI decides again')
    runPreview()
  }
  // What the top group is waiting for: offered before any stock is typed, to add as lines.
  const [prio, setPrio] = useState(null)
  const [prioBusy, setPrioBusy] = useState(false)
  const loadPrio = useCallback(async () => {
    setPrioBusy(true)
    const r = await apiFetch('/api/stock-allocation/priority')
    setPrioBusy(false)
    setPrio(r && !r.error ? r : { error: r?.error || 'Could not read the priority orders' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => { loadPrio() }, [loadPrio])
  // Lines for what they need; a size already typed keeps its quantity.
  const addNeeds = (needs) => {
    setLines(ls => {
      const have = ls.filter(l => !l.combo && l.product)
      const fresh = needs.filter(n => !have.some(l => l.product === n.product && (l.size || 'One size') === n.size))
        .map(n => ({ product: n.product, size: n.size === 'One size' ? '' : n.size, qty: String(n.qty) }))
      if (!fresh.length) return ls
      return [...ls.filter(l => l.combo || l.product || l.qty), ...fresh]
    })
    setPreview(null)
    toast.success('Added. Change each number to what actually came in.')
  }
  const saveBatch = async () => {
    setBusy('save')
    const r = await apiFetch('/api/stock-allocation/batches', { method: 'POST', body: JSON.stringify({ stock }) })
    setBusy('')
    if (!r || r.error) return toast.error(r?.error || 'Could not save the batch')
    toast.success(`Batch ${r.id} saved`)
    setPreview(null); setLines([{ product: '', size: '', qty: '' }])
    setBatchId(r.id)
  }

  // After every hook above: returning earlier changes how many hooks run and crashes the page.
  if (batchId) return <Batch id={batchId} canManage={canManage} changed={changed} open={open} onBack={() => { setBatchId(null); loadBatches() }} />

  return (
    <>
      <PrioritySuggestions prio={prio} busy={prioBusy} onReload={loadPrio} onAdd={canManage ? addNeeds : null} />
      <section className="ship-card">
        <div>
          <h3 style={{ margin: 0, fontSize: 16 }}>New stock in hand</h3>
          <p className="packed-sub" style={{ margin: '4px 0 0', maxWidth: 'none' }}>
            Enter what came in. The CRM gives it out in this order, oldest order first in each group:
            top-priority tickets (including ones the AI reads as urgent, and customers who wanted to cancel), other tickets, waiting labels, then orders with no AWB.
            Hoodie + mask orders go before single items. An order gets all its pieces or waits.
          </p>
          <p className="packed-sub" style={{ margin: '6px 0 0', maxWidth: 'none' }}>
            <strong>Counted as a mix?</strong> Type the sizes together on one line, e.g. <em>XL, 2XL, 3XL</em> with 55 pieces. They share the 55,
            and any size can take from it; the result shows how many of each size to pull.
          </p>
        </div>
        <datalist id="sa-products">{products.map(p => <option key={p.product} value={p.product}>{`${p.waiting} waiting`}</option>)}</datalist>
        {lines.map((l, i) => (l.combo ? (
          <div key={i} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 12, marginBottom: 12 }}>
            <strong style={{ display: 'block', marginBottom: 8, fontSize: 14 }}>Combo: only orders with all of these get it</strong>
            {l.combo.map((part, k) => (
              <div className="form-item-row item-cols-3" key={k}>
                <div className="form-row">
                  <div className="input-group">
                    <label htmlFor={`sa-p-${i}-${k}`}>Product {k + 1}</label>
                    <input id={`sa-p-${i}-${k}`} list="sa-products" value={part.product} placeholder={k ? 'e.g. Doom Mask' : 'e.g. Doom Hoodie'} onChange={e => setPart(i, k, { product: e.target.value })} />
                  </div>
                  <div className="input-group">
                    <label htmlFor={`sa-s-${i}-${k}`}>Size</label>
                    <input id={`sa-s-${i}-${k}`} list={`sa-sizes-${i}-${k}`} value={part.size} placeholder="Blank if one size" onChange={e => setPart(i, k, { size: e.target.value })} />
                    <datalist id={`sa-sizes-${i}-${k}`}>{sizesOf(part.product).map(s => <option key={s.size} value={s.size}>{`${s.waiting} waiting`}</option>)}</datalist>
                  </div>
                  {k === 0 ? (
                    <div className="input-group">
                      <label htmlFor={`sa-q-${i}`}>Sets</label>
                      <input id={`sa-q-${i}`} type="number" min="0" value={l.qty} onChange={e => setLine(i, { qty: e.target.value })} />
                    </div>
                  ) : <span />}
                </div>
                {l.combo.length > 2
                  ? <button className="btn-icon" aria-label="Remove product from combo" onClick={() => setLine(i, { combo: l.combo.filter((_, j) => j !== k) })}><Icon name="close" size={16} /></button>
                  : <span style={{ width: 32 }} />}
              </div>
            ))}
            <div style={{ display: 'flex', gap: 8 }}>
              {l.combo.length < 5 && <button className="btn btn-secondary btn-sm" onClick={() => setLine(i, { combo: [...l.combo, blankPart()] })}>Add a product</button>}
              <button className="btn btn-secondary btn-sm" onClick={() => (lines.length > 1 ? removeLine(i) : setLines([{ product: '', size: '', qty: '' }]))}>Remove combo</button>
            </div>
          </div>
        ) : (
          <div className="form-item-row item-cols-3" key={i}>
            <div className="form-row">
              <div className="input-group">
                <label htmlFor={`sa-p-${i}`}>Product</label>
                <input id={`sa-p-${i}`} list="sa-products" value={l.product} placeholder="e.g. Doom Hoodie" onChange={e => setLine(i, { product: e.target.value })} />
              </div>
              <div className="input-group">
                <label htmlFor={`sa-s-${i}`}>Size</label>
                <input id={`sa-s-${i}`} list={`sa-sizes-${i}`} value={l.size} placeholder="M, or a mix: XL, 2XL, 3XL" onChange={e => setLine(i, { size: e.target.value })} />
                <datalist id={`sa-sizes-${i}`}>{sizesOf(l.product).map(s => <option key={s.size} value={s.size}>{`${s.waiting} waiting`}</option>)}</datalist>
              </div>
              <div className="input-group">
                <label htmlFor={`sa-q-${i}`}>Pieces</label>
                <input id={`sa-q-${i}`} type="number" min="0" value={l.qty} onChange={e => setLine(i, { qty: e.target.value })} />
              </div>
            </div>
            {lines.length > 1
              ? <button className="btn-icon" aria-label="Remove line" onClick={() => { setLines(ls => ls.filter((_, j) => j !== i)); setPreview(null) }}><Icon name="close" size={16} /></button>
              : <span style={{ width: 32 }} />}
          </div>
        )))}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-secondary" onClick={() => setLines(ls => [...ls, { product: ls[ls.length - 1]?.product || '', size: '', qty: '' }])}><Icon name="plus" size={15} /> Add a line</button>
          <button className="btn btn-secondary" onClick={() => setLines(ls => [...ls.filter(x => x.combo || x.product || x.qty), { combo: [blankPart(), blankPart()], qty: '' }])}><Icon name="plus" size={15} /> Add a combo</button>
          {multiSize.map(p => (
            <button key={p} className="btn btn-secondary" onClick={() => addSizes(p)}>A line per size: {p}</button>
          ))}
          <button className="btn btn-primary" style={{ marginLeft: 'auto' }} onClick={runPreview} disabled={busy === 'preview'}>{busy === 'preview' ? 'Working it out…' : 'Allocate'}</button>
        </div>
      </section>

      {preview && (
        <>
          <Summary summary={preview.summary} rows={preview.rows} />
          {canManage && (
            <div className="ship-alert info" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <span>Nothing has changed yet. Saving makes this a batch, so these orders aren't promised again in the next one.</span>
              <button className="btn btn-primary ship-alert-action" onClick={saveBatch} disabled={busy === 'save'}>{busy === 'save' ? 'Saving…' : 'Save batch'}</button>
            </div>
          )}
          <Rows rows={preview.rows} tiers={preview.tiers} open={open} onWhy={canManage ? setWhy : null} onUrgent={canManage ? setUrgent : null} />
        </>
      )}

      <h3 style={{ margin: '18px 0 10px', fontSize: 15 }}>Batches</h3>
      <div className="data-table-wrapper">
        {!batches ? <div className="loader"><div className="spinner" /></div> : !batches.length ? <div className="empty-state"><p>No batches yet.</p></div> : (
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table">
              <thead><tr><th>Batch</th><th>Stock</th><th>Given</th><th>Prepared</th><th>Status</th><th>Made by</th></tr></thead>
              <tbody>
                {batches.map(b => (
                  <tr key={b.id} onClick={() => setBatchId(b.id)} style={{ cursor: 'pointer' }}>
                    <td data-label="Batch" className="cell-primary">#{b.id}<div className="packed-sub">{day(b.created_at)}</div></td>
                    <td data-label="Stock">{(b.stock || []).map(s => `${s.product} ${s.size} ${s.qty}`).join(', ')}</td>
                    <td data-label="Given">{b.given}</td>
                    <td data-label="Prepared">{b.prepared}{b.failed ? <span className="packed-sub" style={{ color: 'var(--danger)' }}> · {b.failed} failed</span> : null}</td>
                    <td data-label="Status"><span className={`status-badge ${b.status === 'ready' ? 'fulfilled' : b.status === 'discarded' ? 'cancelled' : 'pending'}`}>{b.status === 'ready' ? 'Ready for pickup' : b.status === 'discarded' ? 'Discarded' : b.prepare_state === 'running' ? 'Preparing…' : 'Open'}</span></td>
                    <td data-label="Made by">{(b.created_by || '—').split('@')[0]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  )
}

/** Stock, given and left per size, and how many in each group got their pieces. */
function Summary({ summary, rows }) {
  const groups = TIERS.map(t => ({ t, all: rows.filter(r => r.tier === t), given: rows.filter(r => r.tier === t && r.allocated) }))
  return (
    <section className="ship-card">
      <div style={{ overflowX: 'auto' }}>
        <table className="data-table">
          <thead><tr><th>Product</th><th>Size</th><th>In hand</th><th>Given</th><th>Left</th><th>Pieces wanted</th></tr></thead>
          <tbody>
            {summary.map(s => (
              <tr key={`${s.product}|${s.size}`}>
                <td data-label="Product" className="cell-primary">{s.product}</td>
                <td data-label="Size">{s.size}
                  {s.split && <div className="packed-sub" style={{ margin: 0 }}>{s.split.filter(z => z.given || z.waiting).map(z => `${z.size}: ${z.given} given${z.waiting ? `, ${z.waiting} wanted` : ''}`).join(' · ')}</div>}</td>
                <td data-label="In hand">{s.stock}</td>
                <td data-label="Given">{s.given}</td>
                <td data-label="Left" style={s.left ? { color: 'var(--success)', fontWeight: 600 } : undefined}>{s.left}</td>
                <td data-label="Pieces wanted" style={s.waiting > s.stock ? { color: 'var(--warning)' } : undefined}>{s.waiting}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="packed-sub" style={{ margin: 0, maxWidth: 'none' }}>
        {groups.filter(g => g.all.length).map(g => `${['', 'Top priority', 'Tickets', 'Waiting labels', 'Pending AWB', 'Auto-cancelled'][g.t]}: ${g.given.length} of ${g.all.length}`).join(' · ')}
      </p>
    </section>
  )
}

/**
 * The customers who go first, shown before stock is typed: what each is waiting for, the totals per
 * product and size, and a button that adds those as stock lines.
 */
function PrioritySuggestions({ prio, busy, onReload, onAdd }) {
  const [all, setAll] = useState(false)
  if (!prio) return <section className="ship-card"><div className="packed-sub" style={{ margin: 0 }}>Looking for priority orders…</div></section>
  if (prio.error) return <section className="ship-card"><div className="ship-err"><span>{prio.error}</span></div><button className="btn btn-secondary btn-sm" onClick={onReload}>Try again</button></section>
  if (!prio.orders.length) return null
  const byProduct = prio.needs.reduce((m, n) => { (m[n.product] = m[n.product] || []).push(n); return m }, {})
  const shown = all ? prio.orders : prio.orders.slice(0, 6)
  return (
    <section className="ship-card" style={{ borderLeft: '4px solid var(--danger)', background: 'color-mix(in srgb, var(--danger) 5%, transparent)' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          <h3 style={{ margin: 0, fontSize: 16 }}>Priority orders waiting <span className="status-badge cancelled" style={{ marginLeft: 6 }}>{prio.orders.length}</span></h3>
          <p className="packed-sub" style={{ margin: '4px 0 0', maxWidth: 'none' }}>
            Top-priority tickets, customers the AI reads as urgent, and those cancelling over the delay: {plural(prio.pieces, 'piece')} to send first.
            Add them as stock lines, then set each number to what actually arrived.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-secondary btn-sm" onClick={onReload} disabled={busy}>{busy ? 'Checking…' : 'Refresh'}</button>
          {onAdd && <button className="btn btn-primary btn-sm" onClick={() => onAdd(prio.needs)}><Icon name="plus" size={14} /> Add all to stock</button>}
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 10 }}>
        {Object.entries(byProduct).map(([product, sizes]) => (
          <div key={product} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12, background: 'var(--surface, transparent)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <strong style={{ fontSize: 14 }}>{product}</strong>
              {onAdd && <button className="mini-btn" onClick={() => onAdd(sizes)}>Add</button>}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
              {sizes.map(n => (
                <span key={n.size} className="ship-chip" title={`${plural(n.orders, 'order')} need ${n.size}`}>{n.size} <b>× {n.qty}</b></span>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {shown.map(o => (
          <div key={o.order_number} style={{ display: 'grid', gridTemplateColumns: 'minmax(150px, 1fr) minmax(0, 2fr) auto', gap: 12, alignItems: 'center', fontSize: 13, borderTop: '1px solid var(--border)', paddingTop: 6 }}>
            <span><b>{o.order_number}</b>{o.ticket_ref ? <span className="packed-sub" style={{ display: 'inline', margin: 0 }}> · {ticketRef(o.ticket_ref)}</span> : null}
              <span className="packed-sub" style={{ display: 'block', margin: 0 }}>{[o.customer, o.city].filter(Boolean).join(' · ')}{o.ordered_at ? ` · ordered ${day(o.ordered_at)}` : ''}</span></span>
            <span>{o.needs.map((n, i) => <span key={i} style={{ display: 'block' }}>{n.product} · {n.size || 'One size'} × {n.qty}</span>)}
              {o.note && <span className="packed-sub" style={{ display: 'block', margin: 0 }}>{o.note}</span>}</span>
            <span className="status-badge pending">{HOW[o.how]?.text || o.how}</span>
          </div>
        ))}
        {prio.orders.length > 6 && <button className="mini-btn" style={{ alignSelf: 'flex-start' }} onClick={() => setAll(a => !a)}>{all ? 'Show fewer' : `Show all ${prio.orders.length}`}</button>}
      </div>
    </section>
  )
}

/** The ranked list, a table per group. `act` adds a last column (the batch's per-row actions). */
function Rows({ rows, tiers, open, act, actLabel, onWhy, onUrgent }) {
  const [showShort, setShowShort] = useState(false)
  return (
    <>
      <label style={{ display: 'flex', gap: 6, alignItems: 'center', margin: '6px 0 12px', fontSize: 13 }}>
        <input type="checkbox" checked={showShort} onChange={e => setShowShort(e.target.checked)} /> Also show who doesn't get stock this time
      </label>
      {TIERS.map(t => {
        const list = rows.filter(r => r.tier === t && (showShort || r.allocated))
        const all = rows.filter(r => r.tier === t)
        if (!all.length) return null
        return (
          <div key={t} style={{ marginBottom: 18 }}>
            <h3 style={{ margin: '8px 0 10px', fontSize: 15 }}>{tiers?.[t] || `Group ${t}`} · {all.filter(r => r.allocated).length} of {all.length}</h3>
            <div className="data-table-wrapper">
              {!list.length ? <div className="empty-state"><p>No one here gets stock this time.</p></div> : (
                <div style={{ overflowX: 'auto' }}>
                  <table className="data-table">
                    <thead><tr><th>#</th><th>Order</th><th>Customer</th><th>Pieces</th><th>Other items</th><th>Action</th>{act && <th>{actLabel || 'Status'}</th>}</tr></thead>
                    <tbody>
                      {list.map(r => (
                        <tr key={`${r.rank}-${r.order_number}`} style={{ opacity: r.allocated ? 1 : 0.55, background: r.how === 'recreate' ? 'rgba(239, 68, 68, 0.14)' : undefined }}>
                          <td data-label="#">{r.rank}</td>
                          <td data-label="Order" className="cell-primary">
                            {r.order_number}
                            {r.ticket_ref && <div className="packed-sub"><a href={`/support?focus=${r.ticket_id}`} onClick={e => e.stopPropagation()}>{ticketRef(r.ticket_ref)}</a></div>}
                            <div className="packed-sub">ordered {day(r.ordered_at)}</div>
                          </td>
                          <td data-label="Customer">{r.customer || '—'}<div className="packed-sub">{[r.city, r.payment].filter(Boolean).join(' · ')}</div></td>
                          <td data-label="Pieces">
                            {(r.needs || []).map((n, i) => (
                              <div key={i}>{n.product} <strong>{n.size}</strong>{n.qty > 1 ? ` ×${n.qty}` : ''}{n.from_size && <span className="status-badge on-hold" style={{ marginLeft: 6 }}>was {n.from_size}</span>}</div>
                            ))}
                            {r.combo && <span className="status-badge partial" style={{ marginTop: 4 }}>Combo</span>}
                            {r.note && <div className="packed-sub" style={{ color: 'var(--warning)' }}>{r.note}</div>}
                            {!r.allocated && r.short_reason && <div className="packed-sub" style={{ color: 'var(--danger)' }}>{r.short_reason}</div>}
                            {onUrgent && r.urgent_check && r.ticket_id && (
                              <div style={{ marginTop: 6 }}>
                                {r.urgent_check.urgent
                                  ? <button className="btn btn-secondary btn-sm" onClick={() => onUrgent(r.ticket_id, false)}>Not urgent</button>
                                  : <button className="btn btn-secondary btn-sm" onClick={() => onUrgent(r.ticket_id, null)}>Let AI decide urgency</button>}
                              </div>
                            )}
                            {onWhy && r.cancel_check && r.ticket_id && (
                              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6 }}>
                                {r.cancel_check.why !== 'delay' && <button className="btn btn-secondary btn-sm" onClick={() => onWhy(r.ticket_id, 'delay')}>Ship instead</button>}
                                {r.cancel_check.why !== 'other' && <button className="btn btn-secondary btn-sm" onClick={() => onWhy(r.ticket_id, 'other')}>Refund instead</button>}
                                {r.cancel_check.team && <button className="btn btn-secondary btn-sm" onClick={() => onWhy(r.ticket_id, null)}>Let AI decide</button>}
                              </div>
                            )}
                          </td>
                          <td data-label="Other items">{(r.others || []).length ? (r.others || []).map((o, i) => <div key={i} className="packed-sub" style={{ margin: 0 }}>{o}</div>) : '—'}</td>
                          <td data-label="Action">
                            {r.how === 'recreate' ? <span className="status-badge cancelled" title={HOW.recreate.title}>Auto-cancelled · re-create</span> : <span title={HOW[r.how]?.title}>{HOW[r.how]?.text || r.how}</span>}
                            {(r.awb || r.awb_before) && (
                              <div className="packed-sub ship-mono" style={{ cursor: open && (r.awb_shipment_id || r.shipment_id) ? 'pointer' : undefined }}
                                onClick={() => open && (r.awb_shipment_id || r.shipment_id) && open(r.awb_shipment_id || r.shipment_id)}>{r.awb || r.awb_before}</div>
                            )}
                          </td>
                          {act && <td data-label={actLabel || 'Status'}>{act(r)}</td>}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )
      })}
    </>
  )
}

/** One saved batch: prepare, print, hand to Delhivery, close the tickets, check duplicates. */
function Batch({ id, canManage, changed, open, onBack }) {
  const apiFetch = useApi()
  const toast = useToast()
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState('')
  const [pickup, setPickup] = useState(null)
  const [edit, setEdit] = useState(null)
  // The groups the next step (prepare, print, pick list, move to pickup) works on; null = all of them.
  const [groups, setGroups] = useState(null)

  const load = useCallback(async () => {
    const r = await apiFetch(`/api/stock-allocation/batches/${id}`)
    if (r && !r.error) setData(r)
    return r
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])
  useEffect(() => { load() }, [load])
  // While Prepare runs in the background, keep the rows current.
  useEffect(() => {
    if (data?.batch?.prepare_state !== 'running') return undefined
    const t = setInterval(async () => {
      const r = await load()
      if (r?.batch?.prepare_state !== 'running') { changed(); if (r?.batch?.prepare_state === 'done') toast.success(/^Undone|undone,/.test(r.batch.prepare_note || '') ? r.batch.prepare_note : `Prepared: ${r.batch.prepare_note}`) }
    }, 4000)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.batch?.prepare_state])

  if (!data) return <div className="loader"><div className="spinner" /></div>
  const { batch, rows } = data
  const given = rows.filter(r => r.allocated)
  const todo = given.filter(r => ['waiting', 'failed'].includes(r.state))
  const withAwb = given.filter(r => r.awb)
  const failed = given.filter(r => r.state === 'failed')
  const isOpen = batch.status === 'open'
  // Which groups to work on: untick the one you already have in hand (waiting labels, say) and it is
  // not prepared, printed or moved again.
  const present = TIERS.filter(t => given.some(r => r.tier === t))
  const sel = groups ? present.filter(t => groups.includes(t)) : present
  const inSel = (r) => sel.includes(r.tier)
  const allSel = sel.length === present.length
  const todoSel = todo.filter(inSel)
  const withAwbSel = withAwb.filter(inSel)
  const tiersOut = allSel ? undefined : sel
  const toggleGroup = (t) => setGroups(sel.includes(t) ? sel.filter(x => x !== t) : [...sel, t])
  const count = (how) => todoSel.filter(r => r.how === how).length

  const prepare = async () => {
    const parts = [
      count('create') && `${plural(count('create'), 'new AWB')} for orders`,
      count('recreate') && `${plural(count('recreate'), 'auto-cancelled shipment')} re-created`,
      count('support') && `${plural(count('support'), 'support re-send')} (<order>S)`,
      count('label') && `${plural(count('label'), 'waiting label')} kept${todo.some(r => r.how === 'label' && r.needs.some(n => n.from_size)) ? ' (sizes changed with Delhivery)' : ''}`,
    ].filter(Boolean)
    // Waiting labels are already paid for; everything else makes an AWB.
    const making = todoSel.filter(r => r.how !== 'label').map(r => r.order_number)
    setBusy('prepare')
    const go = making.length
      ? await confirmWallet(apiFetch, toast, { orders: making }, `${parts.join(', ')}.`)
      : await toast.confirm({ title: `Prepare ${plural(todoSel.length, 'parcel')}?`, message: `${parts.join(', ')}. Each order is checked with Delhivery first so none gets a second AWB.` })
    if (!go) return setBusy('')
    setBusy('prepare')
    const r = await apiFetch(`/api/stock-allocation/batches/${id}/prepare`, { method: 'POST', body: JSON.stringify({ tiers: tiersOut }) })
    setBusy('')
    if (!r || r.error) return toast.error(r?.error || 'Could not start')
    toast.info(`Preparing ${plural(r.started, 'parcel')}…`)
    load()
  }
  const print = () => openLabels(apiFetch, toast, { awbs: withAwbSel.map(r => r.awb) })
  // Labels made for this batch (new AWBs, re-made, support re-sends) or changed with Delhivery: the
  // ones not already in hand. A kept waiting label was printed when its AWB was made.
  const fresh = withAwbSel.filter(r => r.how !== 'label' || (r.needs || []).some(n => n.from_size))
  const printNew = () => openLabels(apiFetch, toast, { awbs: fresh.map(r => r.awb) })
  const csv = async (only) => {
    const q = [only && `only=${only}`, tiersOut && `tiers=${tiersOut.join(',')}`].filter(Boolean).join('&')
    const r = await apiFetch(`/api/stock-allocation/batches/${id}/picklist.csv${q ? `?${q}` : ''}`, { responseType: 'blob' })
    if (!r || r.error) return toast.error(r?.error || 'Download failed')
    const href = URL.createObjectURL(r.blob)
    const a = document.createElement('a')
    a.href = href; a.download = r.filename || `stock-batch-${id}${only ? `-${only}` : ''}.csv`
    document.body.appendChild(a); a.click(); a.remove()
    URL.revokeObjectURL(href)
  }
  const ready = async (book) => {
    const tickets = withAwbSel.filter(r => r.ticket_id && r.state === 'prepared').length
    if (!await toast.confirm({
      title: book ? `Book the pickup for batch ${id}?` : 'Close the tickets without booking a pickup?',
      message: `${book ? `Delhivery is asked to pick up the parcels in this batch that have no pickup yet (${pickup.date} ${pickup.time}). ` : 'Use this when today\'s pickup is already booked. '}Then ${plural(tickets, 'support ticket')} are closed and those customers get their tracking ID, and the batch is checked for duplicate parcels.`,
    })) return
    setBusy('ready')
    const r = await apiFetch(`/api/stock-allocation/batches/${id}/ready`, { method: 'POST', body: JSON.stringify({ ...pickup, book, tiers: tiersOut }) })
    setBusy('')
    if (!r || r.error) return toast.error(r?.error || 'Delhivery refused the pickup')
    toast.success(`${r.booked ? `Pickup booked for ${plural(r.booked, 'parcel')}. ` : ''}${plural(r.closed.closed, 'ticket')} closed, ${r.closed.told} told. ${r.qc.duplicates ? `${plural(r.qc.duplicates, 'duplicate')} found!` : 'No duplicates.'}${r.partial ? ' The groups you left out are untouched; the batch stays open for them.' : ''}`)
    setPickup(null); load(); changed()
  }
  const qc = async () => {
    setBusy('qc')
    const r = await apiFetch(`/api/stock-allocation/batches/${id}/qc`, { method: 'POST' })
    setBusy('')
    if (!r || r.error) return toast.error(r?.error || 'Check failed')
    load()
  }
  const cancelAwb = async (shipmentId, awb) => {
    if (!await toast.confirm({ title: `Cancel AWB ${awb}?`, danger: true, message: 'Delhivery cancels this shipment. Only do this for the extra parcel; take its label off the packet.' })) return
    const r = await apiFetch(`/api/shipping/shipments/${shipmentId}/cancel`, { method: 'POST' })
    if (!r || r.error) return toast.error(r?.error || 'Could not cancel')
    toast.success(`AWB ${awb} cancelled`)
    qc(); changed()
  }
  const undo = async () => {
    setBusy('undo')
    const p = await apiFetch(`/api/stock-allocation/batches/${id}/undo`)
    setBusy('')
    if (!p || p.error) return toast.error(p?.error || 'Could not check the batch')
    if (p.blockers.length) return toast.error(p.blockers.join('. '))
    if (!await toast.confirm({ title: `Undo batch ${id}?`, danger: true, message: `${plural(p.awbs, 'AWB')} made by this batch are cancelled with Delhivery and ${plural(p.orders, 'order')} go back to Pending AWB, unfulfilled in Shopify. Throw away their printed labels. This can't be reversed.` })) return
    const r = await apiFetch(`/api/stock-allocation/batches/${id}/undo`, { method: 'POST' })
    if (!r || r.error) return toast.error(r?.error || 'Could not undo')
    toast.success(`Undoing ${plural(r.started, 'AWB')}. This takes a few minutes.`)
    load(); changed()
  }
  const discard = async () => {
    if (!await toast.confirm({ title: `Discard batch ${id}?`, danger: true, message: 'Its orders become free for the next allocation. Only possible before any AWB was made from it.' })) return
    const r = await apiFetch(`/api/stock-allocation/batches/${id}/discard`, { method: 'POST' })
    if (!r || r.error) return toast.error(r?.error || 'Could not discard')
    onBack()
  }

  const act = (r) => {
    if (!r.allocated) return <span className="packed-sub">—</span>
    const [badge, text] = STATE[r.state] || ['pending', r.state]
    return (
      <>
        <span className={`status-badge ${badge}`}>{text}</span>
        {r.awb && r.ship_bucket && <div className="packed-sub">{statusText({ status_code: r.ship_code, status: r.ship_status })}</div>}
        {r.error && <div className="packed-sub" style={{ color: 'var(--danger)' }}>{r.error}</div>}
        {canManage && isOpen && ['waiting', 'failed'].includes(r.state) && r.ticket_id && (
          <button className="btn btn-secondary btn-sm" style={{ marginTop: 4 }} onClick={() => setEdit(r)}>Edit pieces</button>
        )}
      </>
    )
  }
  const qcData = batch.qc

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12, flexWrap: 'wrap' }}>
        <button className="btn btn-secondary btn-sm" onClick={onBack}>← All batches</button>
        <h3 style={{ margin: 0, fontSize: 16 }}>Batch #{batch.id}</h3>
        <span className="packed-sub" style={{ margin: 0 }}>{day(batch.created_at)} · {(batch.stock || []).map(s => `${s.product} ${s.size} ${s.qty}`).join(', ')}</span>
      </div>

      <Summary summary={batch.summary || []} rows={rows} />

      <section className="ship-card" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <div style={{ flex: '1 1 260px' }}>
          <strong>{batch.status === 'discarded' ? 'Discarded' : batch.status === 'ready' ? 'Handed to Delhivery' : batch.prepare_state === 'running' ? (/^Undoing/.test(batch.prepare_note || '') ? batch.prepare_note : 'Preparing…') : todo.length ? `${plural(todo.length, 'parcel')} to prepare` : 'All parcels have AWBs'}</strong>
          <div className="packed-sub" style={{ margin: 0 }}>
            {plural(withAwb.length, 'AWB')} ready of {given.length} given{failed.length ? ` · ${failed.length} failed` : ''}
            {batch.prepare_note ? ` · last run: ${batch.prepare_note}` : ''}
          </div>
        </div>
        {present.length > 1 && batch.status !== 'discarded' && (
          <div style={{ flex: '1 1 100%', display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 10 }}>
            <strong style={{ fontSize: 13 }}>Work on:</strong>
            {present.map(t => (
              <label key={t} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer', margin: 0 }}>
                <input type="checkbox" checked={sel.includes(t)} onChange={() => toggleGroup(t)} />
                {({ 1: 'Top priority', 2: 'Support tickets', 5: 'Auto-cancelled', 3: 'Waiting labels', 4: 'Pending AWB' })[t]} ({given.filter(r => r.tier === t).length})
              </label>
            ))}
            <span className="packed-sub" style={{ margin: 0, flex: '1 1 260px' }}>
              {allSel ? 'Untick a group you don\'t want touched, e.g. the waiting labels you already have in hand: it is then not prepared, printed or moved to pickup.'
                : `Only ${sel.length ? sel.map(t => ({ 1: 'top priority', 2: 'tickets', 3: 'waiting labels', 4: 'pending AWB' })[t]).join(', ') : 'nothing'} will be prepared, printed, in the pick list and moved. The rest stays as it is.`}
            </span>
          </div>
        )}
        {canManage && isOpen && todoSel.length > 0 && (
          <button className="btn btn-primary" onClick={prepare} disabled={busy === 'prepare' || batch.prepare_state === 'running'}>
            {batch.prepare_state === 'running' ? 'Preparing…' : failed.filter(inSel).length && failed.filter(inSel).length === todoSel.length ? 'Retry failed' : `Prepare AWBs${allSel ? '' : ` (${todoSel.length})`}`}
          </button>
        )}
        {fresh.length > 0 && fresh.length < withAwbSel.length && (
          <button className="btn btn-primary" onClick={printNew} title="Only the labels made for this batch, not the ones already in hand"><Icon name="printer" size={15} /> Print the new labels ({fresh.length})</button>
        )}
        <button className="btn btn-secondary" onClick={print} disabled={!withAwbSel.length}><Icon name="download" size={15} /> Print {allSel ? 'all labels' : 'these labels'} ({withAwbSel.length})</button>
        <PickListExport endpoint={`/api/stock-allocation/batches/${id}/pick-sheet`} label="Pick list" className="btn btn-secondary"
          query={tiersOut ? `tiers=${tiersOut.join(',')}` : ''}
          note={`What is on this batch's parcels${allSel ? '' : ' (the groups chosen)'}, grouped by type, edition, colour and size, with the orders. The PDF is the same sheet as in Ready to ship.`} />
        <button className="btn btn-secondary" onClick={() => csv()} title="Each order in the order to pack it, with its AWB"><Icon name="download" size={15} /> Packing order (CSV)</button>
        {canManage && batch.status !== 'discarded' && withAwbSel.length > 0 && batch.prepare_state !== 'running' && !pickup && batch.status === 'open' && (
          <button className="btn btn-primary" onClick={() => setPickup({ date: istToday(), time: '18:00' })}>Move to Ready for pickup{allSel ? '' : ` (${withAwbSel.length})`}</button>
        )}
        {canManage && batch.status === 'open' && !batch.pickup && batch.prepare_state !== 'running' && rows.some(r => r.how !== 'label' && ['prepared', 'unfulfil'].includes(r.state)) && (
          <button className="btn btn-danger" onClick={undo} disabled={busy === 'undo'}>{busy === 'undo' ? 'Checking…' : 'Undo batch'}</button>
        )}
        {canManage && isOpen && !withAwb.some(r => r.how !== 'label') && <button className="btn btn-secondary" onClick={discard}>Discard</button>}
        {pickup && (
          <div style={{ flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="form-row">
              <div className="input-group"><label htmlFor="sa-date">Pickup date</label><input id="sa-date" type="date" value={pickup.date} onChange={e => setPickup({ ...pickup, date: e.target.value })} /></div>
              <div className="input-group"><label htmlFor="sa-time">Time</label><input id="sa-time" type="time" value={pickup.time} onChange={e => setPickup({ ...pickup, time: e.target.value })} /></div>
            </div>
            <p className="packed-sub" style={{ margin: 0, maxWidth: 'none' }}>
              Do this after every parcel is packed with its label. Support tickets in the batch are closed and the customers get their tracking ID.
              {todoSel.length > 0 && <strong style={{ color: 'var(--warning)' }}> {plural(todoSel.length, 'parcel')} still have no AWB and are left out.</strong>}
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn btn-primary" onClick={() => ready(true)} disabled={busy === 'ready'}>{busy === 'ready' ? 'Working…' : 'Book pickup and close tickets'}</button>
              <button className="btn btn-secondary" onClick={() => ready(false)} disabled={busy === 'ready'}>Pickup already booked: close tickets only</button>
              <button className="btn btn-secondary" onClick={() => setPickup(null)}>Cancel</button>
            </div>
          </div>
        )}
      </section>

      {batch.status === 'ready' && (
        <section className="ship-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <strong>Duplicate check</strong>
            {qcData && <span className="packed-sub" style={{ margin: 0 }}>{plural(qcData.checked, 'parcel')} checked against {plural(qcData.against, 'parcel')} going out</span>}
            <button className="btn btn-secondary btn-sm" style={{ marginLeft: 'auto' }} onClick={qc} disabled={busy === 'qc'}>{busy === 'qc' ? 'Checking…' : 'Check again'}</button>
          </div>
          {!qcData ? <p className="packed-sub">Not run yet.</p> : !qcData.issues.length ? (
            <p style={{ margin: 0, color: 'var(--success)', fontWeight: 600 }}>No duplicates: every customer in this batch has one parcel going out.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="data-table">
                <thead><tr><th>What</th><th>This batch</th><th>Other parcel</th><th /></tr></thead>
                <tbody>
                  {qcData.issues.map((q, i) => (
                    <tr key={i}>
                      <td data-label="What"><span className={`status-badge ${q.level === 'duplicate' ? 'cancelled' : 'on-hold'}`}>{q.level === 'duplicate' ? 'Duplicate' : 'Check'}</span><div className="packed-sub">{q.reason}</div></td>
                      <td data-label="This batch" className="ship-mono" style={{ cursor: 'pointer' }} onClick={() => open(q.shipment_id)}>{q.order_number}<div className="packed-sub">{q.awb}{q.customer ? ` · ${q.customer}` : ''}</div></td>
                      <td data-label="Other parcel" className="ship-mono" style={{ cursor: 'pointer' }} onClick={() => open(q.other_id)}>{q.other_order || '—'}<div className="packed-sub">{q.other_awb} · {q.other_status}</div></td>
                      <td>
                        {canManage && q.level === 'duplicate' && q.other_bucket === 'waiting_pickup' && <button className="btn btn-secondary btn-sm" onClick={() => cancelAwb(q.other_id, q.other_awb)}>Cancel {q.other_awb}</button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {failed.length > 0 && batch.prepare_state !== 'running' && (
        <section className="ship-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div>
              <strong style={{ color: 'var(--danger)' }}>Failed · {failed.length}</strong>
              <div className="packed-sub" style={{ margin: 0 }}>No AWB was made for these. Their pieces stay set aside in this batch.</div>
            </div>
            <button className="btn btn-secondary" style={{ marginLeft: 'auto' }} onClick={() => csv('failed')}>
              <Icon name="download" size={15} /> Download failed ({failed.length})
            </button>
          </div>
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table">
              <thead><tr><th>#</th><th>Order</th><th>Customer</th><th>Pieces</th><th>Why it failed</th><th>What to do</th></tr></thead>
              <tbody>
                {failed.map(r => (
                  <tr key={r.id}>
                    <td data-label="#">{r.rank}</td>
                    <td data-label="Order" className="cell-primary">
                      {r.order_number}
                      {r.ticket_ref && <div className="packed-sub">{ticketRef(r.ticket_ref)}</div>}
                    </td>
                    <td data-label="Customer">{r.customer || '—'}<div className="packed-sub">{[r.city, r.pincode].filter(Boolean).join(' · ')}</div></td>
                    <td data-label="Pieces">{(r.needs || []).map((n, i) => <div key={i}>{n.product} <strong>{n.size}</strong>{n.qty > 1 ? ` ×${n.qty}` : ''}</div>)}</td>
                    <td data-label="Why it failed" style={{ color: 'var(--danger)' }}>{r.fail_reason || r.error}</td>
                    <td data-label="What to do">{r.fail_fix || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <Rows rows={rows} tiers={data.tiers} open={open} act={act} actLabel="Status" />
      {edit && <EditPieces batchId={id} row={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); load() }} />}
    </>
  )
}

/** Correct what a ticket's row sends: the new size, or only the piece to re-send. */
function EditPieces({ batchId, row, onClose, onSaved }) {
  const apiFetch = useApi()
  const toast = useToast()
  const [items, setItems] = useState(() => row.needs.map(n => ({ ...n, from_size: n.from_size || '' })))
  const [busy, setBusy] = useState(false)
  const set = (i, patch) => setItems(list => list.map((x, j) => (j === i ? { ...x, ...patch } : x)))
  const save = async () => {
    setBusy(true)
    const r = await apiFetch(`/api/stock-allocation/batches/${batchId}/rows/${row.id}/needs`, { method: 'PUT', body: JSON.stringify({ items }) })
    setBusy(false)
    if (!r || r.error) return toast.error(r?.error || 'Could not save')
    toast.success('Saved. The ticket now says the same.')
    onSaved()
  }
  return (
    <div className="drawer-overlay" onClick={onClose}>
      <div className="drawer" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Edit pieces">
        <div className="drawer-header">
          <div>
            <h2 style={{ margin: 0, fontSize: 18 }}>Pieces for {row.order_number}</h2>
            <p className="packed-sub" style={{ margin: '4px 0 0', maxWidth: 'none' }}>{ticketRef(row.ticket_ref)} · {row.customer || ''}</p>
          </div>
          <button className="btn-icon" onClick={onClose} aria-label="Close"><Icon name="close" size={18} /></button>
        </div>
        <div className="drawer-body">
          <p className="packed-sub" style={{ maxWidth: 'none' }}>Set the size the customer asked for. Fill "Was" for a size change, so the label and the customer's message say the new size. Remove a piece that isn't being sent. This doesn't change who else gets stock in this batch.</p>
          {items.map((n, i) => (
            <div className="form-item-row item-cols-4" key={i}>
              <div className="form-row">
                <div className="input-group"><label htmlFor={`ep-p-${i}`}>Product</label><input id={`ep-p-${i}`} value={n.product} onChange={e => set(i, { product: e.target.value })} /></div>
                <div className="input-group"><label htmlFor={`ep-s-${i}`}>Size to send</label><input id={`ep-s-${i}`} value={n.size} onChange={e => set(i, { size: e.target.value.toUpperCase() })} /></div>
                <div className="input-group"><label htmlFor={`ep-q-${i}`}>Qty</label><input id={`ep-q-${i}`} type="number" min="1" value={n.qty} onChange={e => set(i, { qty: e.target.value })} /></div>
                <div className="input-group"><label htmlFor={`ep-f-${i}`}>Was</label><input id={`ep-f-${i}`} value={n.from_size} placeholder="old size" onChange={e => set(i, { from_size: e.target.value.toUpperCase() })} /></div>
              </div>
              {items.length > 1 ? <button className="btn-icon" aria-label="Remove piece" onClick={() => setItems(list => list.filter((_, j) => j !== i))}><Icon name="close" size={16} /></button> : <span style={{ width: 32 }} />}
            </div>
          ))}
          {row.others?.length > 0 && <p className="packed-sub" style={{ maxWidth: 'none' }}>Also in the parcel: {row.others.join(', ')}</p>}
        </div>
        <div className="drawer-footer">
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </div>
  )
}
