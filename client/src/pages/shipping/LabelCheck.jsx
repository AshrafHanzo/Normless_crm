import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { useApi } from '../../App'
import { useToast } from '../../components/Toast'
import Icon from '../../components/Icon'
import { dayTime, plural, openLabels } from './common'

const STAGE = { ready_to_ship: 'Ready to ship', packed: 'Packed', ready_for_pickup: 'Ready for pickup' }
const STORE = 'ship_label_check'
const bare = (v) => String(v || '').trim().toUpperCase().replace(/^#/, '').replace(/\s+/g, '')
const VERDICT = {
  cancelled: 'Cancelled label: do not send', replaced: 'Replaced by a newer label', moving: 'Already with Delhivery',
  order_cancelled: 'Order cancelled', on_hold: 'Order on hold', unknown_awb: 'Not an AWB the CRM knows', unknown_order: 'Not an order the CRM knows', no_awb: 'Order has no AWB yet',
}

// The scans of the day survive a refresh (kept in this browser only).
const load = () => {
  try {
    const v = JSON.parse(localStorage.getItem(STORE) || 'null')
    return v && v.day === new Date().toDateString() ? v.codes : []
  } catch { return [] }
}
const keep = (codes) => { try { localStorage.setItem(STORE, JSON.stringify({ day: new Date().toDateString(), codes })) } catch { /* private window */ } }

/**
 * Check the labels in hand against every parcel waiting for Delhivery (Ready to ship, Packed,
 * Ready for pickup): scan each label (or paste the AWBs), and what was not scanned is listed as a
 * missing label, ready to print. Labels scanned that shouldn't go (cancelled, replaced, on hold,
 * already with Delhivery) are flagged.
 */
export default function LabelCheck({ rev }) {
  const apiFetch = useApi()
  const toast = useToast()
  const [parcels, setParcels] = useState(null)
  const [codes, setCodes] = useState(load)
  const [input, setInput] = useState('')
  const [stages, setStages] = useState({ ready_to_ship: true, packed: true, ready_for_pickup: true })
  const [picked, setPicked] = useState({})
  const [odd, setOdd] = useState({})          // scanned code → why it shouldn't go (from the status check)
  const [busy, setBusy] = useState('')
  const box = useRef(null)

  const refresh = useCallback(async () => {
    const r = await apiFetch('/api/shipping/label-check')
    setParcels(r && !r.error ? r.parcels : [])
  }, [apiFetch])
  useEffect(() => { refresh() }, [refresh, rev])
  useEffect(() => { keep(codes) }, [codes])
  useEffect(() => { box.current?.focus() }, [])

  // Each waiting parcel can be found by its AWB, its Delhivery order id (on the label) or the order.
  const index = useMemo(() => {
    const m = new Map()
    for (const p of parcels || []) {
      m.set(bare(p.awb), p)
      if (p.delhivery_order) m.set(bare(p.delhivery_order), p)
      if (p.order_number && !m.has(bare(p.order_number))) m.set(bare(p.order_number), p)
    }
    return m
  }, [parcels])

  const scannedIds = useMemo(() => new Set(codes.map(c => index.get(c)?.id).filter(Boolean)), [codes, index])
  const stray = codes.filter(c => !index.get(c))
  const waiting = (parcels || []).filter(p => stages[p.stage])
  const missing = waiting.filter(p => !scannedIds.has(p.id))
  const found = waiting.filter(p => scannedIds.has(p.id))

  // Scans that match nothing waiting: ask the CRM what they are.
  useEffect(() => {
    const ask = stray.filter(c => !odd[c])
    if (!ask.length) return
    apiFetch('/api/shipping/bulk-check', { method: 'POST', body: JSON.stringify({ codes: ask, live: false }) }).then(r => {
      if (!r || r.error) return
      setOdd(o => ({ ...o, ...Object.fromEntries((r.items || []).map(it => [bare(it.code || it.awb || it.order), it])) }))
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stray.join('|')])

  const add = (text) => {
    const list = String(text || '').split(/[\s,;]+/).map(bare).filter(x => x.length >= 4)
    if (!list.length) return
    const next = [...codes]
    let dup = 0
    const seen = new Set(next.map(c => index.get(c)?.id).filter(Boolean))
    for (const c of list) {
      const id = index.get(c)?.id
      if (next.includes(c) || (id && seen.has(id))) dup++
      else { next.push(c); if (id) seen.add(id) }
    }
    if (list.length === 1) {
      const p = index.get(list[0])
      if (dup) toast.info(`${list[0]} was already scanned`)
      else if (p) toast.success(`${p.order_number || p.delhivery_order} · ${STAGE[p.stage]}`)
      else toast.warning(`${list[0]} isn't waiting for pickup`)
    } else toast.success(`${plural(list.length - dup, 'label')} added${dup ? `, ${dup} already scanned` : ''}`)
    setCodes(next)
    setInput('')
  }

  const toggle = (p) => setPicked(x => { const n = { ...x }; if (n[p.id]) delete n[p.id]; else n[p.id] = true; return n })
  const allPicked = missing.length > 0 && missing.every(p => picked[p.id])
  const pickedIds = missing.filter(p => picked[p.id]).map(p => p.id)
  const print = async (ids) => {
    setBusy('print')
    const ok = await openLabels(apiFetch, toast, { ids })
    setBusy('')
    if (ok) toast.info('Scan the printed labels too, so they leave the missing list')
  }
  const reset = async () => {
    if (!(await toast.confirm({ title: 'Start a new check?', message: `The ${plural(codes.length, 'scan')} so far are cleared.`, confirmLabel: 'Start again' }))) return
    setCodes([]); setPicked({}); setOdd({}); box.current?.focus()
  }

  if (!parcels) return <div className="loader"><div className="spinner" /></div>
  return (
    <>
      <p style={{ color: 'var(--text-secondary)', marginTop: 0, maxWidth: 860, fontSize: 14 }}>
        Scan every label you have in hand (or paste the AWBs). Parcels in Ready to ship, Packed and Ready for pickup that you didn't scan are
        missing a label: print them from the list below. The scans stay until you start a new check, even if the page is refreshed.
      </p>

      <section className="ship-card" style={{ margin: '0 0 14px' }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <input ref={box} className="input" style={{ flex: '1 1 320px', fontSize: 16 }} value={input} autoComplete="off"
            placeholder="Scan a label, or paste many AWBs" onChange={e => setInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(input) } }}
            onPaste={e => { const t = e.clipboardData.getData('text'); if (/[\s,;]/.test(t.trim())) { e.preventDefault(); add(t) } }} />
          <button type="button" className="btn btn-primary" disabled={!input.trim()} onClick={() => add(input)}>Add</button>
          <button type="button" className="btn btn-secondary" onClick={refresh}>Refresh list</button>
          {codes.length > 0 && <button type="button" className="btn btn-secondary" onClick={reset}>New check</button>}
        </div>
        <div className="chip-picker">
          {Object.entries(STAGE).map(([k, l]) => (
            <button key={k} type="button" className={`chip ${stages[k] ? 'chip-on' : ''}`} onClick={() => setStages(s => ({ ...s, [k]: !s[k] }))}>
              {l} ({(parcels || []).filter(p => p.stage === k).length})
            </button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', fontSize: 14 }}>
          <span><b style={{ fontSize: 22 }}>{waiting.length}</b> waiting</span>
          <span style={{ color: 'var(--success)' }}><b style={{ fontSize: 22 }}>{found.length}</b> scanned</span>
          <span style={{ color: missing.length ? 'var(--danger)' : 'var(--success)' }}><b style={{ fontSize: 22 }}>{missing.length}</b> missing</span>
          {stray.length > 0 && <span style={{ color: 'var(--warning)' }}><b style={{ fontSize: 22 }}>{stray.length}</b> shouldn't go</span>}
        </div>
      </section>

      {stray.length > 0 && (
        <section className="ship-card" style={{ margin: '0 0 14px', borderColor: 'var(--warning)' }}>
          <h3 style={{ fontSize: 14, margin: 0 }}>Scanned, but not waiting for pickup</h3>
          <p className="packed-sub" style={{ margin: 0, maxWidth: 'none' }}>Take these labels out of the pile.</p>
          {stray.map(c => {
            const it = odd[c]
            return (
              <div key={c} style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
                <b className="ship-mono">{c}</b>
                <span className="status-badge cancelled">{it ? VERDICT[it.verdict] || it.verdict : 'Checking…'}</span>
                {it?.order_number && <span className="packed-sub" style={{ margin: 0 }}>{it.order_number}</span>}
                {it?.replacement?.awb && <span className="packed-sub" style={{ margin: 0 }}>new label: <b className="ship-mono">{it.replacement.awb}</b></span>}
                <button type="button" className="mini-btn" onClick={() => setCodes(cs => cs.filter(x => x !== c))}>Remove</button>
              </div>
            )
          })}
        </section>
      )}

      <section className="ship-card" style={{ margin: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h3 style={{ fontSize: 14, margin: 0 }}>Missing labels ({missing.length})</h3>
          <span style={{ flex: 1 }} />
          {missing.length > 0 && (
            <>
              <button type="button" className="btn btn-secondary btn-sm" disabled={!pickedIds.length || busy === 'print'} onClick={() => print(pickedIds)}>
                <Icon name="printer" size={14} /> Print {pickedIds.length || ''} selected
              </button>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy === 'print'} onClick={() => print(missing.map(p => p.id))}>
                <Icon name="printer" size={14} /> {busy === 'print' ? 'Preparing…' : `Print all ${missing.length} missing`}
              </button>
            </>
          )}
        </div>
        {!missing.length ? (
          <p className="packed-sub" style={{ margin: 0, maxWidth: 'none', color: 'var(--success)' }}>
            {waiting.length ? 'Every waiting parcel has its label in hand.' : 'Nothing is waiting for pickup.'}
          </p>
        ) : (
          <div className="data-table-wrapper" style={{ margin: 0 }}>
            <table className="data-table">
              <thead><tr>
                <th style={{ width: 36 }}><input type="checkbox" checked={allPicked} aria-label="Select all missing"
                  onChange={() => setPicked(allPicked ? {} : Object.fromEntries(missing.map(p => [p.id, true])))} /></th>
                <th>Order · AWB</th><th>Customer</th><th>Items</th><th>Stage</th><th>Made</th>
              </tr></thead>
              <tbody>
                {missing.map(p => (
                  <tr key={p.id} onClick={() => toggle(p)} style={{ cursor: 'pointer' }}>
                    <td onClick={e => e.stopPropagation()}><input type="checkbox" checked={!!picked[p.id]} onChange={() => toggle(p)} aria-label={`Select ${p.awb}`} /></td>
                    <td data-label="Order · AWB" className="cell-primary">{p.order_number || p.delhivery_order || '—'}
                      {p.priority && <span className="status-badge cancelled" style={{ marginLeft: 6 }}>Priority</span>}
                      <div className="packed-sub ship-mono">{p.awb}{p.delhivery_order && p.delhivery_order !== p.order_number ? ` · ${p.delhivery_order}` : ''}</div></td>
                    <td data-label="Customer">{p.consignee_name || '—'}<div className="packed-sub">{p.consignee_city || ''}</div></td>
                    <td data-label="Items" style={{ maxWidth: 260 }}>{p.products_desc || '—'}</td>
                    <td data-label="Stage"><span className={`status-badge ${p.stage === 'ready_for_pickup' ? 'partial' : 'pending'}`}>{STAGE[p.stage]}</span></td>
                    <td data-label="Made">{dayTime(p.made_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  )
}
