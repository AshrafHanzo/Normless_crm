import { useState, useEffect, createContext, useContext } from 'react'
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import './index.css'

import { ThemeProvider } from './components/ThemeProvider'
import ToastProvider from './components/Toast'
import Sidebar from './components/Sidebar'
import ErrorBoundary from './components/ErrorBoundary'
import Login from './pages/Login'
import Dashboard from './pages/Dashboard'
import Customers from './pages/Customers'
import Orders from './pages/Orders'
import ScanHub from './pages/ScanHub'
import Invoices from './pages/Invoices'
import Marketing from './pages/Marketing'
import Support from './pages/Support'
import SupportEmail from './pages/SupportEmail'
import SupportAgent from './pages/SupportAgent'
import Shipping from './pages/Shipping'
import Banking from './pages/Banking'
import Settings from './pages/Settings'
import Admin from './pages/Admin'
import Profile from './pages/Profile'
import ForgotPassword from './pages/ForgotPassword'
import ResetPassword from './pages/ResetPassword'
import CrewfitDashboard from './pages/crewfit/CrewfitDashboard'
import CrewfitAnalytics from './pages/crewfit/CrewfitAnalytics'
import CrewfitOrders from './pages/crewfit/CrewfitOrders'
import CrewfitCatalog from './pages/crewfit/CrewfitCatalog'
import CrewfitQuotes from './pages/crewfit/CrewfitQuotes'
import CrewfitPayments from './pages/crewfit/CrewfitPayments'
import CrewfitCustomers from './pages/crewfit/CrewfitCustomers'
import CrewfitInvoices from './pages/crewfit/CrewfitInvoices'
import CrewfitActivity from './pages/crewfit/CrewfitActivity'
import Inventory from './pages/Inventory'
import OfflineSales from './pages/OfflineSales'
import Backup from './pages/Backup'
import Jobs from './pages/Jobs'
import DesignStudio from './pages/crewfit/DesignStudio'
import WhatsAppInbox from './pages/crewfit/WhatsAppInbox'
import Tasks from './pages/team/Tasks'
import Payroll from './pages/team/Payroll'
import Vendors from './pages/purchasing/Vendors'
import VendorProfile from './pages/purchasing/VendorProfile'
import VendorOrders from './pages/purchasing/VendorOrders'
import VendorPayments from './pages/purchasing/VendorPayments'
import VendorQuotations from './pages/purchasing/VendorQuotations'
import VendorPortal from './pages/purchasing/VendorPortal'
import TeamMe from './pages/team/Me'
import WhatsAppSettings from './pages/crewfit/WhatsAppSettings'
import NlAiAgent from './pages/crewfit/NlAiAgent'
import WhatsAppDashboard, { WhatsAppMyPerformance } from './pages/crewfit/WhatsAppDashboard'

// API base. In dev, VITE_API_URL (from .env.development.local) points at the
// production backend + Postgres so previews use the real database.
const API_URL = import.meta.env.DEV
  ? (import.meta.env.VITE_API_URL || 'http://localhost:5000')
  : (import.meta.env.VITE_API_URL || '')

const AuthContext = createContext(null)
export function useAuth() { return useContext(AuthContext) }

export function useApi() {
  const { token } = useAuth()
  const apiFetch = async (endpoint, options = {}) => {
    // FormData sets its own multipart Content-Type (with boundary) — never override it.
    const isFormData = options.body instanceof FormData
    const res = await fetch(`${API_URL}${endpoint}`, {
      ...options,
      headers: { ...(isFormData ? {} : { 'Content-Type': 'application/json' }), 'Authorization': `Bearer ${token}`, ...options.headers },
    })
    if (res.status === 401) { localStorage.removeItem('crm_token'); window.location.reload(); return null }
    const ct = res.headers.get('content-type')
    if (options.responseType === 'blob') {
      if (!res.ok) {
        if (ct && ct.includes('application/json')) { const data = await res.json(); return { error: data.error || 'Request failed', status: res.status } }
        return { error: `Server Error (${res.status})`, status: res.status }
      }
      const disposition = res.headers.get('content-disposition') || ''
      const filename = disposition.match(/filename="?([^"]+)"?/)?.[1]
      return { blob: await res.blob(), filename }
    }
    if (ct && ct.includes('application/json')) {
      const data = await res.json()
      if (!res.ok) return { error: data.error || 'Request failed', status: res.status }
      return data
    }
    // 413 comes from nginx, not us, so it's an HTML page rather than JSON — translate it.
    if (res.status === 413) return { error: 'Upload is too large for the server to accept', status: 413 }
    if (!res.ok) return { error: `Server Error (${res.status})`, status: res.status }
    return null
  }
  return apiFetch
}

