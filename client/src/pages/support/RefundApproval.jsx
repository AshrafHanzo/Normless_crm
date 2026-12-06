import { useState } from 'react'
import { useApi, useAuth } from '../../App'
import { useToast } from '../../components/Toast'

const rs = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
const when = (v) => (v ? new Date(v).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit' }) : '')

/**
 * A refund the AI agent worked out for this ticket. Nothing is paid until an owner or admin
 * approves it here; approving sends it through Razorpay and closes the ticket as Refunded.
 */
export default function RefundApproval({ ticket, onSaved }) {
  const apiFetch = useApi()
  const toast = useToast()
  const { user } = useAuth()
  const [amount, setAmount] = useState(ticket?.refund_amount ?? '')
  const [busy, setBusy] = useState(false)
  if (!ticket?.refund_status) return null
  const canApprove = ['owner', 'admin'].includes(user?.role)
  const what = { exchange_fee: 'Exchange fee refund', cancel: 'Cancellation refund', return: 'Return refund', refund: 'Refund' }[ticket.refund_kind] || 'Refund'

  const decide = async (approve) => {
    if (approve && !window.confirm(`Send ${rs(amount)} back to the customer through Razorpay? This can't be undone.`)) return
    const note = approve ? '' : (window.prompt('Why not? (goes on the ticket)') ?? null)
    if (note === null) return
    setBusy(true)
    const r = await apiFetch(`/api/support/tickets/${ticket.id}/refund`, { method: 'POST', body: JSON.stringify({ approve, amount: Number(amount), note }) })
    setBusy(false)
    if (!r || r.error) return toast.error(r?.error || 'Could not do that')
    toast.success(approve ? `Refunded ${rs(r.refunded)}. The customer is told.` : 'Refund turned down')
    onSaved?.(r.ticket)
  }

  const cancelOrder = async () => {
    if (!window.confirm(`Cancel ${ticket.order_number} without refunding again? Shopify is cancelled if the CRM is allowed to; otherwise the order is held here. An AWB not yet picked up is cancelled with Delhivery.`)) return
    setBusy(true)
    const r = await apiFetch(`/api/support/tickets/${ticket.id}/cancel-order`, { method: 'POST' })
    setBusy(false)
    if (!r || r.error) return toast.error(r?.error || 'Could not cancel the order')
    if (r.shopify === 'cancelled' || r.shopify === 'already') toast.success('Order cancelled')
    else toast.success('Order held in the CRM. Cancel it in Shopify too.')
    onSaved?.(r.ticket)
  }
  const shopifyLink = ticket.order_number && `https://admin.shopify.com/store/uqcyff-my/orders?query=${encodeURIComponent(String(ticket.order_number).replace('#', ''))}`

  return (
    <section className="ship-card" style={{ margin: 0 }}>
      <div>
        <h3 style={{ fontSize: 14, margin: 0 }}>{what}{' '}
          {ticket.refund_status === 'proposed' && <span className="status-badge warning">Waiting for approval</span>}
          {ticket.refund_status === 'done' && <span className="status-badge fulfilled">Refunded</span>}
          {ticket.refund_status === 'rejected' && <span className="status-badge cancelled">Not approved</span>}
          {ticket.refund_status === 'withdrawn' && <span className="status-badge cancelled" title="The parcel shipped before anyone approved it, so it can no longer be cancelled">Withdrawn: order shipped</span>}
        </h3>
        <p className="packed-sub" style={{ maxWidth: 'none', margin: '2px 0 0' }}>
          {ticket.refund_proposed_at ? 'Worked out by the AI agent' : 'Refunded from the ticket'}: {rs(ticket.refund_amount)} — {ticket.refund_basis || 'by our refund policy'}.
          {ticket.refund_payment_id ? ` Razorpay payment ${ticket.refund_payment_id}.` : ' No Razorpay payment found: refund it by hand.'}
        </p>
        {ticket.refund_status === 'done' && (
          <p className="packed-sub" style={{ maxWidth: 'none', margin: '2px 0 0' }}>
            Sent {when(ticket.refund_at)} by {String(ticket.refund_by || '').split('@')[0]} (Razorpay {ticket.refund_id}).
          </p>
        )}
        {ticket.refund_status === 'done' && ticket.refund_kind === 'cancel' && (ticket.order_cancelled_at ? (
          <p className="packed-sub" style={{ maxWidth: 'none', margin: '2px 0 0' }}>
            Order cancelled {when(ticket.order_cancelled_at)} by {String(ticket.order_cancelled_by || '').split('@')[0]}
            {['cancelled', 'already'].includes(ticket.order_cancel_shopify) ? ' (cancelled in Shopify).'
              : <> (held in the CRM). <a href={shopifyLink} target="_blank" rel="noreferrer">Cancel it in Shopify</a> without refunding again.</>}
          </p>
        ) : canApprove && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 6 }}>
            <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={cancelOrder}>{busy ? 'Working…' : 'Cancel order'}</button>
            <span className="packed-sub" style={{ margin: 0 }}>The refund is sent. Cancel {ticket.order_number} so it isn't shipped.</span>
          </div>
        ))}
        {ticket.refund_error && ticket.refund_status === 'proposed' && (
          <p className="packed-sub" style={{ maxWidth: 'none', margin: '2px 0 0', color: 'var(--danger, #c0392b)' }}>Last try failed: {ticket.refund_error}</p>
        )}
      </div>
      {ticket.refund_status === 'proposed' && (canApprove ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>₹
            <input className="input" type="number" min="1" step="0.01" style={{ width: 120 }} value={amount} disabled={busy}
              onChange={e => setAmount(e.target.value)} />
          </label>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !(Number(amount) > 0) || !ticket.refund_payment_id} onClick={() => decide(true)}>
            {busy ? 'Working…' : 'Approve & refund'}</button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => decide(false)}>Don't refund</button>
        </div>
      ) : <p className="packed-sub" style={{ margin: 0 }}>An owner or admin approves refunds.</p>)}
    </section>
  )
}
