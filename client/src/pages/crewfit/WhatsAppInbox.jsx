import { useState, useEffect, useRef, useMemo } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useApi, useAuth, useMainMenu } from '../../App'
import { useToast } from '../../components/Toast'
import Icon from '../../components/Icon'
import CrewfitOrderDrawer from './CrewfitOrderDrawer'
import { PdfThumb } from '../../components/PdfPreview'
import DateRangeFilter from '../../components/DateRangeFilter'
import WaMediaViewer from './WaMediaViewer'
import { mediaKind } from './waMedia'
import WaStatusPicker from './WaStatusPicker'
import WaEmojiPicker from './WaEmojiPicker'
import WaSamplesPicker from './WaSamplesPicker'
import WaQuoteDrawer from './WaQuoteDrawer'
import { WA_BRANDS } from './waBrand'
import TicketDrawer from '../support/TicketDrawer'
import { refOf } from '../support/ticket'
import { useWaCalls, WaCallDock } from './WaCalls'
import WaNewChat from './WaNewChat'
import TeamGuide from '../../components/TeamGuide'
import { WaText, Ticks, BubbleButtons } from './WaBubble'
import { AiChatBar, TeachButton } from './NlAiAgent'

// Crewfit's queues, in the order a salesperson works them. `hint` says what each one is.
const FILTERS = [
  { key: 'waiting', label: 'Reply now', hot: true, hint: 'Customers waiting for a reply — your chats and new ones nobody has taken yet. Work this list first, oldest at the bottom.' },
  { key: 'mine', label: 'My chats', badge: 'waiting_mine', hint: 'Every open chat assigned to you, newest first.' },
  { key: 'unassigned', label: 'New leads', badge: 'waiting_unassigned', hint: 'Chats nobody has taken yet. Open one and reply — it becomes yours.' },
  { key: 'all', label: 'All chats', badge: 'waiting_all', hint: 'Every open chat, whoever has it.' },
]

// Normless's queues, as the design lays them out: who needs a person first.
const NL_FILTERS = [
  { key: 'waiting', label: 'Needs a person', hot: true },
  { key: 'ai', label: 'AI agent' },
  { key: 'bot', label: 'Bot handling' },
  { key: 'mine', label: 'Mine' },
  { key: 'ticket', label: 'Ticket open' },
  { key: 'closed', label: 'Closed' },
  { key: 'all', label: 'All' },
]

const clock = (v) => (v ? new Date(v).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '')
const day = (v) => (v ? new Date(v).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '')

/** "2 hours ago" is what a thread list is read with, not a timestamp. */
const ago = (v) => {
  if (!v) return ''
  const mins = Math.max(0, Math.round((Date.now() - new Date(v).getTime()) / 60000))
  if (mins < 1) return 'now'
  if (mins < 60) return `${mins}m`
  const hrs = Math.round(mins / 60)
  if (hrs < 24) return `${hrs}h`
  return day(v)
}

/** How long is left to reply freely, in the words somebody would use out loud. */
const windowLabel = (ms) => {
  const hrs = Math.floor(ms / 3600000)
  const mins = Math.max(hrs ? 0 : 1, Math.round((ms % 3600000) / 60000))
  return hrs >= 1 ? `${hrs}h ${String(mins).padStart(2, '0')}m to reply` : `${mins}m to reply`
}
// A lead from a click-to-WhatsApp ad: Meta charges nothing for 72 hours from their first message
// (as long as it was answered within 24), templates included. Free-form replies still need the
// 24-hour window.
const FREE_ENTRY_MS = 72 * 3600 * 1000
const freeUntil = (t) => {
  if (!t?.ad_referral || !t.created_at) return null
  const end = new Date(t.created_at).getTime() + FREE_ENTRY_MS
  return end > Date.now() ? end : null
}

const initials = (name) => String(name || '?').replace(/[^\p{L}\p{N} ]/gu, '').trim().split(/\s+/)
  .slice(0, 2).map(w => w[0]).join('').toUpperCase() || '#'
const short = (u) => (u ? u.split('@')[0] : '')
const money = (v) => (v == null || v === '' ? '' : `₹${Number(v).toLocaleString('en-IN')}`)

// The order messages offered on each order, in the order they are usually needed.
const ORDER_SENDS = [
  ['summary', 'Summary'], ['advance_link', 'Advance link'], ['payment_qr', 'Payment QR'], ['mockups', 'Mockups'],
  ['proforma', 'Proforma'], ['photos', 'Photos'], ['balance_link', 'Balance link'], ['invoice', 'Invoice'], ['dispatch', 'Tracking'],
  ['review', 'Review'],
]
// What the customer owes, by the order's payment status.
const PAY_LOOK = {
  Pending: ['Advance due', '#fbbf24'],
  '50% Paid': ['Balance due', '#fb923c'],
  'Fully Paid': ['Paid', '#34d399'],
}

// Name, number and delivery address are what an order needs; the rest only for a GST invoice.
const BILLING = [
  ['contact_person', 'Name', false],
  ['billing_mobile', 'Contact number', false],
  ['delivery_address', 'Delivery address', true],
  ['billing_name', 'Billing / company name (optional)', false],
  ['billing_address', 'Billing address (optional)', true],
  ['billing_email', 'Email (optional)', false],
  ['gst_number', 'GST number (optional)', false],
]

/**
 * Save a file to the computer. Fetched and handed over as a blob, because a plain link with
 * `download` is ignored when the file is served from another origin — the API, in development —
 * and the browser just opens it instead.
 */
async function downloadFile(url, name) {
  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error(String(res.status))
    const blob = await res.blob()
    const href = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = href
    a.download = name || url.split('/').pop() || 'file'
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(href), 10000)
    return true
  } catch {
    window.open(url, '_blank')
    return false
  }
}

