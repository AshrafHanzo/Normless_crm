/**
 * Background jobs, live: anything that works through a list in the background (the AI ticket
 * review, the ticket auto-close, a shipping run…) reports its progress here, and the Jobs page
 * shows it as it happens — how far it got, what it is on now, what it decided, and how it ended.
 *
 *   const job = await jobs.start('ticket_review', 'AI ticket review', { actor, total: 40 });
 *   job.now('Reading CS-0123');                       // what it is doing right now
 *   job.step('CS-0123 closed: delivered', 'closed');  // one item done, counted under "closed"
 *   await job.finish('12 closed, 20 updated');        // or job.fail(err)
 *
 * Writes are batched (at most about once a second), so a fast job costs little.
 */

const db = require('../db/connection');

const LOG_MAX = 60;
const FLUSH_MS = 800;

let ready = null;
function ensureSchema() {
    if (!ready) {
        ready = (async () => {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS bg_jobs (
                    id INTEGER PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
                    kind TEXT NOT NULL,
                    title TEXT NOT NULL,
                    actor TEXT,
                    status TEXT NOT NULL DEFAULT 'running',   -- running | done | done_with_errors | failed | interrupted
                    total INTEGER DEFAULT 0,
                    done INTEGER DEFAULT 0,
                    stats JSONB DEFAULT '{}',                 -- { closed: 3, updated: 9, ... }
                    current TEXT,
                    log JSONB DEFAULT '[]',                   -- newest last: [{ at, text, tone }]
                    summary TEXT,
                    started_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
                    finished_at TIMESTAMPTZ
                );
                CREATE INDEX IF NOT EXISTS bg_jobs_started_idx ON bg_jobs (started_at DESC);
            `);
            // A job still "running" from before a restart died with that process.
            await db.query(`UPDATE bg_jobs SET status = 'interrupted', finished_at = updated_at, current = NULL,
                                   summary = COALESCE(summary, 'Stopped when the server restarted')
                             WHERE status = 'running'`);
        })().catch(err => { ready = null; throw err; });
    }
    return ready;
}

// Outcomes that count as failures, for the job's final status.
const BAD = new Set(['failed', 'error', 'errors']);

async function start(kind, title, { actor = 'Automatic', total = 0 } = {}) {
    await ensureSchema();
    const id = (await db.query(
        `INSERT INTO bg_jobs (kind, title, actor, total) VALUES ($1,$2,$3,$4) RETURNING id`, [kind, title, actor, total])).rows[0].id;
    const state = { total, done: 0, stats: {}, current: null, log: [] };
    let timer = null;
    let closed = false;

    const flush = async () => {
        timer = null;
        await db.query(
            `UPDATE bg_jobs SET total = $2, done = $3, stats = $4, current = $5, log = $6, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
            [id, state.total, state.done, JSON.stringify(state.stats), state.current, JSON.stringify(state.log.slice(-LOG_MAX))]).catch(() => {});
    };
    const later = () => { if (!timer && !closed) timer = setTimeout(flush, FLUSH_MS); };
    const addLog = (text, tone) => { state.log.push({ at: new Date().toISOString(), text: String(text).slice(0, 400), tone: tone || null }); };

    return {
        id,
        setTotal(n) { state.total = Math.max(0, Number(n) || 0); later(); },
        now(text) { state.current = text ? String(text).slice(0, 200) : null; later(); },
        log(text, tone) { addLog(text, tone); later(); },
        count(key, n = 1) { state.stats[key] = (state.stats[key] || 0) + n; later(); },
        /** One item finished: counted, logged, and the bar moves on. */
        step(text, outcome = null) {
            state.done += 1;
            if (outcome) state.stats[outcome] = (state.stats[outcome] || 0) + 1;
            if (text) addLog(text, outcome);
            later();
        },
        async finish(summary = '', { status } = {}) {
            closed = true;
            if (timer) clearTimeout(timer);
            const bad = Object.entries(state.stats).some(([k, v]) => BAD.has(k) && v > 0);
            await db.query(
                `UPDATE bg_jobs SET status = $2, total = $3, done = $4, stats = $5, current = NULL, log = $6, summary = $7,
                        updated_at = CURRENT_TIMESTAMP, finished_at = CURRENT_TIMESTAMP WHERE id = $1`,
                [id, status || (bad ? 'done_with_errors' : 'done'), Math.max(state.total, state.done), state.done,
                    JSON.stringify(state.stats), JSON.stringify(state.log.slice(-LOG_MAX)), summary || null]).catch(() => {});
        },
        async fail(err) {
            addLog(`Stopped: ${err?.message || err}`, 'failed');
            await this.finish(String(err?.message || err).slice(0, 300), { status: 'failed' });
        },
    };
}

const SHIP_KIND = { create: 'Create AWBs', recreate: 'Re-create AWBs', cancel: 'Cancel AWBs', pickup: 'Book pickup', ndr: 'Failed deliveries', sync: 'Delhivery tracking sync', edit: 'Edit shipments' };

/** Running jobs and the recent ones, newest first, with the shipping runs alongside. */
async function list({ hours = 48 } = {}) {
    await ensureSchema();
    const own = (await db.query(
        `SELECT id, kind, title, actor, status, total, done, stats, current, log, summary, started_at, updated_at, finished_at
           FROM bg_jobs WHERE status = 'running' OR started_at > now() - ($1 || ' hours')::interval
          ORDER BY started_at DESC LIMIT 80`, [String(hours)])).rows.map(j => ({ ...j, source: 'jobs' }));
    const ship = (await db.query(
        `SELECT id, kind, title, actor, status, total, ok, failed, summary, errors, started_at, finished_at
           FROM shipping_jobs WHERE (status = 'running' OR started_at > now() - ($1 || ' hours')::interval)
            -- The tracking sync runs every half hour: listed only when something went wrong.
            AND NOT (kind = 'sync' AND status = 'done')
          ORDER BY started_at DESC LIMIT 60`, [String(hours)]).catch(() => ({ rows: [] }))).rows
        // Shipping jobs only record their totals at the end; a "running" one hours old died in a restart.
        .map(j => {
            const stale = j.status === 'running' && Date.now() - new Date(j.started_at).getTime() > 3 * 3600_000;
            const errs = Array.isArray(j.errors) ? j.errors : [];
            return {
                id: `s${j.id}`, kind: `shipping_${j.kind}`, title: j.title || SHIP_KIND[j.kind] || j.kind, actor: j.actor,
                status: stale ? 'interrupted' : j.status, total: j.total || 0, done: (j.ok || 0) + (j.failed || 0),
                stats: { ok: j.ok || 0, failed: j.failed || 0 }, current: null,
                log: errs.slice(0, 20).map(e => ({ at: j.finished_at, text: `${e.order_number || e.awb || ''} ${e.error || ''}`.trim(), tone: 'failed' })),
                summary: stale ? 'Stopped when the server restarted' : j.summary, started_at: j.started_at, updated_at: j.finished_at || j.started_at,
                finished_at: j.finished_at || (stale ? j.started_at : null), source: 'shipping',
            };
        });
    const all = [...own, ...ship].sort((a, b) => new Date(b.started_at) - new Date(a.started_at));
    return { running: all.filter(j => j.status === 'running'), recent: all.filter(j => j.status !== 'running').slice(0, 60) };
}

async function runningCount() {
    await ensureSchema();
    const a = (await db.query(`SELECT COUNT(*)::int n FROM bg_jobs WHERE status = 'running'`)).rows[0].n;
    const b = (await db.query(`SELECT COUNT(*)::int n FROM shipping_jobs WHERE status = 'running' AND started_at > now() - interval '3 hours'`).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n;
    return a + b;
}

module.exports = { start, list, runningCount, ensureSchema };
