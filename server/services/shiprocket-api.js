/**
 * Shiprocket's API (apiv2.shiprocket.in). Credentials are an API user made on Shiprocket →
 * Settings → API Users, kept in .env as SHIPROCKET_API_EMAIL / SHIPROCKET_API_PASSWORD.
 * The login token lasts days; it is kept in memory and renewed when refused.
 */
const BASE = 'https://apiv2.shiprocket.in/v1/external';
let token = null, tokenAt = 0;

const configured = () => !!(process.env.SHIPROCKET_API_EMAIL && process.env.SHIPROCKET_API_PASSWORD);

async function send(method, path, body, auth) {
    const r = await fetch(BASE + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(60000),
    });
    return { status: r.status, data: await r.json().catch(() => null) };
}

async function login() {
    if (!configured()) throw Object.assign(new Error('Shiprocket API is not set up on this server (SHIPROCKET_API_EMAIL and SHIPROCKET_API_PASSWORD in .env)'), { status: 400 });
    const { status, data } = await send('POST', '/auth/login', { email: process.env.SHIPROCKET_API_EMAIL, password: process.env.SHIPROCKET_API_PASSWORD });
    if (!data?.token) throw Object.assign(new Error(`Shiprocket login failed: ${data?.message || status}`), { status: 502 });
    token = data.token; tokenAt = Date.now();
}

/** What Shiprocket said, in words: its message plus the per-field errors it sometimes adds. */
const why = (data, status) => {
    const fields = data?.errors && typeof data.errors === 'object' ? Object.values(data.errors).flat().join('; ') : '';
    return [data?.message, fields].filter(Boolean).join(' — ') || `Shiprocket answered ${status}`;
};

async function call(method, path, body) {
    if (!token || Date.now() - tokenAt > 24 * 3600 * 1000) await login();
    let res = await send(method, path, body, token);
    if (res.status === 401) { await login(); res = await send(method, path, body, token); }
    if (res.status >= 400) throw Object.assign(new Error(why(res.data, res.status)), { status: 502 });
    return res.data;
}

module.exports = { configured, call, why, get: (p) => call('GET', p), post: (p, b) => call('POST', p, b) };
