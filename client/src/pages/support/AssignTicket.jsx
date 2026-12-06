import { useState, useEffect, useRef } from 'react'
import { useApi, useAuth } from '../../App'
import { useToast } from '../../components/Toast'

const short = (u) => String(u || '').split('@')[0]

/**
 * Who the ticket is with, and moving it to someone else. Saved at once (not with the ticket's Save),
 * with a note on the ticket and a notification to the person it moves to.
 */
export default function AssignTicket({ ticket, canEdit, onSaved }) {
  const apiRef = useRef(null)
  apiRef.current = useApi()
  const toast = useToast()
  const { user } = useAuth()
  const [team, setTeam] = useState([])
  const [who, setWho] = useState(ticket?.assigned_to || '')
  const [why, setWhy] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    apiRef.current('/api/support/team').then(r => { if (r && !r.error) setTeam(r.team || []) })
  }, [])

  const move = async (to) => {
    setBusy(true)
    const r = await apiRef.current(`/api/support/tickets/${ticket.id}/assign`, { method: 'POST', body: JSON.stringify({ to, note: why }) })
    setBusy(false)
    if (!r || r.error) { setWho(ticket?.assigned_to || ''); return toast.error(r?.error || 'Could not move the ticket') }
    setWho(to); setWhy('')
    toast.success(!to ? 'Unassigned' : to === user?.username ? 'It\'s with you now' : `Moved to ${short(to)}. They are notified.`)
    onSaved?.(r.ticket)
  }

  const changed = who !== (ticket?.assigned_to || '')
  return (
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
      <div className="input-group" style={{ flex: '1 1 220px', maxWidth: 320, marginBottom: 0 }}>
        <label>With <span className="label-hint">who handles it</span></label>
        <select value={who} disabled={!canEdit || busy} onChange={e => setWho(e.target.value)}>
          <option value="">Nobody yet</option>
          {team.map(u => <option key={u.username} value={u.username}>{u.name}{u.username === user?.username ? ' (me)' : ''}</option>)}
        </select>
      </div>
      {changed && (
        <div className="input-group" style={{ flex: '1 1 220px', marginBottom: 0 }}>
          <label>Note for them <span className="label-hint">optional</span></label>
          <input value={why} disabled={busy} placeholder="e.g. customer wants a call back" onChange={e => setWhy(e.target.value)} />
        </div>
      )}
      {canEdit && changed && (
        <div style={{ flex: '0 0 auto', paddingBottom: 2 }}>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => move(who)}>
            {busy ? 'Moving…' : who ? `Move to ${short(who)}` : 'Unassign'}</button>
        </div>
      )}
      {canEdit && !changed && who !== user?.username && (
        <div style={{ flex: '0 0 auto', paddingBottom: 2 }}>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => move(user?.username)}>Take it</button>
        </div>
      )}
    </div>
  )
}
