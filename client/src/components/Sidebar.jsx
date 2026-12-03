import { useState, useEffect } from 'react'
import { NavLink, useNavigate } from 'react-router-dom'
import { useAuth, useApi } from '../App'
import { useTheme } from './ThemeProvider'
import Icon from './Icon'
import NotificationsBell from './NotificationsBell'

const BRANDS = {
  normless: { name: 'Normless', tag: 'Retail CRM', glyph: 'activity' },
  crewfit: { name: 'Crewfit', tag: 'Bulk Orders', glyph: 'shirt' },
}

const NAV = {
  normless: [
    { to: '/', end: true, icon: 'dashboard', label: 'Dashboard', perm: 'can_view_dashboard' },
    { to: '/customers', icon: 'users', label: 'Customers', perm: 'can_view_customers' },
    { to: '/orders', icon: 'box', label: 'Orders', perm: 'can_view_orders' },
    { to: '/scan', icon: 'scan', label: 'Scan Order', perm: 'can_scan_orders' },
    { to: '/shipping', icon: 'truck', label: 'Shipping', perm: 'can_view_shipping', badge: 'shipping' },
    { to: '/marketing', icon: 'spark', label: 'Marketing', perm: 'can_view_marketing', badge: 'marketing' },
    { to: '/whatsapp', icon: 'whatsapp', label: 'WhatsApp', perm: 'can_view_wa_normless', badge: 'whatsapp' },
    { to: '/support', icon: 'bell', label: 'Support', perm: 'can_view_support', badge: 'support' },
    { to: '/invoices', icon: 'invoice', label: 'Invoices', perm: 'can_view_invoices' },
    { to: '/inventory', icon: 'box', label: 'Inventory', perm: 'can_view_inventory', badge: 'rto' },
    { to: '/offline-sales', icon: 'card', label: 'Offline Sales', perm: 'can_view_offline_sales' },
    { to: '/bank', icon: 'card', label: 'Bank', perm: 'can_view_banking' },
    // One database holds both brands, so Backup is listed under either — it is the same page and
    // the same archives whichever side you are looking at.
    { to: '/jobs', icon: 'activity', label: 'Jobs', perm: 'can_view_jobs', badge: 'jobs', section: 'System' },
    { to: '/backup', icon: 'cloud', label: 'Backup', perm: 'can_view_backups', section: 'System' },
  ],
  crewfit: [
    { to: '/crewfit/dashboard', icon: 'dashboard', label: 'Dashboard', perm: 'can_view_crewfit_analytics' },
    { to: '/crewfit', end: true, icon: 'bell', label: 'Follow-ups', perm: 'can_view_crewfit_followups' },
    { to: '/crewfit/whatsapp', icon: 'whatsapp', label: 'WhatsApp', perm: 'can_view_whatsapp', badge: 'whatsapp' },
    { to: '/crewfit/orders', icon: 'box', label: 'Bulk Orders', perm: 'can_view_crewfit_orders' },
    { to: '/crewfit/customers', icon: 'users', label: 'Customers', perm: 'can_view_crewfit_customers' },
    { to: '/crewfit/catalog', icon: 'shirt', label: 'Catalog', perm: 'can_view_crewfit_catalog' },
    { to: '/crewfit/design-studio', icon: 'spark', label: 'Design Studio', perm: 'can_use_design_studio' },
    { to: '/crewfit/quotes', icon: 'spark', label: 'Quotes', perm: 'can_view_crewfit_calculator' },
    { to: '/crewfit/payments', icon: 'card', label: 'Payments', perm: 'can_view_crewfit_payments' },
    { to: '/crewfit/invoices', icon: 'invoice', label: 'Invoices', perm: 'can_view_crewfit_invoices' },
    { to: '/crewfit/activity', icon: 'bell', label: 'Activity', adminOnly: true },
    { to: '/jobs', icon: 'activity', label: 'Jobs', perm: 'can_view_jobs', badge: 'jobs', section: 'System' },
    { to: '/backup', icon: 'cloud', label: 'Backup', perm: 'can_view_backups', section: 'System' },
  ],
}

