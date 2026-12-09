// Razorpay credentials, resolved once from the RAZORPAY_MODE switch.
//
// Test and Live are entirely separate worlds at Razorpay's end: a Live key can't see a
// Test payment link, and a webhook registered under Test Mode never fires for Live
// payments (and vice versa). So the key pair AND the webhook secret must always come
// from the same mode — keeping them together here is what guarantees that.
//
// Mode is explicit rather than derived from NODE_ENV: deploying to production must never
// silently start charging real cards. Set RAZORPAY_MODE=live when you're ready.
const MODE = (process.env.RAZORPAY_MODE || 'test').trim().toLowerCase() === 'live' ? 'live' : 'test';
const PREFIX = MODE === 'live' ? 'RAZORPAY_LIVE' : 'RAZORPAY_TEST';

const keyId = process.env[`${PREFIX}_KEY_ID`] || '';
const keySecret = process.env[`${PREFIX}_KEY_SECRET`] || '';
// Razorpay lets you use the same secret string for the Test and Live webhooks, and most
// setups do — so a single RAZORPAY_WEBHOOK_SECRET is the normal case. A mode-specific one
// takes precedence for anyone who registered two different secrets.
const webhookSecret = process.env[`${PREFIX}_WEBHOOK_SECRET`] || process.env.RAZORPAY_WEBHOOK_SECRET || '';

const isConfigured = Boolean(keyId && keySecret);

// RazorpayX payouts (refunds to a UPI ID or bank account, for COD orders that have no online
// payment to refund onto). Same API keys; RazorpayX must be activated on the account and the
// payouts come from this RazorpayX account number's balance.
const payoutAccount = (process.env[`${PREFIX}X_ACCOUNT_NUMBER`] || process.env.RAZORPAYX_ACCOUNT_NUMBER || '').trim();
const payoutsReady = Boolean(isConfigured && payoutAccount);

/** A call to Razorpay's REST API (payout links aren't in the Node SDK). */
async function api(method, path, body) {
  if (!isConfigured) throw new Error(`Razorpay (${MODE} mode) is missing ${missingVars().join(' and ')}`);
  const r = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data?.error?.description || `Razorpay error ${r.status}`), { status: r.status });
  return data;
}

// Which env vars are missing for the active mode — used in error messages so a
// misconfiguration names the exact variable to set instead of "not configured".
function missingVars() {
  return [
    !keyId && `${PREFIX}_KEY_ID`,
    !keySecret && `${PREFIX}_KEY_SECRET`,
  ].filter(Boolean);
}

function client() {
  if (!isConfigured) throw new Error(`Razorpay (${MODE} mode) is missing ${missingVars().join(' and ')}`);
  const Razorpay = require('razorpay');
  return new Razorpay({ key_id: keyId, key_secret: keySecret });
}

module.exports = { MODE, keyId, keySecret, webhookSecret, isConfigured, missingVars, client, api, payoutAccount, payoutsReady };
