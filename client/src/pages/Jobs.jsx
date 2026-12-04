import { useEffect, useMemo, useRef, useState } from 'react'
import { useApi, useAuth } from '../App'
import { useToast } from '../components/Toast'
import Icon from '../components/Icon'

// What each kind of job is, at a glance.
const KIND = {
  ticket_review: { icon: 'spark', tone: 'violet', label: 'AI ticket review' },
  ticket_resolver: { icon: 'check', tone: 'green', label: 'Auto-close tickets' },
  chat_cleanup: { icon: 'whatsapp', tone: 'blue', label: 'WhatsApp clean-up' },
}
const kindOf = (k) => KIND[k] || (String(k).startsWith('shipping_') ? { icon: 'truck', tone: 'blue', label: 'Shipping' } : { icon: 'activity', tone: 'violet', label: k })

// The counters a job keeps, in the order and colours they read best.
const STAT = {
  closed: { label: 'Closed', tone: 'green' }, updated: { label: 'Customers updated', tone: 'blue' }, kept: { label: 'Kept for the team', tone: 'grey' },
  ok: { label: 'Done', tone: 'green' }, failed: { label: 'Failed', tone: 'red' }, errors: { label: 'Errors', tone: 'red' }, open: { label: 'Still open', tone: 'grey' },
}
const STATUS = {
  running: { label: 'Running', cls: 'run' }, done: { label: 'Done', cls: 'ok' }, done_with_errors: { label: 'Done with errors', cls: 'warn' },
  failed: { label: 'Failed', cls: 'bad' }, interrupted: { label: 'Interrupted', cls: 'muted' },
}

