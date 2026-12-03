import { useState, useEffect } from 'react'
import useDirtyGuard from '../hooks/useDirtyGuard'
import { useApi, useAuth } from '../App'
import { useToast } from '../components/Toast'
import Icon from '../components/Icon'

const GROUPS = [
  { brand: 'normless', label: 'Normless', glyph: 'activity', pages: [
    { key: 'dashboard', label: 'Dashboard', icon: 'dashboard' },
    { key: 'customers', label: 'Customers', icon: 'users' },
    { key: 'orders', label: 'Orders', icon: 'box' },
    { key: 'myxture', label: 'Orders — Myxture POD: export and receive', icon: 'truck', sub: 'orders' },
    { key: 'scanner', label: 'Scan Order', icon: 'scan' },
    { key: 'marketing', label: 'Marketing', icon: 'spark' },
    { key: 'support', label: 'Customer Support', icon: 'bell' },
    { key: 'support_edit', label: 'Customer Support — can edit', icon: 'edit', sub: 'support' },
    { key: 'shipping', label: 'Shipping (Delhivery)', icon: 'truck' },
    { key: 'shipping_manage', label: 'Shipping — create, cancel, pickups, failed deliveries', icon: 'edit', sub: 'shipping' },
    { key: 'wa_normless', label: 'WhatsApp inbox — own conversations', icon: 'whatsapp' },
    { key: 'wa_normless_manage', label: 'WhatsApp — every conversation, and reassign', icon: 'edit', sub: 'wa_normless' },
    { key: 'wa_normless_dashboard', label: 'WhatsApp — dashboard', icon: 'trending', sub: 'wa_normless' },
    { key: 'wa_normless_settings', label: 'WhatsApp — settings, templates and automations', icon: 'settings', sub: 'wa_normless' },
    { key: 'nl_ai', label: 'WhatsApp — AI agent: switch on, teach, see what it costs', icon: 'spark', sub: 'wa_normless' },
    { key: 'invoices', label: 'Invoices', icon: 'invoice' },
    { key: 'inventory', label: 'Inventory', icon: 'box' },
    { key: 'inventory_edit', label: 'Inventory — can edit', icon: 'edit', sub: 'inventory' },
    // Depends on the edit right, not just the page: the box greys out until "can edit" is ticked,
    // which is also what the save enforces — a tick that silently did not stick is worse than none.
    { key: 'inventory_import', label: 'RTO shelf — can import from CSV', icon: 'download', sub: 'inventory_edit' },
    { key: 'offline_sales', label: 'Offline Sales', icon: 'card' },
    { key: 'offline_sales_edit', label: 'Offline Sales — can edit', icon: 'edit', sub: 'offline_sales' },
    { key: 'banking', label: 'Bank statements', icon: 'card' },
    { key: 'banking_edit', label: 'Bank statements — can load and sort', icon: 'edit', sub: 'banking' },
  ] },
  { brand: 'crewfit', label: 'Crewfit', glyph: 'shirt', pages: [
    { key: 'crewfit_analytics', label: 'Dashboard', icon: 'dashboard' },
    { key: 'crewfit_followups', label: 'Follow-ups', icon: 'bell' },
    { key: 'crewfit_orders', label: 'Bulk Orders', icon: 'box' },
    { key: 'crewfit_orders_edit', label: 'Bulk Orders — can edit', icon: 'edit', sub: 'crewfit_orders' },
    { key: 'crewfit_customers', label: 'Customers', icon: 'users' },
    { key: 'crewfit_catalog', label: 'Catalog', icon: 'shirt' },
    { key: 'crewfit_catalog_upload', label: 'Catalog — can replace the PDF', icon: 'edit', sub: 'crewfit_catalog' },
    { key: 'crewfit_samples_upload', label: 'Catalog — can add sample images', icon: 'edit', sub: 'crewfit_catalog' },
    { key: 'design_studio', label: 'Design Studio — logo to stitch file', icon: 'spark' },
    { key: 'crewfit_calculator', label: 'Quotes', icon: 'spark' },
    { key: 'crewfit_payments', label: 'Payments', icon: 'card' },
    { key: 'crewfit_invoices', label: 'Invoices', icon: 'invoice' },
    { key: 'whatsapp', label: 'WhatsApp inbox — own conversations', icon: 'whatsapp' },
    { key: 'whatsapp_manage', label: 'WhatsApp — every conversation, and reassign', icon: 'edit', sub: 'whatsapp' },
    { key: 'whatsapp_dashboard', label: 'WhatsApp — team dashboard', icon: 'trending', sub: 'whatsapp' },
    { key: 'whatsapp_settings', label: 'WhatsApp — settings, menu and templates', icon: 'settings', sub: 'whatsapp' },
  ] },
]

