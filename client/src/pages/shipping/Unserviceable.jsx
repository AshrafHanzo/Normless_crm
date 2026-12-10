import { useState, useEffect, useRef } from 'react'
import { useApi } from '../../App'
import { useToast } from '../../components/Toast'
import { dayTime, money, plural, confirmWallet } from './common'

/**
 * Orders Delhivery won't deliver to: it answered "<pincode> is non serviceable pincode" when
 * the AWB was made or re-made. They sit here until they go out another way (noted by the team),
 * get a new AWB, or are cancelled in Shopify.
 */
export default function Unserviceable({ canManage, changed, open, rev, counts }) {
  const apiFetch = useApi()
  const toast = useToast()
  const [view, setView] = useState('open')
  const [rows, setRows] = useState(null)
  const [loadError, setLoadError] = useState('')     // the list couldn't be read: not the same as an empty one
  const [retry, setRetry] = useState(0)
  const [busy, setBusy] = useState(null)
  const [checks, setChecks] = useState({})     // order → Delhivery's answer now
  const [noting, setNoting] = useState(null)   // order whose "sent another way" box is open
  const [note, setNote] = useState('')
  const [kind, setKind] = useState('all')      // all · pincode (Delhivery doesn't serve it) · other (Delhivery refused it)
  const [sr, setSr] = useState('all')          // all · new (not in a Shiprocket sheet yet) · sheet (already downloaded)
  const [sel, setSel] = useState(() => new Set())
  const [srState, setSrState] = useState('any')   // any · none (not in Shiprocket) · new (fetched, not shipped) · self (fulfilled outside)
  const fileRef = useRef(null)
  const [cancelling, setCancelling] = useState(null)   // { order, p } — the cancel-and-refund confirmation open on a card
  const [quoted, setQuoted] = useState(null)   // Shiprocket rates waiting for "ship": { orders, wallet, choice }
  const [result, setResult] = useState(null)   // what the last Shiprocket ship made

  useEffect(() => {
    setRows(null)
    apiFetch(`/api/shipping/unserviceable${view === 'done' ? '?done=1' : ''}`).then(r => {
      setLoadError(r && !r.error ? '' : r?.error || 'Could not reach the server')
      setRows(r && !r.error ? r.orders : [])
    })
    // The tab's count changes when a background job adds orders: read the list again then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rev, view, retry, counts?.unserviceable])

  const check = async (u) => {
    setBusy(u.order_number)
    const r = await apiFetch(`/api/shipping/unserviceable/${encodeURIComponent(u.order_number)}/check`)
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not ask Delhivery')
    setChecks(c => ({ ...c, [u.order_number]: r }))
  }
  const recreate = async (u) => {
    if (!await confirmWallet(apiFetch, toast, { shipments: [u.shipment_id] })) return
    setBusy(u.order_number)
    const r = await apiFetch('/api/shipping/recreate', { method: 'POST', body: JSON.stringify({ ids: [u.shipment_id] }) })
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Delhivery refused')
    if (r.failed?.length) return toast.error(r.failed[0].error)
    toast.success(`New AWB ${r.created?.[0]?.awb || ''} for ${u.order_number}`); changed()
  }
  const resolve = async (u) => {
    setBusy(u.order_number)
    const r = await apiFetch(`/api/shipping/unserviceable/${encodeURIComponent(u.order_number)}/resolve`, { method: 'POST', body: JSON.stringify({ note }) })
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not save')
    toast.success(`${u.order_number} taken off the list`); setNoting(null); setNote(''); changed()
  }

  const shown = (rows || []).filter(u => (kind === 'all' || (u.kind || 'pincode') === kind) && (sr === 'all' || (sr === 'sheet') === !!u.shiprocket_at)
    && (srState === 'any' || (srState === 'none' ? !u.sr_state || u.sr_state === 'none' : u.sr_state === srState)))
  const picked = shown.filter(u => sel.has(u.order_number))
  const toggle = (num) => setSel(p => { const n = new Set(p); n.has(num) ? n.delete(num) : n.add(num); return n })
  const allShown = shown.length > 0 && picked.length === shown.length

  // Shiprocket's bulk-upload sheet for the ticked orders (or every order shown when none is ticked).
  const toShiprocket = async () => {
    const list = (picked.length ? picked : shown).map(u => u.order_number)
    if (!list.length) return
    setBusy('shiprocket')
    const r = await apiFetch('/api/shipping/unserviceable/shiprocket', { method: 'POST', body: JSON.stringify({ orders: list }) })
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not make the sheet')
    if (r.count) {
      const bytes = Uint8Array.from(atob(r.file), c => c.charCodeAt(0))
      const href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }))
      const a = document.createElement('a'); a.href = href; a.download = r.name
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(href)
    }
    if (r.skipped?.length) toast.info(`${r.skipped.length} left out: ${r.skipped.slice(0, 3).map(x => `${x.order_number} (${x.why})`).join(', ')}${r.skipped.length > 3 ? '…' : ''}`)
    if (r.count) toast.success(`${plural(r.count, 'order')} in the Shiprocket sheet. Upload it on Shiprocket → Orders → Bulk Orders.`)
    setSel(new Set()); changed()
  }
  // Shiprocket by API: rates first (nothing is made), then the AWBs on a second press.
  const getRates = async () => {
    const list = (picked.length ? picked : shown).map(u => u.order_number)
    if (!list.length) return
    if (list.length > 50) return toast.error('Tick at most 50 orders at a time')
    setBusy('rates'); setResult(null)
    const r = await apiFetch('/api/shipping/unserviceable/shiprocket-quote', { method: 'POST', body: JSON.stringify({ orders: list }) })
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not get the rates')
    setQuoted({ ...r, choice: Object.fromEntries(r.orders.filter(o => o.couriers).map(o => [o.order, o.couriers[0].id])) })
  }
  const toShip = (quoted?.orders || []).filter(o => o.couriers && quoted.choice[o.order])
  const shipCost = toShip.reduce((t, o) => t + (o.couriers.find(c => c.id === quoted.choice[o.order])?.rate || 0), 0)
  const doShip = async () => {
    setBusy('ship')
    const r = await apiFetch('/api/shipping/unserviceable/shiprocket-ship', { method: 'POST', body: JSON.stringify({ picks: toShip.map(o => ({ order: o.order, courier_id: quoted.choice[o.order], rate: o.couriers.find(c => c.id === quoted.choice[o.order])?.rate || 0 })) }) })
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not ship. Press “Sync from Shiprocket” before trying again.')
    setQuoted(null); setResult(r); setSel(new Set()); changed()
  }
  const printLabels = async (orders) => {
    setBusy('label')
    const r = await apiFetch('/api/shipping/unserviceable/shiprocket-label', { method: 'POST', body: JSON.stringify({ orders }) })
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not make the label')
    window.open(r.url, '_blank', 'noopener')
  }
  const syncShiprocket = async () => {
    setBusy('sync')
    const r = await apiFetch('/api/shipping/unserviceable/shiprocket-sync', { method: 'POST' })
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not sync')
    toast.success(`${r.in_shiprocket} orders shipped through Shiprocket are out of Pending AWB · ${r.shipped} of them were on this list · ${r.new} fetched, not shipped`)
    changed()
  }
  // Cancel and refund: look first (what is paid, what stops it), then do it on a second press.
  const startCancel = async (u) => {
    setBusy(u.order_number)
    const p = await apiFetch(`/api/shipping/unserviceable/${encodeURIComponent(u.order_number)}/cancel-preview`)
    setBusy(null)
    if (!p || p.error) return toast.error(p?.error || 'Could not check the order')
    setCancelling({ order: u.order_number, p })
  }
  const doCancel = async (u) => {
    setBusy(u.order_number)
    const r = await apiFetch(`/api/shipping/unserviceable/${encodeURIComponent(u.order_number)}/cancel-refund`, { method: 'POST' })
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not cancel it')
    setCancelling(null)
    if (r.notice === 'failed' || r.shopify !== 'cancelled') toast.error(r.summary)
    else toast.success(r.summary)
    changed()
  }
  const resend = async (u) => {
    setBusy(u.order_number)
    const r = await apiFetch(`/api/shipping/unserviceable/${encodeURIComponent(u.order_number)}/resend-notice`, { method: 'POST' })
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not send it')
    if (r.status === 'failed') return toast.error(r.error || 'WhatsApp refused it')
    toast.success(`${u.order_number}: the customer has been told`); changed()
  }
  // Shiprocket's "All orders" export: where each order stands there. Shipped ones leave the list.
  const importExport = async (file) => {
    if (!file) return
    setBusy('import')
    const fd = new FormData(); fd.append('file', file)
    const r = await apiFetch('/api/shipping/unserviceable/shiprocket-import', { method: 'POST', body: fd })
    setBusy(null)
    if (fileRef.current) fileRef.current.value = ''
    if (!r || r.error) return toast.error(r?.error || 'Could not read the file')
    toast.success(`${r.in_shiprocket} orders shipped through Shiprocket are out of Pending AWB · ${r.shipped} of them were on this list (taken off) · ${r.new} fetched, not shipped · ${r.self} marked fulfilled in Shopify · ${r.none} not in Shiprocket`)
    changed()
  }
  // After the upload, the ticked orders leave this list as "sent with Shiprocket".
  const markSent = async () => {
    if (!picked.length) return
    setBusy('shiprocket')
    let n = 0
    for (const u of picked) {
      const r = await apiFetch(`/api/shipping/unserviceable/${encodeURIComponent(u.order_number)}/resolve`, { method: 'POST', body: JSON.stringify({ note: 'Sent with Shiprocket' }) })
      if (r && !r.error) n++
    }
    setBusy(null); setSel(new Set())
    toast.success(`${plural(n, 'order')} marked as sent with Shiprocket`); changed()
  }

  return (
    <>
      <p style={{ color: 'var(--text-secondary)', marginTop: 0, maxWidth: 820, fontSize: 14 }}>
        Delhivery doesn't deliver to these pincodes, so no AWB could be made. Tick them and press Ship with Shiprocket (you see the rates before anything is made), or use another courier
        and note it here. Or check again — Delhivery adds pincodes now and then, and once it serves one you can re-create the shipment.
      </p>
      {canManage && (
        <button className="btn btn-secondary btn-sm" style={{ marginBottom: 12 }} onClick={async () => {
          const r = await apiFetch('/api/shipping/unserviceable/check-pending', { method: 'POST' })
          if (!r || r.error) return toast.error(r?.error || 'Could not start the check')
          toast.success('Checking every Pending AWB pincode with Delhivery. Follow it on the Jobs page; refresh this list when it finishes.')
        }}>Check all Pending AWB pincodes</button>
      )}
      {canManage && (
        <>
          <input ref={fileRef} type="file" accept=".csv,text/csv" hidden onChange={e => importExport(e.target.files?.[0])} />
          <button className="btn btn-secondary btn-sm" style={{ marginBottom: 12, marginLeft: 8 }} disabled={busy === 'sync'} onClick={syncShiprocket}>
            {busy === 'sync' ? 'Syncing…' : 'Sync from Shiprocket'}
          </button>
          <button className="btn btn-secondary btn-sm" style={{ marginBottom: 12, marginLeft: 8 }} disabled={busy === 'import'} onClick={() => fileRef.current?.click()}>
            {busy === 'import' ? 'Reading…' : 'Import Shiprocket export'}
          </button>
        </>
      )}
      <div className="scan-tabs" style={{ marginBottom: 14 }}>
        <button className={view === 'open' ? 'active' : ''} onClick={() => setView('open')}>Need sending</button>
        <button className={view === 'done' ? 'active' : ''} onClick={() => setView('done')}>Sorted</button>
      </div>

      {rows && view === 'open' && rows.length > 0 && (
        <div className="ship-filterbar" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 14 }}>
          <select aria-label="Why Delhivery refused" value={kind} onChange={e => setKind(e.target.value)}>
            <option value="all">All refusals</option>
            <option value="pincode">Pincode not served</option>
            <option value="other">Other Delhivery refusals</option>
          </select>
          <select aria-label="Shiprocket sheet" value={sr} onChange={e => setSr(e.target.value)}>
            <option value="all">Shiprocket: any</option>
            <option value="new">Not in a sheet yet</option>
            <option value="sheet">Already in a sheet</option>
          </select>
          <select aria-label="Where it is in Shiprocket" value={srState} onChange={e => setSrState(e.target.value)}>
            <option value="any">In Shiprocket: any</option>
            <option value="none">Not in Shiprocket</option>
            <option value="new">Fetched, not shipped</option>
            <option value="self">Marked fulfilled in Shopify</option>
          </select>
          {canManage && (
            <>
              <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 14 }}>
                <input type="checkbox" checked={allShown} onChange={() => setSel(allShown ? new Set() : new Set(shown.map(u => u.order_number)))} />
                {picked.length ? `${picked.length} ticked` : `Select all ${shown.length}`}
              </label>
              <button className="btn btn-primary btn-sm" disabled={busy === 'rates' || busy === 'ship' || !shown.length} onClick={getRates}>
                {busy === 'rates' ? 'Getting rates…' : `Ship with Shiprocket (${picked.length || shown.length})`}
              </button>
              <button className="btn btn-secondary btn-sm" disabled={busy === 'shiprocket' || !shown.length} onClick={toShiprocket}>
                {busy === 'shiprocket' ? 'Working…' : `Download for Shiprocket (${picked.length || shown.length})`}
              </button>
              <button className="btn btn-secondary btn-sm" disabled={busy === 'shiprocket' || !picked.length} onClick={markSent}>Mark ticked as sent with Shiprocket</button>
            </>
          )}
        </div>
      )}

      {quoted && (
        <div className="data-table-wrapper" style={{ marginBottom: 14, padding: 14 }}>
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table">
              <thead><tr><th>Order</th><th>Pincode</th><th>Collect</th><th>Courier</th></tr></thead>
              <tbody>
                {quoted.orders.map(o => (
                  <tr key={o.order}>
                    <td>{o.order}</td><td>{o.pin || '—'}</td><td>{o.couriers ? (o.cod ? `COD ${money(o.amount)}` : 'Prepaid') : '—'}</td>
                    <td>{o.couriers ? (
                      <select aria-label={`Courier for ${o.order}`} value={quoted.choice[o.order] || ''} onChange={e => setQuoted(q => ({ ...q, choice: { ...q.choice, [o.order]: Number(e.target.value) } }))}>
                        <option value="">Don't ship</option>
                        {o.couriers.map(c => <option key={c.id} value={c.id}>{c.name} · ₹{c.rate}{c.etd ? ` · by ${c.etd}` : ''}</option>)}
                      </select>
                    ) : <span style={{ color: 'var(--danger)' }}>{o.error}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p style={{ fontSize: 14 }}>
            Shiprocket wallet ₹{quoted.wallet.toFixed(2)} · these AWBs about ₹{shipCost.toFixed(2)}
            {shipCost > quoted.wallet && <strong style={{ color: 'var(--danger)' }}> · recharge at least ₹{Math.ceil(shipCost - quoted.wallet)} in Shiprocket, then press Check again</strong>}
          </p>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-primary btn-sm" disabled={busy === 'ship' || !toShip.length || shipCost > quoted.wallet} onClick={doShip}>
              {busy === 'ship' ? 'Making AWBs…' : `Make ${plural(toShip.length, 'AWB')} and book pickup · ₹${shipCost.toFixed(2)}`}
            </button>
            {shipCost > quoted.wallet && <button className="btn btn-secondary btn-sm" disabled={busy === 'rates'} onClick={getRates}>{busy === 'rates' ? 'Checking…' : 'Check again'}</button>}
            <button className="btn btn-secondary btn-sm" disabled={busy === 'ship'} onClick={() => setQuoted(null)}>Back</button>
          </div>
        </div>
      )}

      {result && (
        <div className="data-table-wrapper" style={{ marginBottom: 14, padding: 14, fontSize: 14 }}>
          <strong>{plural(result.done.length, 'AWB')} made{result.failed.length ? `, ${result.failed.length} not shipped` : ''}</strong>
          {result.done.map(d => <div key={d.order}>{d.order} · {d.courier} · {d.awb}{d.warning && <span style={{ color: 'var(--warning)' }}> · {d.warning}</span>}</div>)}
          {result.failed.map(f => <div key={f.order} style={{ color: 'var(--danger)' }}>{f.order}: {f.error}</div>)}
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            {result.label_url
              ? <a className="btn btn-primary btn-sm" href={result.label_url} target="_blank" rel="noreferrer">Open labels</a>
              : result.done.length > 0 && <button className="btn btn-primary btn-sm" disabled={busy === 'label'} onClick={() => printLabels(result.done.map(d => d.order))}>Make labels</button>}
            <button className="btn btn-secondary btn-sm" onClick={() => setResult(null)}>Close</button>
          </div>
        </div>
      )}

      {!rows ? <div className="loader"><div className="spinner" /></div> : loadError ? (
        <div className="data-table-wrapper"><div className="empty-state"><h3>Couldn't load the list</h3><p>{loadError}</p>
          <button className="btn btn-secondary btn-sm" onClick={() => setRetry(n => n + 1)}>Try again</button></div></div>
      ) : !rows.length ? (
        <div className="data-table-wrapper"><div className="empty-state"><div className="empty-icon">📍</div>
          <h3>{view === 'open' ? 'Every order has a courier' : 'Nothing sorted yet'}</h3></div></div>
      ) : !shown.length ? (
        <div className="data-table-wrapper"><div className="empty-state"><h3>Nothing matches these filters</h3></div></div>
      ) : shown.map(u => {
        const c = checks[u.order_number]
        const canRecreate = u.shipment_id && u.old_bucket === 'cancelled' && !u.cancel_handled
        return (
          <article key={u.order_number} className="ship-ndr">
            <div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                {canManage && view === 'open' && (
                  <input type="checkbox" aria-label={`Select ${u.order_number}`} checked={sel.has(u.order_number)} onChange={() => toggle(u.order_number)} />
                )}
                <button className="mini-btn" style={{ alignSelf: 'flex-start', fontSize: 13 }} disabled={!u.shipment_id} onClick={() => open(u.shipment_id)}>{u.order_number}</button>
                {u.shiprocket_at && <span className="packed-sub" style={{ margin: 0 }}>In a Shiprocket sheet · {dayTime(u.shiprocket_at)}</span>}
                {u.sr_state === 'new' && <span className="packed-sub" style={{ margin: 0 }}>Shiprocket has it, not shipped yet</span>}
                {u.sr_state === 'self' && <span className="packed-sub" style={{ margin: 0 }}>Shopify shows it fulfilled (old AWB), still to ship</span>}
                {u.sr_state === 'shipped' && u.sr_awb && (
                  <a className="packed-sub" style={{ margin: 0 }} href={`https://shiprocket.co/tracking/${encodeURIComponent(u.sr_awb)}`} target="_blank" rel="noreferrer">Track {u.sr_awb}</a>
                )}
              </div>
              <span>{u.name || '—'}{u.phone ? ` · ${u.phone}` : ''}</span>
              <span className="packed-sub" style={{ margin: 0 }}>
                {[u.city, u.state].filter(Boolean).join(', ') || 'Address in the order'}
                {u.payment_mode ? ` · ${u.payment_mode === 'COD' ? `COD ${money(u.cod_amount)}` : u.payment_mode}` : ''}
              </span>
              {u.address && <span className="packed-sub" style={{ margin: 0 }}>{u.address}</span>}
              {u.products && <span className="packed-sub" style={{ margin: 0 }}>{u.products}</span>}
            </div>
            <div>
              <span className="ship-section-title">Pincode</span>
              <strong style={{ color: view === 'open' ? 'var(--danger)' : undefined, fontSize: 16 }}>{u.pincode || '—'}</strong>
              <span className="packed-sub" style={{ margin: 0 }}>Refused {dayTime(u.last_at)}{u.last_by ? ` · ${u.last_by.split('@')[0]}` : ''}</span>
              {c && (
                <span style={{ color: c.serviceable ? 'var(--success)' : 'var(--danger)', fontSize: 13 }}>
                  {c.serviceable ? `Delhivery serves it now${c.cod === false ? ' (prepaid only)' : ''}` : 'Still not served by Delhivery'}
                </span>
              )}
            </div>
            <div>
              <span className="ship-section-title">{view === 'open' ? 'Delhivery said' : 'Sorted'}</span>
              <span>{view === 'open' ? u.error : u.resolution}</span>
              {view === 'done' && <span className="packed-sub" style={{ margin: 0 }}>{dayTime(u.resolved_at)}{u.resolved_by ? ` · ${u.resolved_by.split('@')[0]}` : ''}</span>}
              {canManage && view === 'done' && u.sr_state === 'shipped' && (
                <div><button className="mini-btn" disabled={busy === 'label'} onClick={() => printLabels([u.order_number])}>Shiprocket label</button></div>
              )}
              {view === 'done' && u.cancel_state === 'done' && (
                <span className="packed-sub" style={{ margin: 0 }}>
                  {u.cancel_refund_id ? `Refund ${u.cancel_refund_id}` : 'No refund needed'}
                  {u.cancel_shopify && u.cancel_shopify !== 'cancelled' ? ' · Shopify not cancelled: do it by hand' : ''}
                  {u.cancel_notice === 'sent' ? ' · customer told on WhatsApp' : ''}
                </span>
              )}
              {view === 'done' && u.cancel_state === 'done' && u.cancel_notice === 'failed' && (
                <span style={{ color: 'var(--danger)', fontSize: 13 }}>
                  Customer not told: {u.cancel_notice_error}
                  {canManage && <> <button className="mini-btn" disabled={busy === u.order_number} onClick={() => resend(u)}>Send again</button></>}
                </span>
              )}
            </div>
            {canManage && view === 'open' && (
              <div className="ship-ndr-actions">
                {cancelling?.order === u.order_number ? (
                  <div style={{ flex: '1 1 100%', display: 'grid', gap: 6, fontSize: 14 }}>
                    <strong>Cancel and refund {u.order_number}?</strong>
                    {cancelling.p.blockers.length ? (
                      <>
                        {cancelling.p.blockers.map(b => <span key={b} style={{ color: 'var(--danger)' }}>{b}.</span>)}
                        <div><button className="btn btn-secondary btn-sm" onClick={() => setCancelling(null)}>Back</button></div>
                      </>
                    ) : (
                      <>
                        <span>{cancelling.p.refund_amount > 0
                          ? `Refund ${money(cancelling.p.refund_amount)} in full to the customer's original payment (Razorpay)${cancelling.p.partial_cod ? ', the advance on this partial COD order' : ''}.`
                          : 'Nothing was paid online, so there is nothing to refund.'}</span>
                        <span>Cancel the order in Shopify and put the stock back.</span>
                        <span>Tell {cancelling.p.name || 'the customer'} ({cancelling.p.phone || 'no number'}) on WhatsApp that pincode {cancelling.p.pincode} isn't serviceable.</span>
                        {cancelling.p.shiprocket_copy && <span style={{ color: 'var(--warning)' }}>Shiprocket has a copy of this order: cancel it there too.</span>}
                        <span className="packed-sub" style={{ margin: 0 }}>This can't be undone.</span>
                        <div style={{ display: 'flex', gap: 8 }}>
                          <button className="btn btn-danger btn-sm" disabled={busy === u.order_number} onClick={() => doCancel(u)}>
                            {busy === u.order_number ? 'Working…' : `Cancel and refund${cancelling.p.refund_amount > 0 ? ` ${money(cancelling.p.refund_amount)}` : ''}`}
                          </button>
                          <button className="btn btn-secondary btn-sm" disabled={busy === u.order_number} onClick={() => setCancelling(null)}>Back</button>
                        </div>
                      </>
                    )}
                  </div>
                ) : noting === u.order_number ? (
                  <>
                    <input autoFocus style={{ flex: '1 1 240px' }} placeholder='How it went, e.g. "DTDC 7X1234567890"' value={note}
                      onChange={e => setNote(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && note.trim()) resolve(u) }} />
                    <button className="btn btn-primary btn-sm" disabled={busy === u.order_number || !note.trim()} onClick={() => resolve(u)}>Save</button>
                    <button className="btn btn-secondary btn-sm" onClick={() => { setNoting(null); setNote('') }}>Back</button>
                  </>
                ) : (
                  <>
                    <button className="btn btn-primary btn-sm" onClick={() => { setNoting(u.order_number); setNote('') }}>Sent another way</button>
                    <button className="btn btn-secondary btn-sm" disabled={busy === u.order_number} onClick={() => check(u)}>Check pincode again</button>
                    <button className="btn btn-secondary btn-sm" disabled={busy === u.order_number} onClick={() => startCancel(u)}>Cancel and refund</button>
                    {c?.serviceable && canRecreate && (
                      <button className="btn btn-secondary btn-sm" disabled={busy === u.order_number} onClick={() => recreate(u)}>Re-create with Delhivery</button>
                    )}
                  </>
                )}
              </div>
            )}
          </article>
        )
      })}
      {rows && view === 'open' && rows.length > 0 && (
        <p className="packed-sub">{plural(rows.length, 'order')} waiting. Once one gets a new AWB, or is cancelled in Shopify, it leaves this list on its own.</p>
      )}
    </>
  )
}
