import { useCallback, useEffect, useState } from 'react'
import { useApi } from '../../App'
import { dayTime, money, plural } from './common'

const STATES = [
  { key: '', label: 'All' },
  { key: 'moving', label: 'Not delivered yet' },
  { key: 'delivered', label: 'Delivered' },
  { key: 'problem', label: 'RTO / undelivered / cancelled' },
]

/**
 * Orders sent through Shiprocket (from its imported export), searchable by order number, the
 * Shiprocket order id (SR13737), the courier's AWB, the customer's name, phone, city or pincode.
 */
export default function ShiprocketOrders({ rev, searchSeed }) {
  const apiFetch = useApi()
  const [q, setQ] = useState(searchSeed || '')
  const [state, setState] = useState('')
  const [data, setData] = useState(null)

  const load = useCallback(async (term, st) => {
    const r = await apiFetch(`/api/shipping/shiprocket?${new URLSearchParams({ q: term || '', state: st || '' })}`)
    setData(r && !r.error ? r : { orders: [], total: 0, error: r?.error })
  }, [apiFetch])
  useEffect(() => { load(q, state) }, [load, rev, state]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = setTimeout(() => load(q, state), 300); return () => clearTimeout(t) }, [q]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <p style={{ color: 'var(--text-secondary)', marginTop: 0, maxWidth: 860, fontSize: 14 }}>
        Orders that went out through Shiprocket, as of the last Shiprocket export imported in Non-serviceable pincodes.
        Search by order number, Shiprocket order id, AWB, customer, phone, city or pincode.
      </p>
      <section className="ship-card" style={{ margin: '0 0 14px' }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <input className="input" style={{ flex: '1 1 320px' }} placeholder="#13737, SR13737, AWB, name, phone…" value={q}
            onChange={e => setQ(e.target.value)} autoFocus />
          <div className="chip-picker" style={{ margin: 0 }}>
            {STATES.map(s => (
              <button key={s.key} type="button" className={`chip ${state === s.key ? 'chip-on' : ''}`} onClick={() => setState(s.key)}>{s.label}</button>
            ))}
          </div>
        </div>
      </section>
      {!data ? <div className="loader"><div className="spinner" /></div> : (
        <section className="ship-card" style={{ margin: 0 }}>
          <h3 style={{ fontSize: 14, margin: 0 }}>{plural(data.total, 'Shiprocket order')}{data.total > data.orders.length ? ` (showing ${data.orders.length})` : ''}</h3>
          {data.error && <p className="packed-sub" style={{ color: 'var(--danger)', margin: 0 }}>{data.error}</p>}
          {!data.orders.length ? (
            <p className="packed-sub" style={{ margin: 0, maxWidth: 'none' }}>{q ? `Nothing sent through Shiprocket matches "${q}".` : 'No Shiprocket orders imported yet.'}</p>
          ) : (
            <div className="data-table-wrapper" style={{ margin: 0 }}>
              <table className="data-table">
                <thead><tr><th>Order · Shiprocket id</th><th>Customer</th><th>Items</th><th>Courier · AWB</th><th>Status</th><th>Packed</th></tr></thead>
                <tbody>
                  {data.orders.map(o => (
                    <tr key={o.order_number}>
                      <td data-label="Order · Shiprocket id" className="cell-primary">{o.order_number}<div className="packed-sub ship-mono">{o.sr_id}</div></td>
                      <td data-label="Customer">{o.name || '—'}<div className="packed-sub">{[o.city, o.pincode].filter(Boolean).join(' · ')}{o.phone ? ` · ${o.phone}` : ''}</div></td>
                      <td data-label="Items" style={{ maxWidth: 260 }}>{o.items.slice(0, 2).join(', ') || '—'}{o.items.length > 2 ? ` +${o.items.length - 2}` : ''}
                        {o.total != null && <div className="packed-sub">{money(o.total)}{o.payment ? ` · ${String(o.payment).toLowerCase()}` : ''}</div>}</td>
                      <td data-label="Courier · AWB">{o.courier || '—'}
                        {o.awb ? <div className="packed-sub ship-mono"><a href={`https://shiprocket.co/tracking/${encodeURIComponent(o.awb)}`} target="_blank" rel="noreferrer">{o.awb}</a></div>
                          : <div className="packed-sub">No AWB yet</div>}</td>
                      <td data-label="Status"><span className={`status-badge ${/deliver/i.test(o.status || '') && !/undeliver/i.test(o.status || '') ? 'fulfilled' : /rto|undeliver|cancel|lost/i.test(o.status || '') ? 'cancelled' : 'pending'}`}>{o.status || o.state || '—'}</span>
                        <div className="packed-sub">imported {dayTime(o.imported_at)}</div></td>
                      <td data-label="Packed">{o.packed_at ? dayTime(o.packed_at) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </>
  )
}