function ProtectedRoute({ children, permission }) {
  const { token, user } = useAuth()
  if (!token) return <Navigate to="/login" replace />
  if (permission && user) {
    const isOwnerOrAdmin = user.role === 'owner' || user.role === 'admin'
    if (!isOwnerOrAdmin && !user[permission]) return <Navigate to="/scan" replace />
  }
  return children
}

/**
 * A page only owners and admins may open.
 *
 * The role check has to wait for the user to load: on a direct page load `user` is null until
 * /verify comes back, and deciding then would bounce an admin off their own page before the
 * answer arrived.
 */
function AdminRoute({ children }) {
  const { token, user } = useAuth()
  if (!token) return <Navigate to="/login" replace />
  if (!user) return <div className="loader"><div className="spinner" /></div>
  if (user.role !== 'owner' && user.role !== 'admin') return <Navigate to="/" replace />
  return children
}

// Pages that want the whole screen — the WhatsApp inbox — hide the main menu and open it from a
// button of their own. This is how they reach it.
const MainMenuContext = createContext({ openMenu: () => {}, immersive: false })
export function useMainMenu() { return useContext(MainMenuContext) }
const IMMERSIVE = ['/crewfit/whatsapp', '/whatsapp']

/**
 * "Still working": once a minute, while the CRM is in front of a WhatsApp user and they've clicked
 * or typed in the last three minutes, the server notes the minute. The dashboard adds them up as
 * the time each person worked. A tab left open in the background counts for nothing.
 */
function usePresence(user) {
  const apiFetch = useApi()
  useEffect(() => {
    if (!user?.can_view_whatsapp && !['owner', 'admin'].includes(user?.role)) return
    let lastInput = Date.now()
    const touched = () => { lastInput = Date.now() }
    const events = ['mousedown', 'keydown', 'touchstart', 'wheel']
    events.forEach(e => window.addEventListener(e, touched, { passive: true }))
    const tick = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastInput < 3 * 60 * 1000) {
        apiFetch('/api/whatsapp/presence', { method: 'POST' }).catch(() => {})
      }
    }
    tick()
    const t = setInterval(tick, 60 * 1000)
    return () => { clearInterval(t); events.forEach(e => window.removeEventListener(e, touched)) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.username])
}

function AppLayout({ children }) {
  const { brand, user } = useAuth()
  usePresence(user)
  const location = useLocation()
  const immersive = IMMERSIVE.some(p => location.pathname === p || location.pathname.startsWith(`${p}/`))
  // Open for the page it was opened on: a link followed from the menu lands on another page, and
  // the menu should not still be covering it there.
  const [menuPath, setMenuPath] = useState(null)
  const menuOpen = menuPath === location.pathname
  const setMenuOpen = (open) => setMenuPath(open ? location.pathname : null)
  // Open unless the user has said otherwise, and remembered across visits — a menu that reopens
  // itself every navigation is worse than one that never collapsed.
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('crm_sidebar') === 'collapsed')
  const toggleSidebar = () => setCollapsed(c => {
    const next = !c
    localStorage.setItem('crm_sidebar', next ? 'collapsed' : 'open')
    return next
  })
  return (
    <MainMenuContext.Provider value={{ openMenu: () => setMenuOpen(true), immersive }}>
      <div className={`app-layout brand-${brand} ${collapsed && !immersive ? 'sidebar-collapsed' : ''} ${immersive ? 'app-immersive' : ''}`}>
        <Sidebar collapsed={collapsed && !immersive} onToggleCollapse={toggleSidebar}
          {...(immersive ? { open: menuOpen, onOpenChange: setMenuOpen } : {})} />
        <main className="main-content">
          <ErrorBoundary key={location.pathname}>{children}</ErrorBoundary>
        </main>
      </div>
    </MainMenuContext.Provider>
  )
}