// Purchasing is shared too: one vendor list, whichever brand the stock is for.
const PURCHASING_NAV = [
  { to: '/vendors', icon: 'truck', label: 'Vendors', perm: 'can_view_vendors' },
  { to: '/vendor-quotations', icon: 'invoice', label: 'Quotations', perm: 'can_view_vendors' },
  { to: '/vendor-orders', icon: 'box', label: 'Vendor Orders', perm: 'can_view_vendors' },
  { to: '/vendor-payments', icon: 'wallet', label: 'Vendor Payments', perm: 'can_view_vendors', badge: 'vendor_due' },
]

// The Team section is the same in both menus: one list of people, one payroll and one set of
// boards serve Normless and Crewfit alike.
const TEAM_NAV = [
  { to: '/team/tasks', icon: 'check', label: 'Tasks', perm: 'can_view_tasks', badge: 'tasks' },
  { to: '/team/payroll', icon: 'wallet', label: 'Payroll', perm: 'can_view_payroll', badge: 'approvals' },
  // Anyone signed in: their own payslips, leave and claims.
  { to: '/team/me', icon: 'calendar', label: 'My pay & leave' },
]

export default function Sidebar({ collapsed = false, onToggleCollapse, open: openProp, onOpenChange }) {
  const { user, logout, brand, setBrand } = useAuth()
  const { isDark, toggleTheme } = useTheme()
  const apiFetch = useApi()
  const navigate = useNavigate()
  // Open on a phone, or on a full-screen page that opens it from its own button (then the layout
  // holds the state and passes it in).
  const [ownOpen, setOwnOpen] = useState(false)
  const open = openProp ?? ownOpen
  const setOpen = onOpenChange ?? setOwnOpen
  // Orders that could be served from the RTO shelf. It lives here rather than on the Inventory
  // page because the whole value is being told before you open the page — the alternative is
  // printing a second garment for something already sitting in the building.
  const [rtoAlerts, setRtoAlerts] = useState(0)
  // Influencer seeding orders that haven't gone out. On the menu because the people who raise them
  // and the people who dispatch them are different desks — the badge is how one tells the other.
  const [marketingPending, setMarketingPending] = useState(0)
  // Normless-only: Inventory is not a Crewfit menu, so there is nothing to badge over there.
  const canSeeInventory = brand === 'normless'
    && (user?.role === 'owner' || user?.role === 'admin' || !!user?.can_view_inventory)
  useEffect(() => {
    if (!canSeeInventory) return
    let live = true
    const check = async () => {
      const r = await apiFetch('/api/inventory/rto/alerts')
      if (live && r && !r.error) setRtoAlerts(r.orders || 0)
    }
    check()
    // Slow on purpose: returns arrive at courier pace, not page-refresh pace.
    const t = setInterval(check, 120000)
    return () => { live = false; clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSeeInventory])

  const canSeeMarketing = brand === 'normless'
    && (user?.role === 'owner' || user?.role === 'admin' || !!user?.can_view_marketing)
  useEffect(() => {
    if (!canSeeMarketing) return
    let live = true
    const check = async () => {
      const r = await apiFetch('/api/marketing/pending-count')
      // Both halves of the menu: seeding orders waiting to go out, and sample requests waiting to
      // reach the marketing team. The badge stands for everything behind the word "Marketing".
      if (live && r && !r.error) setMarketingPending(r.total || 0)
    }
    check()
    const t = setInterval(check, 120000)
    return () => { live = false; clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSeeMarketing])

  // Vendor instalments overdue or due today, on either brand's menu: whoever pays vendors is told
  // before the vendor has to ask.
  const canSeeVendors = user?.role === 'owner' || user?.role === 'admin' || !!user?.can_view_vendors
  const [vendorDue, setVendorDue] = useState(0)
  useEffect(() => {
    if (!canSeeVendors) return
    let live = true
    const check = async () => {
      const r = await apiFetch('/api/vendor-payments/due-count')
      if (live && r && !r.error) setVendorDue(r.due || 0)
    }
    check()
    const t = setInterval(check, 300000)
    return () => { live = false; clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSeeVendors])

  // Customer requests nobody has closed. On the menu for the same reason as the others: the desk
  // that answers the customer is not the desk that packs the replacement.
  const canSeeSupport = brand === 'normless'
    && (user?.role === 'owner' || user?.role === 'admin' || !!user?.can_view_support)
  const [supportOpen, setSupportOpen] = useState(0)
  useEffect(() => {
    if (!canSeeSupport) return
    let live = true
    const check = async () => {
      const r = await apiFetch('/api/support/open-count')
      if (live && r && !r.error) setSupportOpen(r.open || 0)
    }
    check()
    const t = setInterval(check, 120000)
    return () => { live = false; clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSeeSupport])

  // Background jobs running right now (AI ticket review, shipping runs): a live count on Jobs.
  const canSeeJobs = user?.role === 'owner' || user?.role === 'admin' || !!user?.can_view_jobs
  const [jobsRunning, setJobsRunning] = useState(0)
  useEffect(() => {
    if (!canSeeJobs) return
    let live = true
    const check = async () => {
      const r = await apiFetch('/api/jobs/count')
      if (live && r && !r.error) setJobsRunning(r.running || 0)
    }
    check()
    const t = setInterval(check, 20000)
    return () => { live = false; clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSeeJobs])

  // Shipments Delhivery auto-cancelled that nobody has re-created yet. On the menu because a
  // cancelled shipment is a parcel that will sit on the shelf until someone notices.
  const canSeeShipping = brand === 'normless'
    && (user?.role === 'owner' || user?.role === 'admin' || !!user?.can_view_shipping)
  const [shippingAlerts, setShippingAlerts] = useState(0)
  useEffect(() => {
    if (!canSeeShipping) return
    let live = true
    const check = async () => {
      const r = await apiFetch('/api/shipping/alert-count')
      if (live && r && !r.error) setShippingAlerts(r.count || 0)
    }
    check()
    const t = setInterval(check, 120000)
    return () => { live = false; clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSeeShipping])

  // WhatsApp: on Normless the chats waiting for a person (the bot answers the rest), on Crewfit
  // every unread message. Polled often — a customer waiting is the most time-sensitive thing here.
  const waPerm = brand === 'crewfit' ? 'can_view_whatsapp' : 'can_view_wa_normless'
  const canSeeWa = user?.role === 'owner' || user?.role === 'admin' || !!user?.[waPerm]
  const [waCount, setWaCount] = useState(0)
  useEffect(() => {
    setWaCount(0)
    if (!canSeeWa) return
    let live = true
    const check = async () => {
      const r = await apiFetch(brand === 'crewfit' ? '/api/whatsapp/badge' : '/api/nl-whatsapp/badge')
      if (live && r && !r.error) setWaCount(r.count || 0)
    }
    check()
    const t = setInterval(check, 30000)
    return () => { live = false; clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canSeeWa, brand])

  // Team: tasks of mine due today or late, and leave or claims waiting for this person to approve.
  const [teamCounts, setTeamCounts] = useState({ tasks: 0, approvals: 0 })
  useEffect(() => {
    let live = true
    const check = async () => {
      const r = await apiFetch('/api/team/badges')
      if (live && r && !r.error) setTeamCounts({ tasks: r.tasks || 0, approvals: r.approvals || 0 })
    }
    check()
    const t = setInterval(check, 120000)
    return () => { live = false; clearInterval(t) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const b = BRANDS[brand] || BRANDS.normless
  const isAdminRole = user?.role === 'owner' || user?.role === 'admin'
  // adminOnly wins over perm: a page that names who did what is not team-wide, and no permission
  // column should be able to open it.
  const canSee = (item) => (item.adminOnly ? isAdminRole : (!item.perm || isAdminRole || user?.[item.perm]))
  const items = (NAV[brand] || NAV.normless).filter(canSee)
  const close = () => setOpen(false)
  const switchBrand = (key) => { setBrand(key); navigate(key === 'crewfit' ? '/crewfit' : '/'); close() }
  const handleLogout = () => { logout(); navigate('/login') }

  const mainItems = items.filter(i => !i.section)
  const systemItems = items.filter(i => i.section === 'System')
  const teamItems = TEAM_NAV.filter(canSee)
  const purchasingItems = PURCHASING_NAV.filter(canSee)
  const isAdmin = user?.role === 'owner' || user?.role === 'admin'

  return (
    <>
      <aside className={`sidebar brand-${brand} ${open ? 'mobile-menu-open' : ''}`}>
        <div className="sidebar-brand">
          {/* Both brands ship a real mark now, so the gradient chip + glyph is retired here. */}
          <div className={`brand-mark brand-mark-${brand} ${brand === 'crewfit' ? 'cf-logo' : 'n-logo'}`} role="img" aria-label={b.name} />
          <div className="brand-text"><h2>{b.name}</h2><span>{b.tag}</span></div>
          {onToggleCollapse && (
            <button type="button" className="sidebar-collapse-btn" onClick={onToggleCollapse}
              title={collapsed ? 'Expand menu' : 'Collapse menu'}
              aria-label={collapsed ? 'Expand menu' : 'Collapse menu'} aria-expanded={!collapsed}>
              <Icon name={collapsed ? 'chevronRight' : 'chevronLeft'} size={16} />
            </button>
          )}
        </div>

        {(() => {
          const brands = Object.entries(BRANDS).filter(([key]) => isAdmin || user?.[`can_access_${key}`])
          return brands.length > 1 ? (
            <div className="brand-switch">
              {brands.map(([key, val]) => (
                <button key={key} className={brand === key ? 'active' : ''} onClick={() => switchBrand(key)} title={val.name}>
                  {/* Wrapped so the collapsed rail can hide the label and keep the glyph. */}
                  <Icon name={val.glyph} size={15} strokeWidth={2.2} /><span>{val.name}</span>
                </button>
              ))}
            </div>
          ) : null
        })()}

        <nav className="sidebar-nav">
          <div className="sidebar-section">
            <div className="sidebar-section-label">Main</div>
            {mainItems.map(item => {
              const count = item.badge === 'rto' ? rtoAlerts
                : item.badge === 'marketing' ? marketingPending
                  : item.badge === 'support' ? supportOpen
                  : item.badge === 'shipping' ? shippingAlerts
                    : item.badge === 'whatsapp' ? waCount
                      : item.badge === 'jobs' ? jobsRunning : 0
              return (
                <NavLink key={item.to} to={item.to} end={item.end} onClick={close}
                  title={!count ? item.label : item.badge === 'rto'
                    ? `${item.label} — ${count} order${count > 1 ? 's' : ''} can be served from the RTO shelf`
                    : item.badge === 'support'
                      ? `${item.label} — ${count} ticket${count > 1 ? 's' : ''} still open`
                    : item.badge === 'shipping'
                      ? `${item.label} — ${count} shipment${count > 1 ? 's' : ''} auto-cancelled by Delhivery`
                      : item.badge === 'whatsapp'
                        ? (brand === 'crewfit' ? `${item.label} — ${count} unread message${count > 1 ? 's' : ''}` : `${item.label} — ${count} chat${count > 1 ? 's' : ''} waiting for a person`)
                      : item.badge === 'jobs' ? `${item.label} — ${count} running now`
                      : `${item.label} — ${count} thing${count > 1 ? 's' : ''} still waiting`}
                  className={({ isActive }) => `sidebar-link ${isActive ? 'active' : ''}`}>
                  <span className="link-icon">
                    <Icon name={item.icon} size={19} />
                    {/* Shown on the icon too, so the collapsed rail still carries the alert. */}
                    {count > 0 && <span className="link-dot" />}
                  </span>
                  <span>{item.label}</span>
                  {count > 0 && <span className="nav-badge">{count}</span>}
                </NavLink>
              )
            })}
          </div>

          {purchasingItems.length > 0 && (
            <div className="sidebar-section">
              <div className="sidebar-section-label">Purchasing</div>
              {purchasingItems.map(item => {
                const count = item.badge === 'vendor_due' ? vendorDue : 0
                return (
                  <NavLink key={item.to} to={item.to} onClick={close}
                    title={count ? `${item.label} — ${count} instalment${count > 1 ? 's' : ''} overdue or due today` : item.label}
                    className={({ isActive }) => `sidebar-link ${isActive ? 'active' : ''}`}>
                    <span className="link-icon"><Icon name={item.icon} size={19} />{count > 0 && <span className="link-dot" />}</span>
                    <span>{item.label}</span>
                    {count > 0 && <span className="nav-badge">{count}</span>}
                  </NavLink>
                )
              })}
            </div>
          )}

          <div className="sidebar-section">
            <div className="sidebar-section-label">Team</div>
            {teamItems.map(item => {
              const count = teamCounts[item.badge] || 0
              return (
                <NavLink key={item.to} to={item.to} onClick={close}
                  title={!count ? item.label : item.badge === 'tasks'
                    ? `${item.label} — ${count} of yours due today or late`
                    : `${item.label} — ${count} leave or claim request${count > 1 ? 's' : ''} to approve`}
                  className={({ isActive }) => `sidebar-link ${isActive ? 'active' : ''}`}>
                  <span className="link-icon"><Icon name={item.icon} size={19} />{count > 0 && <span className="link-dot" />}</span>
                  <span>{item.label}</span>
                  {count > 0 && <span className="nav-badge">{count}</span>}
                </NavLink>
              )
            })}
          </div>

          {(systemItems.length > 0 || isAdmin) && (
            <div className="sidebar-section">
              <div className="sidebar-section-label">System</div>
              {systemItems.map(item => {
                const count = item.badge === 'jobs' ? jobsRunning : 0
                return (
                  <NavLink key={item.to} to={item.to} end={item.end} onClick={close} title={count ? `${item.label} — ${count} running now` : item.label} className={({ isActive }) => `sidebar-link ${isActive ? 'active' : ''}`}>
                    <span className="link-icon"><Icon name={item.icon} size={19} />{count > 0 && <span className="link-dot" />}</span><span>{item.label}</span>
                    {count > 0 && <span className="nav-badge nav-badge-live">{count}</span>}
                  </NavLink>
                )
              })}
              {isAdmin && (
                <NavLink to="/admin" onClick={close} title="Admin" className={({ isActive }) => `sidebar-link ${isActive ? 'active' : ''}`}>
                  <span className="link-icon"><Icon name="shield" size={19} /></span><span>Admin</span>
                </NavLink>
              )}
            </div>
          )}
        </nav>

        <div className="sidebar-bottom">
          {/* Above the theme toggle: it is the one thing down here someone actually waits for. */}
          <NotificationsBell collapsed={collapsed} />
          <button className="theme-toggle-row" onClick={toggleTheme} title={`Switch to ${isDark ? 'light' : 'dark'} mode`}>
            <Icon name={isDark ? 'moon' : 'sun'} size={16} />
            <span style={{ fontSize: '12px', color: 'var(--text-secondary)', flex: 1, textAlign: 'left' }}>{isDark ? 'Dark' : 'Light'} mode</span>
          </button>

          <div className="sidebar-user-card">
            <div className="sidebar-user-avatar">{user?.username?.charAt(0).toUpperCase() || 'A'}</div>
            <div className="sidebar-user-info">
              <div className="sidebar-user-name" onClick={() => { navigate('/profile'); close() }}>{user?.username || 'Admin'}</div>
              <div className="sidebar-user-role">{user?.role ? user.role.charAt(0).toUpperCase() + user.role.slice(1) : 'Administrator'}</div>
            </div>
            <button className="btn-icon sidebar-logout" onClick={handleLogout} title="Logout"><Icon name="logout" size={16} /></button>
          </div>
        </div>
      </aside>

      <button className="sidebar-menu-toggle" onClick={() => setOpen(!open)} title="Menu"><Icon name={open ? 'close' : 'dashboard'} size={20} /></button>
      <div className={`sidebar-overlay ${open ? 'visible' : ''}`} onClick={close} />
    </>
  )
}
