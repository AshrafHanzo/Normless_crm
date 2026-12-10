// Shared bits for the Shipping pages.

export const BUCKETS = [
  { key: 'pending', label: 'Pending AWB' },
  { key: 'on_hold', label: 'On hold', sub: true },
  { key: 'ready_to_ship', label: 'Ready to ship' },
  { key: 'packed', label: 'Packed' },
  { key: 'ready_for_pickup', label: 'Ready for pickup' },
  { key: 'in_transit', label: 'In transit' },
  { key: 'out_for_delivery', label: 'Out for delivery' },
  { key: 'ndr', label: 'Delivery failed', tone: 'warning' },
  { key: 'rto_transit', label: 'RTO in transit' },
  { key: 'rto_returned', label: 'Returned (RTO)' },
  { key: 'delivered', label: 'Delivered' },
  { key: 'cancelled_open', label: 'Auto-cancelled', tone: 'danger' },
  { key: 'recreated', label: 'Re-created', sub: true },
  { key: 'cancelled', label: 'All cancelled', sub: true },
  { key: 'all', label: 'All shipments' },
  { key: 'manual', label: 'Manual shipments', sub: true },
  { key: 'returns', label: 'All returns', heading: 'Customer returns' },
  { key: 'return_pickup', label: 'Waiting for pickup', sub: true },
  { key: 'return_transit', label: 'On the way back', sub: true },
  { key: 'return_done', label: 'Received', sub: true },
  { key: 'return_closed', label: 'Closed, not picked', sub: true },
]

export const RETURN_BUCKETS = ['return_pickup', 'return_transit', 'return_done', 'return_closed']

export const BUCKET_LABEL = Object.fromEntries(BUCKETS.map(b => [b.key, b.label]))
BUCKET_LABEL.lost = 'Lost'
BUCKET_LABEL.waiting_pickup = 'Awaiting pickup'
BUCKET_LABEL.everything = 'Search results'
BUCKET_LABEL.recreated_all = 'Re-created'
Object.assign(BUCKET_LABEL, { return_pickup: 'Return: waiting for pickup', return_transit: 'Return: on the way back', return_done: 'Return received', return_closed: 'Return closed' })

/**
 * A shipment's stage in words. Before pickup Delhivery has two: "Manifest uploaded" (X-UCI) is
 * Ready to ship (AWB made, no pickup booked); anything after it is Ready for pickup.
 */
export const shipLabel = (s) => {
  if (!s) return '—'
  if (s.bucket === 'waiting_pickup') return !s.status_code || s.status_code === 'X-UCI' || s.back_to_ready_at ? (s.packed_at ? 'Packed' : 'Ready to ship') : 'Ready for pickup'
  return BUCKET_LABEL[s.bucket] || s.status || s.bucket
}

// Which status-badge colour each bucket wears.
/**
 * The parcel's own id. A re-made, reshipped or exchange parcel carries a suffix (#12923B) that the
 * order number (#12923) doesn't, and that suffix is what is printed on its label.
 */
export const parcelRef = (s) => {
  const d = String(s?.delhivery_order || '').replace(/^#/, '')
  const o = String(s?.order_number || '')
  const asRef = (x) => (/^\d/.test(x) ? `#${x}` : x)
  if (d && d.toUpperCase() !== o.replace(/^#/, '').toUpperCase()) return asRef(d)
  return o || (d ? asRef(d) : '')
}
/** "order #12923" under a parcel whose own id differs from its order number. */
export const otherOrder = (s) => (s?.order_number && parcelRef(s) !== s.order_number ? `order ${s.order_number}` : '')

export const BUCKET_BADGE = {
  waiting_pickup: 'pending', in_transit: 'partial', out_for_delivery: 'partial', ndr: 'on-hold',
  rto_transit: 'refunded', rto_returned: 'refunded', delivered: 'fulfilled', cancelled: 'cancelled', lost: 'error',
  return_pickup: 'pending', return_transit: 'partial', return_done: 'fulfilled', return_closed: 'cancelled',
}

export const NOT_READY_CODES = ['FMEOD-152', 'X-PNP']

export const trackingUrl = (awb) => `https://www.delhivery.com/track-v2/package/${encodeURIComponent(awb)}`

export const day = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '—')
export const dayTime = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit' }) : '—')
export const money = (v) => `₹${Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
export const daysSince = (v) => (v ? Math.floor((Date.now() - new Date(v).getTime()) / 86400000) : null)
export const ago = (v) => {
  if (!v) return '—'
  const m = Math.round((Date.now() - new Date(v).getTime()) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h} h ago`
  return `${Math.round(h / 24)} d ago`
}

// Delhivery's words for where a parcel is, with the two pickup codes made plain.
export const statusText = (s) => {
  if (!s) return '—'
  if (s.status_code === 'FMEOD-152') return 'Not ready when Delhivery came'
  if (s.status_code === 'FMEOD-106') return 'Pickup not attempted yet'
  if (s.status_code === 'X-UCI') return 'AWB ready, no pickup scheduled'
  if (s.status_code === 'X-PNP') return 'Cancelled: Delhivery didn\'t receive it'
  return s.instructions || s.status || '—'
}

export const plural = (n, word, many) => `${n} ${n === 1 ? word : (many || `${word}s`)}`

/**
 * Open labels the way the Delhivery portal prints them (4 × 6 in) in a new tab, which prints
 * itself. `which` = { ids } (shipment ids) or { awbs }. The tab opens first so the browser
 * doesn't block it as a pop-up.
 */
export async function openLabels(apiFetch, toast, which) {
  const w = window.open('', '_blank')
  if (w) w.document.write('<p style="font:15px Arial,sans-serif;padding:24px">Preparing labels…</p>')
  const r = await apiFetch('/api/shipping/labels/print', { method: 'POST', body: JSON.stringify(which), responseType: 'blob' })
  if (!r || r.error || !r.blob) {
    if (w) w.close()
    toast.error(r?.error || 'Could not make the labels')
    return false
  }
  const url = URL.createObjectURL(new Blob([r.blob], { type: 'text/html' }))
  if (w) w.location.href = url
  else window.open(url, '_blank')
  setTimeout(() => URL.revokeObjectURL(url), 120000)
  return true
}

/**
 * Before any Delhivery AWB is made: show what the wallet needs and go on only when the team says the
 * balance covers it. Delhivery's API can't tell us the balance, so a person checks it.
 * `what` = { orders } | { shipments } | { parcels }.
 */
export async function confirmWallet(apiFetch, toast, what, note = '') {
  const r = await apiFetch('/api/shipping/estimate', { method: 'POST', body: JSON.stringify(what) })
  const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`
  const need = r && !r.error && r.known
    ? `Delhivery wallet needs about ${rupees(r.total)} for ${plural(r.count, 'parcel')}${r.unknown ? ` (${r.unknown} priced at the average)` : ''}.`
    : `The charge couldn't be estimated${r?.error ? `: ${r.error}` : ''}.`
  return toast.confirm({
    title: r && !r.error && r.known ? `Recharge check: about ${rupees(r.total)}` : 'Recharge check',
    message: `${need} Check the balance on Delhivery (Finances → Wallet). If it is short, press Cancel, recharge, then manifest again.${note ? ` ${note}` : ''}`,
    confirmLabel: 'Balance is enough, manifest',
  })
}
