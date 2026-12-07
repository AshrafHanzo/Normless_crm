import { useState, useEffect, useRef, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { useApi } from '../../App'
import { useToast } from '../../components/Toast'

const dateOf = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '')
const stageOf = (r) => (r.status === 'Cancelled' ? 'cancelled' : r.status === 'Closed' ? 'closed' : r.progress === 'In Progress' ? 'in_progress' : 'pending')
const STAGES = [['pending', 'Pending'], ['in_progress', 'In progress'], ['closed', 'Closed'], ['cancelled', 'Cancelled']]
const PILL = { pending: 'open', in_progress: 'progress', closed: 'done', cancelled: 'cancelled' }

/**
 * The customer's other tickets (same order, phone or email), each with its stage changeable in
 * place and, for an open one asking for the same thing, "Close as duplicate": it is closed with a
 * note on both tickets and the customer is told updates come on this one.
 */
export default function RelatedTickets({ ticket, canEdit, onChanged }) {
  const apiRef = useRef(null)
  apiRef.current = useApi()
  const toast = useToast()
  const [rows, setRows] = useState(null)
  const [busy, setBusy] = useState(null)
  const [showClosed, setShowClosed] = useState(false)

  const load = useCallback(async () => {
    const r = await apiRef.current(`/api/support/tickets/${ticket.id}/related`)
    setRows(r && !r.error ? r.related : [])
  }, [ticket.id])
  useEffect(() => { load() }, [load])

  const stage = async (r, value) => {
    setBusy(r.id)
    const res = await apiRef.current(`/api/support/tickets/${r.id}/stage`, { method: 'POST', body: JSON.stringify({ stage: value }) })
    setBusy(null)
    if (!res || res.error) return toast.error(res?.error || 'Could not change it')
    toast.success(`${r.ref} is now ${STAGES.find(s => s[0] === value)[1]}`)
    load(); onChanged?.()
  }
  const duplicate = async (r) => {
    if (!(await toast.confirm({
      title: `Close ${r.ref} as a duplicate?`,
      message: `${r.ref} is closed (cancelled) with a note on both tickets, and the customer is told it was a duplicate and that updates come on this ticket.`,
      confirmLabel: 'Close as duplicate', danger: true,
    }))) return
    setBusy(r.id)
    const res = await apiRef.current(`/api/support/tickets/${r.id}/duplicate`, { method: 'POST', body: JSON.stringify({ of: ticket.id }) })
    setBusy(null)
    if (!res || res.error) return toast.error(res?.error || 'Could not close it')
    toast.success(`${r.ref} closed as a duplicate. The customer is told.`)
    load(); onChanged?.()
  }

  if (!rows) return null
  if (!rows.length) return null
  const open = rows.filter(r => !['Closed', 'Cancelled'].includes(r.status))
  const shown = showClosed ? rows : open
  const dups = open.filter(r => r.duplicate).length

  return (
    <section className="tk-card">
      <div className="tk-card-head">
        <h3>Related tickets</h3>
        <span className="tk-card-sub">{open.length} open of {rows.length} · same order, phone or email{dups ? ` · ${dups} look like duplicates` : ''}</span>
        <span className="tk-spacer" />
        {rows.length > open.length && (
          <button type="button" className="mini-btn" onClick={() => setShowClosed(v => !v)}>{showClosed ? 'Hide closed' : `Show closed (${rows.length - open.length})`}</button>
        )}
      </div>
      {!shown.length && <p className="packed-sub" style={{ margin: 0 }}>No other open tickets for this customer.</p>}
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {shown.map((r, i) => {
          const st = stageOf(r)
          return (
            <div key={r.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) 150px auto', gap: 12, alignItems: 'center', padding: '10px 0', borderTop: i ? '1px solid var(--border)' : 'none' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
                  <Link to={`/support?focus=${r.id}`} className="ship-mono"><b>{r.ref}</b></Link>
                  <span>{r.reason || r.nature || '—'}</span>
                  <span className={`tk-pill ${PILL[st]}`}>{STAGES.find(s => s[0] === st)[1]}</span>
                  {r.duplicate && <span className="tk-pill top">Looks like a duplicate</span>}
                  {r.priority === 'Top' && st !== 'closed' && st !== 'cancelled' && <span className="tk-pill top">Top priority</span>}
                </div>
                <div className="packed-sub" style={{ margin: '3px 0 0', maxWidth: 'none' }}>
                  {[r.order_number || 'no order', r.same_order ? null : 'other order', r.source, `raised ${dateOf(r.raised_on)}`, r.action, r.assigned_to ? `with ${String(r.assigned_to).split('@')[0]}` : null].filter(Boolean).join(' · ')}
                </div>
                {r.request && <div className="packed-sub" style={{ margin: '2px 0 0', maxWidth: 'none' }}>“{r.request}”</div>}
              </div>
              <select className="input" value={st} disabled={!canEdit || busy === r.id} onChange={e => stage(r, e.target.value)} aria-label={`Stage of ${r.ref}`}>
                {STAGES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
              <div style={{ width: 150, textAlign: 'right' }}>
                {canEdit && !['closed', 'cancelled'].includes(st) && !['Closed', 'Cancelled'].includes(ticket.status) && (
                  <button type="button" className={`btn btn-sm ${r.duplicate ? 'btn-danger' : 'btn-secondary'}`} disabled={busy === r.id} onClick={() => duplicate(r)}>
                    {busy === r.id ? 'Working…' : 'Close as duplicate'}
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
