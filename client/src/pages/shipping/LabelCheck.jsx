import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { useApi } from '../../App'
import { useToast } from '../../components/Toast'
import Icon from '../../components/Icon'
import { dayTime, plural, openLabels, parcelRef, otherOrder } from './common'

const STAGE = { ready_to_ship: 'Ready to ship', packed: 'Packed', ready_for_pickup: 'Ready for pickup', shiprocket: 'Shiprocket, not packed' }
const STORE = 'ship_label_check'
const bare = (v) => String(v || '').trim().toUpperCase().replace(/^\][A-Z]\d/, '').replace(/^#/, '').replace(/[^A-Z0-9-]/g, '')
// Two labels read with no Enter between them arrive as one run of digits: split it back into AWBs.
const splitRun = (c) => (/^\d+$/.test(c) && c.length > 14 && c.length % 14 === 0 ? c.match(/\d{14}/g) : [c])
const EDITABLE = (el) => el && (el.isContentEditable || ['TEXTAREA', 'SELECT'].includes(el.tagName)
  || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit'].includes(el.type)))

// A short beep per scan, so the packer knows without looking at the screen.
let audio
const beep = (kind) => {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)()
    const o = audio.createOscillator(), g = audio.createGain()
    o.frequency.value = kind === 'ok' ? 880 : kind === 'dup' ? 520 : 220
    g.gain.value = 0.08
    o.connect(g); g.connect(audio.destination)
    o.start(); o.stop(audio.currentTime + (kind === 'ok' ? 0.08 : 0.25))
  } catch { /* no audio */ }
}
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
  const [hasText, setHasText] = useState(false)
  const [log, setLog] = useState([])          // the latest scans, newest first: { code, kind, text }
  const [stages, setStages] = useState({ ready_to_ship: true, packed: true, ready_for_pickup: true, shiprocket: true })
  const [picked, setPicked] = useState({})
  const [odd, setOdd] = useState({})          // scanned code → why it shouldn't go (from the status check)
  const [busy, setBusy] = useState('')
  const box = useRef(null)
  const codesRef = useRef(codes)
  codesRef.current = codes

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

  // Reads the latest scans from a ref, so scans arriving back to back never work on a stale list.
  const add = (text) => {
    const list = String(text || '').split(/[\s,;]+/).map(bare).flatMap(splitRun).filter(x => x.length >= 4)
    if (box.current) box.current.value = ''
    setHasText(false)
    if (!list.length) return
    const next = [...codesRef.current]
    const seen = new Set(next.map(c => index.get(c)?.id).filter(Boolean))
    const entries = []
    for (const c of list) {
      const p = index.get(c)
      if (next.includes(c) || (p && seen.has(p.id))) { entries.push({ code: c, kind: 'dup', text: `${p ? parcelRef(p) : c} was already scanned` }); continue }
      next.push(c)
      if (p) { seen.add(p.id); entries.push({ code: c, kind: 'ok', text: `${parcelRef(p)} · ${STAGE[p.stage]}${p.logged ? ' · already in the packed log' : ''}` }) }
      else entries.push({ code: c, kind: 'stray', text: "Not waiting for pickup: take it out of the pile" })
    }
    codesRef.current = next
    setCodes(next)
    const stamp = Date.now()
    const fresh = [...entries].reverse().map((e, i) => ({ ...e, key: `${stamp}-${i}` }))
    setLog(l => [...fresh, ...l].slice(0, 8))
    beep(entries.some(e => e.kind === 'stray') ? 'stray' : entries.every(e => e.kind === 'dup') ? 'dup' : 'ok')
  }

  // A scanner types like a keyboard. Keys pressed while the box isn't focused (after a click on the
  // page, a toast, a checkbox) still go to the scan box, so no label is lost.
  useEffect(() => {
    const onKey = (e) => {
      const el = document.activeElement
      if (el === box.current || EDITABLE(el) || e.ctrlKey || e.metaKey || e.altKey) return
      if (document.querySelector('.confirm-overlay')) return
      if (e.key === 'Enter') { if (box.current?.value) { e.preventDefault(); add(box.current.value) } return }
      if (e.key.length !== 1 || !box.current) return
      e.preventDefault()
      box.current.value += e.key
      setHasText(true)
      box.current.focus()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  })

  const toggle = (p) => setPicked(x => { const n = { ...x }; if (n[p.id]) delete n[p.id]; else n[p.id] = true; return n })
  const allPicked = missing.length > 0 && missing.every(p => picked[p.id])
  const pickedIds = missing.filter(p => picked[p.id]).map(p => p.id)
  const print = async (all) => {
    // Shiprocket parcels have no CRM label: print those in Shiprocket.
    const ids = all.filter(id => typeof id === 'number')
    if (!ids.length) return toast.info('These are Shiprocket parcels: print their labels in Shiprocket')
    setBusy('print')
    const ok = await openLabels(apiFetch, toast, { ids })
    setBusy('')
    if (ok) toast.info('Scan the printed labels too, so they leave the missing list')
  }
  // Every scanned parcel not yet in the packed log is packed, the same as scanning each order in Scan
  // Order (same checks: a held, cancelled or duplicate parcel is refused and listed). Ready for
  // pickup ones are logged too: their pickup is already booked, so only the log gets them.
  const toPack = found.filter(p => !p.logged)
  const packedBefore = found.filter(p => p.logged)
  const packScanned = async () => {
    if (!toPack.length) return
    if (!(await toast.confirm({ title: `Move ${plural(toPack.length, 'scanned parcel')} to Packed?`,
      message: 'Their labels are in hand, so they will not need scanning again in Scan Order. Parcels that are on hold or have a problem are left out and listed.', confirmLabel: 'Move to Packed' }))) return
    setBusy('pack')
    const failed = [], again = []
    let done = 0
    const queue = [...toPack]
    const worker = async () => {
      while (queue.length) {
        const p = queue.shift()
        const r = await apiFetch('/api/scanner/packed', { method: 'POST', body: JSON.stringify({ code: p.awb }) })
        if (!r || r.error) failed.push(`${parcelRef(p) || p.awb}: ${r?.error || 'not saved'}`)
        else if (r.already) { again.push(`${parcelRef(p) || p.awb}${r.packed?.packed_by ? ` (by ${String(r.packed.packed_by).split('@')[0]})` : ''}`); done++ }
        else done++
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()])
    setBusy('')
    await refresh()
    if (done) toast.success(`${plural(done, 'parcel')} moved to Packed`)
    if (again.length) toast.info(`${again.length} already in the packed log from before, so not logged twice: ${again.slice(0, 4).join(' · ')}${again.length > 4 ? '…' : ''}. Check they are not a duplicate.`)
    if (failed.length) toast.error(`${failed.length} not moved: ${failed.slice(0, 3).join(' · ')}${failed.length > 3 ? '…' : ''}`)
  }
  const reset = async () => {
    if (!(await toast.confirm({ title: 'Start a new check?', message: `The ${plural(codes.length, 'scan')} so far are cleared.`, confirmLabel: 'Start again' }))) return
    codesRef.current = []
    setCodes([]); setPicked({}); setOdd({}); setLog([]); box.current?.focus()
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
          <input ref={box} className="input" style={{ flex: '1 1 320px', fontSize: 16 }} defaultValue="" autoComplete="off" autoFocus
            placeholder="Scan a label, or paste many AWBs" onChange={e => setHasText(!!e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === 'Tab') { if (e.currentTarget.value.trim()) { e.preventDefault(); add(e.currentTarget.value) } } }}
            onPaste={e => { const t = e.clipboardData.getData('text'); if (/[\s,;]/.test(t.trim())) { e.preventDefault(); add(t) } }} />
          <button type="button" className="btn btn-primary" disabled={!hasText} onClick={() => { add(box.current?.value); box.current?.focus() }}>Add</button>
          <button type="button" className="btn btn-secondary" onClick={refresh}>Refresh list</button>
          {toPack.length > 0 && (
            <button type="button" className="btn btn-primary" disabled={busy === 'pack'} onClick={packScanned}>
              {busy === 'pack' ? 'Moving…' : `Move ${toPack.length} scanned to Packed`}
            </button>
          )}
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
          {found.length > 0 && (
            <span title="Scanned parcels already in Scan Order's packed log (packed earlier) are not logged again">
              <b style={{ fontSize: 22 }}>{toPack.length}</b> to move to Packed{packedBefore.length > 0 && <> · <b style={{ fontSize: 22 }}>{packedBefore.length}</b> already packed</>}
            </span>
          )}
          <span style={{ color: missing.length ? 'var(--danger)' : 'var(--success)' }}><b style={{ fontSize: 22 }}>{missing.length}</b> missing</span>
          {stray.length > 0 && <span style={{ color: 'var(--warning)' }}><b style={{ fontSize: 22 }}>{stray.length}</b> shouldn't go</span>}
        </div>
        {log.length > 0 && (
          <div className="scan-log">
            {log.map((e, i) => (
              <div key={e.key} className={`scan-log-row scan-log-${e.kind}`} style={i ? { opacity: 0.7 } : undefined}>
                <Icon name={e.kind === 'ok' ? 'check' : e.kind === 'dup' ? 'info' : 'alert'} size={14} />
                <b className="ship-mono">{e.code}</b><span>{e.text}</span>
              </div>
            ))}
          </div>
        )}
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
                    <td data-label="Order · AWB" className="cell-primary">{parcelRef(p) || '—'}
                      {p.priority && <span className="status-badge cancelled" style={{ marginLeft: 6 }}>Priority</span>}
                      <div className="packed-sub ship-mono">{p.awb}{otherOrder(p) ? ` · ${otherOrder(p)}` : ''}</div></td>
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
