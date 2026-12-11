import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useApi, useAuth } from '../App'
import { useToast } from '../components/Toast'
import Icon from '../components/Icon'

const when = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '')
const dayLabel = (v) => new Date(v).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
const muted = { color: 'var(--text-muted)', fontSize: 12.5, margin: 0 }

// The groups a preview is read in, most consequential first.
const GROUPS = [
  { key: 'change', label: 'Change the shipment details', test: (i) => i.do?.length && i.decision !== 'keep' },
  { key: 'close', label: 'Close', test: (i) => i.decision === 'close' },
  { key: 'update', label: 'Send an update, ticket stays open', test: (i) => i.decision === 'update' },
  { key: 'keep', label: 'Leave for the team', test: (i) => i.decision === 'keep' },
  { key: 'error', label: 'Could not be read', test: (i) => i.decision === 'error' },
]
const groupOf = (i) => GROUPS.find(g => g.test(i))?.key || 'keep'
const changeWords = (d) => (d.tool === 'change_size' ? `${d.product || 'Size'} ${d.from_size || ''} → ${d.to_size}` : 'New delivery address')

function Line({ item, picked, onPick, canPick }) {
  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '10px 14px', borderTop: '1px solid var(--border)' }}>
      {canPick ? <input type="checkbox" checked={picked} onChange={onPick} aria-label={`Include ${item.ref}`} style={{ marginTop: 3 }} /> : <span style={{ width: 13 }} />}
      <div style={{ minWidth: 0, flex: 1, fontSize: 13 }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline' }}>
          {item.id ? <Link to={`/support?focus=${item.id}`}><b>{item.ref}</b></Link> : <b>{item.ref}</b>}
          <span style={muted}>{[item.order, item.reason].filter(Boolean).join(' · ')}</span>
        </div>
        {item.do?.length > 0 && <div><b>{item.do.map(changeWords).join(', ')}</b></div>}
        {item.note && <div style={{ color: 'var(--text-secondary)' }}>{item.note}</div>}
        {item.message && <div style={{ marginTop: 4, padding: '6px 10px', borderRadius: 8, background: 'var(--surface-hover)' }}>
          <span style={muted}>Customer gets: </span>{item.message}</div>}
      </div>
    </div>
  )
}

