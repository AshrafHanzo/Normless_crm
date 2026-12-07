import { useState, useEffect, useRef } from 'react'
import { useApi } from '../../App'

const when = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '')
const who = (u) => (!u ? 'Automatic' : u === 'ai-agent' ? 'AI agent' : String(u).split('@')[0])

const FIELD = {
  status: 'Ticket', progress: 'Work', action: 'Action', assigned_to: 'With', priority: 'Priority', nature: 'Request',
  reason: 'Why', forward_awb: 'Forward AWB', return_awb: 'Return AWB', payment_status: 'Replacement paid',
  refund_status: 'Refund', replacement_status: 'Replacement', courier_status: 'Delhivery case', courier_ref: 'Delhivery ticket no.', no_repeat: "Don't let the AI raise this again",
}
const nice = (field, v) => {
  if (v == null || v === '') return field === 'priority' ? 'Normal' : '—'
  if (field === 'assigned_to') return String(v).split('@')[0]
  if (field === 'replacement_status') return { waiting_qc: 'held for QC', sent: 'sent', dropped: 'dropped' }[v] || v
  if (field === 'refund_status') return String(v).replace(/^proposed/, 'proposed').replace(/^done/, 'refunded')
  return v
}

function Change({ c }) {
  if (c.field === 'customer_message') return <div className="tk-change">Message to the customer: “{c.new_value}”</div>
  if (c.field === 'courier_reply') return <div className="tk-change">Delhivery replied: “{c.new_value}”</div>
  if (c.field === 'ready') return <div className="tk-change">{c.new_value === 'rto' ? 'RTO parcel back with us: ready to act' : 'Return reached us: ready to act'}</div>
  return (
    <div className="tk-change">
      {FIELD[c.field] || c.field}: {c.old_value != null && c.old_value !== '' && <><span className="tk-old">{nice(c.field, c.old_value)}</span> → </>}<b>{nice(c.field, c.new_value)}</b>
    </div>
  )
}

/** Everything that happened to the ticket, newest first. Reloads when `version` changes. */
export default function TicketHistory({ ticketId, version }) {
  const apiRef = useRef(null)
  apiRef.current = useApi()
  const [events, setEvents] = useState(null)
  useEffect(() => {
    let live = true
    apiRef.current(`/api/support/tickets/${ticketId}/history`).then(r => { if (live) setEvents(r && !r.error ? r.events : []) })
    return () => { live = false }
  }, [ticketId, version])

  if (!events) return <p className="packed-sub" style={{ margin: 0 }}>Loading…</p>
  if (!events.length) return <p className="packed-sub" style={{ margin: 0 }}>Nothing yet.</p>
  return (
    <ol className="tk-timeline">
      {events.map((e, i) => (
        <li key={i}>
          <div className="tk-when">{when(e.at)} · {who(e.by)}</div>
          {e.kind === 'raised'
            ? <div className="tk-change">Ticket raised{e.text ? `: ${e.text}` : ''}</div>
            : e.changes.map((c, k) => <Change key={k} c={c} />)}
        </li>
      ))}
    </ol>
  )
}
