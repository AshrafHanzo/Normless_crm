/**
 * Support → AI agent: a preview of what the ticket agents would do now, carried out only once someone
 * approves it, the switch for their hourly runs, and a view of what they have been doing.
 */
const db = require('../db/connection');
const review = require('./ticket-review');
const resolver = require('./ticket-resolver');

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

let ready = null;
const ensureSchema = () => (ready ||= db.exec(`
    CREATE TABLE IF NOT EXISTS support_ai_plans (
        id SERIAL PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP, created_by TEXT,
        status TEXT NOT NULL DEFAULT 'preparing',      -- preparing | ready | applying | applied | discarded | failed
        done INTEGER DEFAULT 0, total INTEGER DEFAULT 0, items JSONB, result JSONB, error TEXT,
        applied_at TIMESTAMPTZ, applied_by TEXT
    );
    CREATE TABLE IF NOT EXISTS support_ai_settings (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1), auto BOOLEAN NOT NULL DEFAULT TRUE, updated_by TEXT, updated_at TIMESTAMPTZ
    );
    INSERT INTO support_ai_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
`).catch(err => { ready = null; throw err; }));

/** Whether the agents run by themselves. On unless someone switched it off. */
async function autoOn() {
    await ensureSchema();
    return (await db.query('SELECT auto FROM support_ai_settings WHERE id = 1')).rows[0]?.auto !== false;
}

async function setAuto(auto, by) {
    await ensureSchema();
    await db.query('UPDATE support_ai_settings SET auto = $1, updated_by = $2, updated_at = CURRENT_TIMESTAMP WHERE id = 1', [!!auto, by || null]);
    return { auto: !!auto };
}

let preparing = false;

/** What the page shows of a plan: not the agent's working data. */
const shown = (p) => p && { ...p, items: (p.items || []).map(({ apply, ...it }) => it) };
const planRow = async (id) => (await db.query('SELECT * FROM support_ai_plans WHERE id = $1', [id])).rows[0] || null;

async function latest() {
    await ensureSchema();
    const p = (await db.query(`SELECT * FROM support_ai_plans WHERE status <> 'discarded' ORDER BY id DESC LIMIT 1`)).rows[0];
    if (!p) return null;
    // A restart in the middle leaves a plan that will never finish.
    if (p.status === 'preparing' && !preparing) { p.status = 'failed'; p.error = 'It was interrupted. Run it again.'; }
    return shown(p);
}

/** Start a preview; it is read ticket by ticket in the background and the page follows it. */
async function preview(by) {
    await ensureSchema();
    if (preparing || review.reviewing()) throw fail('The AI agent is busy with the tickets right now. Try again in a few minutes.', 409);
    preparing = true;
    let id;
    try {
        await db.query(`UPDATE support_ai_plans SET status = 'discarded' WHERE status IN ('ready', 'preparing')`);
        id = (await db.query(`INSERT INTO support_ai_plans (created_by) VALUES ($1) RETURNING id`, [by || null])).rows[0].id;
    } catch (err) { preparing = false; throw err; }
    build(id).catch(async (err) => {
        console.error('ai preview:', err.message);
        await db.query(`UPDATE support_ai_plans SET status = 'failed', error = $2 WHERE id = $1`, [id, String(err.message).slice(0, 300)]).catch(() => {});
    }).finally(() => { preparing = false; });
    return { id };
}

async function build(id) {
    // Tickets the delivered/picked-up sweep closes come first, as they would on the hour.
    const swept = (await resolver.sweep({ dry: true })).closed || [];
    const out = await review.review({
        plan: true, skip: swept.map(s => s.id),
        onProgress: (done, total) => db.query('UPDATE support_ai_plans SET done = $2, total = $3 WHERE id = $1', [id, done, total]).catch(() => {}),
    });
    if (out.busy) throw new Error('The AI agent was busy. Run it again in a few minutes.');
    if (out.error) throw new Error(out.error);
    const items = [
        ...swept.map(s => ({ id: s.id, ref: s.ref, order: s.order, reason: s.reason, decision: 'close', message: s.message, note: s.why, apply: { kind: 'sweep' } })),
        ...out.results.filter(r => !r.error),
        ...out.results.filter(r => r.error).map(r => ({ ref: r.ref, decision: 'error', note: r.error })),
    ].map((it, i) => ({ key: i, ...it }));
    await db.query(`UPDATE support_ai_plans SET status = 'ready', items = $2 WHERE id = $1 AND status = 'preparing'`, [id, JSON.stringify(items)]);
}

