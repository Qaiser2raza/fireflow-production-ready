import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Staff, Order, OrderStatus, Table, Section, MenuItem, MenuCategory, Notification, OrderItem, OrderType, TableStatus, PaymentBreakdown, Customer, Vendor, Station } from '../shared/types';
import { Layout, Grid, LogOut, Settings, Users, Coffee, Bike, ShoppingBag, CreditCard, Utensils, Shield, RefreshCw, Clock, Bell, Moon, Sun, Boxes, UserCheck, Lock } from 'lucide-react';
import { useIsMobile } from './hooks/useIsMobile';

declare global {
  interface Window {
    electronAPI?: {
      printDeliverySlip: (data: { orderIds: string[]; driverId: string }) => void;
      // Add other electronAPI methods here if needed
    };
  }
}

// --- COMPONENT IMPORTS ---
import { useLocation, useNavigate } from 'react-router-dom';
import { LoginView } from '../auth/views/LoginView';
import { HqLoginView } from '../auth/views/HqLoginView';
import { InviteSetupView } from '../auth/views/InviteSetupView';
import { FastPinSetupModal } from '../auth/components/FastPinSetupModal';
import { StaffPinSwitcherModal } from '../auth/components/StaffPinSwitcherModal';
import { SessionExpiredView } from '../auth/views/SessionExpiredView';
import { POSView } from '../operations/pos/POSView';
import { POSViewMobile } from '../operations/pos/POSViewMobile';
import { calculateBill, getDefaultBillConfig } from '../lib/billEngine';
import { ActivityLog } from '../operations/activity/ActivityLog';
import { FloorManagementView as OrderCommandHub } from '../operations/dashboard/FloorManagementView';
import { KDSView } from '../operations/kds/KDSView';
import { LogisticsHub } from '../operations/logistics/LogisticsHub';
import { SuperAdminView } from '../features/saas-hq/SuperAdminView';
import { FirstLoginWizard } from '../features/onboarding/FirstLoginWizard';
import { RestaurantLanding } from '../features/onboarding/RestaurantLanding';
import { SetupTokenDisplay } from '../features/onboarding/SetupTokenDisplay';
import { CustomersView } from '../operations/customers/CustomersView';
import { MenuView } from '../operations/menu/MenuView';
import { DashboardView } from '../operations/dashboard/DashboardView';
import { TransactionsView } from '../operations/transactions/TransactionsView';
import { InventoryListView } from './operations/inventory/InventoryListView';
import { StockReceivingView } from './operations/inventory/StockReceivingView';
import { StockCountListView } from './operations/inventory/StockCountListView';
import { StockCountDetailView } from './operations/inventory/StockCountDetailView';
import { StaffView } from '../features/settings/StaffView';
import { ShiftDashboard } from '../features/settings/ShiftDashboard';
import { SettingsView } from '../features/settings/SettingsView';
import { BillingView } from '../features/restaurant/BillingView';
import FinancialCommandCenter from '../operations/finance/FinancialCommandCenter';
import { RoleContextBar } from './components/RoleContextBar';
import { CommandPalette } from './components/CommandPalette';
import { ThemeProvider, useTheme } from './contexts/ThemeContext';
import { PreferencesProvider } from './contexts/PreferencesContext';
import { RestaurantProvider, useRestaurant } from './RestaurantContext';

// Services
import { tableService } from '../shared/lib/tableService';
import { socketIO } from '../shared/lib/socketClient';
import { fetchWithAuth } from '../shared/lib/authInterceptor';
import {
  getValidAccessToken,
  hasValidAccessToken,
  markSessionTerminated,
  refreshOwnerSession,
  storeAccessToken,
} from '../shared/lib/ownerSession';

import {
  clearTerminalTrustState,
  isTerminalTrusted,
  setTerminalTrustState,
  syncTerminalTrust,
  TERMINAL_TRUST_CHANGED_EVENT,
} from '../shared/lib/deviceFingerprint';
import {
  cacheSet,
  cacheGet,
  queueMutation
} from '../lib/offlineCache';
import {
  startOfflineSyncLoop,
  isFlushActive,
  retryAndFlush,
  getMutationStats
} from '../lib/offlineSyncEngine';
// --- 1. CONTEXT DEFINITION ---
import { AppContext, useAppContext } from './contexts/AppContext';
import { CashSessionModal } from '../operations/pos/components/CashSessionModal';
import { QRApprovalQueue } from '../operations/pos/components/QRApprovalQueue';
import { SubscriptionGuard } from '../auth/guards/SubscriptionGuard';
export { useAppContext };

