/**
 * When the AI itself can't be reached (credit run out, Anthropic overloaded or down, rate limits, a
 * network blip, a revoked key), no chat or email is the team's to answer: the agent leaves it as it
 * is and its sweep answers it once the AI is back. Owners and admins get one notification if an
 * outage lasts, and another at most every six hours while it goes on.
 */

const db = require('../db/connection');

const ALERT_AFTER_MS = 20 * 60_000;
const ALERT_EVERY_MS = 6 * 3600_000;
let since = null;        // first failure of the current outage
let lastError = null;
let alertedAt = 0;

/** Is this error the AI service being unavailable, rather than something about this chat? */
function isOutage(err) {
    const status = Number(err?.status || err?.statusCode || 0);
    const text = `${err?.message || ''} ${err?.error?.error?.message || ''}`;
    if ([401, 403, 408, 409, 429, 500, 502, 503, 504, 529].includes(status)) return true;
    return /credit balance|overloaded|rate.?limit|timed? ?out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network|service unavailable|api key/i.test(text);
}

/** An outage error happened: remember it, and tell the owners once it has lasted. */
async function failed(err) {
    const now = Date.now();
    if (!since) since = now;
    lastError = String(err?.message || err).slice(0, 200);
    if (now - since < ALERT_AFTER_MS || now - alertedAt < ALERT_EVERY_MS) return;
    alertedAt = now;
    try {
        const owners = (await db.query(
            `SELECT username FROM admin_users WHERE COALESCE(is_active, true) = true AND role IN ('owner','admin')`)).rows.map(r => r.username);
        const credit = /credit balance/i.test(lastError);
        await require('./notify').notify({
            usernames: owners, kind: 'whatsapp', actor: 'ai-agent', link: '/whatsapp/ai',
            title: credit ? 'The AI agent is out of Anthropic credit' : 'The AI agent can’t reach the AI service',
            body: `${credit ? 'Top up the Anthropic credit. ' : ''}Since ${Math.round((now - since) / 60000)} min, chats and emails are waiting; the agent answers them by itself once it is back. (${lastError})`,
        });
    } catch (e) {
        console.error('ai outage alert:', e.message);
    }
}

/** A call went through: any outage is over. */
function ok() {
    if (since) console.log(`✅ AI service back after ${Math.round((Date.now() - since) / 60000)} min`);
    since = null;
    lastError = null;
}

const state = () => ({ down: !!since, since: since ? new Date(since) : null, error: lastError });

module.exports = { isOutage, failed, ok, state };
