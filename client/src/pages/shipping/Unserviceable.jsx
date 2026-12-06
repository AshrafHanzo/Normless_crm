import { useState, useEffect } from 'react'
import { useApi } from '../../App'
import { useToast } from '../../components/Toast'
import { dayTime, money, plural } from './common'

/**
 * Orders Delhivery won't deliver to: it answered "<pincode> is non serviceable pincode" when
 * the AWB was made or re-made. They sit here until they go out another way (noted by the team),
 * get a new AWB, or are cancelled in Shopify.
 */
export default function Unserviceable({ canManage, changed, open, rev }) {
  const apiFetch = useApi()
  const toast = useToast()
  const [view, setView] = useState('open')
  const [rows, setRows] = useState(null)
  const [busy, setBusy] = useState(null)
  const [checks, setChecks] = useState({})     // order → Delhivery's answer now
  const [noting, setNoting] = useState(null)   // order whose "sent another way" box is open
  const [note, setNote] = useState('')

  useEffect(() => {
    setRows(null)
    apiFetch(`/api/shipping/unserviceable${view === 'done' ? '?done=1' : ''}`).then(r => setRows(r && !r.error ? r.orders : []))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rev, view])

  const check = async (u) => {
    setBusy(u.order_number)
    const r = await apiFetch(`/api/shipping/unserviceable/${encodeURIComponent(u.order_number)}/check`)
    setBusy(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not ask Delhivery')
    setChecks(c => ({ ...c, [u.order_number]: r }))
  }
  const recreate = async (u) => {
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

  return (
    <>
      <p style={{ color: 'var(--text-secondary)', marginTop: 0, maxWidth: 820, fontSize: 14 }}>
        Delhivery doesn't deliver to these pincodes, so no AWB could be made. Send them with another courier (or by hand) and note it here,
        or check again — Delhivery adds pincodes now and then, and once it serves one you can re-create the shipment.
      </p>
      {canManage && (
        <button className="btn btn-secondary btn-sm" style={{ marginBottom: 12 }} onClick={async () => {
          const r = await apiFetch('/api/shipping/unserviceable/check-pending', { method: 'POST' })
          if (!r || r.error) return toast.error(r?.error || 'Could not start the check')
          toast.success('Checking every Pending AWB pincode with Delhivery. Follow it on the Jobs page; refresh this list when it finishes.')
        }}>Check all Pending AWB pincodes</button>
      )}
      <div className="scan-tabs" style={{ marginBottom: 14 }}>
        <button className={view === 'open' ? 'active' : ''} onClick={() => setView('open')}>Need sending</button>
        <button className={view === 'done' ? 'active' : ''} onClick={() => setView('done')}>Sorted</button>
      </div>

      {!rows ? <div className="loader"><div className="spinner" /></div> : !rows.length ? (
        <div className="data-table-wrapper"><div className="empty-state"><div className="empty-icon">📍</div>
          <h3>{view === 'open' ? 'Every order has a courier' : 'Nothing sorted yet'}</h3></div></div>
      ) : rows.map(u => {
        const c = checks[u.order_number]
        const canRecreate = u.shipment_id && u.old_bucket === 'cancelled' && !u.cancel_handled
        return (
          <article key={u.order_number} className="ship-ndr">
            <div>
              <button className="mini-btn" style={{ alignSelf: 'flex-start', fontSize: 13 }} disabled={!u.shipment_id} onClick={() => open(u.shipment_id)}>{u.order_number}</button>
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
            </div>
            {canManage && view === 'open' && (
              <div className="ship-ndr-actions">
                {noting === u.order_number ? (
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
