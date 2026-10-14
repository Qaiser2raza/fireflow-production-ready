import { supabase } from './supabase';

export interface MenuItem {
  id: string;
  name: string;
  name_urdu: string | null;
  description: string | null;
  price: number;
  available: boolean;
  category_id: string | null;
  menu_categories: { id: string; name: string } | null;
  variants: { id: string; name: string; name_urdu: string | null; price: number }[];
}

export interface Category {
  id: string;
  name: string;
  name_urdu: string | null;
  priority: number;
}

// Memory cache
let cachedRestaurantId: string | null = null;

// FireFlow Express API base URL - defaults to same origin for dev, can be overridden
const API_BASE = import.meta.env.VITE_API_BASE || '';

function getApiUrl(path: string): string {
  return `${API_BASE}${path}`;
}

async function fetchWithCredentials(url: string, options: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...options,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });
}

export async function getRestaurantId(slug: string): Promise<string> {
  if (cachedRestaurantId) return cachedRestaurantId;

  const response = await fetchWithCredentials(getApiUrl(`/api/health`));
  if (!response.ok) throw new Error('API unavailable');

  // We can't easily get restaurant_id without making a call that requires auth.
  // For now, we'll resolve it via the menu_categories call which verifies QR credential.
  // This function is kept for compatibility but the new flow uses the QR credential directly.
  return '';
}

export async function fetchMenu(slug: string, table: string, sig?: string, ts?: string): Promise<MenuItem[]> {
  const response = await fetchWithCredentials(
    getApiUrl(`/api/menu_items_public?slug=${encodeURIComponent(slug)}&table=${encodeURIComponent(table)}&sig=${encodeURIComponent(sig || '')}&ts=${encodeURIComponent(ts || '')}`)
  );

  if (!response.ok) {
    throw new Error('Failed to fetch menu');
  }

  return response.json();
}

export async function fetchCategories(slug: string, table: string, sig?: string, ts?: string): Promise<string[]> {
  const response = await fetchWithCredentials(
    getApiUrl(`/api/menu_categories?slug=${encodeURIComponent(slug)}&table=${encodeURIComponent(table)}&sig=${encodeURIComponent(sig || '')}&ts=${encodeURIComponent(ts || '')}&format=names`)
  );

  if (!response.ok) {
    throw new Error('Failed to fetch categories');
  }

  return response.json();
}

// Legacy functions for backward compatibility during transition
async function getRestaurantIdFromSlug(slug: string): Promise<string> {
  // This is a fallback - ideally we'd have a public endpoint to resolve slug to restaurant_id
  // For now, use Supabase
  const { data, error } = await supabase
    .from('restaurants_cloud')
    .select('restaurant_id')
    .eq('slug', slug)
    .single();

  if (error || !data) throw new Error('Restaurant not found');
  return data.restaurant_id;
}

export async function submitOrder(
  slug: string,
  table: string,
  sig: string,
  ts: string,
  items: any[],
  total: number,
  customerName?: string
): Promise<{ success: boolean; orderId: string }> {
  const response = await fetchWithCredentials(getApiUrl('/api/orders/qr'), {
    method: 'POST',
    body: JSON.stringify({
      slug,
      table,
      sig,
      ts,
      items: items.map(i => ({
        id: i.id,
        name: i.name,
        quantity: i.quantity,
        price: i.price,
      })),
      customerName,
    }),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || 'Failed to submit order');
  }

  const data = await response.json();
  return { success: true, orderId: data.orderId };
}

export async function pollOrderStatus(
  orderId: string,
  slug: string,
  sig: string,
  ts: string
): Promise<{ status: string; message: string }> {
  const response = await fetchWithCredentials(
    getApiUrl(`/api/orders/qr-status/${orderId}?slug=${encodeURIComponent(slug)}&sig=${encodeURIComponent(sig)}&ts=${encodeURIComponent(ts)}`)
  );

  if (!response.ok) {
    if (response.status === 404) {
      return { status: 'NOT_FOUND', message: 'Order not found' };
    }
    if (response.status === 500) {
      return { status: 'UNAVAILABLE', message: 'Service temporarily unavailable' };
    }
    throw new Error('Failed to fetch status');
  }

  return response.json();
}

// Legacy functions for backward compatibility during transition
export async function submitOrderLegacy(
  slug: string,
  tableId: string,
  items: any[],
  total: number,
  customerName?: string
): Promise<{ success: boolean; order_id: string }> {
  const restaurantId = await getRestaurantId(slug);

  const { data, error } = await supabase
    .from('qr_orders_queue')
    .insert({
      restaurant_id: restaurantId,
      table_number: parseInt(tableId, 10) || 0,
      table_label: `Table ${tableId}`,
      items: items.map(i => ({ menu_item_id: i.id, name: i.name, quantity: i.quantity, unit_price: i.price })),
      subtotal: total,
      customer_name: customerName,
      status: 'pending'
    })
    .select('id')
    .single();

  if (error) throw new Error('Failed to submit order');
  return { success: true, order_id: data.id };
}

export async function pollOrderStatusLegacy(orderId: string): Promise<{ status: string; message: string }> {
  const { data, error } = await supabase
    .from('qr_orders_queue')
    .select('status')
    .eq('id', orderId)
    .single();

  if (error) throw new Error('Failed to fetch status');

  let localStatus = 'PENDING_APPROVAL';
  let message = 'Waiting for cashier approval...';

  if (data.status === 'approved') {
    localStatus = 'ACTIVE';
    message = 'Order approved! Kitchen is preparing...';
  } else if (data.status === 'rejected') {
    localStatus = 'CANCELLED';
    message = 'Order cancelled by restaurant.';
  }

  return { status: localStatus, message };
}