const blankForm = () => ({ username: '', password: '', role: 'operator', is_sales_agent: false, normless: true, dashboard: true, customers: true, orders: true, scanner: true, marketing: false, marketing_dispatch: false, marketing_approve: false, marketing_reports: false, support: false, support_edit: false, shipping: false, shipping_manage: false, myxture: false, vendors: false, vendors_edit: false, vendor_payments: false, vendor_share: false, invoices: false, crewfit: false, crewfit_analytics: false, crewfit_followups: false, crewfit_orders: false, crewfit_catalog: false, crewfit_catalog_upload: false, crewfit_samples_upload: false, design_studio: false, crewfit_calculator: false, crewfit_payments: false, crewfit_customers: false, crewfit_vendors: false, crewfit_invoices: false, crewfit_orders_edit: false, inventory: false, inventory_edit: false, inventory_import: false, offline_sales: false, offline_sales_edit: false, banking: false, banking_edit: false, whatsapp: false, whatsapp_manage: false, whatsapp_dashboard: false, whatsapp_settings: false, wa_normless: false, wa_normless_manage: false, wa_normless_dashboard: false, wa_normless_settings: false, nl_ai: false, revenue: false, backups: false, jobs: false, tasks: true, boards_manage: false, payroll: false })
const fromUser = (u) => ({
  id: u.id, username: u.username, password: '', role: u.role, is_sales_agent: !!u.is_sales_agent,
  normless: !!u.can_access_normless, dashboard: !!u.can_view_dashboard, customers: !!u.can_view_customers, orders: !!u.can_view_orders, scanner: !!u.can_scan_orders, invoices: !!u.can_view_invoices,
  marketing: !!u.can_view_marketing, marketing_dispatch: !!u.can_dispatch_marketing, marketing_approve: !!u.can_approve_marketing, marketing_reports: !!u.can_view_marketing_reports,
  support: !!u.can_view_support, support_edit: !!u.can_edit_support, shipping: !!u.can_view_shipping, shipping_manage: !!u.can_manage_shipping, myxture: !!u.can_view_myxture,
  vendors: !!u.can_view_vendors, vendors_edit: !!u.can_edit_vendor_orders, vendor_payments: !!u.can_record_vendor_payments, vendor_share: !!u.can_share_vendor_link,
  crewfit: !!u.can_access_crewfit, crewfit_analytics: !!u.can_view_crewfit_analytics, crewfit_followups: !!u.can_view_crewfit_followups, crewfit_orders: !!u.can_view_crewfit_orders, crewfit_catalog: !!u.can_view_crewfit_catalog, crewfit_catalog_upload: !!u.can_upload_crewfit_catalog, crewfit_samples_upload: !!u.can_upload_crewfit_samples, design_studio: !!u.can_use_design_studio, crewfit_calculator: !!u.can_view_crewfit_calculator, crewfit_payments: !!u.can_view_crewfit_payments, crewfit_customers: !!u.can_view_crewfit_customers, crewfit_vendors: !!u.can_view_crewfit_vendors, crewfit_invoices: !!u.can_view_crewfit_invoices, crewfit_orders_edit: !!u.can_edit_crewfit_orders, inventory: !!u.can_view_inventory, inventory_edit: !!u.can_edit_inventory, inventory_import: !!u.can_import_rto, offline_sales: !!u.can_view_offline_sales, offline_sales_edit: !!u.can_edit_offline_sales, banking: !!u.can_view_banking, banking_edit: !!u.can_edit_banking, whatsapp: !!u.can_view_whatsapp, whatsapp_manage: !!u.can_manage_whatsapp, whatsapp_dashboard: !!u.can_view_wa_dashboard, whatsapp_settings: !!u.can_manage_wa_settings, wa_normless: !!u.can_view_wa_normless, wa_normless_manage: !!u.can_manage_wa_normless, wa_normless_dashboard: !!u.can_view_wa_nl_dashboard, wa_normless_settings: !!u.can_manage_wa_nl_settings, nl_ai: !!u.can_manage_nl_ai, revenue: !!u.can_view_revenue,
  backups: !!u.can_view_backups, jobs: !!u.can_view_jobs,
  tasks: u.can_view_tasks !== false, boards_manage: !!u.can_manage_boards, payroll: !!u.can_view_payroll,
})
const buildPerms = (f) => {
  // Owner and admin both hold every page; the server short-circuits permission checks for them
  // either way, so these columns are really just kept consistent with the role.
  if (f.role === 'admin' || f.role === 'owner') return { normless: true, crewfit: true, dashboard: true, customers: true, orders: true, scanner: true, marketing: true, marketing_dispatch: true, marketing_approve: true, marketing_reports: true, support: true, support_edit: true, shipping: true, shipping_manage: true, myxture: true, vendors: true, vendors_edit: true, vendor_payments: true, vendor_share: true, invoices: true, crewfit_analytics: true, crewfit_followups: true, crewfit_orders: true, crewfit_catalog: true, crewfit_catalog_upload: true, crewfit_samples_upload: true, design_studio: true, crewfit_calculator: true, crewfit_payments: true, crewfit_customers: true, crewfit_vendors: true, crewfit_invoices: true, crewfit_orders_edit: true, inventory: true, inventory_edit: true, inventory_import: true, offline_sales: true, offline_sales_edit: true, banking: true, banking_edit: true, whatsapp: true, whatsapp_manage: true, whatsapp_dashboard: true, whatsapp_settings: true, wa_normless: true, wa_normless_manage: true, wa_normless_dashboard: true, wa_normless_settings: true, nl_ai: true, revenue: true, backups: true, jobs: true, tasks: true, boards_manage: true, payroll: true, sync: f.role === 'owner' }
  return {
    normless: !!f.normless, crewfit: !!f.crewfit, sync: false,
    dashboard: !!(f.normless && f.dashboard), customers: !!(f.normless && f.customers), orders: !!(f.normless && f.orders), scanner: !!(f.normless && f.scanner), invoices: !!(f.normless && f.invoices),
    marketing: !!(f.normless && f.marketing),
    // Dispatch is a sub-permission of the page: it can't be held without it.
    marketing_dispatch: !!(f.normless && f.marketing && f.marketing_dispatch),
    marketing_approve: !!(f.normless && f.marketing && f.marketing_approve),
    marketing_reports: !!(f.normless && f.marketing && f.marketing_reports),
    support: !!(f.normless && f.support),
    // Editing a ticket is a sub-permission of seeing the page: it cannot be held without it.
    support_edit: !!(f.normless && f.support && f.support_edit),
    // Acting on shipments spends from the Delhivery wallet, so it is its own grant on top of seeing them.
    shipping: !!(f.normless && f.shipping),
    shipping_manage: !!(f.normless && f.shipping && f.shipping_manage),
    // A tab inside Orders, so it can't be held without the Orders page.
    myxture: !!(f.normless && f.orders && f.myxture),
    crewfit_analytics: !!(f.crewfit && f.crewfit_analytics), crewfit_followups: !!(f.crewfit && f.crewfit_followups), crewfit_orders: !!(f.crewfit && f.crewfit_orders), crewfit_catalog: !!(f.crewfit && f.crewfit_catalog), crewfit_calculator: !!(f.crewfit && f.crewfit_calculator), crewfit_payments: !!(f.crewfit && f.crewfit_payments), crewfit_customers: !!(f.crewfit && f.crewfit_customers), crewfit_vendors: !!(f.crewfit && f.crewfit_vendors), crewfit_invoices: !!(f.crewfit && f.crewfit_invoices),
    // Editing is a sub-permission of seeing the page: it can't be held without it.
    crewfit_orders_edit: !!(f.crewfit && f.crewfit_orders && f.crewfit_orders_edit),
    // Uploading needs the page: a grant to replace a catalogue nobody can open is a grant to
    // nothing.
    crewfit_catalog_upload: !!(f.crewfit && f.crewfit_catalog && f.crewfit_catalog_upload),
    crewfit_samples_upload: !!(f.crewfit && f.crewfit_catalog && f.crewfit_samples_upload),
    // A page of its own rather than part of the catalogue: converting is real work on the server,
    // so it is granted to the people who actually digitise.
    design_studio: !!(f.crewfit && f.design_studio),
    inventory: !!(f.normless && f.inventory), inventory_edit: !!(f.normless && f.inventory && f.inventory_edit),
    // Importing needs editing, which needs viewing — a flag that cannot be used is a lie in the UI.
    inventory_import: !!(f.normless && f.inventory && f.inventory_edit && f.inventory_import),
    offline_sales: !!(f.normless && f.offline_sales), offline_sales_edit: !!(f.normless && f.offline_sales && f.offline_sales_edit),
    // The statements are the most sensitive page here, so viewing is its own grant and loading
    // one is another on top of it.
    banking: !!(f.normless && f.banking), banking_edit: !!(f.normless && f.banking && f.banking_edit),
    // The inbox is a Crewfit page: enquiries come in against Crewfit products. Managing
    // conversations is the separate grant, because reassigning somebody else's thread and
    // reading every customer's chat are not what a rep needs to do their own work.
    whatsapp: !!(f.crewfit && f.whatsapp),
    whatsapp_manage: !!(f.crewfit && f.whatsapp && f.whatsapp_manage),
    // The team's numbers and the inbox's setup are each their own grant, on top of the inbox.
    whatsapp_dashboard: !!(f.crewfit && f.whatsapp && f.whatsapp_dashboard),
    whatsapp_settings: !!(f.crewfit && f.whatsapp && f.whatsapp_settings),
    // Normless's number is a separate inbox with its own customers, so its own pair of grants.
    wa_normless: !!(f.normless && f.wa_normless),
    wa_normless_manage: !!(f.normless && f.wa_normless && f.wa_normless_manage),
    wa_normless_dashboard: !!(f.normless && f.wa_normless && f.wa_normless_dashboard),
    wa_normless_settings: !!(f.normless && f.wa_normless && f.wa_normless_settings),
    nl_ai: !!(f.normless && f.wa_normless && f.nl_ai),
    revenue: !!f.revenue,
    // Not tied to either brand: one database holds both, so one backup covers both.
    backups: !!f.backups,
    jobs: !!f.jobs,
    // The Team section serves both brands, so none of these hang off a brand toggle. Running
    // boards needs Tasks: a lead who cannot open the boards cannot run one.
    tasks: !!f.tasks, boards_manage: !!(f.tasks && f.boards_manage), payroll: !!f.payroll,
    // Purchasing serves both brands. Changing vendors and handling payments each need the page.
    vendors: !!f.vendors, vendors_edit: !!(f.vendors && f.vendors_edit), vendor_payments: !!(f.vendors && f.vendor_payments), vendor_share: !!(f.vendors && f.vendor_share),
  }
}