function App() {
  const [token, setToken] = useState(localStorage.getItem('crm_token'))
  const [user, setUser] = useState(null)
  const [brand, setBrandState] = useState(localStorage.getItem('crm_brand') || 'normless')

  const setBrand = (b) => { localStorage.setItem('crm_brand', b); setBrandState(b) }

  /**
   * Who the stored token belongs to.
   *
   * Only the server saying the token is no good (401) ends the session. Anything else — the
   * connection dropping, a phone waking up, the backend restarting mid-deploy — is not evidence
   * about the token, so the session is kept and the check retried with a widening gap. It used to
   * sign the user out on any failure at all, which is why a blink of the network meant logging
   * back in.
   */
  useEffect(() => {
    if (!token) return
    let cancelled = false
    let timer
    const attempt = async (wait = 2000) => {
      try {
        const res = await fetch(`${API_URL}/api/auth/verify`, { headers: { Authorization: `Bearer ${token}` } })
        if (cancelled) return
        if (res.status === 401) { logout(); return }
        if (!res.ok) throw new Error(`verify failed (${res.status})`)
        const data = await res.json()
        if (cancelled) return
        if (!data.valid) { logout(); return }
        setUser(data.user)
        // Past halfway through its life, the server hands back a fresh one — so a session that
        // keeps being used never reaches its expiry.
        if (data.token && data.token !== token) { localStorage.setItem('crm_token', data.token); setToken(data.token) }
      } catch {
        if (cancelled) return
        timer = setTimeout(() => attempt(Math.min(wait * 2, 30000)), wait)
      }
    }
    attempt()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [token])

  // When the user loads, make sure the active brand is one they can access.
  useEffect(() => {
    if (!user) return
    const isAdmin = user.role === 'owner' || user.role === 'admin'
    const allowed = isAdmin ? ['normless', 'crewfit']
      : [user.can_access_normless && 'normless', user.can_access_crewfit && 'crewfit'].filter(Boolean)
    const list = allowed.length ? allowed : ['normless']
    if (!list.includes(brand)) setBrand(list[0])
  }, [user])

  const login = (newToken, userData) => { localStorage.setItem('crm_token', newToken); setToken(newToken); setUser(userData) }
  const logout = () => { localStorage.removeItem('crm_token'); setToken(null); setUser(null) }

  const homeFor = (b) => (b === 'crewfit' ? '/crewfit' : '/')

  return (
    <ThemeProvider>
      <ToastProvider>
        <AuthContext.Provider value={{ token, user, login, logout, API_URL, brand, setBrand }}>
        <BrowserRouter>
          <Routes>
            <Route path="/login" element={token ? <Navigate to={homeFor(brand)} replace /> : <Login />} />
            <Route path="/forgot-password" element={token ? <Navigate to={homeFor(brand)} replace /> : <ForgotPassword />} />
            <Route path="/reset-password" element={token ? <Navigate to={homeFor(brand)} replace /> : <ResetPassword />} />
            {/* A vendor's own page: public, no login — the link we send them is the key. */}
            <Route path="/v/:token" element={<VendorPortal />} />

            {/* Normless CRM */}
            <Route path="/" element={<ProtectedRoute permission="can_view_dashboard"><AppLayout><Dashboard /></AppLayout></ProtectedRoute>} />
            <Route path="/customers" element={<ProtectedRoute permission="can_view_customers"><AppLayout><Customers /></AppLayout></ProtectedRoute>} />
            <Route path="/orders" element={<ProtectedRoute permission="can_view_orders"><AppLayout><Orders /></AppLayout></ProtectedRoute>} />
            <Route path="/scan" element={<ProtectedRoute permission="can_scan_orders"><AppLayout><ScanHub /></AppLayout></ProtectedRoute>} />
            <Route path="/marketing" element={<ProtectedRoute permission="can_view_marketing"><AppLayout><Marketing /></AppLayout></ProtectedRoute>} />
            <Route path="/support" element={<ProtectedRoute permission="can_view_support"><AppLayout><Support /></AppLayout></ProtectedRoute>} />
            <Route path="/support/ai" element={<ProtectedRoute permission="can_view_support"><AppLayout><SupportAgent /></AppLayout></ProtectedRoute>} />
            <Route path="/support/email" element={<ProtectedRoute permission="can_view_support"><AppLayout><SupportEmail /></AppLayout></ProtectedRoute>} />
            <Route path="/shipping" element={<ProtectedRoute permission="can_view_shipping"><AppLayout><Shipping /></AppLayout></ProtectedRoute>} />
            <Route path="/bank" element={<ProtectedRoute permission="can_view_banking"><AppLayout><Banking /></AppLayout></ProtectedRoute>} />
            <Route path="/invoices" element={<ProtectedRoute permission="can_view_invoices"><AppLayout><Invoices /></AppLayout></ProtectedRoute>} />
            <Route path="/inventory" element={<ProtectedRoute permission="can_view_inventory"><AppLayout><Inventory /></AppLayout></ProtectedRoute>} />
            <Route path="/offline-sales" element={<ProtectedRoute permission="can_view_offline_sales"><AppLayout><OfflineSales /></AppLayout></ProtectedRoute>} />
            <Route path="/settings" element={<ProtectedRoute permission="can_sync_data"><AppLayout><Settings /></AppLayout></ProtectedRoute>} />
            <Route path="/admin" element={<AdminRoute><AppLayout><Admin /></AppLayout></AdminRoute>} />
            {/* Not brand-specific: one database holds both CRMs, so one backup covers both. */}
            <Route path="/backup" element={<ProtectedRoute permission="can_view_backups"><AppLayout><Backup /></AppLayout></ProtectedRoute>} />
            <Route path="/jobs" element={<ProtectedRoute permission="can_view_jobs"><AppLayout><Jobs /></AppLayout></ProtectedRoute>} />
            <Route path="/profile" element={<ProtectedRoute><AppLayout><Profile /></AppLayout></ProtectedRoute>} />

            {/* Crewfit CRM */}
            <Route path="/crewfit" element={<ProtectedRoute permission="can_view_crewfit_followups"><AppLayout><CrewfitDashboard /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/dashboard" element={<ProtectedRoute permission="can_view_crewfit_analytics"><AppLayout><CrewfitAnalytics /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/orders" element={<ProtectedRoute permission="can_view_crewfit_orders"><AppLayout><CrewfitOrders /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/catalog" element={<ProtectedRoute permission="can_view_crewfit_catalog"><AppLayout><CrewfitCatalog /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/design-studio" element={<ProtectedRoute permission="can_use_design_studio"><AppLayout><DesignStudio /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/whatsapp" element={<ProtectedRoute permission="can_view_whatsapp"><AppLayout><WhatsAppInbox /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/whatsapp/dashboard" element={<ProtectedRoute permission="can_view_wa_dashboard"><AppLayout><WhatsAppDashboard /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/whatsapp/me" element={<ProtectedRoute permission="can_view_whatsapp"><AppLayout><WhatsAppMyPerformance /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/whatsapp/settings" element={<ProtectedRoute permission="can_manage_wa_settings"><AppLayout><WhatsAppSettings /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/whatsapp/settings/:tab" element={<ProtectedRoute permission="can_manage_wa_settings"><AppLayout><WhatsAppSettings /></AppLayout></ProtectedRoute>} />
            {/* Normless's own number: the same pages, its own inbox, API and grants. Connecting is
                for admins, which the Connect tab and its API both check. */}
            <Route path="/whatsapp" element={<ProtectedRoute permission="can_view_wa_normless"><AppLayout><WhatsAppInbox brand="normless" /></AppLayout></ProtectedRoute>} />
            <Route path="/whatsapp/dashboard" element={<ProtectedRoute permission="can_view_wa_nl_dashboard"><AppLayout><WhatsAppDashboard brand="normless" /></AppLayout></ProtectedRoute>} />
            <Route path="/whatsapp/settings" element={<ProtectedRoute permission="can_manage_wa_nl_settings"><AppLayout><WhatsAppSettings brand="normless" /></AppLayout></ProtectedRoute>} />
            <Route path="/whatsapp/settings/:tab" element={<ProtectedRoute permission="can_manage_wa_nl_settings"><AppLayout><WhatsAppSettings brand="normless" /></AppLayout></ProtectedRoute>} />
            <Route path="/whatsapp/ai" element={<ProtectedRoute permission="can_manage_nl_ai"><AppLayout><NlAiAgent /></AppLayout></ProtectedRoute>} />
            <Route path="/whatsapp/ai/:tab" element={<ProtectedRoute permission="can_manage_nl_ai"><AppLayout><NlAiAgent /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/quotes" element={<ProtectedRoute permission="can_view_crewfit_calculator"><AppLayout><CrewfitQuotes /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/payments" element={<ProtectedRoute permission="can_view_crewfit_payments"><AppLayout><CrewfitPayments /></AppLayout></ProtectedRoute>} />
            <Route path="/crewfit/customers" element={<ProtectedRoute permission="can_view_crewfit_customers"><AppLayout><CrewfitCustomers /></AppLayout></ProtectedRoute>} />
            {/* Team: shared by both brands. My pay & leave is anyone signed in; their own data only. */}
            <Route path="/team/tasks" element={<ProtectedRoute permission="can_view_tasks"><AppLayout><Tasks /></AppLayout></ProtectedRoute>} />
            <Route path="/team/payroll" element={<ProtectedRoute permission="can_view_payroll"><AppLayout><Payroll /></AppLayout></ProtectedRoute>} />
            {/* Purchasing — shared by both brands. */}
            <Route path="/vendors" element={<ProtectedRoute permission="can_view_vendors"><AppLayout><Vendors /></AppLayout></ProtectedRoute>} />
            <Route path="/vendors/:id" element={<ProtectedRoute permission="can_view_vendors"><AppLayout><VendorProfile /></AppLayout></ProtectedRoute>} />
            <Route path="/vendor-orders" element={<ProtectedRoute permission="can_view_vendors"><AppLayout><VendorOrders /></AppLayout></ProtectedRoute>} />
            <Route path="/vendor-payments" element={<ProtectedRoute permission="can_view_vendors"><AppLayout><VendorPayments /></AppLayout></ProtectedRoute>} />
            <Route path="/vendor-quotations" element={<ProtectedRoute permission="can_view_vendors"><AppLayout><VendorQuotations /></AppLayout></ProtectedRoute>} />
            <Route path="/team/me" element={<ProtectedRoute><AppLayout><TeamMe /></AppLayout></ProtectedRoute>} />
            {/* Vendor orders moved to Purchasing, shared by both brands. */}
            <Route path="/crewfit/vendor-orders" element={<Navigate to="/vendor-orders?brand=crewfit" replace />} />
            <Route path="/crewfit/invoices" element={<ProtectedRoute permission="can_view_crewfit_invoices"><AppLayout><CrewfitInvoices /></AppLayout></ProtectedRoute>} />
            {/* Names who changed what, so it is owner/admin only rather than a team-wide view. */}
            <Route path="/crewfit/activity" element={<AdminRoute><AppLayout><CrewfitActivity /></AppLayout></AdminRoute>} />
          </Routes>
        </BrowserRouter>
        </AuthContext.Provider>
      </ToastProvider>
    </ThemeProvider>
  )
}

export default App
