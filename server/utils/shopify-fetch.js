/**
 * fetch() for Shopify's REST API that waits and tries again when Shopify says "too many requests"
 * (429). The store's REST bucket is shared with the background sync, so a burst from a ticket
 * (payment, transactions, address) can hit the limit; Shopify's Retry-After says how long to wait.
 */
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function shopifyFetch(url, options = {}, { tries = 5 } = {}) {
    let res;
    for (let i = 0; i < tries; i++) {
        res = await fetch(url, options);
        if (res.status !== 429) return res;
        const after = Number(res.headers.get('retry-after'));
        await sleep(Math.min(8000, (after > 0 ? after * 1000 : 1000) * (i + 1)));
    }
    return res;
}

module.exports = { shopifyFetch };
