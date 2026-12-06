import { useState, useRef } from 'react'
import { useApi } from '../../App'
import { useToast } from '../../components/Toast'
import AutoTextarea from '../../components/AutoTextarea'

const when = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit' }) : '')
const short = (u) => (u === 'ai-agent' ? 'AI agent' : String(u || '').split('@')[0])
const sub = { maxWidth: 'none', margin: 0 }

/**
 * A case raised with Delhivery's support for this ticket. The team raises it in the Delhivery
 * portal (copying the text below), records it here, and passes Delhivery's answer on to the
 * customer. While it is open the ticket sits in the "With Delhivery" tab and isn't auto-closed.
 */
export default function DelhiveryCase({ ticket, issues = [], canEdit, onSaved }) {
  const apiRef = useRef(null)
  apiRef.current = useApi()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [raising, setRaising] = useState(false)
  const [awb, setAwb] = useState(ticket.courier_awb || ticket.forward_awb || ticket.return_awb || '')
  const [issue, setIssue] = useState(ticket.courier_issue || '')
  const [details, setDetails] = useState('')
  const [theirRef, setTheirRef] = useState(ticket.courier_ref || '')
  const [tell, setTell] = useState(true)
  const [reply, setReply] = useState('')
  const [pass, setPass] = useState(true)
  const [resolve, setResolve] = useState(false)
  const open = ticket.courier_status === 'open'

  const post = async (path, body, done) => {
    setBusy(true)
    const r = await apiRef.current(`/api/support/tickets/${ticket.id}/${path}`, { method: 'POST', body: JSON.stringify(body) })
    setBusy(false)
    if (!r || r.error) return toast.error(r?.error || 'That did not work')
    toast.success(done)
    setRaising(false); setReply(''); setResolve(false)
    onSaved?.(r.ticket)
  }

  // What to paste into the Delhivery portal's complaint form.
  const complaint = [
    `AWB: ${awb || ticket.courier_awb || ''}`,
    `Order: ${ticket.order_number || ''}`,
    `Issue: ${issue || ticket.courier_issue || ''}`,
    `Customer: ${ticket.customer_name || ''}${ticket.customer_phone ? `, ${ticket.customer_phone}` : ''}`,
    (details || ticket.courier_details) ? `Details: ${details || ticket.courier_details}` : '',
  ].filter(Boolean).join('\n')
  const copy = async () => {
    try { await navigator.clipboard.writeText(complaint); toast.success('Copied: paste it into the Delhivery portal') }
    catch { toast.error('Could not copy') }
  }

  return (
    <section className="tk-card">
      <div className="tk-card-head">
        <h3>Delhivery case</h3>
        {ticket.courier_status && <span className={`tk-pill ${open ? 'progress' : 'done'}`}>{open ? 'Waiting for Delhivery' : 'Resolved'}</span>}
        <span className="tk-spacer" />
        {!ticket.courier_status && !raising && canEdit && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRaising(true)}>Raise with Delhivery</button>
        )}
        {ticket.courier_status === 'resolved' && canEdit && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => post('courier/update', { reopen: true }, 'Case reopened')}>Reopen</button>
        )}
      </div>

      {!ticket.courier_status && !raising && (
        <p className="packed-sub" style={sub}>For problems only Delhivery can answer: marked delivered but not received, lost or stuck, damaged on the way, a return they never collected. The ticket moves to the With Delhivery tab until they reply.</p>
      )}

      {raising && (
        <>
          <div className="tk-grid">
            <div className="input-group">
              <label>AWB</label>
              <input value={awb} disabled={busy} onChange={e => setAwb(e.target.value)} placeholder="AWB number" />
            </div>
            <div className="input-group">
              <label>Problem</label>
              <select value={issue} disabled={busy} onChange={e => setIssue(e.target.value)}>
                <option value="">Pick one</option>
                {issues.map(i => <option key={i} value={i}>{i}</option>)}
              </select>
            </div>
            <div className="input-group">
              <label>Delhivery's ticket no. <span className="label-hint">if you have it</span></label>
              <input value={theirRef} disabled={busy} onChange={e => setTheirRef(e.target.value)} placeholder="Can be added later" />
            </div>
          </div>
          <div className="input-group">
            <label>What to tell Delhivery</label>
            <AutoTextarea value={details} disabled={busy} minRows={2} placeholder="Customer says the parcel never reached them; no delivery call was made"
              onChange={e => setDetails(e.target.value)} />
          </div>
          <label className="tk-check">
            <input type="checkbox" checked={tell} disabled={busy} onChange={e => setTell(e.target.checked)} />
            <span>Tell the customer we've raised it with Delhivery</span>
          </label>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || !awb.trim() || !issue}
              onClick={() => post('courier', { awb, issue, details, ref: theirRef, tell_customer: tell }, 'Moved to With Delhivery')}>
              {busy ? 'Saving…' : 'Raise with Delhivery'}</button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={!awb.trim() || !issue} onClick={copy}>Copy complaint text</button>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => setRaising(false)}>Cancel</button>
          </div>
        </>
      )}

      {ticket.courier_status && (
        <>
          <p className="packed-sub" style={sub}>
            <b>{ticket.courier_issue}</b> · AWB <b className="ship-mono">{ticket.courier_awb}</b>
            {ticket.courier_ref ? <> · their ticket <b>{ticket.courier_ref}</b></> : ' · no Delhivery ticket number yet'}
            {' · '}raised {when(ticket.courier_raised_at)}{ticket.courier_raised_by ? ` by ${short(ticket.courier_raised_by)}` : ''}
          </p>
          {ticket.courier_details && <p className="packed-sub" style={sub}>Told Delhivery: {ticket.courier_details}</p>}
          {ticket.courier_reply && (
            <div style={{ borderLeft: '3px solid var(--primary)', padding: '6px 12px', fontSize: 13 }}>
              <div className="packed-sub" style={sub}>Delhivery's last reply · {when(ticket.courier_reply_at)}</div>
              {ticket.courier_reply}
            </div>
          )}
          {open && canEdit && (
            <>
              <div className="tk-grid">
                <div className="input-group">
                  <label>Delhivery's ticket no.</label>
                  <input value={theirRef} disabled={busy} onChange={e => setTheirRef(e.target.value)} />
                </div>
              </div>
              <div className="input-group">
                <label>Their reply <span className="label-hint">paste or summarise what Delhivery said</span></label>
                <AutoTextarea value={reply} disabled={busy} minRows={2} placeholder="e.g. Delivery agent confirms it was handed to a neighbour; re-attempt booked for tomorrow"
                  onChange={e => setReply(e.target.value)} />
              </div>
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                <label className="tk-check"><input type="checkbox" checked={pass} disabled={busy || !reply.trim()} onChange={e => setPass(e.target.checked)} /><span>Send this update to the customer</span></label>
                <label className="tk-check"><input type="checkbox" checked={resolve} disabled={busy} onChange={e => setResolve(e.target.checked)} /><span>Delhivery case resolved</span></label>
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-primary btn-sm" disabled={busy || (!reply.trim() && !resolve && theirRef === (ticket.courier_ref || ''))}
                  onClick={() => post('courier/update', { ref: theirRef, reply, send_to_customer: pass && !!reply.trim(), resolve },
                    resolve ? 'Saved and the Delhivery case closed' : reply.trim() && pass ? 'Saved and sent to the customer' : 'Saved')}>
                  {busy ? 'Saving…' : 'Save update'}</button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={copy}>Copy complaint text</button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  )
}