// --- 2. PROVIDER (The Logic Layer) ---
export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentUser, setCurrentUser] = useState<Staff | null>(null);
  // Task 03f: true until the silent session bootstrap settles, so the app shows
  // a neutral loading screen instead of flashing the login form on a reload.
  const [sessionBootstrapping, setSessionBootstrapping] = useState(true);
  const [setupRequired, setSetupRequired] = useState<{ pinChangeRequired: boolean; onboardingStatus: string } | null>(null);
  const [onboardingState, setOnboardingState] = useState<{ restaurantId: string; setupToken: string; temporaryPin: string; restaurantName: string } | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [optimisticItemStatus, setOptimisticItemStatus] = useState<Record<string, string>>({});
  const [tables, setTables] = useState<Table[]>([]);
  const [sections, setSections] = useState<Section[]>([]);
  const [menuItems, setMenuItems] = useState<MenuItem[]>([]);
  const [menuCategories, setMenuCategories] = useState<MenuCategory[]>([]);
  const [servers, setServers] = useState<Staff[]>([]);
  const [transactions, setTransactions] = useState<any[]>([]);
  const [expenses, setExpenses] = useState<any[]>([]);
  const [reservations, setReservations] = useState<any[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [drivers, setDrivers] = useState<Staff[]>([]);

  const [stations, setStations] = useState<Station[]>([]);
  const [operationsConfig, setOperationsConfig] = useState<any>(
    (() => { try { return JSON.parse(localStorage.getItem('fireflow_ops_cfg') || '{}'); } catch { return {}; } })()
  );
  const [activeSession, setActiveSessionState] = useState<any | null>(null);

  // Sync session to localStorage for fetchWithAuth headers
  const setActiveSession = (session: any) => {
    setActiveSessionState(session);
    if (session?.id) {
      localStorage.setItem('x-session-id', session.id);
    } else {
      localStorage.removeItem('x-session-id');
    }
  };



  const [activeView, setActiveView] = useState('SUPER_ADMIN');
  const [orderToEdit, setOrderToEdit] = useState<Order | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [isRestaurantLoading, setIsRestaurantLoading] = useState(true);
  const [connectionStatus, setConnectionStatus] = useState<'connected' | 'disconnected'>('connected');
  const [lastSyncAt, setLastSyncAt] = useState<Date>(new Date());
  const [notifications, setNotifications] = useState<Notification[]>([]);

  // Offline POS queue state
  const [offlineQueueStats, setOfflineQueueStats] = useState<{ pending: number; syncing: number; failed: number; total: number }>({ pending: 0, syncing: 0, failed: 0, total: 0 });
  const flushCleanupRef = useRef<(() => void) | null>(null);

  // Debounce timer for fetchInitialData to prevent duplicate concurrent requests
  const fetchDebounceTimerRef = useRef<NodeJS.Timeout | null>(null);

  // F-V15: the React context — not localStorage — is render-time truth for
  // tenant identity. Login overwrites it from the server response payload;
  // storage stays a boot-time cache + device binding only.
  const { setCurrentRestaurant: setContextRestaurant } = useRestaurant();

  const API_URL = '/api';



  const fetchInitialData = useCallback(async (userOverride?: any) => {
    const user = userOverride || currentUser;
    if (!user) return;
    
    setLoading(true);
    try {
      // Get restaurant_id from multiple sources for redundancy
      const restaurantId = user.restaurant_id || 
                          currentUser?.restaurant_id ||
                          localStorage.getItem('restaurant_id');
      
      if (!restaurantId) {
        throw new Error('No restaurant ID available');
      }
      
      const fetches = [
        fetchWithAuth(`${API_URL}/orders?restaurant_id=${restaurantId}`),
        fetchWithAuth(`${API_URL}/tables?restaurant_id=${restaurantId}`),
        fetchWithAuth(`${API_URL}/sections?restaurant_id=${restaurantId}`),
        fetchWithAuth(`${API_URL}/menu_items?restaurant_id=${restaurantId}`),
        fetchWithAuth(`${API_URL}/menu_categories?restaurant_id=${restaurantId}`),
        fetchWithAuth(`${API_URL}/staff?restaurant_id=${restaurantId}`),
        fetchWithAuth(`${API_URL}/transactions?restaurant_id=${restaurantId}`),
        fetchWithAuth(`${API_URL}/customers?restaurant_id=${restaurantId}`),
        fetchWithAuth(`${API_URL}/vendors?restaurant_id=${restaurantId}`),
        fetchWithAuth(`${API_URL}/stations?restaurant_id=${restaurantId}`),
        fetchWithAuth(`${API_URL}/cashier/current?restaurantId=${restaurantId}&staffId=${user.id}`),
        fetchWithAuth(`${API_URL}/operations/config/${restaurantId}`)
      ];
      
      const [ordersRes, tablesRes, sectionsRes, menuRes, catRes, staffRes, trxRes, custDataRes, vendDataRes, stationRes, sessionRes, opsCfgRes] = await Promise.all(fetches);

      const [ordersData, tablesData, sectionsData, menuData, catData, staffData, trxData, custData, vendData, stationData, sessionData, opsCfgData] = await Promise.all([
        ordersRes.ok ? ordersRes.json() : [],
        tablesRes.ok ? tablesRes.json() : [],
        sectionsRes.ok ? sectionsRes.json() : [],
        menuRes.ok ? menuRes.json() : [],
        catRes.ok ? catRes.json() : [],
        staffRes.ok ? staffRes.json() : [],
        trxRes.ok ? trxRes.json() : [],
        custDataRes.ok ? custDataRes.json() : [],
        vendDataRes.ok ? vendDataRes.json() : [],
        stationRes.ok ? stationRes.json() : [],
        sessionRes.ok ? sessionRes.json() : { success: false },
        opsCfgRes.ok ? opsCfgRes.json() : null
      ]);

      // Session is set after all state below — see authoritative call near end of fetchInitialData

      const mapOrder = (o: any) => {
        const dineIn = o.dine_in_order || (o.dine_in_orders && o.dine_in_orders[0]);
        const takeaway = o.takeaway_order || (o.takeaway_orders && o.takeaway_orders[0]);
        const delivery = o.delivery_order || (o.delivery_orders && o.delivery_orders[0]);

        // Find the table object
        const tableObj = Array.isArray(tables) ? tables.find((t: any) => t.id === (dineIn?.table_id || o.table_id)) : null;

        return {
          ...o,
          total: Number(o.total || 0) > 0 ? Number(o.total) : (o.order_items || []).reduce((acc: number, item: any) => acc + (Number(item.unit_price || 0) * (item.quantity || 0)), 0),
          tax: Number(o.tax || 0),
          service_charge: Number(o.service_charge || 0),
          delivery_fee: Number(o.delivery_fee || 0),
          tableId: dineIn?.table_id || o.table_id || null,
          table: tableObj,
          guestCount: dineIn?.guest_count || o.guest_count || 1,
          customerName: takeaway?.customer_name || delivery?.customer_name || o.customer_name || "Guest",
          customerPhone: takeaway?.customer_phone || delivery?.customer_phone || o.customer_phone || "",
          timestamp: new Date(o.created_at || o.timestamp || Date.now()),
          order_items: (o.order_items || []).map((item: any) => ({
            ...item,
            unit_price: Number(item.unit_price || 0),
            total_price: Number(item.total_price || 0)
          }))
        };
      };

      const mappedOrders = (Array.isArray(ordersData) ? ordersData : []).map(mapOrder);

      setOrders(mappedOrders);
      setTables(Array.isArray(tablesData) ? tablesData : []);
      setSections(Array.isArray(sectionsData) ? sectionsData : []);
      setMenuItems(Array.isArray(menuData) ? menuData.map((m: any) => ({
        ...m,
        price: Number(m.price || 0),
        available: m.is_available ?? m.available ?? true,
        is_available: m.is_available ?? m.available ?? true,
        image_url: m.image_url || m.image || 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=400&q=80',
        nameUrdu: m.name_urdu,
        name_urdu: m.name_urdu,
        category_rel: m.category_rel,
        variant: (m.variant || []).map((v: any) => ({
          ...v,
          price: Number(v.price || 0)
        }))
      })) : []);
      setMenuCategories(Array.isArray(catData) ? catData : []);
      setServers(Array.isArray(staffData) ? staffData : []);
      setTransactions(Array.isArray(trxData) ? trxData.map((t: any) => ({ ...t, amount: Number(t.amount) })) : []);
      setDrivers(Array.isArray(staffData) ? staffData.filter((s: any) => s.role === 'RIDER' || s.role === 'DRIVER') : []);
      setCustomers(Array.isArray(custData) ? custData : []);
      setVendors(Array.isArray(vendData) ? vendData : []);
      setStations(Array.isArray(stationData) ? stationData : []);
      setExpenses([]); // TODO: Implement fetch
      setReservations([]); // TODO: Implement fetch

      // Store operations config (tax/svc settings) in state + localStorage cache
      // API returns { success: true, config: { business_name, order_type_defaults, ... } } — unwrap .config
      const resolvedCfg = opsCfgData?.config || opsCfgData || {};

      if (resolvedCfg && typeof resolvedCfg === 'object' && !Array.isArray(resolvedCfg)) {
        setOperationsConfig(resolvedCfg);
        localStorage.setItem('fireflow_ops_cfg', JSON.stringify(resolvedCfg));
        // Legacy key used by calculateOrderTotal fallback
        localStorage.setItem(`fireflow_operations_config_${restaurantId}`, JSON.stringify(resolvedCfg));
      }
      
      if (sessionData.success && sessionData.session) {
        setActiveSession(sessionData.session);
      } else {
        setActiveSession(null);
      }

      // Cache POS reference data on a trusted terminal for offline hydration
      if (isTerminalTrusted(restaurantId)) {
        void Promise.all([
          cacheSet('orders', `menu_items_${restaurantId}`, Array.isArray(menuData) ? menuData : []),
          cacheSet('orders', `menu_categories_${restaurantId}`, Array.isArray(catData) ? catData : []),
          cacheSet('orders', `tables_${restaurantId}`, Array.isArray(tablesData) ? tablesData : []),
          cacheSet('orders', `orders_${restaurantId}`, mappedOrders)
        ]);
      }

      setConnectionStatus('connected');
      setLastSyncAt(new Date());
    } catch (err) {
      console.error("Sync Failed:", err);
      setConnectionStatus('disconnected');

      // Offline hydration: trusted terminal reads POS state from IndexedDB cache
      const restaurantId = user.restaurant_id || localStorage.getItem('restaurant_id');
      if (restaurantId && isTerminalTrusted(restaurantId) && (!navigator.onLine || err instanceof TypeError)) {
        void (async () => {
          const [cachedMenu, cachedCats, cachedTables, cachedOrders] = await Promise.all([
            cacheGet<any[]>('orders', `menu_items_${restaurantId}`),
            cacheGet<any[]>('orders', `menu_categories_${restaurantId}`),
            cacheGet<any[]>('orders', `tables_${restaurantId}`),
            cacheGet<Order[]>('orders', `orders_${restaurantId}`)
          ]);
          if (cachedMenu) setMenuItems(cachedMenu.map((m: any) => ({ ...m, price: Number(m.price || 0), available: m.is_available ?? m.available ?? true, is_available: m.is_available ?? m.available ?? true })));
          if (cachedCats) setMenuCategories(cachedCats);
          if (cachedTables) setTables(cachedTables);
          if (cachedOrders) setOrders(cachedOrders);
          addNotification('info', 'Running offline — showing cached POS data.');
        })();
      }
    } finally {
      setLoading(false);
      setIsRestaurantLoading(false);
    }
  }, [currentUser]); // Added currentUser dependency to fix stale closure bug

  // Debounced version of fetchInitialData to prevent duplicate concurrent requests
  // Groups rapid calls into a single request with 300ms delay
  const debouncedFetchInitialData = (userOverride?: any) => {
    // Cancel previous debounce timer
    if (fetchDebounceTimerRef.current) {
      clearTimeout(fetchDebounceTimerRef.current);
    }
    
    // Set new timer
    fetchDebounceTimerRef.current = setTimeout(() => {
      fetchInitialData(userOverride);
      fetchDebounceTimerRef.current = null;
    }, 300);
  };

  const refreshQueueStats = useCallback(async () => {
    try {
      const stats = await getMutationStats();
      setOfflineQueueStats(stats);
    } catch {
      // IndexedDB may be unavailable in some environments; treat as empty
      setOfflineQueueStats({ pending: 0, syncing: 0, failed: 0, total: 0 });
    }
  }, []);

  // Background sync loop: runs while a restaurant session is active.
  useEffect(() => {
    if (!currentUser?.restaurant_id) {
      if (flushCleanupRef.current) {
        flushCleanupRef.current();
        flushCleanupRef.current = null;
      }
      return;
    }
    const restaurantId = currentUser.restaurant_id;
    const getAuthHeaders = (): Record<string, string> => {
      const token = localStorage.getItem('accessToken');
      return token ? { Authorization: `Bearer ${token}` } : {};
    };
    const onOrderSynced = async () => {
      await debouncedFetchInitialData();
      void refreshQueueStats();
    };
    flushCleanupRef.current = startOfflineSyncLoop(restaurantId, getAuthHeaders, onOrderSynced);
    void refreshQueueStats();
    return () => {
      if (flushCleanupRef.current) {
        flushCleanupRef.current();
        flushCleanupRef.current = null;
      }
    };
  }, [currentUser?.restaurant_id, debouncedFetchInitialData, refreshQueueStats]);

  /** Last successful auth response, kept so a reload can re-hydrate the shell. */
  function readStoredStaff(): any | null {
    try { return JSON.parse(localStorage.getItem('staff') || 'null'); } catch { return null; }
  }
  function readStoredRestaurant(): any | null {
    try { return JSON.parse(localStorage.getItem('currentRestaurant') || 'null'); } catch { return null; }
  }

  /**
   * Task 03f: the single place that turns a successful auth response into a live
   * client session. Used by `login()` and by `bootstrapSession()` (silent
   * refresh on reload) so the two paths cannot drift.
   *
   * `data` is the login/refresh response: { accessToken, staff, restaurant, tokens }.
   */
  const completeLogin = (data: any) => {
    const user = data.staff;
    const restaurant = data.restaurant;

    // Store restaurant info
    if (restaurant) {
      localStorage.setItem('currentRestaurant', JSON.stringify(restaurant));
      localStorage.setItem('restaurant_id', restaurant.id);
    }
    // F-V15: hydrate context from the server response — never by re-reading
    // storage. Overwrites any previous tenant on account switch.
    setContextRestaurant(restaurant || null);

    // Owner sessions keep their refresh token in an httpOnly cookie, so
    // `refreshToken` is absent there and the session module refreshes with the
    // cookie instead.
    if (data.accessToken) {
      // Task 03g (P1): the session module derives the stored expiry from the
      // token's own `exp`. Re-arming it to "now + 15 minutes" here is what made
      // an expired JWT keep being sent (server 410) after every reload.
      storeAccessToken(data.accessToken);
      if (data.refreshToken) {
        localStorage.setItem('refreshToken', data.refreshToken);
      }
      localStorage.setItem('staff', JSON.stringify(user));
    }

    // Phase 2b: forced-setup sessions go to the wizard instead of the app.
    // SUPER_ADMIN (HQ) accounts are never provisioned through this flow and
    // bypass the server gate; they keep their normal path.
    if (restaurant?.id) {
      if (data.device && typeof data.device.trusted === 'boolean') {
        setTerminalTrustState(restaurant.id, data.device.trusted);
      }
      void syncTerminalTrust(restaurant.id);
    }

    const pinChangeRequired = user?.must_change_pin === true;
    const setupIncomplete = data.restaurant?.onboarding_status === 'SETUP_INCOMPLETE';
    setCurrentUser(user);
    if ((pinChangeRequired || setupIncomplete) && user.role !== 'SUPER_ADMIN') {
      setSetupRequired({ pinChangeRequired, onboardingStatus: data.restaurant?.onboarding_status || 'ACTIVE' });
      return true;
    }
    if (user.role === 'SUPER_ADMIN') {
      setActiveView('SUPER_ADMIN');
    } else if (user.role === 'CASHIER' || user.role === 'SERVER' || user.role === 'WAITER') {
      setActiveView('ORDER_HUB');
    } else if (user.role === 'CHEF') {
      setActiveView('KITCHEN');
    } else if (user.role === 'RIDER') {
      setActiveView('LOGISTICS');
    } else {
      setActiveView('DASHBOARD');
    }

    // Use debounced fetch so rapid back-to-back calls collapse into one request.
    debouncedFetchInitialData(user);

    return true;
  };

  const login = async (credentials: { email: string; password?: string; pin?: string; device_fingerprint?: string; device_name?: string; selection_token?: string; restaurant_id?: string; otp?: string; deviceType?: string }) => {
    try {
      // Owner accounts with more than one restaurant finish in a second step:
      // the password check returns a short-lived selection token, not a session.
      const selectingRestaurant = Boolean(credentials.selection_token && credentials.restaurant_id);
      const res = await fetch(`${API_URL}/auth/${selectingRestaurant ? 'select-restaurant' : 'login'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(credentials)
      });

      // Mission 011 Step 3: handle OTP-required and device-pending responses
      // before treating non-OK as a hard failure.
      if (res.status === 202) {
        const data = await res.json().catch(() => ({} as any));
        if (data.code === 'OTP_REQUIRED') {
          return { otpRequired: true as const, email: data.email || credentials.email };
        }
        if (data.status === 'DEVICE_PENDING_APPROVAL') {
          return {
            devicePending: true as const,
            deviceId: data.deviceId,
            pairingCode: data.pairingCode,
            message: data.message,
          };
        }
        // Other 202 → treat as unexpected
        throw new Error(data.error || 'Authentication pending');
      }

      if (!res.ok) {
        const errData = await res.json().catch(() => ({} as any));
        if (errData?.code === 'PIN_EXPIRED') {
          addNotification('error', 'This PIN has expired and can no longer be used. Request a new PIN from FireFlow support.');
        }
        if (errData?.code === 'DEVICE_REVOKED') {
          throw new Error('DEVICE_REVOKED');
        }
        if (errData?.code === 'DEVICE_LIMIT_REACHED') {
          throw new Error('DEVICE_LIMIT_REACHED');
        }
        throw new Error(errData?.error || errData?.message || `HTTP ${res.status}: Login failed`);
      }
      const data = await res.json();

      if (data.requires_restaurant_selection) {
        return {
          requiresRestaurantSelection: true as const,
          restaurants: data.restaurants || [],
          selectionToken: data.selection_token,
        };
      }

      return completeLogin(data);
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Authentication failed';
      addNotification('error', `Authentication Failed: ${errorMsg}`);
      return { error: errorMsg };
    }
  };

  const logout = async () => {
    // Task 03f: revoke the server session (owner cookie session or staff
    // refresh token) before dropping local state, and stop an in-flight
    // bootstrap from resurrecting the session.
    markSessionTerminated();
    try {
      const accessToken = localStorage.getItem('accessToken');
      await fetch(`${API_URL}/auth/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        credentials: 'include',
      }).catch(() => { });
    } finally {
      localStorage.removeItem('accessToken');
      localStorage.removeItem('refreshToken');
      localStorage.removeItem('accessTokenExpiry');
      // Clear app state
      setCurrentUser(null);
      setSetupRequired(null);
      setOrders([]);
      setActiveView('DASHBOARD');
      localStorage.removeItem('saved_pin');
      clearTerminalTrustState();
    }
  };

  /**
   * Task 03f: silent session bootstrap. On app mount, if there is no current
   * user and no valid access token, refresh once (single flight, cookie only)
   * and hand the response to the same completeLogin() the login form uses.
   * No window.location.reload(): the shell renders straight into the app.
   */
  const bootstrapSession = async () => {
    try {
      if (currentUser) return;

      if (hasValidAccessToken()) {
        // Access token is still good: re-hydrate identity from the last response.
        // No synthetic `expires_in` here — a stored token is re-stored with the
        // expiry it declares, never with a fresh 15-minute window (Task 03g).
        const staff = readStoredStaff();
        const restaurant = readStoredRestaurant();
        if (staff && restaurant) {
          completeLogin({ accessToken: getValidAccessToken(), staff, restaurant });
        }
        return;
      }

      const data = await refreshOwnerSession();
      if (!data || !data.staff) return;
      completeLogin({
        ...data,
        accessToken: data.access_token || data.accessToken,
      });
    } catch (err) {
      console.warn('[Auth] Session bootstrap failed:', err);
    } finally {
      setSessionBootstrapping(false);
    }
  };

  useEffect(() => {
    bootstrapSession();
    // Mount only: bootstrap must never re-run on a state change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    socketIO.connect();

    // 🔑 Join the restaurant room AFTER socket connects — not immediately
    // (the io() call is async, emitting before connect is established can be lost)
    const handleSocketConnected = () => {
      if (currentUser?.restaurant_id) {
        socketIO.emit('join', { room: `restaurant:${currentUser.restaurant_id}` });
        // NOTE: Do NOT call fetchInitialData here. Login already calls it.
        // Calling it on every socket reconnect caused 4x duplicate API calls.
      }
    };
    socketIO.on('connect', handleSocketConnected);
    // Also emit now in case the socket was already connected before this effect ran
    if (currentUser?.restaurant_id) {
      socketIO.emit('join', { room: `restaurant:${currentUser.restaurant_id}` });
    }

    // Real-time DB listeners
    socketIO.on('db_change', (payload: any) => {
      const { table, eventType, data, id } = payload;

      if (table === 'orders') {
        const mapOrderLocal = (o: any) => {
          // dine_in_orders can be a single object (Prisma one-to-one) OR an array.
          // Normalize to a single object reference so downstream code is consistent.
          const dineIn = o.dine_in_order
            || (Array.isArray(o.dine_in_orders) ? o.dine_in_orders[0] : o.dine_in_orders)
            || null;
          const takeaway = o.takeaway_order || (o.takeaway_orders && o.takeaway_orders[0]);
          const delivery = o.delivery_order || (o.delivery_orders && o.delivery_orders[0]);
          return {
            ...o,
            total: Number(o.total || 0) > 0 ? Number(o.total) : (o.order_items || []).reduce((acc: number, item: any) => acc + (Number(item.unit_price || 0) * (item.quantity || 0)), 0),
            tax: Number(o.tax || 0),
            service_charge: Number(o.service_charge || 0),
            delivery_fee: Number(o.delivery_fee || 0),
            tableId: dineIn?.table_id || o.table_id || null,
            guestCount: dineIn?.guest_count || o.guest_count || 1,
            customerName: takeaway?.customer_name || delivery?.customer_name || o.customer_name || "Guest",
            customerPhone: takeaway?.customer_phone || delivery?.customer_phone || o.customer_phone || "",
            timestamp: new Date(o.created_at || o.timestamp || Date.now()),
            order_items: (o.order_items || []).map((item: any) => ({
              ...item,
              unit_price: Number(item.unit_price || 0),
              total_price: Number(item.total_price || 0)
            }))
          };
        };

        setOrders(prev => {
          if (eventType === 'INSERT' && data) {
            if (prev.some(o => o.id === data.id)) return prev;
            return [...prev, mapOrderLocal(data)];
          }
          if (eventType === 'UPDATE' && data) {
            return prev.map(o => {
              if (o.id !== data.id) return o;
              const incoming = mapOrderLocal(data);
              // ⚠️ SAFE-MERGE: server emits partial payloads (only changed fields).
              // Never overwrite critical nested/type fields with empty/undefined values.

              // dine_in_orders is a Prisma one-to-one (single object), not an array.
              // Use a proper null-check instead of .length which is always undefined on objects.
              const hasDineIn = incoming.dine_in_orders != null
                && (Array.isArray(incoming.dine_in_orders)
                  ? incoming.dine_in_orders.length > 0
                  : true);

              return {
                ...o,
                ...incoming,
                // Preserve type if socket payload doesn't carry it
                type: incoming.type || o.type,
                // Always use the incoming table_id if it is explicitly set (e.g. QR→DINE_IN promotion)
                table_id: incoming.table_id !== undefined ? incoming.table_id : o.table_id,
                // Preserve nested arrays/objects if socket payload has them missing
                order_items: incoming.order_items?.length > 0 ? incoming.order_items : o.order_items,
                delivery_orders:
                  incoming.delivery_orders?.length > 0 ? incoming.delivery_orders : o.delivery_orders,
                dine_in_orders: hasDineIn ? incoming.dine_in_orders : o.dine_in_orders,
                takeaway_orders:
                  incoming.takeaway_orders?.length > 0 ? incoming.takeaway_orders : o.takeaway_orders,
                // Preserve assigned_driver_id from socket if present; otherwise keep existing
                assigned_driver_id: incoming.assigned_driver_id !== undefined
                  ? incoming.assigned_driver_id
                  : o.assigned_driver_id,
              };
            });
          }
          if (eventType === 'DELETE') {
            if (id === 'ALL') return [];  // Factory reset clears all orders
            return prev.filter(o => o.id !== id);
          }
          return prev;
        });
      }

      if (table === 'tables') {
        setTables(prev => {
          if (eventType === 'INSERT' && data) return [...prev, data];
          if (eventType === 'UPDATE') {
            // Handle factory reset broadcast (id: 'ALL')
            if (id === 'ALL') return prev.map(t => ({ ...t, status: 'AVAILABLE', active_order_id: null }));
            if (data) return prev.map(t => t.id === data.id ? { ...t, ...data } : t);
            return prev;
          }
          if (eventType === 'DELETE') {
            if (id === 'ALL') return [];
            return prev.filter(t => t.id !== id);
          }
          return prev;
        });
      }

      if (table === 'sections') {
        setSections(prev => {
          if (eventType === 'INSERT' && data) return [...prev, data];
          if (eventType === 'UPDATE' && data) return prev.map(s => s.id === data.id ? { ...s, ...data } : s);
          if (eventType === 'DELETE') return prev.filter(s => s.id !== id);
          return prev;
        });
      }

      if (table === 'stations') {
        setStations(prev => {
          if (eventType === 'INSERT' && data) return [...prev, data];
          if (eventType === 'UPDATE' && data) return prev.map(s => s.id === data.id ? { ...s, ...data } : s);
          if (eventType === 'DELETE') return prev.filter(s => s.id !== id);
          return prev;
        });
      }

      if (table === 'transactions') {
        setTransactions(prev => {
          if (eventType === 'INSERT' && data) {
            if (prev.some(t => t.id === data.id)) return prev;
            return [{ ...data, amount: Number(data.amount) }, ...prev];
          }
          if (eventType === 'UPDATE' && data) return prev.map(t => t.id === data.id ? { ...t, ...data, amount: Number(data.amount) } : t);
          if (eventType === 'DELETE') return prev.filter(t => t.id !== id);
          return prev;
        });
      }

      if (table === 'staff' || table === 'rider_shifts') {
        // Staff changes or Shift changes both affect the 'drivers' state
        // We use the debounced version to group the INSERT (shift) and UPDATE (staff) events 
        // that happen simultaneously on the backend.
        debouncedFetchInitialData();
      }

      if (table === 'menu_items') {
        setMenuItems(prev => {
          if (eventType === 'INSERT' && data) return [...prev, data];
          if (eventType === 'UPDATE' && data) return prev.map(i => i.id === data.id ? { ...i, ...data } : i);
          if (eventType === 'DELETE') return prev.filter(i => i.id !== id);
          return prev;
        });
      }

      if (table === 'menu_categories') {
        setMenuCategories(prev => {
          if (eventType === 'INSERT' && data) return [...prev, data];
          if (eventType === 'UPDATE' && data) return prev.map(c => c.id === data.id ? { ...c, ...data } : c);
          if (eventType === 'DELETE') return prev.filter(c => c.id !== id);
          return prev;
        });
      }

      if (table === 'customers') {
        setCustomers(prev => {
          if (eventType === 'INSERT' && data) return [...prev, data];
          if (eventType === 'UPDATE' && data) return prev.map(c => c.id === data.id ? { ...c, ...data } : c);
          if (eventType === 'DELETE') return prev.filter(c => c.id !== id);
          return prev;
        });
      }

      window.dispatchEvent(new CustomEvent('fireflow:db_change', { 
        detail: { table, eventType } 
      }));
    });

    // NOTE: Auto-login from saved_pin is handled in the stable useEffect above.
    // It must NOT live here — this effect re-runs on every currentUser change,
    // which caused login() to be called twice, triggering two full fetch cycles.

    return () => {
      socketIO.off('db_change');
      socketIO.off('connect');
      // We don't call disconnect() here to prevent "flapping"
      // when React unmounts/remounts during login cycles.
    };
  }, [currentUser]);

  // AUTO-CLEANUP: Delete active orders older than 24 hours (v3.0: DRAFT is now ACTIVE)
  useEffect(() => {
    if (!currentUser) return;

    const cleanupDrafts = async () => {
      const cutoffTime = Date.now() - (24 * 60 * 60 * 1000); // 24 hours ago

      const oldDrafts = orders.filter(o =>
        o.status === 'ACTIVE' && // v3.0: Changed from DRAFT
        (o.order_items || []).length === 0 && // Only cleanup empty active orders
        new Date(o.created_at || o.timestamp || 0).getTime() < cutoffTime
      );

      for (const draft of oldDrafts) {
        try {
          await fetchWithAuth(`${API_URL}/orders/${draft.id}`, { method: 'DELETE' });
          console.log(`Auto-deleted old empty active order: ${draft.id}`);
        } catch (err) {
          console.error(`Failed to delete order ${draft.id}:`, err);
        }
      }

      if (oldDrafts.length > 0) {
        // Suppressed notification and loop trigger safely
      }
    };

    // Run cleanup every hour
    const cleanupInterval = setInterval(cleanupDrafts, 60 * 60 * 1000);

    // Run immediately on mount
    cleanupDrafts();

    return () => clearInterval(cleanupInterval);
  }, [currentUser]); // REMOVED `orders` from dependency array to prevent infinite loops

  const addNotification = (type: 'success' | 'error' | 'info' | 'warning', message: string) => {
    const id = Math.random().toString(36).substring(7);
    setNotifications(prev => [...prev, { id, type, message }]);
    setTimeout(() => removeNotification(id), 5000);
  };

  const removeNotification = (id: string) => {
    setNotifications(prev => prev.filter(n => n.id !== id));
  };

  const calculateOrderTotal = (items: OrderItem[], type: OrderType, _guests: number, fee?: number): PaymentBreakdown => {
    const cfg = JSON.parse(localStorage.getItem(`fireflow_operations_config_${currentUser?.restaurant_id}`) || '{}');
    const billConfig = getDefaultBillConfig(type, cfg);
    
    // Use provided fee override, otherwise use the one from config
    if (fee !== undefined && fee >= 0 && type === 'DELIVERY') {
      billConfig.deliveryFee = fee;
    } else if (type === 'DELIVERY') {
      billConfig.deliveryFee = Number(cfg.defaultDeliveryFee ?? cfg.default_delivery_fee ?? 0);
    }

    return calculateBill(items, billConfig);
  };

  const seatGuests = async (tableId: string, guestCount: number) => {
    const table = tables.find(t => t.id === tableId);
    if (!table) return;

    // Optimistic Update
    const originalTables = [...tables];
    setTables(prev => prev.map(t => t.id === tableId ? { ...t, status: TableStatus.OCCUPIED } : t));

    try {
      const existingOrder = orders.find(o => o.table_id === tableId && o.status !== 'CLOSED' && o.payment_status !== 'PAID'); // v3.0 Check Status
      if (existingOrder) {
        // Ensure dine_in_orders is populated for POSView to consume
        const orderWithDineIn = {
          ...existingOrder,
          dine_in_orders: existingOrder.dine_in_orders?.length ? existingOrder.dine_in_orders : [{ table_id: tableId, guest_count: existingOrder.guest_count }]
        };
        setOrderToEdit(orderWithDineIn as any);
        setActiveView('POS');
        return;
      }

      const res = await fetchWithAuth(`${API_URL}/floor/seat-party`, {
        method: 'POST',
        body: JSON.stringify({
          restaurantId: currentUser?.restaurant_id,
          tableId,
          guestCount,
          waiterId: currentUser?.id
        })
      });

      if (!res.ok) throw new Error('Seating failed');
      const data = await res.json();

      // Update local state with real data
      const newOrder = {
        ...data.order,
        table_id: data.order.table_id,
        guest_count: data.order.guest_count,
        dine_in_orders: [data.dineInOrder], // Ensure array structure matches normal fetch
        timestamp: new Date()
      };
      setOrders(prev => {
        if (prev.some(o => (o as any).id === (newOrder as any).id)) return prev;
        return [...prev, newOrder as any];
      });
      setOrderToEdit(newOrder as any);
      setActiveView('POS');
      addNotification('success', `Table ${table.name} seated with ${guestCount} guests`);
    } catch (err: any) {
      setTables(originalTables); // Rollback
      addNotification('error', `Seating failed: ${err.message}`);
    }
  };

  return (
    <AppContext.Provider value={{
      currentUser, orders, drivers, tables, sections, servers, transactions, expenses, reservations, menuItems, menuCategories, customers, vendors,
      sessionBootstrapping,
      setupRequired, clearSetupRequired: () => setSetupRequired(null),
      onboardingState, setOnboardingState,
      connectionStatus, lastSyncAt, notifications, activeView, loading, isRestaurantLoading, orderToEdit,
      optimisticItemStatus, setOptimisticItemStatus,
      socket: socketIO,
      setActiveView, setOrderToEdit, addNotification, removeNotification,
      login, logout, completeLogin, fetchInitialData: debouncedFetchInitialData,
      calculateOrderTotal, seatGuests,
      operationsConfig,
      activeSession,
      setActiveSession,
      openSession: async (openingFloat: number) => {
        try {
          const terminalId = localStorage.getItem('x-terminal-id') ||
                             sessionStorage.getItem('x-terminal-id') ||
                             `terminal-${navigator.userAgent.slice(0,8)}-${Date.now()}`;
          const res = await fetchWithAuth(`${API_URL}/cashier/open`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              restaurantId: currentUser?.restaurant_id,
              staffId: currentUser?.id,
              openingFloat,
              terminalId
            })
          });
          if (!res.ok) throw new Error('Failed to open session');
          const data = await res.json();
          // Persist the terminal ID for this session
          localStorage.setItem('x-terminal-id', terminalId);
          setActiveSession(data.session);
          addNotification('success', 'Cashier session opened');
          return true;
        } catch (e: any) {
          addNotification('error', e.message);
          return false;
        }
      },
      closeSession: async (actualCash: number, notes: string) => {
        try {
          const res = await fetchWithAuth(`${API_URL}/cashier/close`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sessionId: activeSession?.id,
              actualCash,
              closedBy: currentUser?.id,
              notes
            })
          });
          if (!res.ok) throw new Error('Failed to close session');
          setActiveSession(null);
          addNotification('success', 'Cashier session closed and audited');
          return true;
        } catch (e: any) {
          addNotification('error', e.message);
          return false;
        }
      },
      currentRestaurant: currentUser ? {
        id: currentUser.restaurant_id,
        name: 'Fireflow Restaurant' // Fallback or fetch from metadata
      } : null,
      updateTableStatus: async (id: string, status: TableStatus) => {
        const restaurant_id = currentUser?.restaurant_id || localStorage.getItem('restaurant_id');
        await tableService.updateTable(id, { status, restaurant_id: restaurant_id as string });
        await debouncedFetchInitialData();
        return true;
      },
      recallOrder: async (id: string) => {
        try {
          const res = await fetchWithAuth(`${API_URL}/orders/${id}/recall`, {
            method: 'POST'
          });
          if (!res.ok) throw new Error('Recall failed');
          const result = await res.json();
          addNotification('success', 'Order recalled and unlocked');
          await debouncedFetchInitialData();
          return result;
        } catch (e: any) {
          addNotification('error', e.message);
          return null;
        }
      },
      addOrder: async (order: any) => {
        const restaurant_id = currentUser?.restaurant_id || localStorage.getItem('restaurant_id') || '';
        const id = order.id || crypto.randomUUID();
        const payload = { ...order, id, restaurant_id };

        const goOffline = async () => {
          if (!isTerminalTrusted(restaurant_id)) {
            addNotification('error', 'Offline POS requires a trusted terminal.');
            return null;
          }
          const mutationId = await queueMutation({
            restaurantId: restaurant_id,
            type: 'CREATE_ORDER',
            orderId: id,
            endpoint: `${API_URL}/orders`,
            method: 'POST',
            payload: { ...payload }
          });
          const optimisticOrder = {
            ...payload,
            id,
            status: 'ACTIVE',
            payment_status: 'UNPAID',
            created_at: new Date().toISOString(),
            order_items: Array.isArray(order.items) ? order.items : [],
            _offline: true,
            _mutationId: mutationId
          } as any;
          setOrders((prev: any) => [...prev, optimisticOrder]);
          void cacheSet('orders', `orders_${restaurant_id}`, [...(orders || []), optimisticOrder]);
          window.dispatchEvent(new CustomEvent('fireflow:offline-queue-changed'));
          void refreshQueueStats();
          addNotification('info', 'Order saved offline — will sync when reconnected.');
          return optimisticOrder;
        };

        if (!navigator.onLine) return goOffline();
        try {
          const res = await fetchWithAuth(`${API_URL}/orders`, {
            method: 'POST',
            body: JSON.stringify(payload)
          });
          if (!res.ok) return null;
          const result = await res.json();
          await debouncedFetchInitialData();
          return result;
        } catch (e: any) {
          if (e instanceof TypeError || !navigator.onLine) return goOffline();
          addNotification('error', e.message);
          return null;
        }
      },
      updateOrder: async (order: any) => {
        const restaurant_id = currentUser?.restaurant_id || localStorage.getItem('restaurant_id') || '';
        const id = order.id;
        const payload = { ...order, restaurant_id };
        const endpoint = `${API_URL}/orders/${id}`;

        const goOffline = async () => {
          if (!isTerminalTrusted(restaurant_id)) {
            addNotification('error', 'Offline POS requires a trusted terminal.');
            return null;
          }
          const mutationId = await queueMutation({
            restaurantId: restaurant_id,
            type: 'UPDATE_ORDER',
            orderId: id,
            endpoint,
            method: 'PATCH',
            payload: { ...payload }
          });
          setOrders((prev: any) => prev.map((o: any) => (o.id === id ? { ...o, ...payload, _offline: true, _mutationId: mutationId } : o)));
          void cacheSet('orders', `orders_${restaurant_id}`, (orders || []).map((o: any) => (o.id === id ? { ...o, ...payload, _offline: true, _mutationId: mutationId } : o)));
          window.dispatchEvent(new CustomEvent('fireflow:offline-queue-changed'));
          void refreshQueueStats();
          addNotification('info', 'Order update saved offline — will sync when reconnected.');
          return { id, ...payload };
        };

        if (!navigator.onLine) return goOffline();
        try {
          const res = await fetchWithAuth(endpoint, {
            method: 'PATCH',
            body: JSON.stringify(payload)
          });
          if (!res.ok) {
            console.error('[AppContext] updateOrder failed:', await res.text());
            return null;
          }
          const result = await res.json();
          await debouncedFetchInitialData();
          return result;
        } catch (e: any) {
          if (e instanceof TypeError || !navigator.onLine) return goOffline();
          addNotification('error', e.message);
          return null;
        }
      },
      updateOrderStatus: async (id: string, status: OrderStatus) => {
        await fetchWithAuth(`${API_URL}/orders/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) });
        debouncedFetchInitialData();
      },
      assignDriverToOrder: async (orderId: string, driverId: string) => {
        await fetchWithAuth(`${API_URL}/orders/${orderId}`, {
          method: 'PATCH',
          body: JSON.stringify({
            status: 'READY',
            assigned_driver_id: driverId,
            dispatched_at: new Date()
          })
        });

        // --- 🖨️ HW: Auto-Print Delivery Slip ---
        if (window.electronAPI) {
          window.electronAPI.printDeliverySlip({ orderIds: [orderId], driverId });
        }

        debouncedFetchInitialData();
      },
      addMenuItem: async (item: any) => { await fetchWithAuth(`${API_URL}/menu_items`, { method: 'POST', body: JSON.stringify({ ...item, restaurant_id: currentUser?.restaurant_id }) }); await debouncedFetchInitialData(); },
      updateMenuItem: async (item: any) => {
        const res = await fetchWithAuth(`${API_URL}/menu_items`, { method: 'PATCH', body: JSON.stringify({ ...item, restaurant_id: currentUser?.restaurant_id }) });
        if (!res.ok) console.error('[App] updateMenuItem failed:', await res.text());
        await debouncedFetchInitialData();
      },
      deleteMenuItem: async (id: string) => { await fetchWithAuth(`${API_URL}/menu_items?id=${id}`, { method: 'DELETE' }); await debouncedFetchInitialData(); },
      toggleItemAvailability: async (id: string) => {
        const item = menuItems.find(i => i.id === id);
        if (item) {
          await fetchWithAuth(`${API_URL}/menu_items`, { method: 'PATCH', body: JSON.stringify({ id, restaurant_id: currentUser?.restaurant_id, is_available: !item.is_available }) });
          await debouncedFetchInitialData();
        }
      },
      addMenuCategory: async (cat: any) => { await fetchWithAuth(`${API_URL}/menu_categories`, { method: 'POST', body: JSON.stringify({ ...cat, restaurant_id: currentUser?.restaurant_id }) }); await debouncedFetchInitialData(); },
      updateMenuCategory: async (cat: any) => { await fetchWithAuth(`${API_URL}/menu_categories`, { method: 'PATCH', body: JSON.stringify({ ...cat, restaurant_id: currentUser?.restaurant_id }) }); await debouncedFetchInitialData(); },
      deleteMenuCategory: async (id: string) => { await fetchWithAuth(`${API_URL}/menu_categories?id=${id}`, { method: 'DELETE' }); await debouncedFetchInitialData(); },
      addSection: async (sec: any) => { await fetchWithAuth(`${API_URL}/sections`, { method: 'POST', body: JSON.stringify({ ...sec, restaurant_id: currentUser?.restaurant_id }) }); await debouncedFetchInitialData(); },
      updateSection: async (sec: any) => { await fetchWithAuth(`${API_URL}/sections`, { method: 'PATCH', body: JSON.stringify({ ...sec, restaurant_id: currentUser?.restaurant_id }) }); await debouncedFetchInitialData(); },
      deleteSection: async (id: string) => { await fetchWithAuth(`${API_URL}/sections?id=${id}`, { method: 'DELETE' }); await debouncedFetchInitialData(); },
      addTable: async (tbl: any) => { await fetchWithAuth(`${API_URL}/tables`, { method: 'POST', body: JSON.stringify({ ...tbl, restaurant_id: currentUser?.restaurant_id }) }); await debouncedFetchInitialData(); },
      updateTable: async (tbl: any) => { await fetchWithAuth(`${API_URL}/tables`, { method: 'PATCH', body: JSON.stringify({ ...tbl, restaurant_id: currentUser?.restaurant_id }) }); await debouncedFetchInitialData(); },
      deleteTable: async (id: string) => { await fetchWithAuth(`${API_URL}/tables?id=${id}`, { method: 'DELETE' }); await debouncedFetchInitialData(); },
      addVendor: async (v: any) => { await fetchWithAuth(`${API_URL}/vendors`, { method: 'POST', body: JSON.stringify({ ...v, restaurant_id: currentUser?.restaurant_id }) }); debouncedFetchInitialData(); },
      addCustomer: async (c: any) => { await fetchWithAuth(`${API_URL}/customers`, { method: 'POST', body: JSON.stringify({ ...c, restaurant_id: currentUser?.restaurant_id }) }); debouncedFetchInitialData(); },
      updateCustomer: async (c: any) => { await fetchWithAuth(`${API_URL}/customers`, { method: 'POST', body: JSON.stringify({ ...c, restaurant_id: currentUser?.restaurant_id }) }); debouncedFetchInitialData(); },
      deleteCustomer: async (id: string) => { await fetchWithAuth(`${API_URL}/customers/${id}`, { method: 'DELETE' }); debouncedFetchInitialData(); },

      // Stations CRUD
      stations,
      addStation: async (s: any) => { await fetchWithAuth(`${API_URL}/stations`, { method: 'POST', body: JSON.stringify({ ...s, restaurant_id: currentUser?.restaurant_id }) }); debouncedFetchInitialData(); },
      updateStation: async (s: any) => { await fetchWithAuth(`${API_URL}/stations`, { method: 'PATCH', body: JSON.stringify(s) }); debouncedFetchInitialData(); },
      deleteStation: async (id: string) => { await fetchWithAuth(`${API_URL}/stations?id=${id}`, { method: 'DELETE' }); debouncedFetchInitialData(); },
      cancelOrder: async (id: string, reason: string, notes?: string) => {
        try {
          if (!navigator.onLine) {
            addNotification('error', 'Unavailable while offline');
            return false;
          }
          const res = await fetchWithAuth(`${API_URL}/orders/${id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              status: 'CANCELLED',
              cancellation_reason: reason,
              notes: notes,
              last_action_by: currentUser?.id,
              last_action_desc: `Cancelled: ${reason}`
            })
          });
          if (!res.ok) throw new Error('Cancellation failed');
          debouncedFetchInitialData();
          addNotification('success', 'Order cancelled successfully');
          return true;
        } catch (e: any) {
          addNotification('error', e.message);
          return false;
        }
      },
      voidOrder: async (id: string, reason: string, notes: string, refundMethod: string, managerPin: string) => {
        try {
          if (!navigator.onLine) {
            addNotification('error', 'Unavailable while offline');
            return false;
          }
          // 1. Verify Manager PIN first
          const verifyRes = await fetchWithAuth(`${API_URL}/auth/verify-pin`, {
            method: 'POST',
            body: JSON.stringify({ pin: managerPin, requiredRole: 'MANAGER' })
          });

          if (!verifyRes.ok) {
            const err = await verifyRes.json();
            throw new Error(err.error || 'Manager authorization failed');
          }

          const { staff: manager } = await verifyRes.json();

          // 2. Perform Void
          const res = await fetchWithAuth(`${API_URL}/orders/${id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              status: 'VOIDED',
              void_reason: reason,
              notes: `${notes} | Refund: ${refundMethod}`,
              last_action_by: manager.id,
              last_action_desc: `Voided by ${manager.name}: ${reason}`,
              authorized_by: manager.id
            })
          });

          if (!res.ok) throw new Error('Void operation failed');
          debouncedFetchInitialData();
          addNotification('success', 'Order voided successfully');
          return true;
        } catch (e: any) {
          addNotification('error', e.message);
          return false;
        }
      },
      fireOrder: async (id: string, type: string) => {
        try {
          const res = await fetchWithAuth(`${API_URL}/orders/${id}/fire`, {
            method: 'POST',
            body: JSON.stringify({ type })
          });
          if (!res.ok) {
            const errorData = await res.json().catch(() => null);
            throw new Error(errorData?.error || errorData?.message || 'Failed to fire order');
          }
          const result = await res.json();
          addNotification('success', 'Order fired to kitchen');
          debouncedFetchInitialData();
          return result;
        } catch (e: any) {
          addNotification('error', e.message);
          return null;
        }
      },
      processPayment: async (orderId: string, transaction: any) => {
        // Stable client idempotency key so a retry/replay never creates a
        // duplicate payment or journal line server-side.
        const paymentId = transaction.id || `txn_${crypto.randomUUID()}`;
        const breakdown = transaction.breakdown || {};
        const payload = {
          ...transaction,
          id: paymentId,
          idempotency_key: paymentId,
          external_reference: paymentId,
          tax: transaction.tax ?? breakdown?.tax,
          service_charge: transaction.service_charge ?? breakdown?.serviceCharge,
          discount: transaction.discount ?? breakdown?.discount,
          delivery_fee: transaction.delivery_fee ?? breakdown?.deliveryFee,
          // Include flags
          tax_enabled: transaction.tax_enabled ?? breakdown?.tax_enabled,
          service_charge_enabled: transaction.service_charge_enabled ?? breakdown?.service_charge_enabled,
          delivery_fee_enabled: transaction.delivery_fee_enabled ?? breakdown?.delivery_fee_enabled,
          tax_type: transaction.tax_type ?? breakdown?.tax_type,
          restaurant_id: currentUser?.restaurant_id,
          staff_id: currentUser?.id
        };

        const goOffline = async () => {
          const restaurant_id = currentUser?.restaurant_id || localStorage.getItem('restaurant_id') || '';
          if (!isTerminalTrusted(restaurant_id)) {
            addNotification('error', 'Offline POS requires a trusted terminal.');
            return false;
          }
          const mutationId = await queueMutation({
            restaurantId: restaurant_id,
            type: 'PROCESS_PAYMENT',
            orderId,
            endpoint: `${API_URL}/orders/${orderId}/settle`,
            method: 'POST',
            payload: { ...payload }
          });
          setOrders((prev: any) => prev.map((o: any) =>
            o.id === orderId ? { ...o, payment_status: 'PAID', status: 'CLOSED', _offline: true, _mutationId: mutationId } : o
          ));
          void cacheSet('orders', `orders_${restaurant_id}`, (orders || []).map((o: any) =>
            o.id === orderId ? { ...o, payment_status: 'PAID', status: 'CLOSED', _offline: true, _mutationId: mutationId } : o
          ));
          window.dispatchEvent(new CustomEvent('fireflow:offline-queue-changed'));
          void refreshQueueStats();
          addNotification('info', 'Payment saved offline — will sync when reconnected.');
          return true;
        };

        try {
          if (!navigator.onLine) return goOffline();
          const res = await fetchWithAuth(`${API_URL}/orders/${orderId}/settle`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          if (!res.ok) {
            const err = await res.json();
            if (res.status === 402) {
              throw new Error('No active shift. Please open a cashier session before processing payment.');
            }
            throw new Error(err.message || err.error || 'Payment processing failed');
          }
          debouncedFetchInitialData();
          return true;
        } catch (e: any) {
          if (e instanceof TypeError || !navigator.onLine) {
            return goOffline();
          }
          console.error('Process Payment Error:', e);
          addNotification('error', e.message);
          return false;
        }
      },
      offlineQueueStats,
      setOfflineQueueStats,
      retryAndFlush,
      isFlushActive,
    } as any}>
      {children}
    </AppContext.Provider>
  );
};

// --- 3. THE UI CONTENT WRAPPER ---
const AppContent = () => {
  const { currentUser, activeView, setActiveView, login, logout, completeLogin, notifications, addNotification, fetchInitialData, loading, orders, tables, activeSession, setupRequired, clearSetupRequired, onboardingState, setOnboardingState, sessionBootstrapping, offlineQueueStats, setOfflineQueueStats, retryAndFlush, isFlushActive, connectionStatus } = useAppContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // Public pre-auth routes. '/' is onboarding when enabled, '/login' is owner sign-in.
  const publicRoute = (pathname || '/').replace(/\/+$/, '') || '/';
  // With HashRouter, the route lives in window.location.hash (e.g. #/hq, #/super-admin)
  const hashRoute = (window.location.hash || '').replace(/^#\/?/, '').replace(/\/+$/, '').toLowerCase();
  const isMobile = useIsMobile();
  const [sidebarExpanded, setSidebarExpanded] = useState(true);
  const [showSessionModal, setShowSessionModal] = useState(false);
  const [showPinSwitcher, setShowPinSwitcher] = useState(false);
  const [showFastPinSetup, setShowFastPinSetup] = useState(false);
  const [terminalTrusted, setTerminalTrusted] = useState<boolean>(() => isTerminalTrusted());
  const [publicSignupEnabled, setPublicSignupEnabled] = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);
  const [currentTime, setCurrentTime] = useState(new Date());
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [selectedStockCountId, setSelectedStockCountId] = useState<string | null>(null);
  const [isReceivingStock, setIsReceivingStock] = useState(false);
  const [flushSyncing, setFlushSyncing] = useState<boolean>(() => isFlushActive());
  const { theme, toggleTheme } = useTheme();

  useEffect(() => {
    const handleSessionExpired = () => {
      setSessionExpired(true);
    };
    const handleTrustChange = () => {
      setTerminalTrusted(isTerminalTrusted(currentUser?.restaurant_id));
    };
    const handleQueueChanged = async () => {
      try {
        const stats = await getMutationStats();
        setOfflineQueueStats(stats);
      } catch {
        setOfflineQueueStats({ pending: 0, syncing: 0, failed: 0, total: 0 });
      }
      setFlushSyncing(isFlushActive());
    };

    window.addEventListener('session:expired', handleSessionExpired);
    window.addEventListener(TERMINAL_TRUST_CHANGED_EVENT, handleTrustChange);
    window.addEventListener('fireflow:offline-queue-changed', handleQueueChanged);
    handleTrustChange();
    void handleQueueChanged();

    fetch('/api/auth/config')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && typeof data.publicSignupEnabled === 'boolean') {
          setPublicSignupEnabled(data.publicSignupEnabled);
        }
      })
      .catch(() => {});

    return () => {
      window.removeEventListener('session:expired', handleSessionExpired);
      window.removeEventListener(TERMINAL_TRUST_CHANGED_EVENT, handleTrustChange);
      window.removeEventListener('fireflow:offline-queue-changed', handleQueueChanged);
    };
  }, [currentUser?.restaurant_id]);

  // Fallback: if a user/browser opens /invite/<token> or /invite?token=<token>
  // without the hash, normalize to /#/invite?token=<token> so the HashRouter picks it up.
  useEffect(() => {
    const path = window.location.pathname;
    const search = window.location.search;
    let token: string | null = null;
    if (path.startsWith('/invite/')) {
      token = path.slice('/invite/'.length).replace(/\/+$/, '');
    } else if (path === '/invite' && search) {
      const m = search.match(/[?&]token=([^&]+)/);
      if (m) token = m[1];
    }
    if (token) {
      window.location.replace(`${window.location.origin}/#/invite?token=${token}`);
    }
  }, []);

  // Live clock update
  useEffect(() => {
    const timer = setInterval(() => {
      setCurrentTime(new Date());
    }, 60000); // Update every minute

    return () => clearInterval(timer);
  }, []);

  // Keyboard shortcut listener for command palette
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        setShowCommandPalette((prev) => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  if (sessionExpired) {
    return (
      <div className="fixed inset-0 z-[200] bg-slate-950 flex items-center justify-center">
        <SessionExpiredView onBackToLogin={() => { logout(); setSessionExpired(false); }} />
      </div>
    );
  }

  // M034-E: Self-service onboarding flow
  if (onboardingState) {
    return (
        <SetupTokenDisplay
            restaurantId={onboardingState.restaurantId}
            setupToken={onboardingState.setupToken}
            temporaryPin={onboardingState.temporaryPin}
            restaurantName={onboardingState.restaurantName}
            onProceed={() => {
                setOnboardingState(null);
            }}
        />
    );
  }

    if (!currentUser) {
    const existingRestaurantId = localStorage.getItem('restaurant_id');

    // Mission 011 Step 3: Public invite setup route — /invite?token=<token> or /invite/<token>
    // Token may come from hash query param or hash path segment.
    const hash = window.location.hash || '';
    const inviteTokenFromHash = (() => {
      const qm = hash.match(/[?#&]token=([^&]+)/);
      if (qm) return qm[1];
      const pm = hash.match(/\/invite\/(.+)$/);
      if (pm) return pm[1];
      return null;
    })();

    if (inviteTokenFromHash) {
      return (
        <InviteSetupView
          token={inviteTokenFromHash}
          onComplete={() => {
            navigate('/login');
          }}
        />
      );
    }

    // Mission 011 Step 3: Pairing redemption entry point — /pair
    if (publicRoute === '/pair') {
      return (
        <LoginView
          onLogin={login}
          onCreateNew={publicSignupEnabled ? () => navigate('/') : undefined}
        />
      );
    }

    // SaaS HQ Control Plane — dedicated login at /hq and /super-admin,
    // isolated from the standard restaurant POS login. Never redirects to
    // the restaurant login flow; shows a dedicated HQ login screen instead.
    if (hashRoute === 'hq' || hashRoute === 'super-admin') {
      return (
        <HqLoginView onLogin={login} />
      );
    }

    // Task 03f: while the silent session bootstrap runs, show a neutral loading
    // screen — never the login form, which would flash on every reload.
    if (sessionBootstrapping) {
      return (
        <div className="min-h-screen bg-[#020617] flex flex-col items-center justify-center gap-4">
          <div className="w-10 h-10 rounded-full border-2 border-slate-800 border-t-gold-500 animate-spin" />
          <p className="text-xs uppercase tracking-widest text-slate-500">Restoring your session…</p>
        </div>
      );
    }

    if (publicRoute === '/login' || !publicSignupEnabled) {
      return (
        <LoginView
          onLogin={login}
          onCreateNew={publicSignupEnabled ? () => navigate('/') : undefined}
        />
      );
    }

    if (!existingRestaurantId) {
      // Public signup explicitly enabled and no tenant context — show self-service landing page
      return (
          <RestaurantLanding
              onSignIn={() => navigate('/login')}
              onAccountCreated={(data) => {
                  setOnboardingState({
                      restaurantId: data.restaurant_id,
                      setupToken: data.setup_token,
                      temporaryPin: data.temporary_pin,
                      restaurantName: '',
                  });
              }}
          />
      );
    }
    return <LoginView onLogin={login} onCreateNew={publicSignupEnabled ? () => navigate('/') : undefined} />;
  }

  // Phase 2: first-login wizard replaces the entire shell until the server
  // reports setup complete. The server-side gate remains the final authority.
  if (setupRequired) {
    let restaurantName: string | undefined;
    try { restaurantName = JSON.parse(localStorage.getItem('currentRestaurant') || '{}')?.name; } catch { /* ignore */ }
    return (
      <FirstLoginWizard
        restaurantName={restaurantName}
        staffName={currentUser.name}
        pinChangeRequired={setupRequired.pinChangeRequired}
        onCompleted={() => {
          clearSetupRequired();
          const role = currentUser.role;
          if (role === 'SUPER_ADMIN') setActiveView('SUPER_ADMIN');
          else if (role === 'CASHIER' || role === 'SERVER' || role === 'WAITER') setActiveView('ORDER_HUB');
          else if (role === 'CHEF') setActiveView('KITCHEN');
          else if (role === 'RIDER') setActiveView('LOGISTICS');
          else setActiveView('DASHBOARD');
          fetchInitialData(currentUser);
        }}
        onLogout={logout}
      />
    );
  }

  // HQ routes restricted to SUPER_ADMIN — normal restaurant owners/staff
  // must never reach /hq or /super-admin from the restaurant app.
  if ((hashRoute === 'hq' || hashRoute === 'super-admin') && currentUser.role !== 'SUPER_ADMIN') {
    return (
      <div className="min-h-screen bg-[#020617] flex items-center justify-center p-4">
        <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 p-8 rounded-3xl shadow-2xl text-center max-w-md w-full">
          <Shield size={48} className="text-red-500 mb-4" />
          <h2 className="text-white font-bold text-xl mb-2">Access Restricted</h2>
          <p className="text-slate-400 mb-6">
            The SaaS HQ Control Plane is restricted to System Administrators.
          </p>
          <button
            onClick={() => navigate('/login')}
            className="px-6 py-3 rounded-xl bg-gold-500 hover:bg-gold-600 text-black font-bold"
          >
            Go to Restaurant Login
          </button>
        </div>
      </div>
    );
  }

let menuItems: any[] = [];

    if (currentUser.role === 'SUPER_ADMIN') {
        menuItems = [
            { id: 'SUPER_ADMIN', icon: Shield, label: 'Vault Control' },
        ];
    } else if (currentUser.role === 'MANAGER' || currentUser.role === 'ADMIN') {
        menuItems = [
            { id: 'DASHBOARD', icon: Layout, label: 'Dashboard' },
            { id: 'INVENTORY', icon: Boxes, label: 'Inventory' },
            { id: 'STOCK_COUNT', icon: Boxes, label: 'Stock Count' },
            { id: 'ORDER_HUB', icon: Utensils, label: 'Dine-In Order Hub' },
            { id: 'POS', icon: Grid, label: 'POS Control' },
            { id: 'KITCHEN', icon: Coffee, label: 'KDS Feed' },
            { id: 'STAFF', icon: Users, label: 'Staff' },
            { id: 'SHIFT', icon: Clock, label: 'Shift' },
            { id: 'ACTIVITY', icon: ShoppingBag, label: 'Flow Ops' },
            { id: 'LOGISTICS', icon: Bike, label: 'Logistics Hub' },
            { id: 'BILLING', icon: CreditCard, label: 'Billing' },
            { id: 'CUSTOMERS', icon: Users, label: 'Patrons' },
            { id: 'SETTINGS', icon: Settings, label: 'System' },
        ];
    } else if (currentUser.role === 'CASHIER') {
        menuItems = [
            { id: 'DASHBOARD', icon: Layout, label: 'Dashboard' },
            { id: 'INVENTORY', icon: Boxes, label: 'Inventory' },
            { id: 'STOCK_COUNT', icon: Boxes, label: 'Stock Count' },
            { id: 'ORDER_HUB', icon: Utensils, label: 'Dine-In Order Hub' },
            { id: 'POS', icon: Grid, label: 'POS Control' },
            { id: 'KITCHEN', icon: Coffee, label: 'KDS Feed' },
            { id: 'ACTIVITY', icon: ShoppingBag, label: 'Flow Ops' },
            { id: 'LOGISTICS', icon: Bike, label: 'Logistics Hub' },
            { id: 'BILLING', icon: CreditCard, label: 'Billing' },
            { id: 'CUSTOMERS', icon: Users, label: 'Patrons' },
            { id: 'SETTINGS', icon: Settings, label: 'System' },
        ];
    } else if (currentUser.role === 'SERVER' || currentUser.role === 'WAITER') {
        menuItems = [
            { id: 'INVENTORY', icon: Boxes, label: 'Inventory' },
            { id: 'STOCK_COUNT', icon: Boxes, label: 'Stock Count' },
            { id: 'ORDER_HUB', icon: Utensils, label: 'Dine-In Order Hub' },
            { id: 'POS', icon: Grid, label: 'POS Control' },
        ];
    } else if (currentUser.role === 'CHEF') {
        menuItems = [
            { id: 'INVENTORY', icon: Boxes, label: 'Inventory' },
            { id: 'STOCK_COUNT', icon: Boxes, label: 'Stock Count' },
            { id: 'KITCHEN', icon: Coffee, label: 'KDS Feed' },
        ];
    } else if (currentUser.role === 'RIDER') {
        menuItems = [
            { id: 'INVENTORY', icon: Boxes, label: 'Inventory' },
            { id: 'STOCK_COUNT', icon: Boxes, label: 'Stock Count' },
            { id: 'LOGISTICS', icon: Bike, label: 'Logistics Hub' },
        ];
    } else {
        menuItems = [
            { id: 'DASHBOARD', icon: Layout, label: 'Dashboard' },
            { id: 'INVENTORY', icon: Boxes, label: 'Inventory' },
            { id: 'STOCK_COUNT', icon: Boxes, label: 'Stock Count' },
            { id: 'ORDER_HUB', icon: Utensils, label: 'Dine-In Order Hub' },
            { id: 'POS', icon: Grid, label: 'POS Control' },
            { id: 'KITCHEN', icon: Coffee, label: 'KDS Feed' },
            { id: 'STAFF', icon: Users, label: 'Staff' },
            { id: 'LOGISTICS', icon: Bike, label: 'Logistics Hub' },
            { id: 'FINANCE', icon: CreditCard, label: 'Finance' },
            { id: 'ACTIVITY', icon: ShoppingBag, label: 'Flow Ops' },
            { id: 'REGISTER', icon: CreditCard, label: 'Register' },
            { id: 'BILLING', icon: CreditCard, label: 'Billing' },
            { id: 'CUSTOMERS', icon: Users, label: 'Patrons' },
            { id: 'MENU', icon: Coffee, label: 'Menu Lab' },
            { id: 'SETTINGS', icon: Settings, label: 'System' },
        ];
    }

  // Command palette commands
  const commands = [
    ...(['MANAGER', 'ADMIN'].includes(currentUser?.role || '')
      ? [{ id: 'nav-shift', label: 'Go to Shift Control', shortcut: 'G H', category: 'Navigation', icon: 'Shift', action: () => setActiveView('SHIFT') }]
      : []),
    { id: 'nav-dashboard', label: 'Go to Dashboard', shortcut: 'G D', category: 'Navigation', icon: '📊', action: () => setActiveView('DASHBOARD') },
    { id: 'nav-inventory', label: 'Go to Inventory', shortcut: 'G I', category: 'Navigation', icon: '🔒', action: () => { setActiveView('INVENTORY'); setIsReceivingStock(false); } },
    { id: 'nav-receive-stock', label: 'Go to Receive Stock', shortcut: 'G R S', category: 'Navigation', icon: '📦', action: () => { setActiveView('INVENTORY'); setIsReceivingStock(true); } },
    { id: 'nav-stock-count', label: 'Go to Stock Count', shortcut: 'G S C', category: 'Navigation', action: () => setActiveView('STOCK_COUNT') },
    { id: 'nav-pos', label: 'Go to POS', shortcut: 'G P', category: 'Navigation', icon: '🛒', action: () => setActiveView('POS') },
    { id: 'nav-kitchen', label: 'Go to Kitchen', shortcut: 'G K', category: 'Navigation', icon: '👨‍🍳', action: () => setActiveView('KITCHEN') },
    { id: 'nav-orders', label: 'Go to Dine-In Order Hub', shortcut: 'G O', category: 'Navigation', icon: '🍽️', action: () => setActiveView('ORDER_HUB') },
    { id: 'nav-logistics', label: 'Go to Logistics', shortcut: 'G L', category: 'Navigation', icon: '🚚', action: () => setActiveView('LOGISTICS') },
    ...(['MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(currentUser?.role || '')
      ? [{ id: 'nav-staff', label: 'Go to Staff Management', shortcut: 'G U', category: 'Navigation', icon: '👥', action: () => setActiveView('STAFF') }]
      : []),
    { id: 'nav-billing', label: 'Go to Billing', shortcut: 'G B', category: 'Navigation', icon: '💳', action: () => setActiveView('BILLING') },
    { id: 'nav-settlement', label: 'Go to Settlement', shortcut: 'G $', category: 'Navigation', icon: '💰', action: () => setActiveView('SETTLEMENT') },
    { id: 'nav-menu', label: 'Go to Menu', shortcut: 'G M', category: 'Navigation', icon: '☕', action: () => setActiveView('MENU') },
    { id: 'nav-settings', label: 'Go to Settings', shortcut: 'G S', category: 'Navigation', icon: '⚙️', action: () => setActiveView('SETTINGS') },
    // Actions
    { id: 'action-refresh', label: 'Refresh Data', shortcut: 'Ctrl+R', category: 'Actions', icon: '🔄', action: () => fetchInitialData() },
    { id: 'action-theme', label: 'Toggle Theme', shortcut: 'Ctrl+T', category: 'Actions', icon: '🌙', action: toggleTheme },
    { id: 'action-logout', label: 'Logout', shortcut: 'Ctrl+Q', category: 'Actions', icon: '🚪', action: logout },
  ];
  return (
    <div className="flex h-screen bg-[#020617] text-slate-200 overflow-hidden">
      <aside
        className={`hidden md:flex bg-[#0B0F19] border-r border-slate-800 flex-col flex-shrink-0 z-50 transition-[width] duration-300 ease-in-out ${sidebarExpanded ? 'w-64' : 'w-16'}`}
        onMouseEnter={() => setSidebarExpanded(true)}
        onMouseLeave={() => setSidebarExpanded(false)}
      >
        <div className="p-4 flex items-center gap-3 overflow-hidden border-b border-slate-800">
          <div className="bg-gold-500 p-2 rounded-lg text-black font-bold shrink-0">âš¡</div>
          <h1 className={`font-serif text-2xl font-bold text-white tracking-tight whitespace-nowrap transition-opacity duration-300 ${sidebarExpanded ? 'opacity-100' : 'opacity-0 w-0'}`}>FIREFLOW</h1>
        </div>
        <nav className="flex-1 px-2 space-y-1 py-4 overflow-y-auto custom-scrollbar">
          {menuItems.map((item) => (
            <button
              key={item.id}
              onClick={() => setActiveView(item.id)}
              className={`w-full flex items-center gap-3 px-3 py-3 rounded-xl transition-all ${activeView === item.id ? 'bg-gold-500 text-black font-bold' : 'text-slate-400 hover:bg-slate-800'}`}
            >
              <item.icon size={18} className="shrink-0" />
              <span className={`text-xs uppercase tracking-widest whitespace-nowrap transition-all duration-300 ${sidebarExpanded ? 'opacity-100 w-auto' : 'opacity-0 w-0 overflow-hidden'}`}>{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="mt-auto p-2 border-t border-slate-800 space-y-2">
          {/* User Profile in Sidebar */}
          <div className={`p-2 bg-slate-900/40 rounded-xl border border-white/5 transition-all ${sidebarExpanded ? 'mx-1' : 'mx-0 flex justify-center'}`}>
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-gold-500 to-gold-600 flex items-center justify-center text-white font-black text-xs shrink-0 shadow-lg border border-white/10">
                {currentUser?.image ? (
                  <img src={currentUser.image} alt={currentUser.name} className="w-full h-full rounded-lg object-cover" />
                ) : (
                  <span>{currentUser?.name?.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase()}</span>
                )}
              </div>
              <div className={`transition-all duration-300 ${sidebarExpanded ? 'opacity-100 min-w-[120px]' : 'opacity-0 w-0 overflow-hidden'}`}>
                <div className="text-white text-[10px] font-black truncate uppercase leading-tight">{currentUser?.name}</div>
                <div className="text-gold-500 text-[8px] font-black uppercase tracking-widest">{currentUser?.role}</div>
              </div>
            </div>
          </div>


          {/* Active Session / Shift Status Widget */}
          {['CASHIER', 'MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(currentUser?.role || '') && (
            <div className={`p-2 rounded-xl transition-all border ${activeSession ? 'bg-green-500/10 border-green-500/20' : 'bg-red-500/10 border-red-500/20'} ${sidebarExpanded ? 'mx-1' : 'mx-0 flex justify-center'}`}>
              <div className="flex items-center gap-3">
                <div className={`w-8 h-8 rounded-lg flex items-center justify-center text-white shrink-0 shadow-lg border border-white/10 ${activeSession ? 'bg-green-600' : 'bg-red-600'}`}>
                  <Shield size={16} />
                </div>
                <div className={`transition-all duration-300 ${sidebarExpanded ? 'opacity-100 min-w-[120px]' : 'opacity-0 w-0 overflow-hidden'}`}>
                  <div className="text-[10px] font-black uppercase leading-tight text-white">
                    {activeSession ? 'Shift Active' : 'No Active Shift'}
                  </div>
                  <button 
                    onClick={() => setShowSessionModal(true)}
                    className={`text-[8px] font-black uppercase tracking-widest underline transition-colors ${activeSession ? 'text-green-500 hover:text-green-400' : 'text-red-500 hover:text-red-400'}`}
                  >
                    {activeSession ? 'End Session' : 'Start Session'}
                  </button>
                </div>
              </div>
            </div>
          )}

          <button onClick={() => fetchInitialData()} className="w-full flex items-center gap-3 px-3 py-2 text-slate-500 hover:text-white text-[10px] font-black uppercase rounded-lg hover:bg-slate-800 transition-all">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            <span className={`tracking-widest transition-all duration-300 ${sidebarExpanded ? 'opacity-100 w-auto' : 'opacity-0 w-0'}`}>Sync</span>
          </button>

          <button
            onClick={logout}
            className="w-full flex items-center gap-3 px-3 py-2 text-red-500 hover:bg-red-500/10 text-[10px] font-black uppercase rounded-lg transition-all"
          >
            <LogOut size={14} />
            <span className={`tracking-widest transition-all duration-300 ${sidebarExpanded ? 'opacity-100 w-auto' : 'opacity-0 w-0'}`}>Logout</span>
          </button>
        </div>
      </aside>

      <main className="flex-1 min-w-0 relative bg-slate-950 flex flex-col overflow-hidden">
        {/* Global Header - Redesigned */}

          <header className="bg-[#0B0F19]/98 backdrop-blur-md border-b border-slate-800/50 px-6 py-3 flex items-center justify-between sticky top-0 z-50 shadow-lg">
            {/* LEFT: Branding + Clock */}
            <div className="flex items-center gap-6">
              <div className="flex items-center gap-2 text-slate-400">
                <Clock size={14} />
                <span className="text-[10px] font-black font-mono">
                  {currentTime.toLocaleString('en-US', {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit'
                  })}
                </span>
              </div>
            </div>

            {/* CENTER: Connection Status */}
            <div className="hidden md:flex items-center gap-2 px-3 py-1 bg-slate-900/50 rounded-lg border border-slate-700/50">
              {connectionStatus === 'disconnected' || !navigator.onLine ? (
                <>
                  <div className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></div>
                  <span className="text-[10px] text-amber-300 font-black uppercase tracking-widest">
                    Offline
                  </span>
                  {offlineQueueStats.total > 0 && (
                    <span className="text-[10px] text-slate-400 font-black uppercase tracking-widest ml-1">
                      — {offlineQueueStats.pending} Queued
                    </span>
                  )}
                  {offlineQueueStats.failed > 0 && (
                    <>
                      <span className="text-[10px] text-red-400 font-black uppercase tracking-widest ml-1">
                        — {offlineQueueStats.failed} Failed
                      </span>
                      <button
                        onClick={() => { void retryAndFlush(); }}
                        className="text-[10px] text-red-300 hover:text-red-200 underline ml-2 disabled:opacity-50 disabled:cursor-not-allowed"
                        disabled={flushSyncing}
                      >
                        Retry
                      </button>
                    </>
                  )}
                </>
              ) : flushSyncing || offlineQueueStats.syncing > 0 ? (
                <>
                  <div className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse"></div>
                  <span className="text-[10px] text-blue-300 font-black uppercase tracking-widest">
                    Syncing
                  </span>
                  {offlineQueueStats.syncing > 0 && (
                    <span className="text-[10px] text-slate-400 font-black uppercase tracking-widest ml-1">
                      — {offlineQueueStats.syncing} Syncing
                    </span>
                  )}
                </>
              ) : (
                <>
                  <div className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse"></div>
                  <span className="text-[10px] text-green-300 font-black uppercase tracking-widest">
                    Online
                  </span>
                </>
              )}
            </div>

            {/* RIGHT: Notifications + Theme */}
            <div className="flex items-center gap-2">
              <button
                onClick={toggleTheme}
                className="p-2 hover:bg-slate-800/50 rounded-lg transition-colors text-slate-400 hover:text-white"
              >
                {theme === 'dark' ? <Moon size={16} /> : <Sun size={16} />}
              </button>

              <button
                onClick={() => setShowNotifications(!showNotifications)}
                className="relative p-2 hover:bg-slate-800/50 rounded-lg transition-colors"
                title="Notifications"
              >
                <Bell size={16} className="text-slate-400" />
                {notifications.length > 0 && (
                  <span className="absolute top-0.5 right-0.5 w-4 h-4 bg-red-500 text-white text-[10px] font-bold rounded-full flex items-center justify-center">
                    {notifications.length}
                  </span>
                )}
              </button>

              {['CASHIER', 'MANAGER', 'ADMIN', 'SUPER_ADMIN'].includes(currentUser?.role || '') && (
                <QRApprovalQueue />
              )}

              <div className="w-px h-6 bg-slate-800 mx-1"></div>

              {currentUser?.role !== 'SUPER_ADMIN' && (
                <button
                  onClick={() => terminalTrusted && setShowPinSwitcher(true)}
                  disabled={!terminalTrusted}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded-lg transition-all border ${
                    terminalTrusted
                      ? 'bg-gold-500/10 hover:bg-gold-500/20 text-gold-400 border-gold-500/30'
                      : 'bg-slate-900/50 text-slate-600 border-slate-800 cursor-not-allowed'
                  }`}
                  title={terminalTrusted ? 'Switch staff with PIN' : 'Trust this terminal in Settings -> Trusted Terminals to enable PIN switching'}
                >
                  <UserCheck size={14} />
                  <span className="text-[10px] font-black uppercase tracking-widest hidden sm:block">Switch Staff</span>
                </button>
              )}

              {currentUser?.role !== 'SUPER_ADMIN' && (
                <button
                  onClick={() => setShowFastPinSetup(true)}
                  className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-slate-700 text-slate-400 hover:text-white hover:border-slate-600 transition-all"
                  title="Set up Fast PIN for this device"
                >
                  <Lock size={14} />
                  <span className="text-[10px] font-black uppercase tracking-widest hidden sm:block">Fast PIN</span>
                </button>
              )}

              <button
                onClick={logout}
                className="flex items-center gap-2 px-3 py-1.5 bg-red-500/10 hover:bg-red-500 text-red-500 hover:text-white rounded-lg transition-all border border-red-500/20 group"
                title="Secure Logout"
              >
                <LogOut size={14} className="group-hover:scale-110 transition-transform" />
                <span className="text-[10px] font-black uppercase tracking-widest hidden sm:block">Logout</span>
              </button>
            </div>
          </header>


        {/* Role Context Bar - Hidden in POS to maximize space */}
        {activeView !== 'POS' && (
          <RoleContextBar
            currentUser={currentUser}
            pendingBills={orders.filter((o: Order) => o.status === 'READY').length}
            activeTables={tables.filter((t: Table) => t.status === TableStatus.OCCUPIED).length}
            pendingOrders={orders.filter(o => {
              // v3.0 logic: Exclude finished or aborted orders
              if (['CLOSED', 'CANCELLED', 'VOIDED'].includes(o.status)) {
                return false;
              }
              return true;
            }).length}
          />
        )}

        {/* Main Content */}
        <div className={`flex-1 ${activeView === 'POS' ? 'overflow-hidden flex flex-col' : 'overflow-auto'}`}>
{activeView === 'SUPER_ADMIN' ? <SuperAdminView /> :
             activeView === 'INVENTORY' ? (
               isReceivingStock
                 ? <StockReceivingView
                     onClose={() => setIsReceivingStock(false)}
                     onReceiveComplete={() => {
                       setIsReceivingStock(false);
                       fetchInitialData();
                     }}
                   />
                 : <InventoryListView
                     onReceiveStock={() => setIsReceivingStock(true)}
                   />
             ) :
activeView === 'STOCK_COUNT' ? (
              selectedStockCountId
                ? <StockCountDetailView
                    countId={selectedStockCountId}
                    onClose={() => setSelectedStockCountId(null)}
                    onBack={() => setSelectedStockCountId(null)}
                    onFinalizeComplete={() => setSelectedStockCountId(null)}
                  />
                : <StockCountListView
                    onViewDetail={(count) => setSelectedStockCountId(count.id)}
                  />
            ) :
            activeView === 'ORDER_HUB' ? <OrderCommandHub /> :
             activeView === 'MENU' ? <MenuView /> :
             activeView === 'DASHBOARD' ? <DashboardView /> :
               activeView === 'POS' ? (isMobile ? <POSViewMobile /> : <POSView />) :
               activeView === 'KITCHEN' ? <KDSView /> :
               activeView === 'LOGISTICS' ? <LogisticsHub /> :
               activeView === 'ACTIVITY' ? <ActivityLog /> :
               activeView === 'REGISTER' ? <TransactionsView /> :
               activeView === 'BILLING' ? <BillingView /> :
               activeView === 'FINANCE' ? <FinancialCommandCenter /> :
               activeView === 'STAFF' ? <StaffView /> :
               activeView === 'SHIFT' ? <ShiftDashboard /> :
               activeView === 'CUSTOMERS' ? <CustomersView /> :
               activeView === 'SETTINGS' ? <SettingsView /> :
               <div className="p-20 text-slate-700 font-black uppercase tracking-[0.3em]">SECURE SECTOR NOT SELECTED</div>}
        </div>
      </main>

      {/* Global Notifications UI */}
      <div className="fixed bottom-4 right-4 z-[100] space-y-2">
        {notifications.map(n => (
          <div key={n.id} className={`p-4 rounded-lg shadow-2xl border ${n.type === 'error' ? 'bg-red-900/80 border-red-500' : 'bg-slate-900/80 border-gold-500'} text-white text-xs font-bold uppercase tracking-widest animate-in slide-in-from-right`}>
            {n.message}
          </div>
        ))}
      </div>

      {/* Command Palette */}
      <CommandPalette
        isOpen={showCommandPalette}
        onClose={() => setShowCommandPalette(false)}
        commands={commands}
      />
      {showSessionModal && (
        <CashSessionModal
          mode={activeSession ? 'CLOSE' : 'OPEN'}
          onClose={() => setShowSessionModal(false)}
          onSuccess={fetchInitialData}
        />
      )}
      {currentUser?.restaurant_id && (
        <StaffPinSwitcherModal
          open={showPinSwitcher}
          restaurantId={currentUser.restaurant_id}
          currentStaffEmail={currentUser.email || undefined}
          onClose={() => setShowPinSwitcher(false)}
          onSwitched={(data) => completeLogin?.(data)}
        />
      )}
      {currentUser && (
        <FastPinSetupModal
          open={showFastPinSetup}
          onClose={() => setShowFastPinSetup(false)}
          onSuccess={() => {
            setShowFastPinSetup(false);
            addNotification('success', 'Fast PIN configured. You can now use PIN fast-switching.');
          }}
        />
      )}
    </div>
  );
};

// --- 4. FINAL BOOTSTRAP ---
const App = () => (
  <ThemeProvider>
    <PreferencesProvider>
      <RestaurantProvider>
        <AppProvider>
          <SubscriptionGuard>
            <AppContent />
          </SubscriptionGuard>
        </AppProvider>
      </RestaurantProvider>
    </PreferencesProvider>
  </ThemeProvider>
);

export default App;