/** Fourteen days of closed tickets: all of them, and the AI agent's share. */
function Days({ days }) {
  const max = Math.max(1, ...days.map(d => d.all))
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height: 120 }}>
        {days.map(d => (
          <div key={d.day} title={`${dayLabel(d.day)}: ${d.ai} by the AI agent of ${d.all} closed`} style={{ flex: 1, height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', gap: 4 }}>
            <span style={{ ...muted, fontSize: 11 }}>{d.all || ''}</span>
            <div style={{ width: '100%', maxWidth: 34, height: `${(d.all / max) * 80}%`, background: 'var(--border)', borderRadius: 4, display: 'flex', alignItems: 'flex-end', overflow: 'hidden' }}>
              <div style={{ width: '100%', height: d.all ? `${(d.ai / d.all) * 100}%` : 0, background: 'var(--primary)' }} />
            </div>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <span style={muted}>{days.length ? dayLabel(days[0].day) : ''}</span>
        <span style={muted}>Coloured: closed by the AI agent · grey: by the team</span>
        <span style={muted}>Today</span>
      </div>
    </div>
  )
}

export default function SupportAgent() {
  const apiFetch = useApi()
  const toast = useToast()
  const { user } = useAuth()
  const canAct = ['owner', 'admin'].includes(user?.role)
  const [o, setO] = useState(null)
  const [plan, setPlan] = useState(null)
  const [off, setOff] = useState(() => new Set())   // preview lines unticked
  const [open, setOpen] = useState({ change: true, close: true, update: true })
  const [tab, setTab] = useState('team')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const [a, b] = await Promise.all([apiFetch('/api/support/ai/overview'), apiFetch('/api/support/ai/plan')])
    if (a && !a.error) setO(a)
    else if (a?.error) toast.error(a.error)
    if (b && !b.error) setPlan(b.plan)
  }, [])   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load() }, [load])

  const working = plan?.status === 'preparing' || plan?.status === 'applying'
  useEffect(() => {
    if (!working) return
    const timer = setInterval(load, 3000)
    return () => clearInterval(timer)
  }, [working, load])

  const post = async (path, body, done, method = 'POST') => {
    setBusy(true)
    const r = await apiFetch(`/api/support/ai/${path}`, { method, body: JSON.stringify(body || {}) })
    setBusy(false)
    if (!r || r.error) { toast.error(r?.error || 'That did not work'); return null }
    if (done) toast.success(done)
    await load()
    return r
  }

  const items = plan?.items || []
  const grouped = useMemo(() => GROUPS.map(g => ({ ...g, items: items.filter(i => groupOf(i) === g.key) })).filter(g => g.items.length), [plan])   // eslint-disable-line react-hooks/exhaustive-deps
  const ready = plan?.status === 'ready'
  const actionable = items.filter(i => i.decision === 'close' || i.decision === 'update')
  const chosen = actionable.filter(i => !off.has(i.key))
  const messages = chosen.filter(i => i.message).length
  const closing = chosen.filter(i => i.decision === 'close').length
  const toggle = (keys, on) => setOff(s => { const n = new Set(s); keys.forEach(k => (on ? n.delete(k) : n.add(k))); return n })

  const approve = async () => {
    const ok = await toast.confirm({ title: 'Approve the AI agent?', confirmLabel: 'Approve',
      message: `It will close ${closing} ticket${closing === 1 ? '' : 's'}, send ${chosen.length - closing} update${chosen.length - closing === 1 ? '' : 's'} without closing, and message customers ${messages} time${messages === 1 ? '' : 's'}.` })
    if (ok) await post(`plan/${plan.id}/apply`, { keys: chosen.map(i => i.key) }, 'Approved. The AI agent is working on it.')
  }

  const c = o?.counts
  const kpis = [
    { label: 'Open tickets', value: c?.open }, { label: 'Waiting for the team', value: c?.needs_team },
    { label: 'Closed by AI today', value: c?.closed_today }, { label: 'Closed by AI, last 7 days', value: c ? `${c.closed_week} of ${c.all_closed_week}` : null },
  ]

  return (
    <div className="page-enter">
      <div className="dash-toolbar">
        <div>
          <h1>AI support agent</h1>
          <p style={{ color: 'var(--text-muted)' }}>Preview what it would do with the open tickets, approve it, and see what it has done</p>
        </div>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <Link className="btn btn-secondary" to="/support">Back to tickets</Link>
          {canAct && <button type="button" className="btn btn-primary" disabled={busy || working} onClick={() => { setOff(new Set()); post('preview') }}>
            <Icon name="spark" size={15} /> {plan?.status === 'preparing' ? 'Reading tickets…' : 'Run AI review'}</button>}
        </div>
      </div>

      <div className="kpi-grid">
        {kpis.map(k => (
          <div className="kpi-card" key={k.label}>
            <div className="kpi-value">{k.value ?? '—'}</div>
            <div className="kpi-label">{k.label}</div>
          </div>
        ))}
      </div>

      {o && (
        <label className="ship-card" style={{ display: 'flex', gap: 10, alignItems: 'center', cursor: canAct ? 'pointer' : 'default' }}>
          <input type="checkbox" checked={o.auto} disabled={!canAct || busy}
            onChange={e => post('auto', { auto: e.target.checked }, e.target.checked ? 'It now runs by itself.' : 'It now waits for your approval.', 'PUT')} />
          <span style={{ fontSize: 13 }}><b>Run by itself</b> <span style={muted}>
            {o.auto ? 'It closes and answers tickets every 30 to 60 minutes without asking. Untick to approve each run yourself.' : 'Nothing is done until you run a review here and approve it.'}</span></span>
        </label>
      )}

      {plan && (
        <section className="ship-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div style={{ padding: '14px 16px', display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ flex: 1, minWidth: 220 }}>
              <h3 style={{ fontSize: 15, margin: 0 }}>
                {plan.status === 'preparing' ? `Reading tickets${plan.total ? `: ${plan.done} of ${plan.total}` : '…'}`
                  : plan.status === 'ready' ? 'What it would do' : plan.status === 'applying' ? 'Doing what you approved…'
                    : plan.status === 'applied' ? 'Done' : 'The review did not finish'}
              </h3>
              <p style={muted}>
                {plan.status === 'preparing' ? 'Nothing changes and nobody is messaged yet. This takes a few minutes.'
                  : plan.status === 'ready' ? `Run ${when(plan.created_at)} · nothing has changed yet. Untick what you don't want.`
                    : plan.status === 'applied' ? `${plan.result?.closed || 0} closed, ${plan.result?.updated || 0} updated, ${plan.result?.kept || 0} kept for the team${plan.result?.skipped?.length ? `, ${plan.result.skipped.length} left alone` : ''} · approved by ${String(plan.applied_by || '').split('@')[0]} ${when(plan.applied_at)}`
                      : plan.error || ''}
              </p>
              {plan.result?.skipped?.length > 0 && <p style={muted}>{plan.result.skipped.map(s => `${s.ref}: ${s.why}`).join(' · ')}</p>}
            </div>
            {ready && canAct && <>
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => post(`plan/${plan.id}/discard`)}>Discard</button>
              <button type="button" className="btn btn-primary" disabled={busy || !chosen.length} onClick={approve}>Approve {chosen.length} · {messages} message{messages === 1 ? '' : 's'}</button>
            </>}
          </div>
          {ready && !items.length && <p style={{ ...muted, padding: '0 16px 14px' }}>Nothing to do: no ticket has changed since the last review.</p>}
          {plan.status !== 'preparing' && grouped.map(g => {
            const picks = ready && canAct && (g.key === 'close' || g.key === 'update' || g.key === 'change')
            const keys = g.items.filter(i => i.decision !== 'keep').map(i => i.key)
            return (
              <div key={g.key} style={{ borderTop: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px' }}>
                  {picks ? <input type="checkbox" aria-label={`Include all: ${g.label}`} checked={keys.every(k => !off.has(k))} onChange={e => toggle(keys, e.target.checked)} /> : <span style={{ width: 13 }} />}
                  <button type="button" onClick={() => setOpen(x => ({ ...x, [g.key]: !x[g.key] }))}
                    style={{ flex: 1, textAlign: 'left', background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', font: 'inherit', fontWeight: 700, padding: 0 }}>
                    {g.label} ({g.items.length}) {open[g.key] ? '▾' : '▸'}
                  </button>
                </div>
                {open[g.key] && g.items.map(i => <Line key={i.key} item={i} canPick={picks} picked={!off.has(i.key)} onPick={e => toggle([i.key], e.target.checked)} />)}
              </div>
            )
          })}
        </section>
      )}

      {o && (
        <section className="ship-card">
          <h3 style={{ fontSize: 14, margin: '0 0 10px' }}>Tickets closed, last 14 days</h3>
          <Days days={o.days} />
        </section>
      )}

      {o && (
        <>
          <div className="scan-tabs" style={{ marginBottom: 12 }}>
            <button type="button" className={tab === 'team' ? 'active' : ''} onClick={() => setTab('team')}>Waiting for the team ({o.needs_team.length})</button>
            <button type="button" className={tab === 'done' ? 'active' : ''} onClick={() => setTab('done')}>What it did</button>
          </div>
          <div className="data-table-wrapper">
            <table className="data-table">
              <thead><tr><th>Ticket</th><th>{tab === 'team' ? 'What is needed' : 'What happened'}</th><th>When</th></tr></thead>
              <tbody>
                {(tab === 'team' ? o.needs_team : o.recent).map(r => (
                  <tr key={r.id}>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <Link to={`/support?focus=${tab === 'team' ? r.id : r.ticket_id}`}><b>{r.ref}</b></Link>
                      <div style={muted}>{r.order}</div>
                      {r.priority === 'Top' && <span className="status-badge error">Top</span>}
                    </td>
                    <td style={{ whiteSpace: 'pre-line' }}>{tab === 'team' ? <><span style={muted}>{r.reason}</span><br />{r.note}</> : r.text}</td>
                    <td style={{ ...muted, whiteSpace: 'nowrap' }}>{when(r.at)}</td>
                  </tr>
                ))}
                {!(tab === 'team' ? o.needs_team : o.recent).length && <tr><td colSpan={3} style={muted}>Nothing here.</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}
