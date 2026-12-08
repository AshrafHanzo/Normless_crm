import React, { useState, useEffect, useRef } from 'react';
import { useApi } from '../App';
import { useToast } from '../components/Toast';
import OrderDetailsCard from '../components/OrderDetailsCard';
import PackedTab from './scan/PackedTab';
import StatusCheck from './scan/StatusCheck';

const ScanHub = () => {
  const [activeTab, setActiveTab] = useState('scan');
  const [scanValue, setScanValue] = useState('');
  const [loading, setLoading] = useState(false);
  const [order, setOrder] = useState(null);
  const [error, setError] = useState('');
  
  // The parcel this order has already been logged as, if it has — set by the lookup and by
  // confirming, so the button can say what happened rather than logging a dispatch twice.
  const [packed, setPacked] = useState(null);
  const [packing, setPacking] = useState(false);

  const inputRef = useRef(null);
  const apiFetch = useApi();
  const toast = useToast();
  const executeSearchRef = useRef();

  // Always keep the ref perfectly synced with the latest version of the function
  executeSearchRef.current = async (codeToSearch) => {
    const currentScan = codeToSearch.trim();
    if (!currentScan) return;

    setLoading(true);
    setError('');

    try {
      // Aggressive normalization: Strip all words, spaces, and stray small numbers (like 1x). 
      // Extract ONLY a sequence of 4 or more digits which represents the order ID!
      // AWBs and Delhivery order ids ("13584A" re-made, "13584S" support, "M1001") go as they are;
      // anything else is narrowed to its order number.
      const flat = currentScan.replace(/\s+/g, '');
      const numberMatch = currentScan.match(/\d{4,}/);
      let cleanValue = /^(\d{10,20}|#?\d{3,8}[A-Za-z]\d{0,2}|M\d{3,}|EXC-.+)$/i.test(flat) ? flat.replace(/^#/, '') : (numberMatch ? numberMatch[0] : currentScan.replace(/^#/, ''));

      // CALL THE NEW VIP ROUTE
      const endpoint = `/api/scanner/lookup/${encodeURIComponent(cleanValue)}`;
      const data = await apiFetch(endpoint);

      if (data && !data.error) {
        setOrder(data);
        setPacked(data.packed || null);
      } else {
        setError(data?.error || `Order not found. (Scanned: "${currentScan}", isolated ID: "${cleanValue}")`);
        setOrder(null);
      }
    } catch (err) {
      console.error('Scan error:', err);
      setError('Cannot connect to server. Ensure back-end is running.');
      setOrder(null);
    } finally {
      setLoading(false);
    }
  };

  // Aggressive Focus Lock: Forces the invisible input to remain focused AT ALL TIMES
  useEffect(() => {
    if (activeTab !== 'scan') return;

    const enforceFocus = () => {
      if (inputRef.current && document.activeElement !== inputRef.current) {
        // Use preventScroll so the screen doesn't unexpectedly jump to the hidden input
        inputRef.current.focus({ preventScroll: true });
      }
    };

    // Immediately focus
    enforceFocus();

    // Re-focus anytime the user clicks anywhere on the page
    document.addEventListener('click', enforceFocus);
    
    // Aggressive polling to lock focus permanently even after asynchronous data arrivals
    const interval = setInterval(enforceFocus, 500);

    return () => {
      document.removeEventListener('click', enforceFocus);
      clearInterval(interval);
    };
  }, [activeTab]);

  const handleHiddenScanKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const val = e.target.value;
      if (val.trim() !== '') {
        executeSearchRef.current(val);
        setScanValue(''); // Instantly wipe field clean for next shot
      }
    }
  };

  const handleManualSubmit = (e) => {
    if (e) e.preventDefault();
    executeSearchRef.current(scanValue);
  };

  const clearOrder = () => { setOrder(null); setPacked(null); setError(''); setScanValue(''); };

  /**
   * Confirm the parcel packed.
   *
   * Clears the screen afterwards, because the next thing that happens at the bench is the next
   * label — leaving the finished order up is how the wrong one gets confirmed twice. The tracking
   * number is read off the Shopify fulfilment by the server; nobody types an AWB.
   */
  const confirmPacked = async () => {
    if (!order || packing) return;
    // Not refused outright — the hold may have been lifted in Shopify a minute ago and the sync
    // not caught up — but nobody should be able to do it without being told.
    if (order.on_hold && !await toast.confirm({
      title: `${order.order_number} is on hold`,
      message: 'Shopify says this order is on hold, so it should not be going out. Record it as packed anyway?',
      confirmLabel: 'Pack it anyway', cancelLabel: 'Stop', danger: true,
    })) return;
    // Delhivery already has it, or the label is dead: a second dispatch of the same parcel.
    if (order.parcel_warning && !await toast.confirm({
      title: ['with_delhivery', 'with_shiprocket'].includes(order.parcel_warning.kind) ? 'Already picked up — duplicate?' : 'Cancelled label',
      message: `${order.parcel_warning.text} Record it as packed anyway?`,
      confirmLabel: 'Record anyway', cancelLabel: 'Stop', danger: true,
    })) return;
    setPacking(true);
    const res = await apiFetch('/api/scanner/packed', {
      method: 'POST',
      // The hold or warning was shown and acknowledged in the dialog above — tell the server so,
      // since it refuses those on its own.
      body: JSON.stringify({ code: order.parcel?.ref || order.order_number, order_number: order.order_number,
        ...(order.on_hold || order.parcel_warning ? { force: true } : {}) }),
    });
    setPacking(false);
    if (!res || res.error) { toast.error(res?.error || 'Could not record this parcel'); return; }
    if (res.already) {
      setPacked(res.packed);
      toast.info(`${res.packed.order_number} was already packed by ${res.packed.packed_by || 'someone'}`);
      return;
    }
    toast.success(`${res.packed.order_number} packed${res.packed.awb ? ` · AWB ${res.packed.awb}` : ''}`,
      { title: 'Logged for dispatch' });
    clearOrder();
  };

  // Once an order is on screen the packer needs the garments, not the instructions — the header
  // and the scanner panel collapse into a single slim bar so the items start near the top.
  const compact = !!order;

  return (
    <div className="page-enter">
      <div className={`scan-container ${compact ? 'scan-compact' : ''}`}>
        <div className="scan-bar">
          <div className="scan-bar-title">
            <h1>Order Lookup</h1>
            {!compact && <p>Scan a barcode or look an order up by number.</p>}
          </div>
          <div className="scan-tabs">
            <button
              className={`scan-tab ${activeTab === 'scan' ? 'active' : ''}`}
              onClick={() => { setActiveTab('scan'); clearOrder(); }}
            >
              🎯 Scan
            </button>
            <button
              className={`scan-tab ${activeTab === 'manual' ? 'active' : ''}`}
              onClick={() => { setActiveTab('manual'); clearOrder(); }}
            >
              ⌨️ Manual
            </button>
            {/* What has gone out. Beside the scanner rather than on a page of its own: the person
                asking "did that one ship?" is standing at the packing bench. */}
            <button
              className={`scan-tab ${activeTab === 'packed' ? 'active' : ''}`}
              onClick={() => { setActiveTab('packed'); clearOrder(); }}
            >
              📦 Packed
            </button>
            {/* Many parcels at once: is any label cancelled before the pickup takes them? */}
            <button
              className={`scan-tab ${activeTab === 'status' ? 'active' : ''}`}
              onClick={() => { setActiveTab('status'); clearOrder(); }}
            >
              🚚 Status check
            </button>
          </div>
        </div>

        {activeTab === 'scan' ? (
          <div className={`scan-listen ${loading ? 'loading' : ''}`}>
            <span className="scan-listen-dot" />
            <span className="scan-listen-text">{loading ? 'Reading…' : 'Listening for scan'}</span>
            {!compact && <span className="scan-listen-hint">Use your barcode gun to scan the order now.</span>}
            {compact && <button type="button" className="mini-btn" onClick={clearOrder}>Clear</button>}
            {/* Native DOM input, kept focused for hardware-level scanning protection */}
            <input
              ref={inputRef}
              type="text"
              value={scanValue}
              onChange={(e) => setScanValue(e.target.value)}
              onKeyDown={handleHiddenScanKeyDown}
              style={{ position: 'absolute', opacity: 0, top: '-9999px', left: '-9999px' }}
              autoComplete="off"
            />
          </div>
        ) : activeTab === 'packed' ? (
          <PackedTab />
        ) : activeTab === 'status' ? (
          <StatusCheck />
        ) : (
          <form onSubmit={handleManualSubmit} className="manual-lookup-form">
            <input
              type="text"
              value={scanValue}
              onChange={(e) => setScanValue(e.target.value)}
              placeholder="Type Order ID (e.g. #1001)..."
              className="input"
              autoComplete="off"
            />
            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? '...' : 'Lookup'}
            </button>
          </form>
        )}

        {error && <div className="scan-error-msg">{error}</div>}

        {/* Before anything else: a held order is one someone deliberately stopped, and the packing
            bench is the last place that would otherwise find out. */}
        {order?.on_hold && (
          <div className="scan-hold-alert">
            <span className="scan-hold-icon">⏸</span>
            <div>
              <b>This order is ON HOLD in Shopify — do not pack it.</b>
              <div className="rto-scan-hint">Someone put it on hold deliberately. Check with the team before it goes anywhere.</div>
            </div>
          </div>
        )}

        {/* A parcel Delhivery already picked up (or delivered) is a duplicate scan. */}
        {['with_delhivery', 'with_shiprocket'].includes(order?.parcel_warning?.kind) && (
          <div className="scan-hold-alert">
            <span className="scan-hold-icon">⚠</span>
            <div>
              <b>{order.parcel_warning.text}</b>
              <div className="rto-scan-hint">Check the parcel: this one should already have left with Delhivery.</div>
            </div>
          </div>
        )}
        {order?.parcel && order.parcel.kind !== 'order' && (
          <div className="scan-ship-status">
            <span className="scan-hold-icon">📦</span>
            <div>
              <b>{({ recreated: 'Re-made parcel', support: 'Support ticket parcel', marketing: 'Marketing parcel', manual: 'Manual parcel' })[order.parcel.kind] || 'Parcel'} {order.parcel.ref}</b>
              <div className="rto-scan-hint">Packed and counted on its own{order.parcel.products ? ` · ${order.parcel.products}` : ''}</div>
            </div>
          </div>
        )}

        {order?.shiprocket && (
          <div className="scan-ship-status">
            <span className="scan-hold-icon">🚀</span>
            <div>
              <b>Shipped with Shiprocket{order.shiprocket.courier ? ` · ${order.shiprocket.courier}` : ''}</b>
              <div className="rto-scan-hint">{order.shiprocket.awb ? `AWB ${order.shiprocket.awb}` : ''}{order.shiprocket.status ? ` · ${String(order.shiprocket.status).toLowerCase()}` : ''}</div>
            </div>
          </div>
        )}

        {/* The Delhivery label: a cancelled one must not go on the parcel, and a replaced one has
            a newer label to print instead. */}
        {order?.shipment && (() => {
          const sh = order.shipment
          const current = sh.current || null
          const dead = sh.bucket === 'cancelled' || sh.replaced_by
          return (
            <div className={dead ? 'scan-hold-alert' : 'scan-ship-status'}>
              <span className="scan-hold-icon">{dead ? '⚠' : '🚚'}</span>
              <div>
                <b>{dead
                  ? (sh.replaced_by ? `This label (AWB ${sh.awb}) was cancelled — use the new one, AWB ${sh.replaced_by}.` : `AWB ${sh.awb} is CANCELLED by Delhivery — don't send this label.`)
                  : `Delhivery: ${sh.label}`} </b>
                <div className="rto-scan-hint">
                  {dead
                    ? (sh.replaced_by ? 'Print the new label from Shipping and swap it.' : 'Review it, then re-create it in Shipping → Auto-cancelled to get a new label.')
                    : `AWB ${sh.awb}${sh.detail && sh.detail !== sh.label ? ` · ${sh.detail}` : ''}`}
                  {current && current.awb !== sh.awb && <> · The order's current AWB is {current.awb} ({current.label}).</>}
                </div>
              </div>
            </div>
          )
        })()}

        {/* Said before the garments, because this is the last moment before someone pulls a blank
            off the shelf and prints a second copy of something already in the building. */}
        {order && !!(order.rto_matches || []).length && (
          <div className="rto-scan-alert">
            <span className="rto-scan-icon">↩</span>
            <div>
              <b>This order can be filled from the RTO shelf — don't print a new one.</b>
              {order.rto_matches.map((m, i) => (
                <div key={i} className="rto-scan-line">
                  {m.product_title} · {m.variant} — <b>{m.available}</b> waiting
                  {m.blank_type ? ` · ${m.blank_type} ${m.color} ${m.size}` : ''}
                </div>
              ))}
              <div className="rto-scan-hint">Mark it used in Inventory → RTO so the blank goes back into stock.</div>
            </div>
          </div>
        )}

        {order ? (
          <>
            <OrderDetailsCard order={order} />
            <div className="pack-confirm">
              {packed ? (
                <div className="pack-done">
                  <span className="pack-done-icon">✓</span>
                  <div>
                    <b>Already packed</b> by {packed.packed_by || 'someone'} · {new Date(packed.packed_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
                    <div className="pack-done-sub">{packed.awb ? `AWB ${packed.awb}${packed.courier ? ` · ${packed.courier}` : ''}` : 'No tracking number recorded yet'}</div>
                  </div>
                  <button type="button" className="mini-btn" onClick={clearOrder}>Next order</button>
                </div>
              ) : (
                <button type="button" className="btn btn-primary pack-confirm-btn" onClick={confirmPacked} disabled={packing}>
                  {packing ? 'Recording…' : '📦 Confirm packed'}
                </button>
              )}
            </div>
          </>
        ) : ['packed', 'status'].includes(activeTab) ? null : !loading && !error && (
          <div className="empty-state">
            <div className="empty-icon">📦</div>
            <h3>No Scan Detected</h3>
            <p>
              {activeTab === 'scan'
                ? 'Waiting for barcode input from your scanner...'
                : 'Enter an order number and click Lookup to begin'}
            </p>
            <div className="scan-tip">
              <strong>Tip:</strong> If you are sure the Order ID is correct, make sure you have run a <strong>Full Sync</strong> in the Settings page!
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default ScanHub;