/** Approve: carry out the ticked lines. `keys` are the line numbers; all of them when not given. */
async function apply(id, keys, by) {
    await ensureSchema();
    if (preparing || review.reviewing()) throw fail('The AI agent is busy with the tickets right now. Try again in a few minutes.', 409);
    // A preview is applied once, and not after a day: too much will have moved.
    const p = (await db.query(
        `UPDATE support_ai_plans SET status = 'applying', applied_by = $2, applied_at = CURRENT_TIMESTAMP
          WHERE id = $1 AND status = 'ready' AND created_at > now() - interval '24 hours' RETURNING *`, [id, by || null])).rows[0];
    if (!p) throw fail('This preview was already used or is too old. Run a new one.', 409);
    const picked = Array.isArray(keys) ? new Set(keys.map(Number)) : null;
    const items = (p.items || []).filter(it => it.apply && (it.decision === 'keep' || !picked || picked.has(it.key)));
    run(p, items, by).catch(async (err) => {
        console.error('ai apply:', err.message);
        await db.query(`UPDATE support_ai_plans SET status = 'failed', error = $2 WHERE id = $1`, [id, String(err.message).slice(0, 300)]).catch(() => {});
    });
    return { id: p.id, lines: items.length };
}

async function run(p, items, by) {
    const job = await require('./jobs').start('ticket_review', 'AI agent (approved)', { actor: by, total: items.length });
    const sweep = items.filter(i => i.apply.kind === 'sweep');
    const swept = sweep.length ? (await resolver.sweep({ only: sweep.map(i => i.id) })).closed || [] : [];
    for (const i of sweep) job?.step(`${i.ref} ${swept.some(s => s.id === i.id) ? 'closed' : 'left alone'}`, swept.some(s => s.id === i.id) ? 'closed' : 'kept');
    const out = await review.applyPlan(items.filter(i => i.apply.kind !== 'sweep'), { job });
    if (out.busy) throw new Error('The AI agent was busy. Run a new preview.');
    const result = { ...out, closed: out.closed + swept.length };
    await job?.finish(`${result.closed} closed, ${result.updated} customers updated, ${result.kept} kept for the team${result.skipped.length ? `, ${result.skipped.length} left alone` : ''}`);
    await db.query(`UPDATE support_ai_plans SET status = 'applied', result = $2 WHERE id = $1`, [p.id, JSON.stringify(result)]);
}

async function discard(id) {
    await ensureSchema();
    await db.query(`UPDATE support_ai_plans SET status = 'discarded' WHERE id = $1 AND status IN ('ready', 'failed', 'applied')`, [id]);
    return { ok: true };
}

/** The agent's work at a glance. */
async function overview() {
    await ensureSchema();
    const today = `(now() AT TIME ZONE 'Asia/Kolkata')::date`;
    const byAi = `status = 'Closed' AND ops_note LIKE '%[AI agent] Closed%'`;
    const [counts, days, kept, recent, auto] = await Promise.all([
        db.query(`SELECT COUNT(*) FILTER (WHERE status NOT IN ('Closed','Cancelled'))::int AS open,
                         COUNT(*) FILTER (WHERE status NOT IN ('Closed','Cancelled') AND ai_review LIKE 'keep:%')::int AS needs_team,
                         COUNT(*) FILTER (WHERE ${byAi} AND resolved_on = ${today})::int AS closed_today,
                         COUNT(*) FILTER (WHERE ${byAi} AND resolved_on > ${today} - 7)::int AS closed_week,
                         COUNT(*) FILTER (WHERE status = 'Closed' AND resolved_on > ${today} - 7)::int AS all_closed_week
                    FROM support_tickets`),
        db.query(`SELECT TO_CHAR(d, 'YYYY-MM-DD') AS day,
                         (SELECT COUNT(*)::int FROM support_tickets WHERE ${byAi} AND resolved_on = d::date) AS ai,
                         (SELECT COUNT(*)::int FROM support_tickets WHERE status = 'Closed' AND resolved_on = d::date) AS all
                    FROM generate_series(${today} - 13, ${today}, interval '1 day') d ORDER BY d`),
        db.query(`SELECT id, ref_no, order_number, reason, priority, ai_review, ai_reviewed_at FROM support_tickets
                   WHERE status NOT IN ('Closed','Cancelled') AND ai_review LIKE 'keep:%' ORDER BY (priority = 'Top') DESC, id LIMIT 200`),
        db.query(`SELECT c.id, c.created_at, c.body, t.id AS ticket_id, t.ref_no, t.order_number FROM comments c
                    JOIN support_tickets t ON t.id = c.entity_id WHERE c.entity = 'support_ticket' AND c.created_by = 'ai-agent'
                   ORDER BY c.id DESC LIMIT 40`),
        autoOn(),
    ]);
    const ref = (n) => `CS-${String(n).padStart(4, '0')}`;
    return {
        auto, counts: counts.rows[0], days: days.rows,
        needs_team: kept.rows.map(r => ({ id: r.id, ref: ref(r.ref_no), order: r.order_number, reason: r.reason, priority: r.priority, note: String(r.ai_review).replace(/^keep: /, ''), at: r.ai_reviewed_at })),
        recent: recent.rows.map(r => ({ id: r.id, ticket_id: r.ticket_id, ref: ref(r.ref_no), order: r.order_number, at: r.created_at, text: String(r.body).slice(0, 400) })),
    };
}

module.exports = { autoOn, setAuto, preview, latest, apply, discard, overview };