export default function AdminManagement() {
  const apiFetch = useApi()
  const { user } = useAuth()
  const toast = useToast()
  const [users, setUsers] = useState([])
  const [loading, setLoading] = useState(true)
  const [stats, setStats] = useState(null)
  const [form, setForm] = useState(null)
  const guard = useDirtyGuard({
    snapshot: form,
    identity: form ? (form.id ?? 'new') : null,
    onDiscard: () => setForm(null),
    confirm: toast.confirm,
  })
  const [saving, setSaving] = useState(false)
  const isOwner = user?.role === 'owner'

  useEffect(() => { loadUsers(); loadStats() }, [])
  const loadUsers = async () => { setLoading(true); const r = await apiFetch('/api/admin/users'); if (r && !r.error) setUsers(r); setLoading(false) }
  const loadStats = async () => { const r = await apiFetch('/api/admin/stats'); if (r) setStats(r) }
  const setF = (patch) => setForm(f => ({ ...f, ...patch }))

  const save = async () => {
    if (!form.username || (!form.id && !form.password)) { toast.error('Username and password are required'); return }
    // Promoting to owner hands over the owner-only actions, so it gets an explicit confirmation
    // rather than going through on a stray dropdown change.
    const wasOwner = users.find(u => u.id === form.id)?.role === 'owner'
    if (form.role === 'owner' && !wasOwner && !await toast.confirm({
      title: `Make ${form.username} an owner?`,
      message: 'They will be able to delete orders, edit the Crewfit catalog, run a full sync, and promote or demote other users — including you.',
      confirmLabel: 'Make owner', cancelLabel: 'Cancel', danger: true,
    })) return
    setSaving(true)
    const permissions = buildPerms(form)
    let res
    if (form.id) res = await apiFetch(`/api/admin/users/${form.id}`, { method: 'PUT', body: JSON.stringify({ role: form.role, is_sales_agent: !!form.is_sales_agent, permissions }) })
    else res = await apiFetch('/api/admin/users', { method: 'POST', body: JSON.stringify({ username: form.username, password: form.password, role: form.role, is_sales_agent: !!form.is_sales_agent, permissions }) })
    setSaving(false)
    if (res?.success) { guard.reset(); setForm(null); loadUsers(); loadStats(); toast.success(form.id ? 'User updated' : 'User created') } else toast.error(res?.error || 'Save failed')
  }

  const del = async (id) => {
    if (!await toast.confirm({ title: 'Delete this user?', message: 'They will lose access immediately. This cannot be undone.', confirmLabel: 'Delete user', danger: true })) return
    const r = await apiFetch(`/api/admin/users/${id}`, { method: 'DELETE' })
    if (r?.success) { loadUsers(); loadStats(); toast.success('User deleted') } else toast.error(r?.error || 'Failed to delete user')
  }

  const statCards = stats ? [
    { icon: 'users', label: 'Total Users', value: stats.totalUsers, color: 'var(--primary)' },
    { icon: 'check', label: 'Active', value: stats.activeUsers, color: 'var(--success)' },
    { icon: 'shield', label: 'Operators', value: stats.operators, color: 'var(--info)' },
  ] : []

  return (
    <div className="page-enter">
      <div className="admin-header">
        <div className="admin-header-icon"><Icon name="shield" size={26} /></div>
        <div className="admin-header-content"><h1>Team &amp; Access</h1><p>Create operators and control exactly which brand &amp; pages they can open</p></div>
      </div>

      {stats && (
        <div className="grid-3" style={{ marginBottom: 24 }}>
          {statCards.map((s, i) => (
            <div className="glass-card" key={i} style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
              <div className="stat-icon" style={{ color: s.color }}><Icon name={s.icon} size={22} /></div>
              <div><div style={{ fontSize: 26, fontWeight: 800 }}>{s.value}</div><div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{s.label}</div></div>
            </div>
          ))}
        </div>
      )}

      {!form && <button className="btn btn-primary" onClick={() => setForm(blankForm())} style={{ marginBottom: 24 }}><Icon name="plus" size={16} /> New User</button>}

      {form && (
        <div className="glass-card" style={{ marginBottom: 24 }}>
          <h3 style={{ marginBottom: 18 }}>{form.id ? `Edit ${form.username}` : 'Create New User'}</h3>
          <div className="form-row" style={{ marginBottom: 18 }}>
            <div className="input-group" style={{ marginBottom: 0 }}><label>Username</label><input value={form.username} disabled={!!form.id} onChange={e => setF({ username: e.target.value })} placeholder="e.g. anu@crewfit" /></div>
            {!form.id && <div className="input-group" style={{ marginBottom: 0 }}><label>Password</label><input type="text" value={form.password} onChange={e => setF({ password: e.target.value })} placeholder="Set a password" /></div>}
            <div className="input-group" style={{ marginBottom: 0 }}><label>Role</label>
              {/* An admin may not grant owner, nor change an existing owner — the select is
                  locked rather than silently showing a role the server would reject. */}
              <select value={form.role} disabled={!isOwner && form.role === 'owner'} onChange={e => setF({ role: e.target.value })}>
                <option value="operator">Operator (limited)</option>
                <option value="admin">Admin (full access)</option>
                {(isOwner || form.role === 'owner') && <option value="owner">Owner (full control)</option>}
              </select>
              {!isOwner && form.role === 'owner' && <div className="img-upload-hint">Only another owner can change this.</div>}
            </div>
          </div>

          {/* Not a permission — it decides who new WhatsApp enquiries are shared out between, and
              an admin can be on the rota as readily as an operator. */}
          <div className="access-card data-access-card" style={{ marginTop: 12 }}>
            <label className="page-check" style={{ margin: 0 }}>
              <input type="checkbox" checked={!!form.is_sales_agent}
                onChange={e => setF({ is_sales_agent: e.target.checked })} />
              <Icon name="users" size={15} />
              <span>
                <b>Takes a share of new WhatsApp enquiries</b>
                <em>New conversations are handed out between the people ticked here, to whoever is carrying the fewest open ones. Leave it unticked and they can still be given a conversation by hand, or pick one up from the unassigned list.</em>
              </span>
            </label>
          </div>

          {form.role === 'owner' ? (
            <div className="admin-note"><Icon name="shield" size={16} /> Owners get everything an admin does, plus the owner-only actions: deleting orders, editing the Crewfit catalog, running a full sync, and promoting other users to owner. There can be more than one owner.</div>
          ) : form.role === 'admin' ? (
            <div className="admin-note"><Icon name="shield" size={16} /> Admins get full access to both brands and all pages.</div>
          ) : (
            <>
            {/* Cuts across pages rather than unlocking one, so it sits outside the brand cards. */}
            <div className="access-card data-access-card">
              <label className="page-check" style={{ margin: 0 }}>
                <input type="checkbox" checked={!!form.revenue} onChange={e => setF({ revenue: e.target.checked })} />
                <Icon name="wallet" size={15} />
                <span>
                  <b>See revenue totals</b>
                  <em>Collected &amp; outstanding totals on Payments, combined lifetime value on Customers, and all money figures on the dashboard. Individual order and payment amounts stay visible either way.</em>
                </span>
              </label>
              {/* Backups cover both brands at once, so this sits with the other cross-cutting
                  rights rather than inside a brand card. Viewing and running only — connecting
                  Telegram, changing the passphrase and restoring stay owner-only in the server. */}
              <label className="page-check" style={{ margin: '10px 0 0' }}>
                <input type="checkbox" checked={!!form.backups} onChange={e => setF({ backups: e.target.checked })} />
                <Icon name="cloud" size={15} />
                <span>
                  <b>See and run backups</b>
                  <em>Open System → Backup, read the history and start a backup. The page shows which Telegram account the archives go to. Connecting or disconnecting that account, changing the encryption passphrase, and restoring an archive remain owner-only whatever is ticked here.</em>
                </span>
              </label>
              <label className="page-check" style={{ margin: '10px 0 0' }}>
                <input type="checkbox" checked={!!form.jobs} onChange={e => setF({ jobs: e.target.checked })} />
                <Icon name="activity" size={15} />
                <span>
                  <b>See background jobs</b>
                  <em>Open System → Jobs: the AI ticket review, auto-closing tickets and Delhivery runs, live as they work and what they did. Starting a job by hand stays with owners and admins.</em>
                </span>
              </label>
            </div>
            {/* The Team section is shared by both brands, so its rights sit outside the brand cards. */}
            <div className="access-card data-access-card">
              <label className="page-check" style={{ margin: 0 }}>
                <input type="checkbox" checked={!!form.tasks} onChange={e => setF({ tasks: e.target.checked, ...(e.target.checked ? {} : { boards_manage: false }) })} />
                <Icon name="check" size={15} />
                <span>
                  <b>Tasks</b>
                  <em>Open Team → Tasks: the boards they are a member of, their own tasks, comments and files.</em>
                </span>
              </label>
              <label className="page-check" style={{ margin: '10px 0 0', opacity: form.tasks ? 1 : 0.5 }}>
                <input type="checkbox" disabled={!form.tasks} checked={!!form.boards_manage} onChange={e => setF({ boards_manage: e.target.checked })} />
                <Icon name="settings" size={15} />
                <span>
                  <b>Tasks — create and run boards</b>
                  <em>Make boards, choose their members, plan and close sprints, and see every board's analytics. A board's lead can already run their own board.</em>
                </span>
              </label>
              <label className="page-check" style={{ margin: '10px 0 0' }}>
                <input type="checkbox" checked={!!form.payroll} onChange={e => setF({ payroll: e.target.checked })} />
                <Icon name="wallet" size={15} />
                <span>
                  <b>Payroll</b>
                  <em>Team → Payroll: everyone's salary and bank details, leave and claims for all, and preparing the monthly run. Approving a run stays with owners and admins.</em>
                </span>
              </label>
            </div>
            {/* Purchasing is shared by both brands, so its rights sit outside the brand cards. */}
            <div className="access-card data-access-card">
              <label className="page-check" style={{ margin: 0 }}>
                <input type="checkbox" checked={!!form.vendors} onChange={e => setF({ vendors: e.target.checked, ...(e.target.checked ? {} : { vendors_edit: false, vendor_payments: false, vendor_share: false }) })} />
                <Icon name="truck" size={15} />
                <span>
                  <b>Vendors</b>
                  <em>Open Purchasing: the vendor list, vendor orders and vendor payments for Normless and Crewfit.</em>
                </span>
              </label>
              <label className="page-check" style={{ margin: '10px 0 0', opacity: form.vendors ? 1 : 0.5 }}>
                <input type="checkbox" disabled={!form.vendors} checked={!!form.vendors_edit} onChange={e => setF({ vendors_edit: e.target.checked })} />
                <Icon name="edit" size={15} />
                <span>
                  <b>Vendors — add and edit</b>
                  <em>Add and change vendors and vendor orders, and move an order's status on.</em>
                </span>
              </label>
              <label className="page-check" style={{ margin: '10px 0 0', opacity: form.vendors ? 1 : 0.5 }}>
                <input type="checkbox" disabled={!form.vendors} checked={!!form.vendor_payments} onChange={e => setF({ vendor_payments: e.target.checked })} />
                <Icon name="wallet" size={15} />
                <span>
                  <b>Vendors — bank details and payments</b>
                  <em>See and change vendors' bank account and UPI details, and record payments to them. Without this, bank details show only as "on file".</em>
                </span>
              </label>
              <label className="page-check" style={{ margin: '10px 0 0', opacity: form.vendors ? 1 : 0.5 }}>
                <input type="checkbox" disabled={!form.vendors} checked={!!form.vendor_share} onChange={e => setF({ vendor_share: e.target.checked })} />
                <Icon name="external" size={15} />
                <span>
                  <b>Vendors — share their own page</b>
                  <em>Make, send, renew and switch off a vendor's private link, where they see their orders, payments and balance and upload invoices.</em>
                </span>
              </label>
            </div>
            {/* Also cross-cutting: which half of an influencer order this user may write. */}
            {form.normless && form.marketing && (
              <div className="access-card data-access-card">
                <label className="page-check" style={{ margin: 0 }}>
                  <input type="checkbox" checked={!!form.marketing_dispatch} onChange={e => setF({ marketing_dispatch: e.target.checked })} />
                  <Icon name="truck" size={15} />
                  <span>
                    <b>Dispatch influencer orders</b>
                    <em>Fill in the shipping partner, AWB and tracking link on a Marketing order, and mark it dispatched. Without this, the user can still raise orders and read the dispatch details — production owns that half.</em>
                  </span>
                </label>
                {/* Sign-off is deliberately separate from raising an order: the point of the stage
                    is that a second person releases it. */}
                <label className="page-check" style={{ margin: '10px 0 0' }}>
                  <input type="checkbox" checked={!!form.marketing_approve} onChange={e => setF({ marketing_approve: e.target.checked })} />
                  <Icon name="check" size={15} />
                  <span>
                    <b>Approve influencer orders</b>
                    <em>Release a Pending Approval order for dispatch, or send it back. Nothing ships until someone with this signs it off, and their name is recorded against it.</em>
                  </span>
                </label>
                {/* The daily report shows ad spend and store revenue, so it is granted on its own. */}
                <label className="page-check" style={{ margin: '10px 0 0' }}>
                  <input type="checkbox" checked={!!form.marketing_reports} onChange={e => setF({ marketing_reports: e.target.checked })} />
                  <Icon name="trending" size={15} />
                  <span>
                    <b>View daily marketing reports</b>
                    <em>See the Daily reports tab — the Meta Ads + Shopify report posted each morning — and preview or download it. It shows ad spend and store revenue. Only an owner can delete a report.</em>
                  </span>
                </label>
              </div>
            )}
            <div className="access-grid">
              {GROUPS.map(g => (
                <div key={g.brand} className={`access-card ${form[g.brand] ? 'on' : ''}`}>
                  <div className="access-head">
                    <div className="access-brand"><span className={`brand-mark brand-mark-${g.brand}`} style={{ width: 30, height: 30, borderRadius: 8 }}><Icon name={g.glyph} size={16} /></span>{g.label}</div>
                    <button className={`toggle ${form[g.brand] ? 'on' : ''}`} onClick={() => setF({ [g.brand]: !form[g.brand] })}><span /></button>
                  </div>
                  <div className="access-pages">
                    {g.pages.map(p => {
                      // A sub-permission can't be held without the page it belongs to, so it greys
                      // out with its parent and sits indented under it.
                      const blocked = !form[g.brand] || (p.sub && !form[p.sub])
                      return (
                        <label key={p.key} className={`page-check ${blocked ? 'disabled' : ''} ${p.sub ? 'page-check-sub' : ''}`}>
                          <input type="checkbox" disabled={blocked} checked={!!form[p.key] && !blocked} onChange={e => setF({ [p.key]: e.target.checked })} />
                          <Icon name={p.icon} size={15} /><span>{p.label}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>
            </>
          )}

          <div style={{ display: 'flex', gap: 10, marginTop: 20 }}>
            <button className="btn btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : (form.id ? 'Save changes' : 'Create user')}</button>
            <button className="btn btn-secondary" onClick={guard.requestClose}>Cancel</button>
          </div>
        </div>
      )}

      <div className="glass-card">
        <h3 style={{ marginBottom: 16 }}>Users</h3>
        {loading ? <div className="loader"><div className="spinner" /></div> : (
          <div className="user-list">
            {users.map(u => (
              <div key={u.id} className="user-card">
                <div className="user-card-info">
                  <div className="user-card-avatar">{u.username.charAt(0).toUpperCase()}</div>
                  <div className="user-card-details">
                    <h4>{u.username}</h4>
                    <div className="user-badges">
                      <span className="role-badge">{u.role}</span>
                      {(u.role === 'owner' || u.role === 'admin' || u.can_access_normless) && <span className="brand-badge nb">Normless</span>}
                      {(u.role === 'owner' || u.role === 'admin' || u.can_access_crewfit) && <span className="brand-badge cb">Crewfit</span>}
                    </div>
                  </div>
                </div>
                <div className="user-card-actions">
                  <button className="btn-icon" onClick={() => setForm(fromUser(u))} title="Edit access"><Icon name="edit" size={15} /></button>
                  {/* An owner may remove another owner — the server still refuses to delete the
                      last one. Admins can't touch an owner at all. */}
                  {u.id !== user.id && (u.role !== 'owner' || isOwner) && <button className="btn-icon" onClick={() => del(u.id)} title="Delete" style={{ color: 'var(--danger)' }}><Icon name="trash" size={15} /></button>}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
