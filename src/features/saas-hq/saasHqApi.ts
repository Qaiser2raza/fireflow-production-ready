// src/features/saas-hq/saasHqApi.ts
// Typed client helpers for Mission 011 SaaS Control Panel endpoints.
// All calls use fetchWithAuth which attaches the access token and handles refresh.

import { fetchWithAuth, setTargetRestaurant, getTargetRestaurant } from '@/shared/lib/authInterceptor';

const API_BASE = (typeof window !== 'undefined' ? window.location.origin + '/api' : 'http://localhost:3001/api');

export type InviteStatus = 'PENDING' | 'SUBMITTED' | 'APPROVED' | 'EXPIRED';
export type DeviceStatus = 'PENDING' | 'ACTIVE' | 'REVOKED';
export type DeviceMode = 'SHARED_TERMINAL' | 'PERSONAL_DEVICE';
export type DeviceType = 'DESKTOP' | 'TABLET' | 'MOBILE';
export type SubscriptionPlan = 'TRIAL_14D' | 'STARTER' | 'PRO' | 'ENTERPRISE';

// ==========================================
// RESPONSE TYPES
// ==========================================

export interface CreateInviteResponse {
  inviteId: string;
  token: string;
  invitePath: string;
  expiresAt: string;
}

export interface InviteLink {
  inviteId: string;
  token: string;
  shareUrl: string;
  expiresAt: string;
}

export interface OnboardingRequest {
  inviteId: string;
  restaurantId: string;
  restaurantName: string | null;
  restaurantSlug: string | null;
  approvalStatus: string | null;
  ownerEmailHint: string | null;
  restaurantHint: string | null;
  status: InviteStatus;
  expiresAt: string;
  createdAt: string;
  submittedDevice: {
    id: string;
    device_name: string;
    device_type: string | null;
    device_mode: string | null;
    pairing_code: string | null;
    last_ip: string | null;
    created_at: string;
  } | null;
}

export interface ApproveOnboardingRequestBody {
  subscriptionPlan: SubscriptionPlan;
  maxDevices: number;
  trialDays?: number;
}

export interface ApproveOnboardingResponse {
  ok: boolean;
  restaurantId: string;
  deviceId: string | null;
  otpPreview: string;
}

export interface DeviceRow {
  id: string;
  restaurantId: string;
  restaurantName: string | null;
  deviceName: string;
  deviceType: string | null;
  deviceMode: DeviceMode | null;
  deviceStatus: DeviceStatus;
  deviceFingerprint: string;
  pairingCode: string | null;
  lastIp: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  userId: string | null;
  userName: string | null;
  activeCount: number;
  maxDevices: number;
  atLimit: boolean;
}

export interface DeviceLimitBody {
  maxDevices: number;
}

export interface DeviceLimitResponse {
  ok: boolean;
  restaurantId: string;
  maxDevices: number;
}

export interface PairingTokenResponse {
  pairingToken: string;
  expiresAt: string;
}

// ==========================================
// API CLIENT
// ==========================================

async function json<T>(res: Response): Promise<T> {
  const text = await res.text();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return { raw: text } as T;
  }
}

async function handleError(res: Response, context: string): Promise<never> {
  const body: any = await json<{ error?: string; code?: string }>(res);
  throw new Error(`${context}: ${body.error || res.statusText} (${res.status})${body.code ? ` [${body.code}]` : ''}`);
}

/**
 * POST /api/super-admin/invites
 * Creates a restaurant invite. Returns plaintext token once.
 */
export async function createInvite(body: {
  restaurantHint?: string;
  ownerEmailHint?: string;
  createdBy?: string;
}): Promise<CreateInviteResponse> {
  const res = await fetchWithAuth(`${API_BASE}/super-admin/invites`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (!res.ok) await handleError(res, 'createInvite');
  return json<CreateInviteResponse>(res);
}

/**
 * GET /api/super-admin/onboarding-requests
 * Lists SUBMITTED invite onboarding requests with device details.
 */
export async function listOnboardingRequests(): Promise<OnboardingRequest[]> {
  const res = await fetchWithAuth(`${API_BASE}/super-admin/onboarding-requests`);
  if (!res.ok) await handleError(res, 'listOnboardingRequests');
  return json<OnboardingRequest[]>(res);
}

/**
 * POST /api/super-admin/onboarding-requests/:inviteId/approve
 * Approves a SUBMITTED invite, generates OTP, activates restaurant + device.
 */
export async function approveOnboardingRequest(
  inviteId: string,
  body: ApproveOnboardingRequestBody
): Promise<ApproveOnboardingResponse> {
  const res = await fetchWithAuth(`${API_BASE}/super-admin/onboarding-requests/${inviteId}/approve`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (!res.ok) await handleError(res, 'approveOnboardingRequest');
  return json<ApproveOnboardingResponse>(res);
}

/**
 * GET /api/super-admin/devices
 * Lists all devices across tenants with quota counts.
 */
export async function listDevices(): Promise<DeviceRow[]> {
  const res = await fetchWithAuth(`${API_BASE}/super-admin/devices`);
  if (!res.ok) await handleError(res, 'listDevices');
  return json<DeviceRow[]>(res);
}

/**
 * POST /api/super-admin/devices/:id/approve
 * Approves a PENDING device if under device limit.
 */
export async function approveDevice(id: string, body?: { deviceMode?: DeviceMode }): Promise<{ ok: boolean; deviceId: string }> {
  const res = await fetchWithAuth(`${API_BASE}/super-admin/devices/${id}/approve`, {
    method: 'POST',
    body: JSON.stringify(body || {}),
  });
  if (!res.ok) await handleError(res, 'approveDevice');
  return json<{ ok: boolean; deviceId: string }>(res);
}

/**
 * POST /api/super-admin/devices/:id/revoke
 * Revokes a device, freeing its seat quota.
 */
export async function revokeDevice(id: string): Promise<{ ok: boolean; deviceId: string }> {
  const res = await fetchWithAuth(`${API_BASE}/super-admin/devices/${id}/revoke`, {
    method: 'POST',
  });
  if (!res.ok) await handleError(res, 'revokeDevice');
  return json<{ ok: boolean; deviceId: string }>(res);
}

/**
 * PATCH /api/super-admin/restaurants/:id/device-limit
 * Adjusts max_devices for a restaurant.
 */
export async function setDeviceLimit(restaurantId: string, maxDevices: number): Promise<DeviceLimitResponse> {
  const res = await fetchWithAuth(`${API_BASE}/super-admin/restaurants/${restaurantId}/device-limit`, {
    method: 'PATCH',
    body: JSON.stringify({ maxDevices }),
  });
  if (!res.ok) await handleError(res, 'setDeviceLimit');
  return json<DeviceLimitResponse>(res);
}

/**
 * POST /api/terminals/pairing-token
 * Generates a 15-min single-use device registration token for a target restaurant.
 * Super Admin can target any restaurant via x-target-restaurant header.
 */
export async function generatePairingToken(restaurantId: string): Promise<PairingTokenResponse> {
  // Temporarily set target restaurant so authMiddleware routes this call to the right tenant.
  const prevTarget = getTargetRestaurant();
  setTargetRestaurant(restaurantId);
  try {
    const res = await fetchWithAuth(`${API_BASE}/terminals/pairing-token`, {
      method: 'POST',
    });
    if (!res.ok) await handleError(res, 'generatePairingToken');
    return json<PairingTokenResponse>(res);
  } finally {
    setTargetRestaurant(prevTarget);
  }
}