const clock = (v) => (v ? new Date(v).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : '')
const when = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '')
function span(ms) {
  if (!(ms > 0)) return '0s'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

function Ring({ pct, tone }) {
  const r = 34, c = 2 * Math.PI * r
  return (
    <svg className={`job-ring tone-${tone}`} viewBox="0 0 84 84" aria-hidden="true">
      <circle cx="42" cy="42" r={r} className="track" />
      <circle cx="42" cy="42" r={r} className="fill" strokeDasharray={c} strokeDashoffset={c * (1 - pct / 100)} />
      <text x="42" y="47" textAnchor="middle">{Math.round(pct)}%</text>
    </svg>
  )
}

function Stats({ stats }) {
  const order = Object.keys(STAT)
  const rank = (k) => (order.indexOf(k) + 1) || 99
  const keys = Object.keys(stats || {}).filter(k => stats[k] > 0).sort((a, b) => rank(a) - rank(b))
  if (!keys.length) return null
  return (
    <div className="job-stats">
      {keys.map(k => <span key={k} className={`job-chip tone-${STAT[k]?.tone || 'grey'}`}><b>{stats[k]}</b> {STAT[k]?.label || k}</span>)}
    </div>
  )
}

function Log({ log, live }) {
  const items = [...(log || [])].filter(l => l.text).reverse()
  if (!items.length) return null
  return (
    <ul className={`job-log${live ? ' live' : ''}`}>
      {items.slice(0, live ? 8 : 40).map((l, i) => (
        <li key={`${l.at}-${i}`} className={`tone-${STAT[l.tone]?.tone || (l.tone === 'failed' ? 'red' : 'grey')}`}>
          <span className="dot" /><span className="t">{clock(l.at)}</span><span className="x">{l.text}</span>
        </li>
      ))}
    </ul>
  )
}

/** A job running now: ring, bar, what it is on, counters and the live feed. */
function LiveJob({ job, now }) {
  const k = kindOf(job.kind)
  const pct = job.total ? Math.min(100, (job.done / job.total) * 100) : 0
  const elapsed = now - new Date(job.started_at).getTime()
  const eta = job.done > 0 && job.total > job.done ? (elapsed / job.done) * (job.total - job.done) : null
  return (
    <article className={`job-live tone-${k.tone}`}>
      <div className="job-live-head">
        <Ring pct={pct} tone={k.tone} />
        <div className="job-live-title">
          <div className="job-kind"><Icon name={k.icon} size={14} /> {k.label}<span className="job-pulse" /></div>
          <h3>{job.title}</h3>
          <p>{job.total ? `${job.done} of ${job.total}` : `${job.done} done`} · {span(elapsed)} so far{eta ? ` · about ${span(eta)} left` : ''} · started by {String(job.actor || 'Automatic').split('@')[0]}</p>
        </div>
      </div>
      <div className="job-bar"><div style={{ width: `${job.total ? pct : 100}%` }} className={job.total ? '' : 'indeterminate'} /></div>
      {job.current && <div className="job-now"><span className="spinner-dot" />{job.current}</div>}
      <Stats stats={job.stats} />
      <Log log={job.log} live />
    </article>
  )
}

function PastJob({ job }) {
  const [open, setOpen] = useState(false)
  const k = kindOf(job.kind)
  const st = STATUS[job.status] || STATUS.done
  const took = job.finished_at ? new Date(job.finished_at) - new Date(job.started_at) : 0
  const hasLog = (job.log || []).some(l => l.text)
  return (
    <div className={`job-row${open ? ' open' : ''}`}>
      <button type="button" className="job-row-main" onClick={() => hasLog && setOpen(o => !o)} disabled={!hasLog}>
        <span className={`job-icon tone-${k.tone}`}><Icon name={k.icon} size={15} /></span>
        <span className="job-row-title"><b>{job.title}</b><em>{job.summary || (job.total ? `${job.done} of ${job.total}` : '')}</em><Stats stats={job.stats} /></span>
        <span className={`job-status ${st.cls}`}>{st.label}</span>
        <span className="job-row-when">{when(job.started_at)}<em>{took ? span(took) : ''}{job.actor && job.actor !== 'Automatic' ? ` · ${String(job.actor).split('@')[0]}` : ''}</em></span>
        {hasLog && <Icon name="chevronDown" size={16} />}
      </button>
      {open && <Log log={job.log} />}
    </div>
  )
}

export default function Jobs() {
  const apiFetch = useApi()
  const toast = useToast()
  const { user } = useAuth()
  const isAdmin = ['owner', 'admin'].includes(user?.role)
  const [data, setData] = useState(null)
  const [runnable, setRunnable] = useState([])
  const [hours, setHours] = useState(48)
  const [now, setNow] = useState(Date.now())
  const [starting, setStarting] = useState(null)
  const alive = useRef(true)

  const load = async () => {
    const r = await apiFetch(`/api/jobs?hours=${hours}`)
    if (alive.current && r && !r.error) setData(r)
  }
  // Fast while something runs, slow when all is quiet.
  const running = data?.running?.length || 0
  useEffect(() => {
    alive.current = true
    load()
    const t = setInterval(load, running ? 2000 : 10000)
    return () => { alive.current = false; clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hours, running])
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t) }, [])
  useEffect(() => { apiFetch('/api/jobs/runnable').then(r => r && !r.error && setRunnable(r.runnable || [])) }, [apiFetch])

  const start = async (kind) => {
    setStarting(kind)
    const r = await apiFetch(`/api/jobs/run/${kind}`, { method: 'POST' })
    setStarting(null)
    if (!r || r.error) return toast.error(r?.error || 'Could not start it')
    toast.success('Started. It shows here in a moment.')
    setTimeout(load, 1200)
  }

  const totals = useMemo(() => {
    const recent = data?.recent || []
    const day = recent.filter(j => Date.now() - new Date(j.started_at) < 864e5)
    return {
      running, today: day.length,
      problems: recent.filter(j => ['failed', 'done_with_errors'].includes(j.status)).length,
      closed: day.reduce((n, j) => n + (j.stats?.closed || 0), 0),
    }
  }, [data, running])

  return (
    <div className="page-enter jobs-page">
      <div className="page-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16, flexWrap: 'wrap' }}>
        <div>
          <h1>Jobs</h1>
          <p>Background work as it happens: the AI ticket review, auto-closing tickets and Delhivery runs.</p>
        </div>
        {isAdmin && runnable.length > 0 && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {runnable.map(r => (
              <button key={r.kind} type="button" className="btn btn-secondary" disabled={!!starting || data?.running?.some(j => j.kind === r.kind)} onClick={() => start(r.kind)}>
                <Icon name={kindOf(r.kind).icon} size={15} /> {starting === r.kind ? 'Starting…' : r.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="job-kpis">
        <div className={`job-kpi${totals.running ? ' hot' : ''}`}><b>{totals.running}</b><span>Running now</span></div>
        <div className="job-kpi"><b>{totals.today}</b><span>Finished today</span></div>
        <div className="job-kpi"><b>{totals.closed}</b><span>Tickets closed today</span></div>
        <div className={`job-kpi${totals.problems ? ' warn' : ''}`}><b>{totals.problems}</b><span>With errors ({hours}h)</span></div>
      </div>

      {!data ? <div className="loader"><div className="spinner" /></div> : (
        <>
          <h2 className="job-section">Running now</h2>
          {data.running.length ? (
            <div className="job-live-grid">{data.running.map(j => <LiveJob key={j.id} job={j} now={now} />)}</div>
          ) : (
            <div className="job-idle"><Icon name="check" size={18} /> Nothing running right now. The AI ticket review runs every hour, auto-close every 30 minutes.</div>
          )}

          <div className="job-section-row">
            <h2 className="job-section">Recent</h2>
            <select className="input" style={{ width: 'auto' }} value={hours} onChange={e => setHours(Number(e.target.value))}>
              <option value={24}>Last 24 hours</option><option value={48}>Last 2 days</option><option value={168}>Last 7 days</option>
            </select>
          </div>
          {data.recent.length ? <div className="job-list">{data.recent.map(j => <PastJob key={j.id} job={j} />)}</div>
            : <div className="empty-state"><h3>No jobs in this period</h3></div>}
        </>
      )}
    </div>
  )
}