const extFor = (mime, url) => {
  const fromUrl = String(url || '').match(/\.([a-z0-9]{2,5})(?:\?|$)/i)?.[1]
  if (fromUrl) return fromUrl
  return { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf', 'video/mp4': 'mp4', 'audio/ogg': 'ogg' }[mime] || 'bin'
}
const fileNameFor = (m, who) => m.media_name || `${who || 'customer'}-${day(m.sent_at).replace(/\s+/g, '')}-${m.id}.${extFor(m.media_mime, m.media_url)}`

/** A file in the chat as WhatsApp shows one: type, name, and a way to look at it. */
function DocCard({ name, mime, url, onOpen }) {
  const ext = (String(name || '').split('.').pop() || 'file').slice(0, 4).toUpperCase()
  const isPdf = /pdf/i.test(mime || '') || ext === 'PDF'
  const [pages, setPages] = useState(null)
  return (
    <div className="wa-doc-wrap">
      {isPdf && url && <PdfThumb url={url} width={260} onPages={setPages} onClick={onOpen} />}
    <div className="wa-doc">
      <span className={`wa-doc-icon${isPdf ? ' wa-doc-pdf' : ''}`} aria-hidden="true">{isPdf ? 'PDF' : ext}</span>
      <span className="wa-doc-name">{name || 'File'}{pages ? <small>{pages} page{pages === 1 ? '' : 's'} · PDF</small> : null}</span>
      {url ? (
        <span className="wa-doc-actions">
          {isPdf && <button type="button" className="mini-btn" onClick={onOpen}>Preview</button>}
          <button type="button" className="mini-btn" onClick={() => downloadFile(url, name)}>Download</button>
        </span>
      ) : <span className="wa-doc-gone">Not kept on the server</span>}
    </div>
    </div>
  )
}

/** Why an order message cannot be sent yet, or null when it can. Shown on the greyed-out button. */
const NO_TRACKING = ['Porter', 'Self Pickup']
function notYet(o, kind) {
  const paid = o.payment_status
  switch (kind) {
    case 'advance_link': return paid !== 'Pending' ? 'The advance is already paid' : null
    case 'proforma': return paid === 'Pending' ? 'Record the advance first' : null
    case 'balance_link': return paid === 'Pending' ? 'Collect the advance first' : paid === 'Fully Paid' ? 'Already fully paid' : null
    case 'payment_qr': return paid === 'Fully Paid' ? 'Already fully paid' : null
    case 'invoice': return paid === 'Fully Paid' || (paid === '50% Paid' && ['Ready for Dispatch', 'Dispatch Pending', 'Dispatched'].includes(o.status))
      ? null : 'Issued once the order is fully paid, or Ready for Dispatch with the advance paid'
    case 'dispatch': return !o.tracking_link && !NO_TRACKING.includes(o.mot) ? 'Add the tracking ID on the order first' : null
    default: return null
  }
}

const dayStr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const todayStr = () => dayStr(new Date())
// The inbox opens on the last 30 days (today and the 29 before); the date filter widens it.
// `auto` marks that default: a search looks through every chat unless dates were picked.
const last30Days = () => { const d = new Date(); d.setDate(d.getDate() - 29); return { from: dayStr(d), to: todayStr(), auto: true } }
const ago10 = (phone) => String(phone || '').slice(-10)
const soName = (username) => { const n = String(username || '').split('@')[0].replace(/[._-]+/g, ' ').trim(); return n ? n.replace(/\b\w/g, c => c.toUpperCase()) : '' }


/** A status's colour as a pill: tinted ground, full-strength text. */
// What the Normless AI agent did on a chat, as the list shows it.
const AI_LOOK = {
  asked: { label: 'AI asked the team', color: '#f87171' },
  replied: { label: 'AI answered', color: '#a78bfa' },
  closed: { label: 'Closed by AI', color: '#a8b0be' },
  paused: { label: 'AI paused', color: '#fbbf24' },
}
const pillStyle = (color) => ({ background: `color-mix(in srgb, ${color} 16%, transparent)`, color })

/** What a template's {{n}} is filled with, from the conversation in front of the rep. */
const fillFrom = (source, thread, me) => {
  const name = thread?.lead_name || thread?.profile_name || ''
  switch (source) {
    case 'first_name': return name.split(/\s+/)[0] || ''
    case 'name': return name
    case 'company': return thread?.lead_company || ''
    case 'product': return thread?.product_interest || ''
    case 'quantity': return thread?.quantity || ''
    case 'quoted_amount': return thread?.quoted_amount != null ? Number(thread.quoted_amount).toLocaleString('en-IN') : ''
    case 'balance_due': return thread?.quoted_amount != null
      ? Math.max(0, Number(thread.quoted_amount) - Number(thread.received_amount || 0)).toLocaleString('en-IN') : ''
    case 'needed_by': return thread?.needed_by ? day(thread.needed_by) : ''
    case 'agent_name': return short(me)
    default: return ''
  }
}

/** The lead's products: the list saved with it, or the single product it had before there was one. */
const productsOf = (t) => {
  try {
    const list = JSON.parse(t?.products || 'null')
    if (Array.isArray(list) && list.length) return list.map(p => ({ product: p.product || '', color: p.color || '', quantity: p.quantity || '', sizes: p.sizes || '' }))
  } catch { /* an old lead: one product, below */ }
  return t?.product_interest ? [{ product: t.product_interest, color: '', quantity: t.quantity || '', sizes: '' }] : []
}
// The order form's printing type, from the lead's branding ("Embroidery", "Print", "Both"…).
const orderPrintingType = (v) => {
  const t = String(v || '').toLowerCase()
  const emb = /embroid/.test(t)
  const print = /print|dtf|screen|both/.test(t)
  if (emb && print) return 'DTF & Embroidery'
  if (emb) return 'Embroidery'
  if (print) return 'DTF'
  if (/^(none|plain|no)\b/.test(t)) return 'None'
  return ''
}
// The order form's placements, from what the menu asked ("Front only", "Front & back").
const orderPlacement = (v) => {
  const t = String(v || '').toLowerCase()
  if (/front/.test(t) && /back/.test(t)) return /chest/.test(t) ? 'Front Chest & Back' : 'Front & Back'
  if (/back/.test(t)) return 'Back'
  return 'Front'
}
// What a chat's row in the list shows that can change while the chat is open.
const ROW_FIELDS = ['lead_status', 'assigned_to', 'mode', 'bot_on', 'bot_answers', 'status', 'display_name', 'lead_name',
  'lead_company', 'product_interest', 'quantity']
const plainQty = (q) => (/^\s*\d+\s*(pcs|pieces|nos)?\s*$/i.test(String(q || '')) ? parseInt(q, 10) : '')

const leadFormFrom = (t) => ({
  product_interest: t?.product_interest || '',
  quantity: t?.quantity || '',
  branding: t?.branding || '',
  printing_placement: t?.printing_placement || '',
  needed_by: t?.needed_by ? String(t.needed_by).slice(0, 10) : '',
  quoted_amount: t?.quoted_amount ?? '',
  received_amount: t?.received_amount ?? '',
  lead_company: t?.lead_company || '',
  lead_notes: t?.lead_notes || '',
  products: productsOf(t),
})
// The panel's names for these, against the lead's own columns.
const LEAD_COLUMN = { lead_company: 'company', lead_notes: 'notes' }

/**
 * The WhatsApp inbox.
 *
 * Enquiries used to arrive on somebody's phone, which meant nobody else could see them: not who
 * had answered, not what was promised, not how many came in this week. This is that conversation,
 * in the CRM, beside the orders it turns into.
 *
 * Three columns: the threads, filtered by who has them and by the lead's status; the conversation
 * itself; and the lead it belongs to, edited in place. The lead's status is the shop's own list
 * (Settings › Lead statuses), so the filter chips and the panel read it from the server.
 *
 * Two WhatsApp rules show on the page because they change what a person can do. The first is the
 * 24-hour window: after a day of silence WhatsApp allows nothing but an approved template, so the
 * box says so and stops rather than letting the send fail. The second is that a thread belongs to
 * somebody — answering an unclaimed one takes it, which is how a shared inbox avoids two people
 * replying to the same customer.
 *
 * It polls rather than holding a socket open. The server runs as one process behind nginx, and a
 * three-second poll of a handful of rows is cheaper to run and far cheaper to reason about than
 * the connection handling a push would need; a message lands here within a tick of arriving.
 */
/** The message a reply answers, in brief, as WhatsApp shows it above the reply. */
function QuoteBlock({ q, who }) {
  if (!q) return <div className="wa-quote wa-quote-gone">Replying to a message that isn’t in this chat</div>
  const mine = q.direction === 'out'
  const what = q.body || q.media_name || ({ image: '📷 Photo', video: '🎥 Video', audio: '🎤 Voice note', document: '📄 Document', sticker: 'Sticker' }[q.type] || 'Message')
  const jump = () => {
    const el = document.getElementById(`wa-m-${q.id}`)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    el.classList.add('wa-msg-flash')
    setTimeout(() => el.classList.remove('wa-msg-flash'), 1400)
  }
  return (
    <button type="button" className={`wa-quote${mine ? ' wa-quote-mine' : ''}`} onClick={jump} title="Show that message">
      <b>{mine ? (q.sender_type === 'bot' ? 'Menu' : 'You') : who}</b>
      <span>{what}</span>
    </button>
  )
}

/** A file waiting to be sent: its picture, or its type. */
function StagedThumb({ file }) {
  const url = useMemo(() => (/^image\//.test(file.type) ? URL.createObjectURL(file) : null), [file])
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
  if (url) return <img className="wa-tray-thumb" src={url} alt="" />
  const ext = (file.name.split('.').pop() || 'file').slice(0, 4).toUpperCase()
  return <span className="wa-tray-thumb wa-doc-icon">{/^audio\//.test(file.type) ? '🎤' : /^video\//.test(file.type) ? '🎥' : ext}</span>
}

/** Their WhatsApp photo where we have one, else their initials. */
function Avatar({ who, large }) {
  // Which photo failed to load, so a new one is still tried.
  const [broken, setBroken] = useState(null)
  const cls = `wa-avatar${large ? ' wa-avatar-lg' : ''}`
  if (who?.avatar_url && who.avatar_url !== broken) return <img className={`${cls} wa-avatar-img`} src={who.avatar_url} alt="" onError={() => setBroken(who.avatar_url)} />
  return <span className={cls} aria-hidden="true">{initials(who?.display_name)}</span>
}

/** Whether chat a comes after chat b in the list: older last message, chats with none at the end. */
const olderThan = (a, b) => {
  const ta = a.last_message_at ? new Date(a.last_message_at).getTime() : -Infinity
  const tb = b.last_message_at ? new Date(b.last_message_at).getTime() : -Infinity
  return ta < tb || (ta === tb && a.id < b.id)
}

export default function WhatsAppInbox({ brand: brandKey = 'crewfit' }) {
  // Crewfit's inbox or Normless's: the same page, each brand's own number and API. Leads,
  // orders, quotes, the catalogue and the menu are Crewfit's alone.
  const brand = WA_BRANDS[brandKey]
  const API = brand.api
  const cf = brand.key === 'crewfit'
  const apiFetch = useApi()
  const toast = useToast()
  const { user, API_URL } = useAuth()
  const { openMenu } = useMainMenu()
  // Files the server keeps under /uploads are served from the API, which is another origin in dev.
  const fileUrl = (u) => (u && u.startsWith('/') ? `${API_URL}${u}` : u)
  const [params, setParams] = useSearchParams()
  // Voice calls: the call button, the ring for a customer's call, the in-call bar.
  const calls = useWaCalls({ API, apiFetch, toast })

  const [config, setConfig] = useState(null)
  const [filter, setFilter] = useState(params.get('filter') || 'all')
  const [focusOrder, setFocusOrder] = useState(null)    // Normless: the order the panel is about
  const [statusFilter, setStatusFilter] = useState(params.get('status') || '')
  // Newest chats first, or oldest first so the team can answer the longest-waiting customers first.
  // Remembered per browser.
  const sortKey = `wa-sort-${brandKey}`
  const [sort, setSort] = useState(() => { try { return localStorage.getItem(sortKey) === 'oldest' ? 'oldest' : 'newest' } catch { return 'newest' } })
  // Crewfit: chats with a red badge (not replied yet) on top, the rest below; remembered like the sort.
  const waitingKey = `wa-waiting-first-${brandKey}`
  const [waitingFirst, setWaitingFirst] = useState(() => { try { return localStorage.getItem(waitingKey) === '1' } catch { return false } })
  const flipWaitingFirst = () => setWaitingFirst(v => {
    try { localStorage.setItem(waitingKey, v ? '0' : '1') } catch { /* private window: just not remembered */ }
    return !v
  })
  const onTop = cf && waitingFirst
  const flipSort = () => setSort(s => {
    const next = s === 'oldest' ? 'newest' : 'oldest'
    try { localStorage.setItem(sortKey, next) } catch { /* private window: just not remembered */ }
    return next
  })
  const [search, setSearch] = useState('')
  const [term, setTerm] = useState('')
  const [conversations, setConversations] = useState([])
  const [statusCounts, setStatusCounts] = useState({})
  const [tally, setTally] = useState({ open: 0, unassigned: 0, unread: 0, waiting: 0, bot: 0, mine: 0, ticket: 0, closed: 0 })
  const [newChat, setNewChat] = useState(false)
  const [openId, setOpenId] = useState(params.get('c') ? Number(params.get('c')) : null)
  const [thread, setThread] = useState(null)
  const [messages, setMessages] = useState([])
  const [agents, setAgents] = useState([])
  const [statuses, setStatuses] = useState([])
  const [draft, setDraft] = useState('')
  const [staged, setStaged] = useState([])               // files waiting to go with the next send
  const [replyTo, setReplyTo] = useState(null)           // the message this reply answers
  const draftRef = useRef(null)
  // An emoji goes where the cursor is, and the cursor stays just after it.
  const insertEmoji = (e) => {
    const el = draftRef.current
    const at = el ? el.selectionStart ?? draft.length : draft.length
    const end = el ? el.selectionEnd ?? at : at
    const next = draft.slice(0, at) + e + draft.slice(end)
    setDraft(next)
    requestAnimationFrame(() => { if (el) { el.focus(); el.setSelectionRange(at + e.length, at + e.length) } })
  }
  const [dragging, setDragging] = useState(false)
  const [samplesOpen, setSamplesOpen] = useState(false)
  const [guideOpen, setGuideOpen] = useState(false)
  const [quickReplies, setQuickReplies] = useState([])
  const [products, setProducts] = useState([])
  const [pop, setPop] = useState(null)                 // 'snippets' | 'templates' | 'catalogue'
  const [notes, setNotes] = useState([])
  const [settings, setSettings] = useState(null)
  const [templates, setTemplates] = useState([])
  // The "reopen the chat" templates: what to send when the customer has been quiet over a day.
  const [openers, setOpeners] = useState([])
  const [picking, setPicking] = useState(null)        // the template being filled in
  const [values, setValues] = useState([])
  const [noteDraft, setNoteDraft] = useState('')
  const [lead, setLead] = useState(leadFormFrom(null))
  const [sideTab, setSideTab] = useState(cf ? 'lead' : 'customer')   // 'lead' | 'orders' | 'activity' | 'customer'
  const [orders, setOrders] = useState([])
  const [canEditOrders, setCanEditOrders] = useState(false)
  const [activity, setActivity] = useState([])
  const [orderTarget, setOrderTarget] = useState(null)  // the order drawer: a prefill or an order
  const [pending, setPending] = useState([])            // sends in flight, shown in the chat
  const [billingForm, setBillingForm] = useState({})
  const [quotes, setQuotes] = useState([])
  const [menuFlow, setMenuFlow] = useState(null)
  const [mockups, setMockups] = useState([])
  const [mockPick, setMockPick] = useState([])           // mockup ids ticked to send
  const [mockUploading, setMockUploading] = useState(false)
  const [asMockup, setAsMockup] = useState(true)          // message-box pictures at Need mockup go for approval
  const [canQuote, setCanQuote] = useState(false)
  const [quoteOpen, setQuoteOpen] = useState(false)
  const quoteToLink = useRef(null)                      // the quote an order is being made from
  const [preview, setPreview] = useState(null)          // files being looked at: { items, index }
  // The header's date range, on when each chat last moved. Empty is all time.
  const [range, setRange] = useState(last30Days)
  const [health, setHealth] = useState(null)            // is Meta still accepting our token?
  const [cataloguePdf, setCataloguePdf] = useState(null)
  const [snippetQuery, setSnippetQuery] = useState('')
  const [newReply, setNewReply] = useState(null)        // { title, body } while saving a new reply
  const [loading, setLoading] = useState(true)
  // Normless: the Shopify customer behind the chat, and a support ticket being raised from it.
  const [shop, setShop] = useState(null)               // { customer, orders, tickets, media }
  const [ticketDraft, setTicketDraft] = useState(null)  // the new ticket's prefill, while the drawer is open
  const [ticketOptions, setTicketOptions] = useState(null)
  const [ticketPhotos, setTicketPhotos] = useState([])  // chat photo message ids to copy onto it

  const feedRef = useRef(null)
  const threadRef = useRef(null)
  const fileRef = useRef(null)
  // The newest message already on screen. The poll asks for what came after it rather than
  // re-reading the whole thread every three seconds.
  const lastSeen = useRef(0)
  const stickToBottom = useRef(true)

  useEffect(() => { threadRef.current = thread }, [thread])
  const statusOf = useMemo(() => Object.fromEntries(statuses.map(s => [s.key, s])), [statuses])
  const statusLook = (key) => statusOf[key] || { name: key || 'New', color: '#8a91a0' }

  useEffect(() => {
    apiFetch(`${API}/config`).then(r => r && !r.error && setConfig(r))
    apiFetch(`${API}/agents`).then(r => r && !r.error && setAgents(r.agents || []))
    apiFetch(`${API}/quick-replies`).then(r => r && !r.error && setQuickReplies(r.quickReplies || []))
    apiFetch(`${API}/templates`).then(r => r && !r.error && setTemplates(r.templates || []))
    apiFetch(`${API}/openers`).then(r => r && !r.error && setOpeners(r.openers || []))
    apiFetch(`${API}/health`).then(r => r && setHealth(r))
    if (!cf) return
    apiFetch(`${API}/statuses`).then(r => r && !r.error && setStatuses(r.statuses || []))
    apiFetch(`${API}/catalogue`).then(r => r && !r.error && setProducts(r.products || []))
    apiFetch(`${API}/settings`).then(r => r && !r.error && setSettings(r))
    apiFetch(`${API}/flows`).then(r => r && !r.error && setMenuFlow(r.flows?.[0] || null))
    apiFetch(`${API}/catalogue-pdf`).then(r => r && !r.error && setCataloguePdf(r.catalogue))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Typing in the search box should not put a query on the wire per keystroke.
  useEffect(() => {
    const t = setTimeout(() => setTerm(search.trim()), 350)
    return () => clearTimeout(t)
  }, [search])

  // A popover closes on a click anywhere outside it.
  useEffect(() => {
    if (!pop) return
    const close = (e) => {
      const el = e.target instanceof Element ? e.target : null
      if (!el?.closest('.wa-pop-anchor') && !el?.closest('.wa-compose-row')) setPop(null)
    }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [pop])

  /* ── The thread list ─────────────────────────────────────────────────────────────────── */

  const listQuery = () => {
    const qs = new URLSearchParams({ filter, status: 'open' })
    if (term) qs.set('search', term)
    if (statusFilter) qs.set('lead_status', statusFilter)
    if (sort === 'oldest') qs.set('sort', 'oldest')
    if (onTop) qs.set('first', 'waiting')
    if (!(term && range.auto)) {
      if (range.from) qs.set('from', range.from)
      if (range.to) qs.set('to', range.to)
    }
    return qs
  }
  // Which filters the list on screen was loaded for: a refresh with the same ones keeps the pages
  // already scrolled through, a change of filter starts the list again.
  const listKey = useRef('')
  const conversationsRef = useRef([])
  conversationsRef.current = conversations
  // Each read is numbered. A slow answer to an older read — the chip just left, or a poll from three
  // seconds ago — must not land over a newer one: that put the last filter's chats back on screen.
  const listSeq = useRef(0)
  const listApplied = useRef(0)
  const wantedKey = useRef('')
  wantedKey.current = listQuery().toString()
  const loadConversations = async () => {
    const qs = listQuery()
    const key = qs.toString()
    const seq = ++listSeq.current
    const r = await apiFetch(`${API}/conversations?${qs}`)
    if (key !== wantedKey.current || seq < listApplied.current) return
    listApplied.current = seq
    if (r && !r.error) {
      const head = r.conversations || []
      const same = listKey.current === key
      listKey.current = key
      if (!same || conversationsRef.current.length <= head.length) {
        setConversations(head)
        setNextPage(r.next || null)
      } else {
        // The first page, refreshed, then the older chats already loaded below it.
        const ids = new Set(head.map(c => c.id))
        const last = head[head.length - 1]
        const byTime = (c) => (sort === 'oldest' ? olderThan(last, c) : olderThan(c, last))
        // With "Not replied first", a waiting chat comes before every answered one.
        const further = (c) => (!onTop || (c.unreplied > 0) === (last.unreplied > 0) ? byTime(c) : last.unreplied > 0)
        setConversations(prev => [...head, ...prev.filter(c => !ids.has(c.id) && (!last || further(c)))])
      }
      setTally(r.tally || { open: 0, unassigned: 0, unread: 0 })
      setStatusCounts(r.statusCounts || {})
    }
    setLoading(false)
  }

  // The next 60 chats, when the list is scrolled near its end.
  const [nextPage, setNextPage] = useState(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const loadMore = async () => {
    if (!nextPage || loadingMore) return
    setLoadingMore(true)
    const qs = listQuery()
    qs.set('before_id', String(nextPage.before_id))
    qs.set('before_at', nextPage.before_at || '')
    if (nextPage.before_flag != null) qs.set('before_flag', String(nextPage.before_flag))
    const key = listQuery().toString()
    const r = await apiFetch(`${API}/conversations?${qs}`)
    if (r && !r.error && listKey.current === key && wantedKey.current === key) {
      setConversations(prev => {
        const have = new Set(prev.map(c => c.id))
        return [...prev, ...(r.conversations || []).filter(c => !have.has(c.id))]
      })
      setNextPage(r.next || null)
    }
    setLoadingMore(false)
  }
  const onListScroll = (e) => {
    const el = e.currentTarget
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 400) loadMore()
  }

  useEffect(() => {
    setLoading(true)
    setNextPage(null)
    loadConversations()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter, term, statusFilter, sort, range, waitingFirst])

  // The open chat's row, kept in step with the chat itself. A refresh re-reads only the first page,
  // so a chat further down (scrolled to) would show its old status until a reload; with a status
  // filter on, a chat that no longer matches it leaves the list.
  useEffect(() => {
    if (!thread?.id) return
    setConversations(list => {
      const at = list.findIndex(c => c.id === thread.id)
      if (at < 0) return list
      if (statusFilter && thread.lead_status !== statusFilter) return list.filter(c => c.id !== thread.id)
      const row = list[at]
      if (ROW_FIELDS.every(k => (row[k] ?? null) === (thread[k] ?? null))) return list
      const next = [...list]
      next[at] = { ...row, ...Object.fromEntries(ROW_FIELDS.map(k => [k, thread[k] ?? null])) }
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread])

  /* ── One conversation ────────────────────────────────────────────────────────────────── */

  // The chat whose messages, notes and orders are on screen, and the one asked for last. Every read
  // for a chat checks it is still that chat when the answer comes back: switching quickly used to
  // let the last chat's messages, notes or orders land in the new one.
  const shownId = useRef(null)
  const wantedId = useRef(null)
  const showThread = (t) => {
    shownId.current = t?.id ?? null
    setThread(t)
    setLead(leadFormFrom(t))
    setBillingForm(Object.fromEntries(BILLING.map(([k]) => [k, t?.[k] || ''])))
  }

  const openConversation = async (id) => {
    wantedId.current = id
    setOpenId(id)
    setPop(null)
    // The chat's own address; an ?order= link has done its job once the chat is open.
    setParams(prev => { const next = new URLSearchParams(prev); next.set('c', String(id)); next.delete('order'); return next },
      { replace: true })

    // Everything the chat needs, read together and put on screen in one go: the last chat stays
    // (faded) until then, rather than its header sitting over an empty feed and its notes and orders
    // beside the new one's messages.
    const get = (path) => apiFetch(`${API}/conversations/${id}${path}`)
    const [r, m, n, a, o, q, mk] = await Promise.all([
      get(''), get('/messages'), get('/notes'), get('/activity'),
      cf ? get('/orders') : null, cf ? get('/quotes') : null, cf ? get('/mockups') : null,
    ])
    if (wantedId.current !== id) return
    if (!r || r.error) {
      // Back to the chat still on screen.
      wantedId.current = shownId.current
      setOpenId(shownId.current)
      return toast.error(r?.error || 'Could not open that conversation')
    }
    stickToBottom.current = true
    showThread(r.conversation)
    setMessages(m && !m.error ? m.messages || [] : [])
    lastSeen.current = m?.messages?.length ? m.messages[m.messages.length - 1].id : 0
    setNotes(n && !n.error ? n.notes || [] : [])
    setActivity(a && !a.error ? a.activity || [] : [])
    if (cf) {
      setOrders(o && !o.error ? o.orders || [] : []); setCanEditOrders(!!o?.canEdit)
      setQuotes(q && !q.error ? q.quotes || [] : []); setCanQuote(!!q?.canQuote)
      const list = mk && !mk.error ? mk.mockups || [] : []
      setMockups(list); setMockPick(list.filter(x => !x.sent_at).map(x => x.id))
    } else { setShop(null); setFocusOrder(null); loadShop(id) }
    apiFetch(`${API}/conversations/${id}/read`, { method: 'POST' })
    setConversations(list => list.map(c => (c.id === id ? { ...c, unread_count: 0 } : c)))
  }

  const loadShop = async (id = thread?.id) => {
    if (!id) return
    const r = await apiFetch(`${API}/conversations/${id}/customer`)
    if (r && !r.error && shownId.current === id) setShop(r)
  }

  /**
   * Pictures attached in the message box of a lead at Need mockup go as the mockup for approval:
   * saved under Design mockups, then sent with the Confirm / Need changes buttons (or the
   * "mockup is ready" template past the 24-hour window). Designers attach them there by habit.
   */
  const sendAsMockups = async (files, body, quote) => {
    if (body) await sendOne(body, null, quote)
    const fd = new FormData()
    for (const f of files) fd.append('files', f)
    const before = new Set(mockups.map(m => m.id))
    const up = await apiFetch(`${API}/conversations/${thread.id}/mockups`, { method: 'POST', body: fd })
    if (!up || up.error) return toast.error(up?.error || 'Could not upload the mockups', { duration: 0 })
    const ids = up.mockups.filter(m => !before.has(m.id)).map(m => m.id)
    setMockups(up.mockups)
    await track({
      label: thread.window_open ? `🎨 ${ids.length} mockup${ids.length > 1 ? 's' : ''} for approval` : '🎨 Mockup ready — asking the customer to reply', retryKey: 'mockups',
      stages: ORDER_STAGES.mockups,
      run: () => apiFetch(`${API}/conversations/${thread.id}/mockups/send`, { method: 'POST', body: JSON.stringify({ ids }) }),
      onDone: (r) => {
        for (const m of r.messages || []) appendSent(m)
        setMockups(r.mockups); setMockPick([]); loadActivity()
        if (r.waiting) { toast.success('The customer was told the mockup is ready — it goes to them the moment they reply'); poll.current() }
      },
    })
  }

  const uploadMockups = async (files) => {
    if (!files?.length) return
    setMockUploading(true)
    const fd = new FormData()
    for (const f of files) fd.append('files', f)
    const r = await apiFetch(`${API}/conversations/${thread.id}/mockups`, { method: 'POST', body: fd })
    setMockUploading(false)
    if (!r || r.error) return toast.error(r?.error || 'Could not upload the mockups')
    setMockups(r.mockups)
    setMockPick(r.mockups.filter(m => !m.sent_at).map(m => m.id))
    loadActivity()
  }

  /** Pick a mockup as the order's design: Create order puts the picked ones in its design mock. */
  const pickForOrder = async (m) => {
    const r = await apiFetch(`${API}/conversations/${thread.id}/mockups/${m.id}/order`, { method: 'POST', body: JSON.stringify({ on: !m.for_order }) })
    if (!r || r.error) return toast.error(r?.error || 'Could not change that mockup')
    setMockups(r.mockups)
  }

  const removeMockup = async (m) => {
    // The ✕ sits on the picture's corner, where a designer reaching for the picture lands: ask first.
    if (!await toast.confirm({
      title: 'Remove this mockup?',
      message: m.sent_at ? 'It is taken off the list here; the customer still has the copy that went to them.' : 'It has not been sent. Upload it again if you need it back.',
      confirmLabel: 'Remove', danger: true,
    })) return
    const r = await apiFetch(`${API}/conversations/${thread.id}/mockups/${m.id}`, { method: 'DELETE' })
    if (!r || r.error) return toast.error(r?.error || 'Could not remove that')
    setMockups(r.mockups)
    setMockPick(p => p.filter(x => x !== m.id))
  }

  const sendMockups = async () => {
    const chosen = mockups.filter(m => mockPick.includes(m.id))
    if (!chosen.length) return toast.error('Tick the mockups to send')
    if (chosen.some(m => m.sent_at) && !await toast.confirm({
      title: 'Some of these were already sent',
      message: `${chosen.filter(m => m.sent_at).length} of the ${chosen.length} went to ${thread.display_name} before. Send them again?`,
      confirmLabel: 'Send again',
    })) return
    await track({
      label: thread.window_open ? `🎨 ${chosen.length} mockup${chosen.length > 1 ? 's' : ''} for approval` : '🎨 Mockup ready — asking the customer to reply', retryKey: 'mockups',
      stages: [[0, 'Uploading the mockup…'], [3000, 'Sending to WhatsApp…']],
      run: () => apiFetch(`${API}/conversations/${thread.id}/mockups/send`, { method: 'POST', body: JSON.stringify({ ids: chosen.map(m => m.id) }) }),
      onDone: (r) => {
        for (const m of r.messages || []) appendSent(m)
        setMockups(r.mockups); setMockPick([]); loadActivity()
        if (r.waiting) { toast.success('The customer was told the mockup is ready — it goes to them the moment they reply'); poll.current() }
      },
    })
  }

  // Everything the customer has sent, newest first: logos, references, payment screenshots.
  const customerFiles = messages.filter(m => m.direction === 'in' && m.media_url).slice().reverse()
  // Each message's reaction, by its WhatsApp id: the latest one wins, an empty one takes it back.
  const reactions = useMemo(() => {
    const out = {}
    for (const m of messages) if (m.type === 'reaction' && m.reply_to) out[m.reply_to] = m.body || undefined
    return out
  }, [messages])
  const asItem = (m) => ({ url: fileUrl(m.media_url), name: m.media_name || fileNameFor(m, ago10(thread?.phone)), mime: m.media_mime, when: `${day(m.sent_at)} ${clock(m.sent_at)}` })
  // A photo or file in the chat opens with every other one in the chat beside it, in chat order.
  const openFile = (m) => {
    const all = messages.filter(x => x.media_url && x.type !== 'call')
    setPreview({ items: all.map(asItem), index: Math.max(0, all.findIndex(x => x.id === m.id)) })
  }
  const downloadAll = async () => {
    for (const m of customerFiles) {
      await downloadFile(fileUrl(m.media_url), fileNameFor(m, ago10(thread.phone)))
      await new Promise(r => setTimeout(r, 300))    // browsers drop downloads fired all at once
    }
  }

  const loadOrders = async (id = thread?.id) => {
    if (!id) return
    const [r, q] = await Promise.all([
      apiFetch(`${API}/conversations/${id}/orders`),
      apiFetch(`${API}/conversations/${id}/quotes`),
    ])
    if (shownId.current !== id) return
    if (r && !r.error) { setOrders(r.orders || []); setCanEditOrders(!!r.canEdit) }
    if (q && !q.error) { setQuotes(q.quotes || []); setCanQuote(!!q.canQuote) }
  }
  const loadActivity = async (id = thread?.id) => {
    if (!id) return
    const r = await apiFetch(`${API}/conversations/${id}/activity`)
    if (r && !r.error && shownId.current === id) setActivity(r.activity || [])
  }

  /* ── Normless: support tickets from the chat ───────────────────────────────────────────── */

  const canTicket = ['admin', 'owner'].includes(user?.role) || !!user?.can_edit_support
  // The order the Normless panel is about: the one picked, else the latest.
  const nlOrder = shop?.orders?.find(o => o.order_number === focusOrder) || shop?.orders?.[0] || null
  const chatPhotos = messages.filter(m => m.direction === 'in' && m.media_url && /^image\/(jpeg|png|webp)$/.test(m.media_mime || ''))

  /** Open Support's own ticket form, filled in from the chat and, when given, one order. */
  const raiseTicket = async (order = null) => {
    if (thread?.is_demo) return toast.info('This is the demo chat — tickets can only be raised from a real customer’s chat.')
    if (!ticketOptions) {
      const o = await apiFetch('/api/support/options')
      if (!o || o.error) return toast.error(o?.error || 'Could not open Support')
      setTicketOptions(o)
    }
    const c = shop?.customer
    // The latest photos the customer sent are the likely proof; a person unticks what is not.
    setTicketPhotos(chatPhotos.slice(-8).map(m => m.id))
    setTicketDraft({
      order_number: order?.order_number || '',
      customer_name: c?.name || thread.profile_name || '',
      customer_phone: thread.phone_pretty || '',
      customer_email: c?.email || '',
      source: 'WhatsApp',
    })
  }

  const ticketRaised = async (ticket, isNew) => {
    setTicketDraft(null)
    if (!isNew || !ticket?.id) return
    const link = await apiFetch(`${API}/conversations/${thread.id}/ticket`, {
      method: 'POST', body: JSON.stringify({ ticket_id: ticket.id, message_ids: ticketPhotos }),
    })
    if (!link || link.error) toast.error(link?.error || 'The ticket was raised, but not tied to this chat')
    else if (link.copied) toast.success(`${link.copied} photo${link.copied === 1 ? '' : 's'} from the chat added to ${refOf(ticket)}`)
    // The server has already told the customer the ticket number; the chat picks it up on its next poll.
    setSideTab('tickets')
    loadShop()
    loadActivity()
  }

  /** Where an order is, written for the customer — put in the reply box to check before sending. */
  const orderStatusText = (o) => {
    const items = o.items.map(i => `${i.title}${i.variant ? ` (${i.variant})` : ''}`).join(', ')
    const lines = [`Your order ${o.order_number}${items ? ` — ${items}` : ''}:`]
    if (o.state === 'Cancelled') lines.push('This order was cancelled.')
    else if (o.state === 'Shipped') {
      lines.push(`Shipped${o.shipped_at ? ` on ${day(o.shipped_at)}` : ''}${o.dispatch?.courier ? ` with ${o.dispatch.courier}` : ''}.`)
      if (o.dispatch?.tracking_url) lines.push(`Track it here: ${o.dispatch.tracking_url}`)
    } else lines.push('It hasn’t shipped yet — orders go out within 1–3 business days.')
    setDraft(lines.join('\n'))
  }

  // Normless has no settings tab for templates yet: a manager pulls the approved ones from Meta here.
  const syncTemplates = async () => {
    const r = await apiFetch(`${API}/templates/sync`, { method: 'POST' })
    if (!r || r.error) return toast.error(r?.error || 'Could not read the templates from Meta')
    const t = await apiFetch(`${API}/templates`)
    if (t && !t.error) setTemplates(t.templates || [])
    toast.success(`${r.approved} approved template${r.approved === 1 ? '' : 's'}`)
  }

  // A conversation linked to from elsewhere — a notification, a bookmark — opens on arrival.
  useEffect(() => {
    const orderId = cf && params.get('order')
    if (orderId) {
      apiFetch(`${API}/orders/${orderId}/conversation`).then(r => {
        if (!r || r.error) return toast.error(r?.error || 'Could not open the chat for that order')
        openConversation(r.conversation.id).then(() => setSideTab('orders'))
        loadConversations()
      })
    } else if (openId && !thread) openConversation(openId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* ── Keeping up ──────────────────────────────────────────────────────────────────────── */

  // Held in a ref and called by one interval that is created once. Hanging the interval off the
  // loading functions themselves re-creates it on every render — the page then reloads itself as
  // fast as the server can answer, and the thread list is rebuilt under the cursor.
  const poll = useRef(() => {})
  poll.current = async () => {
    if (document.hidden) return
    loadConversations()
    // The chat on screen, not one still opening: its messages would be added to this one's.
    const openId = shownId.current
    if (!openId || wantedId.current !== openId) return
    const stillHere = () => shownId.current === openId && wantedId.current === openId
    const m = await apiFetch(`${API}/conversations/${openId}/messages?after=${lastSeen.current}`)
    if (!stillHere()) return
    if (m && !m.error && m.messages?.length) {
      setMessages(list => {
        const have = new Set(list.map(x => x.id))
        return [...list, ...m.messages.filter(x => !have.has(x.id))]
      })
      lastSeen.current = m.messages[m.messages.length - 1].id
      apiFetch(`${API}/conversations/${openId}/read`, { method: 'POST' })
    }
    // Delivered and read arrive on messages already here: changed ticks are put on in place.
    if (m && !m.error && m.ticks?.length) {
      const now = new Map(m.ticks.map(t => [t.id, t]))
      setMessages(list => {
        let moved = false
        const next = list.map(x => {
          const t = now.get(x.id)
          if (!t || (t.status === x.status && t.error === x.error)) return x
          moved = true
          return { ...x, status: t.status, error: t.error }
        })
        return moved ? next : list
      })
    }
    // A customer's photo or file is downloaded a moment after its message arrives: put the file on
    // the message already on screen as soon as it lands, without a reload.
    if (m && !m.error && m.media?.length) {
      const now = new Map(m.media.map(x => [x.id, x]))
      setMessages(list => {
        let moved = false
        const next = list.map(x => {
          const f = now.get(x.id)
          if (!f || (f.media_url === x.media_url && f.media_mime === x.media_mime && f.media_name === x.media_name)) return x
          moved = true
          return { ...x, media_url: f.media_url, media_mime: f.media_mime, media_name: f.media_name }
        })
        return moved ? next : list
      })
    }
    // The 24-hour countdown moves whether or not anything new arrives, so the header is
    // refreshed too. The lead form is left alone:
    // somebody may be typing in it.
    const r = await apiFetch(`${API}/conversations/${openId}`)
    if (r && !r.error && stillHere()) {
      // Fields the customer just filled in through the chat appear without a reload — but never
      // over something a rep is in the middle of typing.
      const prev = threadRef.current
      const focused = document.activeElement?.id?.startsWith('wa-b-') ? document.activeElement.id.slice(5) : null
      const changed = BILLING.map(([k]) => k).filter(k => k !== focused && (r.conversation[k] || '') !== (prev?.[k] || ''))
      if (changed.length) setBillingForm(f => ({ ...f, ...Object.fromEntries(changed.map(k => [k, r.conversation[k] || ''])) }))
      // Sizes and placement the customer sent in the chat (or the menu saved), unless the rep is
      // editing the products or the placement just now.
      const editing = document.activeElement?.closest?.('.wa-products') || document.activeElement?.id === 'wa-lead-placement'
      if (!editing && (JSON.stringify(productsOf(r.conversation)) !== JSON.stringify(productsOf(prev))
        || (r.conversation.printing_placement || '') !== (prev?.printing_placement || ''))) {
        setLead(l => ({ ...l, products: productsOf(r.conversation), printing_placement: r.conversation.printing_placement || '' }))
      }
      setThread(r.conversation)
    }
  }

  useEffect(() => {
    const t = setInterval(() => poll.current(), 3000)
    return () => clearInterval(t)
  }, [])

  // A call's line in the thread changes as the call goes (ringing → 4 min 10 s, or missed), which
  // the poll for new messages cannot see, so the thread is re-read whole when calls change.
  useEffect(() => {
    const id = shownId.current
    if (!id || !calls.version) return
    apiFetch(`${API}/conversations/${id}/messages`).then(all => {
      if (!all || all.error || !all.messages || shownId.current !== id) return
      setMessages(list => [...all.messages, ...list.filter(x => x.id > (all.messages.at(-1)?.id || 0))])
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calls.version])

  // Follow the conversation down as it grows, unless the person has scrolled up to read history.
  useEffect(() => {
    const el = feedRef.current
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
  }, [messages])

  const onFeedScroll = () => {
    const el = feedRef.current
    if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }

  /* ── Sending ─────────────────────────────────────────────────────────────────────────── */

  const appendSent = (message, from = null) => {
    // A send that lands after the person has moved to another chat belongs to the one it went to —
    // by the message's own chat, or else the chat the send was made from.
    const owner = message?.conversation_id || from
    if (owner && owner !== shownId.current) return loadConversations()
    setMessages(list => [...list, message])
    lastSeen.current = message.id
    stickToBottom.current = true
    loadConversations()
  }

  /**
   * Every send shows in the chat the moment it is clicked, as a bubble that says what is happening
   * — making the link, generating the PDF, uploading — and turns into the real message when it
   * lands, or red with the reason and a Retry when it does not. Without it a send that takes a few
   * seconds looks like nothing happened, and people click again.
   */
  const track = async ({ label, stages = [], run, onDone, retryKey }) => {
    const id = `p${Date.now()}${Math.random().toString(36).slice(2, 6)}`
    const conv = shownId.current
    stickToBottom.current = true
    setPending(list => [...list, { id, conv, label, stage: stages[0]?.[1] || 'Sending…', retryKey }])
    const timers = stages.slice(1).map(([ms, text]) => setTimeout(() =>
      setPending(list => list.map(x => (x.id === id && !x.error ? { ...x, stage: text } : x))), ms))
    const r = await run()
    timers.forEach(clearTimeout)
    if (!r || r.error) {
      setPending(list => list.map(x => (x.id === id ? { ...x, error: r?.error || 'Could not send that', retry: () => { dismissPending(id); track({ label, stages, run, onDone, retryKey }) } } : x)))
      return null
    }
    setPending(list => list.filter(x => x.id !== id))
    // onDone puts the result on screen (messages, mockups, the lead): only for the chat it was
    // sent from. Somebody who has moved on sees it there when they go back.
    if (shownId.current === conv) onDone?.(r)
    else loadConversations()
    return r
  }
  const dismissPending = (id) => setPending(list => list.filter(x => x.id !== id))
  // Sends in flight for the chat on screen; another chat's stay with that chat.
  const pendingHere = pending.filter(x => x.conv === thread?.id)
  const busyWith = (key) => pendingHere.some(x => x.retryKey === key && !x.error)

  // Attachments a lead at Need mockup can take as its mockup: pictures and PDFs only.
  const mockupAttach = (files) => cf && thread?.lead_id && thread.lead_status === 'need_mockup' && files.length > 0
    && files.every(f => /^image\//.test(f.type) || f.type === 'application/pdf')
  const sendOne = (body, file, quote) => {
    const form = new FormData()
    if (body) form.append('body', body)
    if (file) form.append('file', file)
    if (quote) form.append('reply_to', String(quote.id))
    return track({
      label: file ? `📎 ${file.name}${body ? ` — ${body}` : ''}` : body,
      stages: file ? [[0, 'Uploading the file…'], [2500, 'Sending to WhatsApp…']] : [[0, 'Sending…']],
      run: () => apiFetch(`${API}/conversations/${thread.id}/messages`, { method: 'POST', body: form }),
      onDone: (r) => appendSent(r.message),
    })
  }
  /**
   * What is typed and every file waiting, in order: one WhatsApp message each. The words go as the
   * first file's caption (a voice note carries none, so then they go on their own first), and only
   * the first message carries the reply.
   */
  const send = async () => {
    if (!thread) return
    const body = draft.trim()
    const files = staged
    if (!files.length && !body) return
    const quote = replyTo
    // The box is cleared at once: what was typed now lives in the pending bubbles.
    setDraft(''); setStaged([]); setReplyTo(null)
    if (!files.length) return sendOne(body, null, quote)
    if (asMockup && mockupAttach(files)) return sendAsMockups(files, body, quote)
    const captionable = !/^audio\//.test(files[0].type)
    if (body && !captionable) await sendOne(body, null, quote)
    for (const [i, f] of files.entries()) {
      await sendOne(i === 0 && captionable ? body : '', f, i === 0 && (captionable || !body) ? quote : null)
    }
  }
  const MAX_FILES = 10
  const stage = (list) => {
    const files = [...(list || [])].filter(f => f && f.size > 0)
    if (!files.length) return
    setStaged(s => {
      const next = [...s, ...files].slice(0, MAX_FILES)
      if (s.length + files.length > MAX_FILES) toast.error(`Up to ${MAX_FILES} files at a time`)
      return next
    })
  }
  // Dropped on the chat, or pasted into the reply box (a screenshot): waits beside the box.
  const dropProps = thread?.window_open ? {
    onDragOver: (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); setDragging(true) } },
    onDragLeave: (e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false) },
    onDrop: (e) => { e.preventDefault(); setDragging(false); stage(e.dataTransfer?.files) },
  } : {}

  // Crewfit: the chat's red badge — the customer's messages since a person last answered — for the
  // strip above the reply box. Gone the moment somebody's reply is on screen, before the next poll
  // brings the count down.
  const waitingHere = (() => {
    if (!cf || !thread || !(thread.unreplied > 0)) return 0
    const last = messages.findLast(m => m.type !== 'reaction')
    if (last?.direction === 'out' && ['user', 'phone'].includes(last.sender_type)) return 0
    return thread.unreplied
  })()

  /** "No reply needed": the badge comes off this chat until the customer writes again. */
  const settle = async () => {
    const name = String(thread.display_name || 'The customer').trim()
    const n = waitingHere
    if (!await toast.confirm({
      title: 'No reply needed?',
      message: `${name}'s ${n === 1 ? 'message' : `${n} messages`} will be marked as needing no reply, and the red badge goes away from the chat list. If they write again, the badge comes back.`,
      confirmLabel: 'Mark as no reply needed',
    })) return
    const r = await apiFetch(`${API}/conversations/${thread.id}/settle`, { method: 'POST' })
    if (!r || r.error) return toast.error(r?.error || 'Could not mark that')
    setThread(r.conversation)
    toast.success('Marked — no reply needed')
    loadConversations()
  }

  // Above the reply box, and above the lock when the chat is somebody else's or nobody's: clearing a
  // badge needs no typing, so a manager or the next person on shift can do it without taking the chat.
  const settleStrip = waitingHere > 0 && (
    <div className="wa-settle">
      <span className="wa-unread wa-unread-waiting" aria-hidden="true">{waitingHere}</span>
      <span className="wa-settle-text">{String(thread.display_name || 'The customer').split(' ')[0]} is waiting for a reply. Nothing to answer?</span>
      <button type="button" className="mini-btn" onClick={settle}><Icon name="check" size={12} /> No reply needed</button>
    </div>
  )

  const onKeyDown = (e) => {
    if (pop === 'snippets' && draft.startsWith('/')) {
      if (e.key === 'Escape') { setPop(null); return }
      if (e.key === 'Enter') {
        e.preventDefault()
        const first = matchingReplies[0]
        if (first) pickReply(first, true)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
    if (e.key === 'Escape' && replyTo) setReplyTo(null)
  }

  // "/" at the start of the reply box opens the saved replies, filtered by what follows it.
  const onDraftChange = (value) => {
    setDraft(value)
    if (value.startsWith('/')) { setSnippetQuery(value.slice(1)); setPop('snippets') }
    else if (pop === 'snippets' && draft.startsWith('/')) setPop(null)
  }

  const matchingReplies = quickReplies.filter(q => {
    const t = snippetQuery.trim().toLowerCase()
    return !t || q.title.toLowerCase().includes(t) || q.body.toLowerCase().includes(t)
  })

  const pickReply = (q, replaceSlash = false) => {
    setDraft(d => (replaceSlash || d.startsWith('/') ? q.body : (d ? d + '\n' : '') + q.body))
    setPop(null)
    setSnippetQuery('')
  }

  const saveReply = async () => {
    const title = newReply.title.trim()
    const body = newReply.body.trim()
    if (!title || !body) return toast.error('Give the reply a name and some words')
    const r = await apiFetch(`${API}/quick-replies`, { method: 'POST', body: JSON.stringify({ title, body }) })
    if (!r || r.error) return toast.error(r?.error || 'Could not save that reply')
    setQuickReplies(list => [...list, r.quickReply])
    setNewReply(null)
    toast.success(`Saved “${title}” — type / in the reply box to use it`)
  }

  const removeReply = async (q) => {
    if (!await toast.confirm({ title: `Remove “${q.title}”?`, message: 'Everyone on the team loses it.', danger: true })) return
    const r = await apiFetch(`${API}/quick-replies/${q.id}`, { method: 'DELETE' })
    if (!r || r.error) return toast.error(r?.error || 'Could not remove that reply')
    setQuickReplies(list => list.filter(x => x.id !== q.id))
  }

  const canChangeReply = (q) => config?.canManage || String(q.created_by || '').toLowerCase() === String(user?.username || '').toLowerCase()

  const sendCataloguePdf = async () => {
    setPop(null)
    if (busyWith('catalogue')) return
    await track({
      label: `📄 ${cataloguePdf?.filename || 'Catalogue PDF'}`, retryKey: 'catalogue',
      stages: [[0, 'Uploading the catalogue to WhatsApp…'], [6000, 'Still uploading — it is a large file…']],
      run: () => apiFetch(`${API}/conversations/${thread.id}/catalogue-pdf`, { method: 'POST' }),
      onDone: (r) => { appendSent(r.message); loadActivity() },
    })
  }

  /** The office's pin on the map, or the Google review request with its button. */
  const sendOffice = async (what) => {
    if (busyWith(`office:${what}`)) return
    await track({
      label: what === 'location' ? '📍 Office location' : '⭐ Google review request', retryKey: `office:${what}`,
      stages: [[0, 'Sending…']],
      run: () => apiFetch(`${API}/conversations/${thread.id}/office/${what}`, { method: 'POST' }),
      onDone: (r) => { appendSent(r.message); loadActivity() },
    })
  }

  const sendProduct = async (p) => {
    setPop(null)
    await track({
      label: `👕 ${p.name}`, retryKey: `product:${p.id}`,
      stages: p.image_url ? [[0, 'Uploading the photo…'], [2500, 'Sending to WhatsApp…']] : [[0, 'Sending…']],
      run: () => apiFetch(`${API}/conversations/${thread.id}/product`, { method: 'POST', body: JSON.stringify({ product_id: p.id }) }),
      onDone: (r) => appendSent(r.message),
    })
  }

  // What each order message is doing while it sends, in the order it does it.
  const ORDER_STAGES = {
    summary: [[0, 'Making the advance payment link…'], [2500, 'Sending the summary…']],
    advance_link: [[0, 'Making the Razorpay link…'], [2500, 'Sending it…']],
    balance_link: [[0, 'Making the Razorpay link…'], [2500, 'Sending it…']],
    advance_received: [[0, 'Generating the proforma PDF…'], [2500, 'Uploading to WhatsApp…'], [6000, 'Sending the message…']],
    proforma: [[0, 'Generating the proforma PDF…'], [2500, 'Uploading to WhatsApp…']],
    invoice: [[0, 'Generating the tax invoice PDF…'], [2500, 'Uploading to WhatsApp…']],
    photos: [[0, 'Preparing the photos…'], [3000, 'Uploading them to WhatsApp…'], [9000, 'Still uploading — several photos…']],
    mockups: [[0, 'Preparing the mockups…'], [3000, 'Uploading them to WhatsApp…']],
    payment_qr: [[0, 'Uploading the QR…'], [2500, 'Sending it…']],
    dispatch: [[0, 'Sending the tracking details…'], [2500, 'Asking for a Google review…']],
    review: [[0, 'Sending the review request…']],
  }

  /** One order message — a payment link, an invoice, the tracking — straight into this chat. */
  const sendOrder = async (order, kind) => {
    setPop(null)
    const key = `${order.id}:${kind}`
    if (busyWith(key)) return
    const label = ORDER_SENDS.find(([k]) => k === kind)?.[1] || kind
    // Already sent: say when, and let the rep decide. A customer who lost the link needs it again.
    const sentAt = order.sent?.[kind]
    if (sentAt && !await toast.confirm({
      title: `${label} already sent for CF-${order.sl_no}`,
      message: `It went to ${thread.display_name} on ${day(sentAt)} at ${clock(sentAt)}. Send it again?`,
      confirmLabel: 'Send again', cancelLabel: 'Cancel',
    })) return
    await track({
      label: `CF-${order.sl_no} · ${label}`, retryKey: key, stages: ORDER_STAGES[kind],
      run: () => apiFetch(`${API}/conversations/${thread.id}/orders/${order.id}/send`, { method: 'POST', body: JSON.stringify({ kind }) }),
      onDone: (r) => { for (const m of r.messages || []) appendSent(m); loadOrders(); loadActivity() },
    })
  }

  const sendQr = async () => {
    setPop(null)
    if (busyWith('qr')) return
    await track({
      label: '🔳 Payment QR', retryKey: 'qr', stages: ORDER_STAGES.payment_qr,
      run: () => apiFetch(`${API}/conversations/${thread.id}/payment-qr`, { method: 'POST', body: '{}' }),
      onDone: (r) => { appendSent(r.message); loadActivity() },
    })
  }

  const askBilling = async () => {
    if (busyWith('billing')) return
    await track({
      label: '🧾 Billing details request', retryKey: 'billing', stages: [[0, 'Sending the request…']],
      run: () => apiFetch(`${API}/conversations/${thread.id}/billing`, { method: 'POST' }),
      onDone: (r) => { setThread(r.conversation); loadActivity(); poll.current() },
    })
  }

  /** The order form, filled in from what the chat already knows. Nothing is saved until Save. */
  const createOrder = () => {
    // Only a plain number is a quantity; "50-200" from the menu is a range, left for the rep to settle.
    const qty = /^\s*\d+\s*(pcs|pieces|nos)?\s*$/i.test(String(thread.quantity || '')) ? parseInt(thread.quantity, 10) : ''
    const local = ago10(thread.phone)
    setOrderTarget({
      customer_name: thread.lead_name || thread.profile_name || '',
      contact_number: local, whatsapp_number: local,
      billing_name: thread.billing_name || thread.lead_company || '',
      billing_address: thread.billing_address || '',
      delivery_location: thread.delivery_address || thread.billing_address || '',
      billing_mobile: ago10(thread.billing_mobile || ''),
      billing_email: thread.billing_email || '',
      gst_number: /^na$/i.test(thread.gst_number || '') ? '' : (thread.gst_number || ''),
      order_date: todayStr(), status: 'Awaiting Payment', payment_status: 'Pending', layout_status: 'Pending',
      customer_type: 'New', ship_region: 'Tamil Nadu', _gstPct: 5,
      notes: thread.lead_notes || '',
      // Whoever raises it is the sales officer, by the name the order list knows them by.
      so: soName(user?.username),
      contact_person: thread.contact_person || thread.lead_name || thread.profile_name || '',
      wa_lead_id: thread.lead_id,
      // One line per product on the enquiry.
      line_items: (productsOf(thread).length ? productsOf(thread) : [{ product: '', quantity: thread.quantity }]).map((p, i) => ({
        // The catalogue's own spelling of the colour, so the form's colour list shows it chosen.
        product: p.product || '', color: coloursOf(p.product).find(c => c.toLowerCase() === String(p.color || '').trim().toLowerCase()) || p.color || '',
        printing_placement: orderPlacement(thread.printing_placement),
        printing_type: orderPrintingType(thread.branding),
        qty: productsOf(thread).length > 1 ? plainQty(p.quantity) : qty, unit_price: '', product_total: '', size_breakdown: p.sizes || '',
        // The mockups picked for the order are its design mock (on the first product when there are several).
        ...(i === 0 && mockups.some(m => m.for_order) ? { mockImages: mockups.filter(m => m.for_order).map(m => m.url) } : {}),
      })),
    })
  }

  const sendQuote = async (q) => {
    const key = `quote:${q.id}`
    if (busyWith(key)) return
    if (q.sent_at && !await toast.confirm({
      title: `Quote #${q.id} already sent`,
      message: `It went to ${thread.display_name} on ${day(q.sent_at)} at ${clock(q.sent_at)}. Send it again?`,
      confirmLabel: 'Send again', cancelLabel: 'Cancel',
    })) return
    await track({
      label: `📄 Quote #${q.id} · ${money(q.grand_total)}`, retryKey: key,
      stages: [[0, 'Generating the quotation PDF…'], [2500, 'Uploading to WhatsApp…']],
      run: () => apiFetch(`${API}/conversations/${thread.id}/quotes/${q.id}/send`, { method: 'POST' }),
      onDone: (r) => { appendSent(r.message); loadOrders(); loadActivity() },
    })
  }

  const previewQuote = async (q) => {
    const r = await apiFetch(`/api/crewfit/quotes/${q.id}/pdf`, { responseType: 'blob' })
    if (!r || r.error) return toast.error(r?.error || 'Could not open the quote')
    setPreview({ items: [{ url: URL.createObjectURL(r.blob), name: `Quote #${q.id}`, mime: 'application/pdf' }], index: 0 })
  }

  /** The order form from an accepted quote: its products and prices, plus the billing details. */
  const orderFromQuote = (q) => {
    createOrder()
    quoteToLink.current = q.id
    setOrderTarget(t => ({
      ...t,
      shipping: q.shipping_charge,
      notes: `${t.notes ? `${t.notes}\n` : ''}From quote #${q.id}`,
      line_items: (q.line_items || []).map(li => ({
        product: li.product_name, color: productsOf(thread).find(p => p.product === li.product_name)?.color || '',
        printing_placement: li.printing_placement || 'Front', printing_type: li.printing_type || '',
        qty: li.qty, unit_price: li.price_per_piece, product_total: li.line_total, size_breakdown: '',
      })),
    }))
  }

  const openOrder = async (order) => {
    const r = await apiFetch(`/api/crewfit/orders/${order.id}`)
    if (!r || r.error) return toast.error(r?.error || 'Could not open that order')
    setOrderTarget(r)
  }

  /** Mute this chat for me: no badge from it. Unmuting brings its unread count back. */
  const toggleMute = async () => {
    const muted = !thread.muted
    const r = await apiFetch(`${API}/conversations/${thread.id}/mute`, { method: 'PUT', body: JSON.stringify({ muted }) })
    if (!r || r.error) return toast.error(r?.error || 'Could not change that')
    setThread(t => (t && t.id === thread.id ? { ...t, muted } : t))
    setConversations(list => list.map(c => (c.id === thread.id ? { ...c, muted } : c)))
    loadConversations()
  }

  const startCall = async () => {
    if (thread?.is_demo) return toast.info('This is the demo chat — calls only go to real customers.')
    const asked = await calls.call(thread)
    if (asked?.id) appendSent(asked)
  }

  const assign = async (username) => {
    const r = await apiFetch(`${API}/conversations/${thread.id}`, {
      method: 'PATCH', body: JSON.stringify({ assigned_to: username || null }),
    })
    if (!r || r.error) return toast.error(r?.error || 'Could not reassign that conversation')
    setThread(r.conversation)
    loadConversations()
    loadActivity()
    toast.success(username ? `Handed to ${short(username)}` : 'Put back in the unassigned list')
  }

  const addNote = async () => {
    const body = noteDraft.trim()
    if (!body || !thread) return
    const r = await apiFetch(`${API}/conversations/${thread.id}/notes`, {
      method: 'POST', body: JSON.stringify({ body }),
    })
    if (!r || r.error) return toast.error(r?.error || 'Could not save that note')
    setNotes(list => [r.note, ...list])
    setNoteDraft('')
  }

  const pickTemplate = (t) => {
    setPop(null)
    setPicking(t)
    const opener = openers.find(o => o.name === t.name)
    if (opener) {
      // Their name, yours, and their latest order when the chat knows it.
      const me = short(user?.username)
      const order = cf && orders[0]?.sl_no ? `CF-${orders[0].sl_no}` : ''
      return setValues(opener.gaps.map(g => (g === 'name' ? fillFrom('first_name', thread, user?.username) : g === 'me' ? me.charAt(0).toUpperCase() + me.slice(1) : order)))
    }
    const map = Array.isArray(t.var_map) ? t.var_map : []
    setValues(Array.from({ length: t.variables }, (_, i) => fillFrom(map[i], thread, user?.username)))
  }

  const sendTemplate = async () => {
    const t = picking
    const vars = values
    setPicking(null)
    setValues([])
    await track({
      label: `📋 ${t.name}`, retryKey: `tpl:${t.name}`, stages: [[0, 'Sending the template…']],
      run: () => apiFetch(`${API}/conversations/${thread.id}/template`, {
        method: 'POST', body: JSON.stringify({ name: t.name, language: t.language, variables: vars }),
      }),
      onDone: (r) => appendSent(r.message),
    })
  }

  const toggleMenu = async (on) => {
    const r = await apiFetch(`${API}/flows/${menuFlow.key}`, { method: 'PUT', body: JSON.stringify({ is_active: on }) })
    if (!r || r.error) return toast.error(r?.error || 'Could not change that')
    setMenuFlow(r.flow)
    toast.success(on ? 'New chats start with the menu' : 'The menu is off — new chats come straight to the team')
  }

  const setMode = async (mode) => {
    const r = await apiFetch(`${API}/conversations/${thread.id}/mode`, {
      method: 'POST', body: JSON.stringify({ mode }),
    })
    if (!r || r.error) return toast.error(r?.error || 'Could not change who is answering')
    setThread(r.conversation)
    toast.success(mode === 'human' ? 'You have the conversation' : mode === 'ai' ? (cf ? 'The assistant is answering' : 'The bot is answering again') : 'The menu is asking')
  }

  // Crewfit: does the bot answer in this chat? Off keeps it out entirely, the menu included.
  const setBot = async (on) => {
    const r = await apiFetch(`${API}/conversations/${thread.id}/bot`, { method: 'POST', body: JSON.stringify({ on }) })
    if (!r || r.error) return toast.error(r?.error || 'Could not change who is answering')
    setThread(r.conversation)
    loadConversations()
    toast.success(on ? 'The bot answers the customer’s questions in this chat' : 'You have the chat — the bot stays out of it')
  }

  const setStatus = async (status) => {
    const r = await apiFetch(`${API}/conversations/${thread.id}`, {
      method: 'PATCH', body: JSON.stringify({ status }),
    })
    if (!r || r.error) return toast.error(r?.error || 'Could not change that')
    setThread(r.conversation)
    loadConversations()
  }

  /* ── The lead ────────────────────────────────────────────────────────────────────────── */

  const saveLead = async (patch) => {
    if (!thread?.lead_id) return
    const body = Object.fromEntries(Object.entries(patch).map(([k, v]) => [LEAD_COLUMN[k] || k, v]))
    const r = await apiFetch(`${API}/leads/${thread.lead_id}`, { method: 'PATCH', body: JSON.stringify(body) })
    if (!r || r.error) return toast.error(r?.error || 'Could not save that')
    if (r.conversation) {
      setThread(r.conversation)
      if (r.conversation.assigned_to !== thread.assigned_to && r.conversation.assigned_to) {
        toast.success(`Moved to ${short(r.conversation.assigned_to)} by the assignment rules`)
      }
    }
    loadConversations()
    if ('status' in patch) loadActivity()
  }

  // Saved as each field is left, and only if it changed: no save button to forget.
  // The colours the catalogue lists for a product, offered as you type.
  const coloursOf = (name) => {
    const p = products.find(x => x.name === name)
    try { return Array.isArray(p?.colors) ? p.colors : JSON.parse(p?.colors || '[]') } catch { return [] }
  }
  // The product list is saved whole, once a change to it is finished.
  const saveProducts = (_e, list = lead.products) => {
    const clean = list.filter(p => p.product.trim() || String(p.quantity).trim())
      .map(p => ({ product: p.product.trim(), color: (p.color || '').trim(), quantity: String(p.quantity).trim(), sizes: (p.sizes || '').trim() }))
    setLead(l => ({ ...l, products: list }))
    if (JSON.stringify(clean) === JSON.stringify(productsOf(thread))) return
    saveLead({ products: clean })
  }

  const saveField = (key) => {
    const was = leadFormFrom(thread)[key]
    if (String(lead[key] ?? '') === String(was ?? '')) return
    saveLead({ [key]: lead[key] })
  }

  const billingFilled = BILLING.some(([k]) => thread?.[k])
  const saveBilling = (key) => {
    if (String(billingForm[key] ?? '') === String(thread?.[key] ?? '')) return
    setThread(t => ({ ...t, [key]: billingForm[key] }))
    saveLead({ [key]: billingForm[key] })
  }

  const setLeadStatus = (key) => {
    setThread(t => ({ ...t, lead_status: key }))
    saveLead({ status: key })
  }

  /* ── The page ────────────────────────────────────────────────────────────────────────── */


  // The customer's files and the team's notes: in Crewfit's Lead tab and Normless's Customer tab.
  const filesAndNotes = (
    <>
      {(!!customerFiles.length || thread?.logo_url) && (
        <>
          <div className="form-section wa-billing-head">
            <span>Files from the customer{customerFiles.length ? ` (${customerFiles.length})` : ''}</span>
            {customerFiles.length > 1 && <button type="button" className="mini-btn" onClick={downloadAll}>Download all</button>}
          </div>
          {/* Newest first, the logo they sent through the menu ahead of everything. A click opens it here. */}
          <ul className="wa-file-grid">
            {thread?.logo_url && (
              <li>
                <button type="button" className="wa-file-tile wa-file-logo" onClick={() => setPreview({ items: [{ url: fileUrl(thread.logo_url), name: 'Logo they sent', mime: '' }], index: 0 })}>
                  {mediaKind({ url: thread.logo_url }) === 'image' ? <img src={fileUrl(thread.logo_url)} alt="" loading="lazy" /> : <span className="wa-doc-icon">{extFor('', thread.logo_url).toUpperCase().slice(0, 4)}</span>}
                  <span className="wa-file-tag">Logo</span>
                </button>
              </li>
            )}
            {customerFiles.map(m => {
              const kind = mediaKind({ mime: m.media_mime, name: m.media_name, url: m.media_url })
              return (
                <li key={m.id}>
                  <button type="button" className="wa-file-tile" title={`${m.media_name || (kind === 'image' ? 'Photo' : 'File')} · ${day(m.sent_at)}`}
                    onClick={() => setPreview({ items: customerFiles.map(asItem), index: customerFiles.indexOf(m) })}>
                    {kind === 'image'
                      ? <img src={fileUrl(m.media_url)} alt="" loading="lazy" />
                      : <span className={`wa-doc-icon${kind === 'pdf' ? ' wa-doc-pdf' : ''}`}>{kind === 'audio' ? <Icon name="mic" size={16} /> : kind === 'video' ? <Icon name="play" size={16} /> : extFor(m.media_mime, m.media_name || m.media_url).toUpperCase().slice(0, 4)}</span>}
                    {kind !== 'image' && <span className="wa-file-cap">{m.media_name || (kind === 'audio' ? 'Voice note' : 'File')}</span>}
                  </button>
                </li>
              )
            })}
          </ul>
        </>
      )}

      {/* Never sent: these live in their own table, which the sending code cannot read. */}
      <div className="form-section">Notes for the team</div>
      <div className="wa-note-new">
        <textarea rows={2} aria-label="New note for the team" placeholder="Something the next person should know…"
          value={noteDraft} onChange={e => setNoteDraft(e.target.value)} />
        <button type="button" className="mini-btn" disabled={!noteDraft.trim()} onClick={addNote}>Add</button>
      </div>
      {!!notes.length && (
        <ul className="wa-notes">
          {notes.map(n => (
            <li key={n.id}>
              <div className="wa-note-body">{n.body}</div>
              <div className="wa-note-who">{short(n.author) || 'someone'} · {day(n.created_at)}</div>
            </li>
          ))}
        </ul>
      )}
    </>
  )

  const quoted = Number(thread?.quoted_amount || 0)
  const received = Number(thread?.received_amount || 0)
  const paidPct = quoted > 0 ? Math.min(100, Math.round((received / quoted) * 100)) : 0
  const look = statusLook(thread?.lead_status)

  return (
    <div className="page wa-page">
      <header className="wa-topbar">
        <button type="button" className="btn-icon wa-menu-btn" aria-label="Open the main menu" title="Main menu" onClick={openMenu}>
          <Icon name="dashboard" size={18} />
        </button>
        {cf ? <h1>WhatsApp</h1> : (
          <nav className="wa-crumb" aria-label="Breadcrumb">
            <span>{brand.name}</span><span aria-hidden="true">/</span><b>WhatsApp</b>
            {health?.number && <small>{health.number}</small>}
          </nav>
        )}
        {!cf && <span className="wa-nl-hours"><span className={`wa-dot${health?.ok ? ' on' : ''}`} aria-hidden="true" />Team replies 9 am – 6 pm</span>}
        {cf && <div className="wa-counts">
          <span className="wa-count"><b>{tally.open}</b> open</span>
          <button type="button" className="wa-count" style={{ cursor: 'pointer' }} onClick={() => setFilter('unassigned')}>
            <b>{tally.unassigned}</b> waiting
          </button>
          <span className="wa-count"><b>{tally.unread}</b> unread</span>
        </div>}
        <div className="wa-topbar-end">
          {cf && (
            <button type="button" className="btn btn-secondary btn-sm" title="How a lead moves to a paid order, which chat to open first, and the day's routine"
              onClick={() => setGuideOpen(true)}>
              <Icon name="info" size={14} /> Sales playbook
            </button>
          )}
          <DateRangeFilter startDate={range.from} endDate={range.to}
            onApply={(from, to) => setRange({ from, to })} onClear={() => setRange({ from: '', to: '' })} />
          {config?.canSettings && menuFlow && (
            <label className="wa-menu-switch" title="Whether a new chat is answered by the menu first. Outside working hours it always is, if that is set in Settings › Working hours.">
              <button type="button" role="switch" aria-checked={!!menuFlow.is_active} className={`toggle${menuFlow.is_active ? ' on' : ''}`}
                onClick={() => toggleMenu(!menuFlow.is_active)}><span /></button>
              <span>{menuFlow.is_active ? 'Menu answers new chats' : 'Menu off — new chats come to you'}</span>
            </label>
          )}
          {config?.canDashboard
            ? <Link to={`${brand.path}/dashboard`} className="btn btn-secondary btn-sm"><Icon name="trending" size={14} /> Dashboard</Link>
            : cf && <Link to={`${brand.path}/me`} className="btn btn-secondary btn-sm"><Icon name="trending" size={14} /> My performance</Link>}
          {!cf && (['admin', 'owner'].includes(user?.role) || user?.can_manage_nl_ai) && (
            <Link to={`${brand.path}/ai`} className="btn btn-secondary btn-sm"><Icon name="spark" size={14} /> AI agent</Link>
          )}
          {config?.canSettings && (
            <Link to={`${brand.path}/settings`} className="btn btn-secondary btn-sm">
              <Icon name="settings" size={14} /> Settings
            </Link>
          )}
        </div>
      </header>

      {/* Not connected yet: the inbox still opens — chats can be read and settings reached —
          and the banner says where to connect, instead of the page being replaced by a notice. */}
      {health && !health.ok && (
        <div className="wa-health" role="alert">
          <Icon name="alert" size={16} />
          <div>
            <b>{health.reason === 'not_configured' ? `${brand.name}'s WhatsApp number isn't connected yet`
              : health.reason === 'token_expired' ? 'WhatsApp is disconnected' : 'WhatsApp is not answering'}</b>
            <span>{health.reason === 'not_configured'
              ? (config?.canConnect ? 'Connect it from Settings › Connect WhatsApp once Meta has approved the app. Until then nothing can be sent or received.'
                : 'An admin connects it from WhatsApp settings. Until then nothing can be sent or received.')
              : health.message}</span>
          </div>
          {health.reason === 'not_configured' && config?.canConnect && (
            <Link to={`${brand.path}/settings/connect`} className="mini-btn">Connect</Link>
          )}
          <button type="button" className="mini-btn" onClick={async () => setHealth(await apiFetch(`${API}/health?fresh=1`))}>Check again</button>
        </div>
      )}

      {picking && (
        <div className="modal-backdrop" onClick={() => setPicking(null)}>
          <div className="studio-open wa-template-fill" onClick={e => e.stopPropagation()}>
            <div className="studio-result-head">
              <h3>{picking.name}</h3>
              <button type="button" className="btn-icon" aria-label="Close" onClick={() => setPicking(null)}>
                <Icon name="close" size={15} />
              </button>
            </div>
            <p className="wa-flow-hint">
              Meta approved this wording; only the gaps can change. The customer will read it exactly
              as it appears below.
            </p>
            <div className="wa-template-preview">
              {values.reduce((text, v, i) => text.replaceAll(`{{${i + 1}}}`, v || `{{${i + 1}}}`), picking.body_text || '')}
            </div>
            {Array.from({ length: picking.variables }).map((_, i) => (
              <div className="input-group" key={i} style={{ marginBottom: 0 }}>
                <label htmlFor={`wa-var-${i}`}>Value {i + 1}</label>
                <input id={`wa-var-${i}`} value={values[i] || ''} placeholder={`What goes in {{${i + 1}}}`}
                  onChange={e => setValues(v => { const next = [...v]; next[i] = e.target.value; return next })} />
              </div>
            ))}
            <div className="studio-actions">
              <button type="button" className="btn btn-primary"
                disabled={values.filter(v => String(v).trim()).length < picking.variables}
                onClick={sendTemplate}>Send it</button>
              <button type="button" className="btn btn-secondary" onClick={() => setPicking(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {guideOpen && <TeamGuide guideKey="crewfit-sales" onClose={() => setGuideOpen(false)} />}
      {samplesOpen && thread && (
        <WaSamplesPicker API={API} apiFetch={apiFetch} toast={toast} fileUrl={fileUrl} conversationId={thread.id}
          onClose={() => setSamplesOpen(false)} onSent={(msgs) => { setSamplesOpen(false); msgs.forEach(m => appendSent(m)) }} />
      )}

      {preview && (
        <WaMediaViewer key={`${preview.items[preview.index]?.url}-${preview.index}`} items={preview.items} index={preview.index}
          onClose={() => setPreview(null)} onDownload={(it) => downloadFile(it.url, it.name)} />
      )}

      {newChat && (
        <WaNewChat API={API} brandName={brand.name} onClose={() => setNewChat(false)}
          onOpened={(id) => { setNewChat(false); loadConversations(); openConversation(id) }} />
      )}

      <div className={`wa-layout${thread ? '' : ' wa-layout-empty'}`}>
        {/* The threads */}
        <aside className="wa-list" aria-label="Conversations">
          <div className="wa-list-top">
          <div className="search-bar wa-search">
            <span className="search-icon" />
            <input aria-label="Search conversations" placeholder="Name, company or number…" value={search}
              onChange={e => setSearch(e.target.value)} />
            {!!search && <button type="button" className="search-clear" aria-label="Clear search" onClick={() => setSearch('')}>×</button>}
          </div>
          <button type="button" className="btn btn-primary btn-sm wa-new-chat" onClick={() => setNewChat(true)} title="Message a customer first">
            <Icon name="plus" size={14} /> New chat
          </button>
          </div>
          <div className="wa-filters" role="group" aria-label={cf ? 'Whose' : 'Queue'}>
            {(cf ? FILTERS : NL_FILTERS).map(f => (
              <button key={f.key} type="button" aria-pressed={filter === f.key}
                className={`chip${filter === f.key ? ' chip-on' : ''}`} title={f.hint}
                onClick={() => setFilter(f.key)}>{f.label}
                {!cf && f.key !== 'all' && <span className={`wa-q-count${f.hot && tally[f.key] ? ' hot' : ''}`}>{tally[f.key] ?? 0}</span>}
                {/* Crewfit: chats waiting for a reply behind each chip — the red badge, which stays
                    until somebody from the team answers. */}
                {cf && f.key === 'waiting' && <span className={`wa-q-count${tally.waiting ? ' hot' : ''}`} title="Customers waiting for a reply">{tally.waiting ?? 0}</span>}
                {cf && f.badge && tally[f.badge] > 0 && <span className="wa-q-count wa-q-unread" title="Chats waiting for a reply from the team">{tally[f.badge]}</span>}
              </button>
            ))}
          </div>
          {cf && <p className="wa-filter-hint">{FILTERS.find(f => f.key === filter)?.hint}</p>}
          <div className="wa-list-tools">
            {!!statuses.length && (
              <WaStatusPicker className="wa-status-filter" statuses={statuses} value={statusFilter} onChange={setStatusFilter}
                counts={statusCounts} anyLabel="Any status" label="Show chats at" />
            )}
            <button type="button" className="wa-sort-btn" onClick={flipSort} aria-pressed={sort === 'oldest'}
              title={sort === 'oldest' ? 'Oldest chats first — press for newest first' : 'Newest chats first — press for oldest first'}>
              <Icon name="sort" size={13} /> {sort === 'oldest' ? 'Oldest first' : 'Newest first'}
            </button>
            {cf && (
              <button type="button" className="wa-sort-btn" onClick={flipWaitingFirst} aria-pressed={waitingFirst}
                title={waitingFirst ? 'Chats waiting for a reply are on top — press to list everything by time' : 'Put chats waiting for a reply (red badge) on top'}>
                <Icon name="sort" size={13} /> Not replied first
              </button>
            )}
          </div>

          {/* The spinner only while there is nothing to show yet. A change of filter keeps the list on
              screen, faded, until the new one arrives, so the panel does not blank and jump. */}
          {loading && !conversations.length ? (
            <div className="loader"><div className="spinner" /></div>
          ) : !conversations.length ? (
            <p className="wa-empty">
              {statusFilter || term || filter !== 'all'
                ? 'No conversations match these filters.'
                : 'Nothing here yet. A customer messaging the business number starts a thread.'}
            </p>
          ) : (
            <ul className={`wa-threads${loading ? ' wa-threads-stale' : ''}`} onScroll={onListScroll} aria-busy={loading}>
              {conversations.map(c => {
                const s = statusLook(c.lead_status)
                return (
                  <li key={c.id}>
                    <button type="button"
                      className={`wa-thread${c.id === openId ? ' wa-thread-on' : ''}`}
                      onClick={() => openConversation(c.id)}>
                      <Avatar who={{ ...c, avatar_url: fileUrl(c.avatar_url) }} />
                      <span className="wa-thread-main">
                        <span className="wa-thread-top">
                          <b>{c.display_name}</b>
                          <span className="wa-thread-when">{ago(c.last_message_at)}</span>
                        </span>
                        {c.display_name !== c.phone_pretty && <span className="wa-thread-num">{c.phone_pretty}</span>}
                        <span className="wa-thread-line">{c.last_message_preview || 'No messages yet'}</span>
                        <span className="wa-thread-foot">
                          {cf && <span className="wa-pill" style={pillStyle(s.color)}>{s.name}</span>}
                          {cf && (c.mode === 'flow' || c.mode === 'billing' || c.mode === 'order_details' || c.bot_answers) && c.status !== 'closed' && (
                            <span className="wa-pill" style={pillStyle('#b3a9ff')} title={c.mode === 'flow' ? 'The menu is answering' : 'The bot answers questions in this chat'}>Bot</span>
                          )}
                          {cf && c.backup_waiting && <span className="wa-pill" style={pillStyle('#f87171')}>Waiting for reply</span>}
                          {!cf && (c.status === 'closed'
                            ? <span className="wa-pill" style={pillStyle('#a8b0be')}>Closed</span>
                            : c.mode === 'flow' || c.mode === 'ai'
                              ? <span className="wa-pill" style={pillStyle('#b3a9ff')}>Bot</span>
                              : c.last_direction === 'in' || c.ai?.state === 'asked'
                                ? <span className="wa-pill" style={pillStyle('#f87171')}>Needs a person</span>
                                : <span className="wa-pill" style={pillStyle('#34d399')}>Answered</span>)}
                          {!cf && c.ai?.state && AI_LOOK[c.ai.state] && (
                            <span className="wa-pill" style={pillStyle(AI_LOOK[c.ai.state].color)} title={c.ai.question || ''}>{AI_LOOK[c.ai.state].label}</span>
                          )}
                          {!cf && c.open_ticket_ref && <span className="wa-pill" style={pillStyle('#60a5fa')}>{refOf({ ref_no: c.open_ticket_ref })}</span>}
                          {c.vendor && <span className="wa-pill" style={pillStyle('#fbbf24')} title="A vendor — the bot never answers them">Vendor</span>}
                          <span className="wa-thread-owner">{c.assigned_to ? short(c.assigned_to) : 'Unassigned'}</span>
                          {c.muted && <span className="wa-thread-muted" title="Muted for you"><Icon name="bellOff" size={12} /></span>}
                          {/* Crewfit: the customer's messages since a person last answered, until somebody does (a
                              backed-up chat only for three days). Otherwise what is unread. */}
                          {cf && c.unreplied > 0
                            ? <span className={`wa-unread wa-unread-waiting${c.muted ? ' wa-unread-muted' : ''}`} title="Messages waiting for a reply">{c.unreplied}</span>
                            : !!c.unread_count && <span className={`wa-unread${c.muted ? ' wa-unread-muted' : ''}`}>{c.unread_count}</span>}
                        </span>
                      </span>
                    </button>
                  </li>
                )
              })}
              {nextPage && (
                <li className="wa-threads-more">
                  <button type="button" className="mini-btn" disabled={loadingMore} onClick={loadMore}>
                    {loadingMore ? 'Loading…' : 'Load older chats'}
                  </button>
                </li>
              )}
            </ul>
          )}
        </aside>

        {/* The conversation */}
        <section className={`wa-chat${thread && openId !== thread.id ? ' wa-chat-switching' : ''}`} aria-label="Conversation" aria-busy={!!thread && openId !== thread.id} {...dropProps}>
          {dragging && <div className="wa-drop" aria-hidden="true"><Icon name="download" size={22} /> Drop files to add them to your reply</div>}
          {!thread ? (
            <div className="wa-chat-empty">
              <Icon name="mail" size={22} />
              <p>Pick a conversation to read it.</p>
            </div>
          ) : (
            <>
              <header className="wa-chat-head">
                {thread.avatar_url
                  ? <button type="button" className="wa-avatar-open" aria-label="See their profile photo" title="See their profile photo"
                      onClick={() => setPreview({ items: [{ url: fileUrl(thread.avatar_url), name: `${thread.display_name} — profile photo`, mime: 'image/jpeg' }], index: 0 })}>
                      <Avatar who={{ ...thread, avatar_url: fileUrl(thread.avatar_url) }} large />
                    </button>
                  : <Avatar who={thread} large />}
                <div className="wa-chat-who">
                  <span className="wa-chat-name">
                    <b>{thread.display_name}</b>
                    {cf && <span className="wa-pill" style={pillStyle(look.color)} title="Lead status">{look.name}</span>}
                    {thread.is_demo && <span className="wa-pill wa-demo-chip" title="A made-up customer for trying the inbox. Nothing is sent from it.">Demo</span>}
                    {!cf && thread.status !== 'closed' && thread.last_direction === 'in' && <span className="wa-pill" style={pillStyle('#f87171')}>Needs a person</span>}
                    {!cf && thread.open_ticket_ref && <span className="wa-pill" style={pillStyle('#60a5fa')}>{refOf({ ref_no: thread.open_ticket_ref })} open</span>}
                    {thread.vendor && <Link to={`/vendors/${thread.vendor.id}`} className="wa-pill" style={{ ...pillStyle('#fbbf24'), textDecoration: 'none' }} title="Open the vendor — the bot never answers them">Vendor</Link>}
                  </span>
                  <span className="wa-chat-phone">
                    {thread.phone_pretty}{thread.lead_company ? ` · ${thread.lead_company}` : ''}
                    {!cf && shop?.customer?.created_at && ` · customer since ${new Date(shop.customer.created_at).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' })}`}
                    {!cf && thread.last_inbound_at && ` · wrote ${clock(thread.last_inbound_at)}`}
                  </span>
                  <span className="wa-chat-since" title={new Date(thread.created_at).toLocaleString('en-IN')}>
                    {cf ? 'Lead since' : 'First message'} {day(thread.created_at)}, {clock(thread.created_at)}{thread.ad_referral ? ' · from an ad' : ''}
                    {thread.last_inbound_at && <> · last wrote {ago(thread.last_inbound_at)}</>}
                  </span>
                </div>
                {/* The order this chat is about, at a glance: which one, and where it stands. */}
                {!!orders.length && (
                  <button type="button" className="wa-head-order" onClick={() => openOrder(orders[0])}
                    title={orders.length > 1 ? `${orders.length} orders on this number — showing the latest` : 'Open the order'}>
                    <span className="wa-head-order-ref">CF-{orders[0].sl_no}</span>
                    <span className="wa-pill" title="Order status" style={pillStyle(orders[0].status === 'Dispatched' ? '#34d399' : orders[0].status === 'Cancelled' ? '#f87171' : '#60a5fa')}>{orders[0].status}</span>
                    {/* Money as what is owed, not the bare payment status — two "Pending" pills
                        side by side said nothing. */}
                    <span className="wa-pill" title={`Payment: ${orders[0].payment_status}`} style={pillStyle(PAY_LOOK[orders[0].payment_status]?.[1] || '#c3c9d4')}>
                      {PAY_LOOK[orders[0].payment_status]?.[0] || orders[0].payment_status}
                    </span>
                    {orders.length > 1 && <span className="wa-head-order-more">+{orders.length - 1}</span>}
                  </button>
                )}
                <div className="wa-chat-actions">
                  <button type="button" className="wa-head-icon" onClick={startCall}
                    disabled={calls.busy || !!calls.active}
                    title={calls.active ? 'You are on a call' : calls.settings && !calls.settings.enabled
                      ? 'Call on WhatsApp (calling is not switched on for this number yet)' : 'Call on WhatsApp'}
                    aria-label="Call on WhatsApp">
                    <Icon name="phone" size={16} />
                  </button>
                  <button type="button" className={`wa-head-icon${thread.muted ? ' wa-head-icon-on' : ''}`} onClick={toggleMute}
                    aria-pressed={!!thread.muted}
                    title={thread.muted ? 'Muted for you — unread messages here do not count. Click to unmute.' : 'Mute this chat for you'}
                    aria-label={thread.muted ? 'Unmute chat' : 'Mute chat'}>
                    <Icon name={thread.muted ? 'bellOff' : 'bell'} size={16} />
                  </button>
                  {/* Always on show: how long a free-form reply can still go. */}
                  {thread.window_open ? (
                    <span className={`wa-window-chip${thread.window_left_ms < 3 * 3600 * 1000 ? ' wa-window-low' : ''}`}
                      title="WhatsApp lets you reply freely for 24 hours after the customer's last message. After that, only an approved template.">
                      <Icon name="clock" size={13} /> {windowLabel(thread.window_left_ms)}
                    </span>
                  ) : (
                    <span className="wa-window-chip wa-window-shut" title="More than 24 hours since the customer's last message — only an approved template can be sent until they write again.">
                      <Icon name="clock" size={13} /> Window closed — template only
                    </span>
                  )}
                  {freeUntil(thread) && (
                    <span className="wa-window-chip wa-window-free" title="This lead came from a click-to-WhatsApp ad, so Meta doesn't charge for any message until then — templates included. It doesn't reopen typing: once the 24-hour window closes, send a template (it will cost nothing).">
                      {thread.window_open ? 'No charge' : 'Templates free'} until {day(freeUntil(thread))}, {clock(freeUntil(thread))}
                    </span>
                  )}
                  {config?.canManage ? (
                    <select aria-label="Assigned to" value={thread.assigned_to || ''} onChange={e => assign(e.target.value)}>
                      <option value="">Unassigned</option>
                      {agents.map(a => <option key={a.username} value={a.username}>{short(a.username)}</option>)}
                    </select>
                  ) : !thread.assigned_to ? (
                    <button type="button" className="mini-btn" onClick={() => assign(user?.username)}>Take it</button>
                  ) : (
                    <span className="wa-chat-owner">{short(thread.assigned_to)}</span>
                  )}
                  {/* Whoever is answering, and the one click it takes to change that. A rep
                      taking over has to be instant — a customer going round in circles with a
                      menu will not wait for it to finish its question. */}
                  {thread.mode === 'flow' || thread.mode === 'ai' || thread.mode === 'billing' || thread.mode === 'order_details' ? (
                    <>
                      <span className="wa-mode wa-mode-bot">
                        {thread.mode === 'ai' ? (cf ? 'assistant is answering' : 'Bot is answering') : thread.mode === 'billing' ? 'collecting billing details' : thread.mode === 'order_details' ? 'collecting address & sizes' : 'menu is answering'}
                      </span>
                      <button type="button" className="mini-btn" onClick={() => setMode('human')}>Take over</button>
                    </>
                  ) : cf && thread.bot_answers ? (
                    <>
                      <span className="wa-mode wa-mode-bot" title={thread.bot_on ? 'Handed to the bot: it answers questions it knows (photos, sizes, prices), even with somebody on the chat' : 'Nobody has this chat yet, so the bot answers questions it knows (photos, sizes, prices)'}>
                        bot is answering
                      </span>
                      <button type="button" className="mini-btn" title="The bot stops answering in this chat — only your team replies"
                        onClick={() => setBot(false)}>Take over</button>
                    </>
                  ) : cf && (
                    <>
                      <span className="wa-mode wa-mode-team" title="The bot does not answer in this chat — only your team replies">team is answering</span>
                      <button type="button" className="mini-btn" title="Let the bot answer the customer's questions here (photos, sizes, prices)"
                        onClick={() => setBot(true)}>Hand to bot</button>
                      <button type="button" className="mini-btn" title="Let the menu ask the opening questions"
                        onClick={() => setMode('flow')}>Start the menu</button>
                      {settings?.aiEnabled && (
                        <button type="button" className="mini-btn" title="Let the assistant answer"
                          onClick={() => setMode('ai')}>Hand to assistant</button>
                      )}
                    </>
                  )}
                  {!cf && thread.mode !== 'ai' && thread.assigned_to?.toLowerCase() !== user?.username?.toLowerCase() && (
                    <button type="button" className="btn btn-primary btn-sm" title="Gives you the chat and tells the customer who is helping"
                      onClick={() => assign(user?.username)}>Take over</button>
                  )}
                  {!cf && thread.mode !== 'ai' && thread.status !== 'closed' && (
                    <button type="button" className="mini-btn" title="The bot answers this chat again" onClick={() => setMode('ai')}>Hand back to bot</button>
                  )}
                  {!cf && (
                    <button type="button" className="btn btn-secondary btn-sm" disabled={!canTicket}
                      title={canTicket ? 'Opens a Support ticket filled in from this chat' : 'Needs edit access to Support'}
                      onClick={() => raiseTicket(nlOrder)}>Raise support ticket</button>
                  )}
                  {!cf && thread.status !== 'closed' && (
                    <button type="button" className="mini-btn" title="Close the chat once the customer is sorted" onClick={() => setStatus('closed')}>Close chat</button>
                  )}
                  {/* No "Done": a chat that is closed by hand drops off the list and out of
                      follow-up. Chats stay open; the lead's status says where they stand. */}
                  {thread.status === 'closed' && (
                    <button type="button" className="mini-btn" onClick={() => setStatus('open')}>Reopen</button>
                  )}
                </div>
              </header>

              <div className="wa-feed" ref={feedRef} onScroll={onFeedScroll}>
                {thread.ad_referral && (
                  <div className="wa-sys">Came in from an ad{thread.ad_referral.headline ? `: ${thread.ad_referral.headline}` : ''}</div>
                )}
                {messages.map((m, i) => {
                  // A reaction shows on the message it reacts to, not as a message of its own.
                  if (m.type === 'reaction') return null
                  const mine = m.direction === 'out'
                  const prev = messages[i - 1]
                  const newDay = !prev || day(prev.sent_at) !== day(m.sent_at)
                  return (
                    <div key={m.id}>
                      {newDay && <div className="wa-day">{day(m.sent_at)}</div>}
                      <div className={`wa-msg${mine ? ' wa-msg-out' : ''}${replyTo?.id === m.id ? ' wa-msg-replying' : ''}`} id={`wa-m-${m.id}`}>
                      {/* Reply to this one, as WhatsApp does: only a message that went through WhatsApp can be quoted. */}
                      {thread.window_open && m.wamid && !String(m.wamid).startsWith('import:') && m.type !== 'call' && (
                        <button type="button" className="wa-reply-btn" aria-label="Reply to this message" title="Reply"
                          onClick={() => { setReplyTo(m); document.querySelector('.wa-compose-row textarea')?.focus() }}>
                          <Icon name="reply" size={14} />
                        </button>
                      )}
                      <div className={`wa-bubble${mine ? ' wa-bubble-out' : ''}${m.type === 'call' ? ` wa-bubble-call${/Missed|declined|Declined|no answer|failed/.test(m.body || '') ? ' wa-bubble-call-missed' : ''}` : ''}${(m.sender_type === 'bot' || m.sender_type === 'ai') ? ' wa-bubble-bot' : ''}${m.sender_type === 'auto' ? ' wa-bubble-auto' : ''}${m.status === 'failed' ? ' wa-bubble-bad' : ''}`}>
                        {m.reply_to && <QuoteBlock q={m.quoted} who={thread.display_name} />}
                        {m.media_url && /^image\//.test(m.media_mime || '') && (
                          <div className="wa-media-wrap">
                            <button type="button" className="wa-media-open" aria-label="Open this photo" onClick={() => openFile(m)}>
                              <img className="wa-media" src={fileUrl(m.media_url)} alt={m.media_name || 'Photo'} loading="lazy" />
                            </button>
                            <button type="button" className="wa-media-dl" aria-label="Download this photo" title="Download"
                              onClick={() => downloadFile(fileUrl(m.media_url), fileNameFor(m, ago10(thread.phone)))}>
                              <Icon name="download" size={14} />
                            </button>
                          </div>
                        )}
                        {m.type === 'call' && m.media_url && (
                          <audio className="wa-call-rec" controls preload="none" src={fileUrl(m.media_url)} aria-label="Call recording" />
                        )}
                        {/* A photo or file an imported chat refers to but its export didn't include. */}
                        {!m.media_url && m.media_name && ['image', 'video', 'audio', 'document'].includes(m.type) && /not included/i.test(m.media_name) && (
                          <div className="wa-missing-media"><Icon name={m.type === 'image' ? 'eye' : 'note'} size={14} /> {m.media_name}</div>
                        )}
                        {/* A voice note or audio file plays right here. */}
                        {m.type !== 'call' && m.media_url && /^audio\//.test(m.media_mime || '') && (
                          <audio className="wa-voice" controls preload="metadata" src={fileUrl(m.media_url)} aria-label="Voice message" />
                        )}
                        {m.type !== 'call' && (m.media_url || (m.media_name && !/not included/i.test(m.media_name))) && !/^(image|audio)\//.test(m.media_mime || '') && (
                          <DocCard name={m.media_name} mime={m.media_mime} url={m.media_url ? fileUrl(m.media_url) : null}
                            onOpen={() => m.media_url && openFile(m)} />
                        )}
                        {m.body && <WaText text={m.body} />}
                        {mine && m.interactive_payload?.kind === 'template' && m.interactive_payload.footer && (
                          <div className="wa-tfooter">{m.interactive_payload.footer}</div>
                        )}
                        {m.type === 'call' && !mine && /Missed/.test(m.body || '') && !calls.active && (
                          <button type="button" className="mini-btn wa-call-back" onClick={startCall}><Icon name="phone" size={12} /> Call back</button>
                        )}
                        <div className="wa-meta">
                          {m.type === 'template' && <span>template</span>}
                          {mine && (m.sender_type === 'phone' ? <span>from the phone app</span> : m.sender_type === 'auto' ? <span>sent automatically</span> : m.sender_type === 'bot' ? <span>{cf ? 'menu' : 'bot'}</span>
                            : m.sender_type === 'ai' ? (cf ? <span>assistant</span> : <><span>AI agent</span>{m.sender_user === 'ai-agent' && <TeachButton message={m} />}</>)
                              : m.sender_user ? <span>{short(m.sender_user)}</span> : null)}
                          <span>{clock(m.sent_at)}</span>
                          {mine && <Ticks status={m.status} />}
                        </div>
                        {m.error && <div className="wa-error">{m.error}</div>}
                      </div>
                      {reactions[m.wamid] && <span className="wa-react" title="Reaction">{reactions[m.wamid]}</span>}
                      {/* The buttons under it, as the customer's phone shows them. */}
                      {mine && <BubbleButtons payload={m.interactive_payload} />}
                      </div>
                    </div>
                  )
                })}
                {pendingHere.map(p => (
                  <div key={p.id} className={`wa-bubble wa-bubble-out wa-bubble-pending${p.error ? ' wa-bubble-bad' : ''}`} aria-live="polite">
                    <div className="wa-text">{p.label}</div>
                    {p.error ? (
                      <div className="wa-pending-error">
                        <span>{p.error}</span>
                        <span className="wa-pending-actions">
                          <button type="button" className="mini-btn" onClick={p.retry}>Retry</button>
                          <button type="button" className="mini-btn" onClick={() => dismissPending(p.id)}>Dismiss</button>
                        </span>
                      </div>
                    ) : (
                      <div className="wa-pending-stage"><span className="wa-spin" aria-hidden="true" />{p.stage}</div>
                    )}
                  </div>
                ))}
              </div>

              {/* Normless's AI agent on this chat: its question to the team, "tell the AI", pause. */}
              {!cf && !thread.is_demo && <AiChatBar conversationId={thread.id} onChanged={() => poll.current()} />}

              {/* Replying is for the person the chat is with: nobody types into a chat that is
                  waiting for someone, or into someone else's, without taking it first — except a
                  team that sees every chat (Design), who work in it while it stays the salesperson's. */}
              {!thread.is_demo && String(thread.assigned_to || '').toLowerCase() !== String(user?.username || '').toLowerCase()
                && !(config?.seesAll && thread.assigned_to) ? (
                <footer className="wa-compose wa-compose-locked">
                  {settleStrip}
                  <div className="wa-locked">
                    <Icon name="lock" size={15} />
                    <span>{thread.assigned_to
                      ? <><b>{short(thread.assigned_to)}</b> is handling this chat.</>
                      : <><b>Nobody has this chat yet.</b> Assign it to yourself to reply{cf ? '' : ' — the customer is told who is helping'}.</>}</span>
                    {(!thread.assigned_to || config?.canManage) && (
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => assign(user?.username)}>
                        {thread.assigned_to ? 'Take over' : 'Assign to me'}
                      </button>
                    )}
                  </div>
                </footer>
              ) : (
              <footer className={`wa-compose${thread.window_open ? '' : ' wa-compose-shut'}`}>
                <div className="wa-tools">
                  <div className="wa-pop-anchor">
                    <button type="button" className={`wa-tool${pop === 'templates' ? ' wa-tool-on' : ''}`}
                      onClick={() => setPop(p => (p === 'templates' ? null : 'templates'))}>
                      <Icon name="note" size={14} /> Template
                    </button>
                    {pop === 'templates' && (
                      <div className="wa-pop">
                        {!templates.length && (
                          <p className="wa-snippet-none">
                            No approved templates yet.{config?.canSettings && (cf
                              ? <> Sync them in <Link to={`${brand.path}/settings/templates`}>Settings</Link>.</>
                              : <> <button type="button" className="mini-btn" onClick={syncTemplates}>Sync from Meta</button></>)}
                          </p>
                        )}
                        {(() => {
                          // Reopen-the-chat templates first (and highlighted when the window has
                          // closed), with everything else folded away below them.
                          const reopen = openers.filter(o => o.status === 'APPROVED')
                            .map(o => ({ o, t: templates.find(t => t.name === o.name && t.language === o.language) || templates.find(t => t.name === o.name) }))
                            .filter(x => x.t)
                          // Only ours: Updatrr's (names ending in a 13-digit stamp) and Meta's samples are left out.
                          const ours = (t) => /^(nl_|nlcrm_|normless_|crewfit_)/.test(t.name) && !/\d{13}$/.test(t.name)
                          const rest = templates.filter(t => ours(t) && !reopen.some(x => x.t.id === t.id))
                          const restList = rest.map(t => (
                            <button key={t.id} type="button" className="wa-snippet-use" onClick={() => pickTemplate(t)}>
                              <b>{t.name}</b>
                              <span>{t.body_text}</span>
                            </button>
                          ))
                          return (
                            <>
                              {!!reopen.length && (
                                <div className={`wa-reopen${thread.window_open ? '' : ' wa-reopen-hot'}`}>
                                  <div className="wa-reopen-head">
                                    <b>{thread.window_open ? 'Reopen templates' : 'Reopen the chat'}</b>
                                    <span>{thread.window_open ? 'for when they’ve been quiet over a day' : 'they haven’t written in 24 hours — start with one of these'}</span>
                                  </div>
                                  {reopen.map(({ o, t }) => (
                                    <button key={t.id} type="button" className="wa-snippet-use" onClick={() => pickTemplate(t)}>
                                      <b>{o.label}</b>
                                      <span>{t.body_text}</span>
                                    </button>
                                  ))}
                                </div>
                              )}
                              {reopen.length && rest.length
                                ? <details className="wa-reopen-more"><summary>All templates ({rest.length})</summary>{restList}</details>
                                : restList}
                            </>
                          )
                        })()}
                      </div>
                    )}
                  </div>
                  {cf && thread.window_open && (
                    <div className="wa-pop-anchor">
                      <button type="button" className={`wa-tool${pop === 'pay' ? ' wa-tool-on' : ''}`}
                        onClick={() => setPop(p => (p === 'pay' ? null : 'pay'))}>
                        <Icon name="card" size={14} /> Payment
                      </button>
                      {pop === 'pay' && (
                        <div className="wa-pop wa-pop-wide">
                          {!orders.length && (
                            <button type="button" className="wa-snippet-use" onClick={sendQr}>
                              <b>Payment QR code</b>
                              <span>Sends the shop’s QR and asks for the payment screenshot</span>
                            </button>
                          )}
                          {canEditOrders && orders.filter(o => o.payment_status !== 'Fully Paid').map(o => (
                            <button key={`${o.id}qr`} type="button" className="wa-snippet-use" onClick={() => sendOrder(o, 'payment_qr')}>
                              <b>CF-{o.sl_no} · Payment QR</b>
                              <span>QR for the {o.payment_status === 'Pending' ? `advance ${money(o.advance)}` : `balance ${money(o.balance)}`}, asking for the screenshot</span>
                            </button>
                          ))}
                          {!canEditOrders && !!orders.length && <p className="wa-snippet-none">Payment links need edit access to bulk orders.</p>}
                          {canEditOrders && orders.flatMap(o => ['advance_link', 'balance_link'].map(k => {
                            const paid = (o.payments || []).some(p => p.kind === (k === 'advance_link' ? 'advance' : 'balance') && p.status === 'Paid')
                            return (
                              <button key={`${o.id}${k}`} type="button" className="wa-snippet-use" disabled={paid} onClick={() => sendOrder(o, k)}>
                                <b>CF-{o.sl_no} · {k === 'advance_link' ? 'Advance' : 'Balance'} {money(k === 'advance_link' ? o.advance : o.balance)}</b>
                                <span>{paid ? 'Already paid' : 'Makes the Razorpay link if there is none, and sends it'}</span>
                              </button>
                            )
                          }))}
                        </div>
                      )}
                    </div>
                  )}
                  {thread.window_open && (
                    <>
                      {cf && (
                        <button type="button" className="wa-tool" onClick={() => setSamplesOpen(true)} title="Send photos of our work, by product and colour">
                          <Icon name="eye" size={14} /> Samples
                        </button>
                      )}
                      {cf && (
                        <button type="button" className="wa-tool" onClick={() => sendOffice('location')} title="Send the Crewfit office address with a Get directions button">
                          <Icon name="pin" size={14} /> Location
                        </button>
                      )}
                      {cf && (
                        <button type="button" className="wa-tool" onClick={() => sendOffice('review')} title="Ask for a Google review, with a Write a review button">
                          <Icon name="star" size={14} /> Review
                        </button>
                      )}
                      {cf && <div className="wa-pop-anchor">
                        <button type="button" className={`wa-tool${pop === 'catalogue' ? ' wa-tool-on' : ''}`}
                          onClick={() => setPop(p => (p === 'catalogue' ? null : 'catalogue'))}>
                          <Icon name="box" size={14} /> Catalogue
                        </button>
                        {pop === 'catalogue' && (
                          <div className="wa-pop wa-pop-wide">
                            <button type="button" className="wa-pop-pdf" disabled={!cataloguePdf} onClick={sendCataloguePdf}>
                              <span className="wa-pop-pdf-icon" aria-hidden="true">PDF</span>
                              <span>
                                <b>Send the full catalogue</b>
                                <span>{cataloguePdf ? `${cataloguePdf.filename} · version ${cataloguePdf.version}` : 'No catalogue PDF uploaded yet — add one on the Catalog page'}</span>
                              </span>
                            </button>
                            <div className="wa-pop-label">Or one product, with its photo and prices</div>
                            {!products.length && <p className="wa-snippet-none">Nothing in the WhatsApp catalogue.</p>}
                            {products.map(p => (
                              <button key={p.id} type="button" className="wa-product-pick" onClick={() => sendProduct(p)}>
                                {p.image_url
                                  ? <img src={fileUrl(p.image_url)} alt="" loading="lazy" />
                                  : <span className="wa-product-noimg" aria-hidden="true"><Icon name="shirt" size={16} /></span>}
                                <span>
                                  <b>{p.name}</b>
                                  <span>{[p.category, p.from_price ? `from ₹${Number(p.from_price)}` : null].filter(Boolean).join(' · ')}</span>
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>}
                      {!cf && nlOrder && (
                        <button type="button" className="wa-tool" title={`Puts ${nlOrder.order_number}'s status in the reply box`}
                          onClick={() => orderStatusText(nlOrder)}><Icon name="box" size={14} /> Order status</button>
                      )}
                      {/* The sentences that get typed twenty times a week, one click away. */}
                      <div className="wa-pop-anchor">
                        <button type="button" className={`wa-tool${pop === 'snippets' ? ' wa-tool-on' : ''}`}
                          onClick={() => setPop(p => (p === 'snippets' ? null : 'snippets'))}>
                          <Icon name="copy" size={14} /> Saved replies
                        </button>
                        {pop === 'snippets' && (
                          <div className="wa-pop wa-pop-wide">
                            {newReply ? (
                              <div className="wa-reply-new">
                                <b>New saved reply</b>
                                <input aria-label="Name" autoFocus placeholder="Name it — e.g. Bank details" value={newReply.title}
                                  onChange={e => setNewReply(n => ({ ...n, title: e.target.value }))} />
                                <textarea aria-label="Reply text" rows={4} placeholder="What it should say" value={newReply.body}
                                  onChange={e => setNewReply(n => ({ ...n, body: e.target.value }))} />
                                <div className="wa-reply-new-actions">
                                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setNewReply(null)}>Cancel</button>
                                  <button type="button" className="btn btn-primary btn-sm" disabled={!newReply.title.trim() || !newReply.body.trim()} onClick={saveReply}>Save reply</button>
                                </div>
                              </div>
                            ) : (
                              <>
                                {!draft.startsWith('/') && (
                                  <input className="wa-pop-search" aria-label="Search saved replies" placeholder="Search saved replies" autoFocus
                                    value={snippetQuery} onChange={e => setSnippetQuery(e.target.value)} />
                                )}
                                {!matchingReplies.length && (
                                  <p className="wa-snippet-none">{quickReplies.length ? 'No saved reply matches.' : 'Nothing saved yet. Save the sentences you type every day.'}</p>
                                )}
                                {matchingReplies.map((q, i) => (
                                  <div key={q.id} className={`wa-snippet-row${i === 0 && draft.startsWith('/') ? ' wa-snippet-first' : ''}`}>
                                    <button type="button" className="wa-snippet-use" onClick={() => pickReply(q)}>
                                      <b>{q.title}</b>
                                      <span>{q.body}</span>
                                    </button>
                                    {canChangeReply(q) && (
                                      <button type="button" className="btn-icon" aria-label={`Remove ${q.title}`} title="Remove" onClick={() => removeReply(q)}>
                                        <Icon name="trash" size={13} />
                                      </button>
                                    )}
                                  </div>
                                ))}
                                <div className="wa-pop-foot">
                                  <button type="button" className="mini-btn" onClick={() => setNewReply({ title: '', body: '' })}>+ New saved reply</button>
                                  {draft.trim() && !draft.startsWith('/') && (
                                    <button type="button" className="mini-btn" onClick={() => setNewReply({ title: '', body: draft.trim() })}>Save what I typed</button>
                                  )}
                                  <span className="wa-pop-hint">Tip: type / in the reply box</span>
                                </div>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>

                {settleStrip}
                {thread.window_open && (replyTo || staged.length > 0) && (
                  <div className="wa-tray">
                    {replyTo && (
                      <div className="wa-tray-quote">
                        <QuoteBlock q={replyTo} who={thread.display_name} />
                        <button type="button" className="btn-icon" aria-label="Stop replying to this message" title="Cancel (Esc)" onClick={() => setReplyTo(null)}><Icon name="close" size={13} /></button>
                      </div>
                    )}
                    {staged.length > 0 && (
                      <ul className="wa-tray-files">
                        {staged.map((f, i) => (
                          <li key={`${f.name}-${f.size}-${i}`}>
                            <StagedThumb file={f} />
                            <span className="wa-tray-name" title={f.name}>{f.name}<small>{(f.size / 1024 / 1024).toFixed(f.size > 1048576 ? 1 : 2)} MB</small></span>
                            <button type="button" className="btn-icon" aria-label={`Remove ${f.name}`} onClick={() => setStaged(s => s.filter((_, j) => j !== i))}><Icon name="close" size={12} /></button>
                          </li>
                        ))}
                        {staged.length < MAX_FILES && (
                          <li><button type="button" className="wa-tray-add" onClick={() => fileRef.current?.click()}><Icon name="plus" size={16} /> Add</button></li>
                        )}
                      </ul>
                    )}
                    {mockupAttach(staged) && (
                      <label className="wa-tray-mock">
                        <input type="checkbox" checked={asMockup} onChange={e => setAsMockup(e.target.checked)} />
                        <span><b>Send as the mockup for approval</b> — the customer gets ✅ Confirm / ✏️ Need changes after the pictures</span>
                      </label>
                    )}
                  </div>
                )}
                {thread.window_open ? (
                  <div className="wa-compose-row">
                    <button type="button" className="btn-icon" aria-label="Attach files" title="Attach files — or drop them on the chat"
                      onClick={() => fileRef.current?.click()}>
                      <Icon name="plus" size={16} />
                    </button>
                    <input ref={fileRef} type="file" multiple hidden
                      onChange={e => { stage(e.target.files); e.target.value = '' }} />
                    <WaEmojiPicker onPick={insertEmoji} />
                    <textarea ref={draftRef} rows={1} value={draft} aria-label="Reply" placeholder={staged.length ? 'Add a caption…' : 'Write a reply… or type / for saved replies'}
                      onChange={e => onDraftChange(e.target.value)} onKeyDown={onKeyDown}
                      onPaste={e => { if (e.clipboardData?.files?.length) { e.preventDefault(); stage(e.clipboardData.files) } }} />
                    <button type="button" className="btn btn-primary" disabled={(!draft.trim() && !staged.length) || draft.startsWith('/')}
                      onClick={() => send()}>{staged.length > 1 ? `Send ${staged.length}` : 'Send'}</button>
                  </div>
                ) : (
                  <div className="wa-shut-text">
                    <b>This chat is past WhatsApp’s 24-hour window.</b>
                    <span> Only an approved template can be sent until the customer writes again.</span>
                  </div>
                )}
              </footer>
              )}
            </>
          )}
        </section>

        {/* Normless: the customer, their files and notes, and what has happened. Shopify orders
            and support tickets join this panel in the next phase. */}
        {thread && !cf && (
          <aside className="wa-side" aria-label="Customer">
            <div className="wa-side-head">
              <h2>{thread.display_name}</h2>
              <span>Since {day(thread.created_at)}</span>
            </div>
            <div className="wa-side-tabs" role="tablist">
              {[['customer', 'Customer'], ['tickets', `Tickets${shop?.tickets?.length ? ` (${shop.tickets.length})` : ''}`], ['activity', 'Activity']].map(([k, label]) => (
                <button key={k} type="button" role="tab" aria-selected={sideTab === k}
                  className={`wa-side-tab${sideTab === k ? ' wa-side-tab-on' : ''}`} onClick={() => setSideTab(k)}>{label}</button>
              ))}
            </div>
            {sideTab === 'customer' && (
              <>
                {!shop ? <div className="loader"><div className="spinner" /></div> : (() => {
                  const o = nlOrder
                  const days = o?.shipped_at ? Math.floor((Date.now() - new Date(o.shipped_at).getTime()) / 86400000) : null
                  const earlier = o ? shop.tickets.filter(t => o.tickets.includes(t.id)) : []
                  const others = shop.orders.filter(x => x !== o)
                  return (
                    <>
                      <section className="wa-nl-card">
                        <div className="wa-nl-card-head">
                          <b>{shop.customer?.name || thread.display_name}</b>
                          {shop.customer && <span className="wa-nl-muted">Shopify customer</span>}
                        </div>
                        {shop.customer ? (
                          <>
                            <div className="wa-nl-stats">
                              <div><span>Orders</span><b>{shop.customer.orders_count ?? 0}</b></div>
                              <div><span>Spent</span><b>{money(shop.customer.total_spent)}</b></div>
                              <div><span>Matched by</span><b className="wa-nl-small">Phone</b></div>
                            </div>
                            {shop.customer.email && <div className="wa-nl-muted">{shop.customer.email}</div>}
                          </>
                        ) : (
                          <div className="wa-nl-muted">No Shopify customer has {thread.phone_pretty} on file. Orders shipped to this number still show below.</div>
                        )}
                      </section>

                      {!o ? (
                        <section className="wa-nl-card"><div className="wa-nl-muted">No orders found for this number. Ask the customer for their order number.</div></section>
                      ) : (
                        <section className="wa-nl-card wa-nl-order">
                          <div className="wa-nl-card-head">
                            <b>Order {o.order_number}</b>
                            <span className="wa-pill" style={pillStyle(o.state === 'Shipped' ? '#34d399' : o.state === 'Cancelled' ? '#f87171' : '#60a5fa')}>{o.state}</span>
                          </div>
                          {o.items.map((it, k) => (
                            <div key={k} className="wa-nl-item">
                              <span className="wa-nl-thumb" aria-hidden="true"><Icon name="shirt" size={16} /></span>
                              <span><b>{it.title}</b><small>{[it.variant, it.price ? money(it.price) : null, it.quantity > 1 ? `×${it.quantity}` : null].filter(Boolean).join(' · ')}</small></span>
                            </div>
                          ))}
                          <div className="wa-nl-rows">
                            <div><span>Ordered</span><span>{day(o.created_at)} · {money(o.total_price)}</span></div>
                            {o.shipped_at && <div><span>Shipped</span><span>{day(o.shipped_at)}{o.dispatch?.courier ? ` · ${o.dispatch.courier}` : ''}{o.dispatch?.tracking_url && <> · <a href={o.dispatch.tracking_url} target="_blank" rel="noreferrer">{o.dispatch.awb ? `…${String(o.dispatch.awb).slice(-4)}` : 'track'} ↗</a></>}</span></div>}
                          </div>
                          <div className="wa-nl-checks-box">
                            <div className="wa-nl-label">Policy checks</div>
                            <ul className="wa-nl-checks">
                              <li className={o.payment.key === 'partial_cod' ? 'warn' : o.payment.key === 'prepaid' ? 'ok' : ''}>{o.payment.label}</li>
                              {days != null && <li>Shipped {days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'} ago`} — damage claims need the unboxing video within 24h of delivery</li>}
                              <li className={shop.media.photos ? 'ok' : ''}>{shop.media.photos ? `${shop.media.photos} photo${shop.media.photos === 1 ? '' : 's'} received in this chat` : 'No photos in this chat yet'}</li>
                              <li className={shop.media.videos ? 'ok' : ''}>{shop.media.videos ? 'Video received in this chat (unboxing?)' : 'No unboxing video in this chat'}</li>
                              {earlier.map(t => <li key={t.id} className="warn">Earlier ticket {refOf(t)} · {t.nature || 'request'} · {t.status}</li>)}
                            </ul>
                          </div>
                          <button type="button" className="btn btn-primary wa-nl-wide" disabled={!canTicket}
                            title={canTicket ? undefined : 'Needs edit access to Support'} onClick={() => raiseTicket(o)}>
                            Raise support ticket for {o.order_number}</button>
                        </section>
                      )}

                      {!!others.length && (
                        <section className="wa-nl-card">
                          <div className="wa-nl-label">Other orders</div>
                          {others.map(x => (
                            <button key={x.order_number} type="button" className="wa-nl-line" onClick={() => setFocusOrder(x.order_number)}
                              title="Show this order above">
                              <span><b>{x.order_number}</b> · {x.items.map(it => it.title).join(', ') || 'No items'}</span>
                              <span>{x.state}</span>
                            </button>
                          ))}
                        </section>
                      )}

                      <section className="wa-nl-card">
                        <div className="wa-nl-card-head"><span className="wa-nl-label">Support tickets</span><a href="/support">Open in Support</a></div>
                        {!shop.tickets.length && <div className="wa-nl-muted">None yet.</div>}
                        {shop.tickets.slice(0, 4).map(t => (
                          <a key={t.id} className="wa-nl-line" href={`/support?focus=${t.id}`}>
                            <span><b>{refOf(t)}</b> · {t.reason || t.nature || 'Request'}{t.order_number ? ` · ${t.order_number}` : ''}</span>
                            <span className={t.status === 'Closed' ? 'ok' : 'warn'}>{t.status}</span>
                          </a>
                        ))}
                      </section>
                    </>
                  )
                })()}
                {filesAndNotes}
              </>
            )}
            {sideTab === 'tickets' && (
              <div className="wa-orders">
                {!shop?.tickets?.length && <p className="wa-empty">No support tickets for this customer yet.</p>}
                {(shop?.tickets || []).map(t => (
                  <div key={t.id} className="wa-order">
                    <div className="wa-order-head">
                      <a className="wa-order-ref" href={`/support?focus=${t.id}`}>{refOf(t)}</a>
                      <span className="wa-pill" style={pillStyle(t.status === 'Closed' ? '#34d399' : '#fbbf24')}>{t.status}</span>
                      <span className="wa-order-total">{t.order_number || ''}</span>
                    </div>
                    <div className="wa-order-meta">
                      <span>{[t.nature, t.reason].filter(Boolean).join(' · ')}</span>
                      <span>· {t.progress}{t.action ? ` · ${t.action}` : ''}</span>
                      <span>· raised {day(t.raised_on)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {sideTab === 'activity' && (
              <ul className="wa-activity">
                {!activity.length && <li className="wa-empty">Nothing recorded yet.</li>}
                {activity.map(a => (
                  <li key={a.id}>
                    <span className={`wa-activity-dot k-${a.kind}`} aria-hidden="true" />
                    <span>{a.body}<span className="wa-activity-when">{day(a.created_at)} {clock(a.created_at)}</span></span>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}

        {/* The lead, its orders, and what has happened */}
        {thread && cf && (
          <aside className="wa-side" aria-label="Lead">
            <div className="wa-side-head">
              <h2>{thread.lead_name || thread.display_name}</h2>
              <span>Since {day(thread.created_at)}</span>
            </div>
            <div className="wa-side-actions">
              <button type="button" className="btn btn-secondary" disabled={!canQuote}
                title={canQuote ? 'Price it off the catalog and send the quotation PDF' : 'Needs access to Crewfit quotes'}
                onClick={() => setQuoteOpen(true)}><Icon name="invoice" size={14} /> New quote</button>
              <button type="button" className="btn btn-primary" disabled={!canEditOrders}
                title={canEditOrders ? 'Opens the order form filled in from this chat' : 'Needs edit access to bulk orders'}
                onClick={createOrder}><Icon name="plus" size={14} /> Create order</button>
              <button type="button" className="btn btn-secondary wa-span-2"
                disabled={thread.lead_status === 'need_mockup' || !statusOf.need_mockup}
                onClick={() => setLeadStatus('need_mockup')}><Icon name="palette" size={14} />
                {thread.lead_status === 'need_mockup' ? 'Waiting on the mockup' : 'Need mockup'}</button>
            </div>
            <div className="wa-side-tabs" role="tablist">
              {[['lead', 'Lead'], ['orders', `Orders & quotes${orders.length + quotes.length ? ` (${orders.length + quotes.length})` : ''}`], ['activity', 'Activity']].map(([k, label]) => (
                <button key={k} type="button" role="tab" aria-selected={sideTab === k}
                  className={`wa-side-tab${sideTab === k ? ' wa-side-tab-on' : ''}`} onClick={() => setSideTab(k)}>{label}</button>
              ))}
            </div>

            {sideTab === 'lead' && (
              <>
                <div className="input-group">
                  <label>Status</label>
                  <WaStatusPicker className="wsp-block" statuses={statusOf[thread.lead_status] ? statuses : [{ key: thread.lead_status || '', name: look.name, color: look.color }, ...statuses]}
                    value={thread.lead_status || ''} onChange={setLeadStatus} label="Lead status" />
                </div>

                {/* Every product they asked about, each with its quantity. */}
                <div className="wa-products">
                  <div className="wa-products-head">
                    <label>Products</label>
                    <button type="button" className="mini-btn" onClick={() => setLead(l => ({ ...l, products: [...l.products, { product: '', color: '', quantity: '', sizes: '' }] }))}>
                      <Icon name="plus" size={12} /> Add product
                    </button>
                  </div>
                  {!lead.products.length && <p className="wa-products-empty">No product yet — add what they’re asking about.</p>}
                  <datalist id="wa-product-names">{products.map(p => <option key={p.id || p.name} value={p.name} />)}</datalist>
                  {lead.products.map((p, i) => (
                    <div key={i} className="wa-product-row">
                      <input list="wa-product-names" aria-label={`Product ${i + 1}`} placeholder="Product" value={p.product}
                        onChange={e => setLead(l => ({ ...l, products: l.products.map((x, j) => (j === i ? { ...x, product: e.target.value } : x)) }))}
                        onBlur={saveProducts} />
                      <input list={`wa-colours-${i}`} aria-label={`Colour of product ${i + 1}`} placeholder="Colour" value={p.color}
                        onChange={e => setLead(l => ({ ...l, products: l.products.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)) }))}
                        onBlur={saveProducts} />
                      <datalist id={`wa-colours-${i}`}>{coloursOf(p.product).map(c => <option key={c} value={c} />)}</datalist>
                      <input aria-label={`Quantity of product ${i + 1}`} placeholder="Qty" value={p.quantity}
                        onChange={e => setLead(l => ({ ...l, products: l.products.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)) }))}
                        onBlur={saveProducts} />
                      <button type="button" className="btn-icon" aria-label={`Remove product ${i + 1}`} title="Remove"
                        onClick={() => saveProducts(null, lead.products.filter((_, j) => j !== i))}><Icon name="close" size={13} /></button>
                      {/* Filled in by the menu, or from the customer's message ("M-10, L-20"). */}
                      <input className="wa-sizes" aria-label={`Sizes of product ${i + 1}`} placeholder="Sizes, e.g. M-10, L-20, XL-20" value={p.sizes || ''}
                        onChange={e => setLead(l => ({ ...l, products: l.products.map((x, j) => (j === i ? { ...x, sizes: e.target.value } : x)) }))}
                        onBlur={saveProducts} />
                    </div>
                  ))}
                </div>

                <div className="wa-side-grid">
                  <div className="input-group">
                    <label htmlFor="wa-lead-brand">Branding</label>
                    <input id="wa-lead-brand" value={lead.branding} placeholder="Embroidery, print…"
                      onChange={e => setLead(l => ({ ...l, branding: e.target.value }))} onBlur={() => saveField('branding')} />
                  </div>
                  <div className="input-group">
                    <label htmlFor="wa-lead-placement">Logo placement</label>
                    <input id="wa-lead-placement" list="wa-placements" value={lead.printing_placement} placeholder="Front only…"
                      onChange={e => setLead(l => ({ ...l, printing_placement: e.target.value }))} onBlur={() => saveField('printing_placement')} />
                    <datalist id="wa-placements">{['Front only', 'Back only', 'Front & back', 'Left chest', 'Left chest & back'].map(x => <option key={x} value={x} />)}</datalist>
                  </div>
                  <div className="input-group">
                    <label htmlFor="wa-lead-date">Needed by</label>
                    <input id="wa-lead-date" type="date" value={lead.needed_by}
                      onChange={e => setLead(l => ({ ...l, needed_by: e.target.value }))} onBlur={() => saveField('needed_by')} />
                  </div>
                  <div className="input-group wa-span-2">
                    <label htmlFor="wa-lead-company">Company or team</label>
                    <input id="wa-lead-company" value={lead.lead_company}
                      onChange={e => setLead(l => ({ ...l, lead_company: e.target.value }))} onBlur={() => saveField('lead_company')} />
                  </div>
                  <div className="input-group">
                    <label htmlFor="wa-lead-quoted">Quoted (₹)</label>
                    <input id="wa-lead-quoted" inputMode="decimal" value={lead.quoted_amount}
                      onChange={e => setLead(l => ({ ...l, quoted_amount: e.target.value.replace(/[^\d.]/g, '') }))} onBlur={() => saveField('quoted_amount')} />
                  </div>
                  <div className="input-group">
                    <label htmlFor="wa-lead-received">Received (₹)</label>
                    <input id="wa-lead-received" inputMode="decimal" value={lead.received_amount}
                      onChange={e => setLead(l => ({ ...l, received_amount: e.target.value.replace(/[^\d.]/g, '') }))} onBlur={() => saveField('received_amount')} />
                  </div>
                </div>

                {quoted > 0 && (
                  <div className="wa-paid">
                    <div className="wa-paid-bar"><div style={{ width: `${paidPct}%` }} /></div>
                    <span>{money(received)} of {money(quoted)} received{received < quoted ? ` · ${money(quoted - received)} due` : ''}</span>
                  </div>
                )}

                <div className="input-group">
                  <label htmlFor="wa-lead-notes">About the order</label>
                  <textarea id="wa-lead-notes" rows={3} value={lead.lead_notes}
                    onChange={e => setLead(l => ({ ...l, lead_notes: e.target.value }))} onBlur={() => saveField('lead_notes')} />
                </div>

                <div className="form-section wa-billing-head">
                  <span>Billing details</span>
                  <button type="button" className="mini-btn" disabled={!thread.window_open || busyWith('billing') || thread.mode === 'billing'}
                    title={thread.window_open ? 'Sends the details request and reads the reply into these fields' : 'The customer has to write first'}
                    onClick={askBilling}>{thread.mode === 'billing' ? 'Waiting for reply…' : billingFilled ? 'Ask again' : 'Ask customer'}</button>
                </div>
                {BILLING.map(([key, label, wide]) => (
                  <div key={key} className={`input-group${wide ? '' : ''}`}>
                    <label htmlFor={`wa-b-${key}`}>{label}</label>
                    {wide ? (
                      <textarea id={`wa-b-${key}`} rows={2} value={billingForm[key] ?? ''}
                        onChange={e => setBillingForm(f => ({ ...f, [key]: e.target.value }))} onBlur={() => saveBilling(key)} />
                    ) : (
                      <input id={`wa-b-${key}`} value={billingForm[key] ?? ''}
                        onChange={e => setBillingForm(f => ({ ...f, [key]: e.target.value }))} onBlur={() => saveBilling(key)} />
                    )}
                  </div>
                ))}

                {/* Always there on an enquiry, so a designer can upload and send for approval whatever
                    the lead's status — sending the pictures as plain photos skips the Confirm buttons. */}
                {cf && thread.lead_id && (
                  <>
                    <div className="form-section wa-billing-head">
                      <span>Design mockups</span>
                      <label className="mini-btn" style={{ cursor: 'pointer' }}>
                        {mockUploading ? 'Uploading…' : '+ Upload'}
                        <input type="file" multiple accept="image/*,application/pdf" hidden
                          onChange={e => { uploadMockups([...e.target.files]); e.target.value = '' }} />
                      </label>
                    </div>
                    {!mockups.length ? (
                      <p className="wa-empty" style={{ padding: '4px 0 12px', textAlign: 'left' }}>
                        Upload the design here, then send it to the customer for approval.
                      </p>
                    ) : (
                      <>
                        <div className="wa-mocks">
                          {mockups.map(m => (
                            <div key={m.id} className={`wa-mock${mockPick.includes(m.id) ? ' wa-mock-on' : ''}`}>
                              <div className="wa-mock-pick">
                                <input type="checkbox" aria-label={`Send ${m.file_name || 'this mockup'}`} checked={mockPick.includes(m.id)}
                                  onChange={e => setMockPick(p => (e.target.checked ? [...p, m.id] : p.filter(x => x !== m.id)))} />
                                {/* The picture opens it large; the tick box picks it to send. */}
                                <button type="button" className="wa-mock-view" title="View" onClick={() => setPreview({ items: [{ url: fileUrl(m.url), name: m.file_name || 'Mockup', mime: m.mime || '' }], index: 0 })}>
                                  {/^image\//.test(m.mime || '') ? <img src={fileUrl(m.url)} alt={m.file_name || 'Mockup'} /> : <span className="wa-doc-icon wa-doc-pdf">PDF</span>}
                                </button>
                              </div>
                              <span className="wa-mock-meta">{m.pending_at ? 'Goes when the customer replies' : m.sent_at ? `Sent ${day(m.sent_at)}` : 'Not sent yet'}</span>
                              <button type="button" className={`wa-mock-order${m.for_order ? ' on' : ''}`} aria-pressed={!!m.for_order} onClick={() => pickForOrder(m)}
                                title="Put this mockup in the order form's design mock when the order is created">
                                {m.for_order ? '✓ In the order' : 'Use in order'}
                              </button>
                              <button type="button" className="btn-icon wa-mock-x" aria-label={`Remove ${m.file_name || 'mockup'}`} onClick={() => removeMockup(m)}>
                                <Icon name="close" size={12} />
                              </button>
                            </div>
                          ))}
                        </div>
                        <button type="button" className="btn btn-primary btn-sm wa-mock-send" disabled={!mockPick.length || busyWith('mockups')}
                          title={thread.window_open ? '' : 'The chat is past the 24-hour window: a template tells the customer the mockup is ready, and the mockups go the moment they reply'}
                          onClick={sendMockups}>
                          {busyWith('mockups') ? 'Sending…' : thread.window_open ? `Send ${mockPick.length || ''} to customer for approval`
                            : `Ask customer to reply, then send ${mockPick.length || ''}`}
                        </button>
                      </>
                    )}
                  </>
                )}

                {filesAndNotes}

                {thread.ad_referral && (
                  <>
                    <div className="form-section">Came from an ad</div>
                    <div className="wa-ad">
                      {thread.ad_referral.headline && <b>{thread.ad_referral.headline}</b>}
                      {thread.ad_referral.body && <p>{thread.ad_referral.body}</p>}
                      {thread.ad_referral.source_url && (
                        <a href={thread.ad_referral.source_url} target="_blank" rel="noreferrer">The ad</a>
                      )}
                    </div>
                  </>
                )}
              </>
            )}

            {sideTab === 'orders' && (
              <div className="wa-orders">
                {!!quotes.length && <div className="wa-list-label">Quotes</div>}
                {quotes.map(q => (
                  <div key={`q${q.id}`} className="wa-order">
                    <div className="wa-order-head">
                      <button type="button" className="wa-order-ref" onClick={() => previewQuote(q)} title="Preview the quotation">Quote #{q.id}</button>
                      <span className="wa-pill" style={pillStyle(q.order_id ? '#34d399' : q.status === 'Sent' ? '#60a5fa' : '#c3c9d4')}>
                        {q.order_id ? 'Ordered' : q.status}
                      </span>
                      <span className="wa-order-total">{money(q.grand_total)}</span>
                    </div>
                    <div className="wa-order-meta">
                      <span>{(q.line_items || []).map(li => `${li.product_name} × ${li.qty}`).join(', ')}</span>
                      {q.sent_at && <span>· sent {day(q.sent_at)}</span>}
                    </div>
                    <div className="wa-order-actions">
                      <button type="button" className="mini-btn" onClick={() => previewQuote(q)}>Preview</button>
                      <button type="button" className="mini-btn" disabled={busyWith(`quote:${q.id}`) || !thread.window_open}
                        title={thread.window_open ? 'Send the quotation PDF in this chat' : 'The customer has to write first'}
                        onClick={() => sendQuote(q)}>{busyWith(`quote:${q.id}`) ? 'Sending…' : q.sent_at ? 'Send again' : 'Send PDF'}</button>
                      {!q.order_id && canEditOrders && (
                        <button type="button" className="mini-btn" onClick={() => orderFromQuote(q)}>Convert to order</button>
                      )}
                    </div>
                  </div>
                ))}
                {!!quotes.length && <div className="wa-list-label">Orders</div>}
                {!orders.length && <p className="wa-empty">No orders on this number yet. {quotes.length ? 'Convert a quote above once the customer agrees.' : 'Make a quote, or create an order once the details are agreed.'}</p>}
                {orders.map(o => {
                  const link = (kind) => (o.payments || []).find(p => p.kind === kind)
                  return (
                    <div key={o.id} className="wa-order">
                      <div className="wa-order-head">
                        <button type="button" className="wa-order-ref" onClick={() => openOrder(o)} title="Open the order">CF-{o.sl_no}</button>
                        <span className="wa-pill" style={pillStyle(o.status === 'Dispatched' ? '#34d399' : o.status === 'Cancelled' ? '#f87171' : '#60a5fa')}>{o.status}</span>
                        <span className="wa-order-total">{money(o.grand_total)}</span>
                      </div>
                      <div className="wa-order-meta">
                        <span>{o.payment_status}</span>
                        {o.product && <span>· {o.product}{o.qty ? ` × ${o.qty}` : ''}</span>}
                        {o.tracking_link && <span>· Tracking {o.tracking_link}</span>}
                      </div>
                      {(link('advance') || link('balance')) && (
                        <div className="wa-order-pay">
                          {['advance', 'balance'].map(k => link(k) && (
                            <a key={k} href={link(k).url} target="_blank" rel="noreferrer">
                              {k === 'advance' ? 'Advance' : 'Balance'} {money(link(k).amount)} · {link(k).status === 'Paid' ? 'paid' : link(k).sent_at ? 'sent' : 'not sent'}
                            </a>
                          ))}
                        </div>
                      )}
                      {canEditOrders && (
                        <div className="wa-order-actions" role="group" aria-label={`Send for CF-${o.sl_no}`}>
                          {ORDER_SENDS.map(([k, label]) => (
                            <button key={k} type="button" className="mini-btn" disabled={busyWith(`${o.id}:${k}`) || !!notYet(o, k)}
                              title={notYet(o, k) || `Send ${label.toLowerCase()} to ${thread.display_name}`}
                              onClick={() => sendOrder(o, k)}>{busyWith(`${o.id}:${k}`) ? 'Sending…' : o.sent?.[k] ? <>{label} <span className="wa-sent-tick" aria-label="already sent">✓</span></> : label}</button>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {sideTab === 'activity' && (
              <ul className="wa-activity">
                {!activity.length && <li className="wa-empty">Nothing recorded yet.</li>}
                {activity.map(a => (
                  <li key={a.id}>
                    <span className={`wa-activity-dot k-${a.kind}`} aria-hidden="true" />
                    <span>{a.body}<span className="wa-activity-when">{day(a.created_at)} {clock(a.created_at)}</span></span>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}
      </div>

      {quoteOpen && thread && (
        <WaQuoteDrawer thread={thread} onClose={() => setQuoteOpen(false)}
          onSaved={(q, andSend) => {
            setQuoteOpen(false)
            setSideTab('orders')
            loadOrders()
            if (andSend) sendQuote({ ...q, sent_at: null })
            else toast.success(`Quote #${q.id} saved — send it from Orders & quotes`)
          }} />
      )}

      {ticketDraft && thread && (
        <TicketDrawer ticket={ticketDraft} options={ticketOptions} canEdit={canTicket}
          onClose={() => setTicketDraft(null)} onSaved={ticketRaised}>
          <div className="form-section">From the WhatsApp chat</div>
          {chatPhotos.length ? (
            <div className="wa-nl-pick" role="group" aria-label="Photos to copy onto the ticket">
              {chatPhotos.slice(-12).map(m => (
                <label key={m.id} className={ticketPhotos.includes(m.id) ? 'on' : ''}>
                  <input type="checkbox" checked={ticketPhotos.includes(m.id)}
                    onChange={e => setTicketPhotos(p => (e.target.checked ? [...p, m.id].slice(-8) : p.filter(x => x !== m.id)))} />
                  <img src={fileUrl(m.media_url)} alt={`Photo sent ${day(m.sent_at)}`} loading="lazy" />
                </label>
              ))}
            </div>
          ) : <p className="label-hint">The customer hasn’t sent any photos in this chat.</p>}
          <p className="label-hint">Ticked photos are copied onto the ticket. Videos stay in the chat, which the ticket links to.</p>
          <p className="label-hint">
            The customer is sent the ticket number on WhatsApp when it is raised{thread.window_open ? '.' : ' — as a template, since the 24-hour window has closed.'}
          </p>
        </TicketDrawer>
      )}

      <CrewfitOrderDrawer target={orderTarget} onClose={() => { setOrderTarget(null); quoteToLink.current = null }}
        onSaved={async (saved) => {
          setOrderTarget(null)
          if (quoteToLink.current && saved?.id) {
            await apiFetch(`/api/crewfit/quotes/${quoteToLink.current}/link-order`, { method: 'POST', body: JSON.stringify({ orderId: saved.id }) })
          }
          quoteToLink.current = null
          loadOrders()
          loadActivity()
          if (saved?.sl_no) { setSideTab('orders'); toast.success(`CF-${saved.sl_no} is on this chat — send the summary from the Orders tab`) }
        }} />
      <WaCallDock calls={calls} onOpen={(id) => id && id !== openId && openConversation(id)} />
    </div>
  )
}

