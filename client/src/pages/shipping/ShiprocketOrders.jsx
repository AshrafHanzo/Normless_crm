import { useCallback, useEffect, useRef, useState } from 'react'
import { useApi } from '../../App'
import { useToast } from '../../components/Toast'
import PickListExport from '../../components/PickListExport'
import ShipmentFilterBar from './ShipmentFilterBar'
import { dayTime, money, plural } from './common'

const STAGES = [
  { key: '', label: 'All', count: 'everything' },
  { key: 'ready_to_ship', label: 'Ready to ship' },
  { key: 'packed', label: 'Packed' },
  { key: 'ready_for_pickup', label: 'Ready for pickup' },
  { key: 'in_transit', label: 'In transit' },
  { key: 'delivered', label: 'Delivered' },
  { key: 'problem', label: 'RTO / problems' },
]

/**
 * Orders sent through Shiprocket, split into the same stages as Delhivery's parcels, with the same
 * filters, labels to print again and a pick list. As of the last sync with Shiprocket.
 */
export default function ShiprocketOrders({ rev, searchSeed, canManage, changed }) {
  const apiFetch = useApi()
  const toast = useToast()
  const [stage, setStage] = useState('')
  const [params, setParams] = useState(null)
  const [data, setData] = useState(null)
  const [sel, setSel] = useState(() => new Set())
  const [busy, setBusy] = useState('')
  const latest = useRef(0)
  const query = params ? new URLSearchParams(params).toString() : ''

  const load = useCallback(async () => {
    if (params === null) return
    const mine = ++latest.current
    const r = await apiFetch(`/api/shipping/shiprocket?${query}`)
    if (mine !== latest.current) return
    setData(r && !r.error ? r : { orders: [], total: 0, counts: {}, error: r?.error })
  }, [apiFetch, query, params])
  useEffect(() => { load() }, [load, rev])

  const rows = data?.orders || []
  const printable = rows.filter(o => o.has_label)
  const picked = printable.filter(o => sel.has(o.order_number))
  const allPicked = printable.length > 0 && picked.length === printable.length
  const toggle = (n) => setSel(p => { const x = new Set(p); x.has(n) ? x.delete(n) : x.add(n); return x })

  const printLabels = async () => {
    setBusy('label')
    const r = await apiFetch('/api/shipping/unserviceable/shiprocket-label', { method: 'POST', body: JSON.stringify({ orders: picked.map(o => o.order_number) }) })
    setBusy('')
    if (!r || r.error) return toast.error(r?.error || 'Could not make the labels')
    window.open(r.url, '_blank', 'noopener')
  }
  const sync = async () => {
    setBusy('sync')
    const r = await apiFetch('/api/shipping/unserviceable/shiprocket-sync', { method: 'POST' })
    setBusy('')
    if (!r || r.error) return toast.error(r?.error || 'Could not sync')
    toast.success(`Synced: ${plural(r.in_shiprocket, 'order')} shipped through Shiprocket`)
    changed?.(); load()
  }

  return (
    <>
      <div className="chip-picker" style={{ marginBottom: 12 }}>
        {STAGES.map(s => (
          <button key={s.key} type="button" className={`chip ${stage === s.key ? 'chip-on' : ''}`} onClick={() => { setStage(s.key); setSel(new Set()) }}>
            {s.label}{data?.counts ? ` (${data.counts[s.count || s.key] ?? 0})` : ''}
          </button>
        ))}
      </div>

      <ShipmentFilterBar bucket="" list="shiprocket" csvPath="/api/shipping/shiprocket.csv" csvName="shiprocket"
        extra={{ stage }} initialSearch={searchSeed || ''} onChange={setParams} />

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', margin: '0 0 14px' }}>
        <PickListExport endpoint="/api/shipping/shiprocket-pick-list" query={query} className="btn btn-secondary btn-sm" label="Pick list"
          note="What is on the parcels listed here, grouped by type, design, colour and size." />
        {canManage && (
          <>
            <button type="button" className="btn btn-primary btn-sm" disabled={!!busy || !picked.length || picked.length > 200} onClick={printLabels}>
              {busy === 'label' ? 'Making labels…' : `Print labels (${picked.length})`}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy} onClick={sync}>{busy === 'sync' ? 'Syncing…' : 'Sync from Shiprocket'}</button>
          </>
        )}
      </div>

      {!data ? <div className="loader"><div className="spinner" /></div> : (
        <section className="ship-card" style={{ margin: 0 }}>
          <h3 style={{ fontSize: 14, margin: 0 }}>{plural(data.total, 'Shiprocket order')}{data.total > rows.length ? ` (showing ${rows.length})` : ''}</h3>
          {data.error && <p className="packed-sub" style={{ color: 'var(--danger)', margin: 0 }}>{data.error}</p>}
          {!rows.length ? <p className="packed-sub" style={{ margin: 0 }}>Nothing here.</p> : (
            <div className="data-table-wrapper" style={{ margin: 0 }}>
              <table className="data-table">
                <thead><tr>
                  <th><input type="checkbox" aria-label="Select all with a label" checked={allPicked} disabled={!printable.length}
                    onChange={() => setSel(allPicked ? new Set() : new Set(printable.map(o => o.order_number)))} /></th>
                  <th>Order · Shiprocket id</th><th>Customer</th><th>Items</th><th>Courier · AWB</th><th>Status</th><th>Packed</th>
                </tr></thead>
                <tbody>
                  {rows.map(o => (
                    <tr key={o.order_number}>
                      <td data-label="Select"><input type="checkbox" aria-label={`Select ${o.order_number}`} disabled={!o.has_label} title={o.has_label ? '' : 'Sync from Shiprocket to print its label'}
                        checked={sel.has(o.order_number)} onChange={() => toggle(o.order_number)} /></td>
                      <td data-label="Order · Shiprocket id" className="cell-primary">{o.order_number}<div className="packed-sub ship-mono">{o.sr_id}</div></td>
                      <td data-label="Customer">{o.name || '—'}<div className="packed-sub">{[o.city, o.pincode].filter(Boolean).join(' · ')}{o.phone ? ` · ${o.phone}` : ''}</div></td>
                      <td data-label="Items" style={{ maxWidth: 260 }}>{o.items.slice(0, 2).join(', ') || '—'}{o.items.length > 2 ? ` +${o.items.length - 2}` : ''}
                        {o.total != null && <div className="packed-sub">{money(o.total)}{o.payment ? ` · ${String(o.payment).toLowerCase()}` : ''}</div>}</td>
                      <td data-label="Courier · AWB">{o.courier || '—'}
                        {o.awb ? <div className="packed-sub ship-mono"><a href={`https://shiprocket.co/tracking/${encodeURIComponent(o.awb)}`} target="_blank" rel="noreferrer">{o.awb}</a></div>
                          : <div className="packed-sub">No AWB yet</div>}</td>
                      <td data-label="Status"><span className={`status-badge ${/deliver/i.test(o.status || '') && !/undeliver/i.test(o.status || '') ? 'fulfilled' : /rto|undeliver|cancel|lost/i.test(o.status || '') ? 'cancelled' : 'pending'}`}>{o.status || o.state || '—'}</span>
                        <div className="packed-sub">as of {dayTime(o.imported_at)}</div></td>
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
