// src/auth/views/LoginView.tsx
// Login View with OTP verification, device-pending auto-polling, and pairing redemption.

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Shield, ArrowRight, Lock, User, Store, Mail, Loader2, CheckCircle2, Smartphone, Copy, Type, Monitor } from 'lucide-react';
import { getTrustedDeviceFingerprint, getDeviceMetadata, getDeviceName } from '../../shared/lib/deviceFingerprint';
import type { LoginResult } from '../../shared/types';

interface LoginViewProps {
  onLogin: (credentials: {
    email: string;
    password?: string;
    pin?: string;
    device_fingerprint?: string;
    device_name?: string;
    selection_token?: string;
    restaurant_id?: string;
    otp?: string;
    deviceType?: string;
  }) => Promise<LoginResult | void> | void;
  restaurantName?: string;
  /** Shown only when public self-signup is enabled by server config. */
  onCreateNew?: () => void;
}

/** Owner accounts with more than one workspace pick a restaurant after the password check. */
interface RestaurantChoice {
  restaurant_id: string;
  name: string;
  slug: string;
  role: string;
}

type LoginMode = 'credentials' | 'otp' | 'device-pending' | 'pairing-redeem' | 'success';

export const LoginView: React.FC<LoginViewProps> = ({ onLogin, restaurantName, onCreateNew }) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [usePin, setUsePin] = useState(false);
  const [deviceFingerprint, setDeviceFingerprint] = useState<string | null>(null);
  const [deviceMeta, setDeviceMeta] = useState<{ deviceName: string; deviceType: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [selection, setSelection] = useState<{ restaurants: RestaurantChoice[]; selectionToken: string } | null>(null);
  const [mode, setMode] = useState<LoginMode>('credentials');
  const [otp, setOtp] = useState('');
  const [pendingDevice, setPendingDevice] = useState<{ deviceId: string; pairingCode: string; deviceName: string } | null>(null);
  const pollIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const [pairingToken, setPairingToken] = useState('');
  const [pairingRedeeming, setPairingRedeeming] = useState(false);

  // Initialize fingerprint + device metadata
  useEffect(() => {
    const init = async () => {
      const fp = await getTrustedDeviceFingerprint();
      setDeviceFingerprint(fp);
      const meta = await getDeviceMetadata();
      setDeviceMeta({ deviceName: meta.deviceName, deviceType: meta.deviceType });
    };
    init();

    return () => {
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
    };
  }, []);

  // Read pairingToken from URL search params
  useEffect(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const token = params.get('pairingToken');
      if (token) setPairingToken(token);
    }
  }, []);

  // ===== HELPERS =====
  const stopPolling = useCallback(() => {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  }, []);

  const pollDeviceStatus = useCallback(async (deviceId: string) => {
    try {
      const res = await fetch(`/api/auth/device-status?deviceFingerprint=${encodeURIComponent(deviceFingerprint || '')}&deviceId=${encodeURIComponent(deviceId)}`);
      if (!res.ok) return null;
      const data = await res.json();
      return data;
    } catch {
      return null;
    }
  }, [deviceFingerprint]);

  const startDevicePolling = useCallback((deviceId: string, pairingCode: string, deviceName: string) => {
    setPendingDevice({ deviceId, pairingCode, deviceName });
    setMode('device-pending');
    pollIntervalRef.current = setInterval(async () => {
      const data = await pollDeviceStatus(deviceId);
      if (data && data.status === 'ACTIVE') {
        stopPolling();
        // Auto-complete: redirect to login success via onLogin with just fingerprint
        // The device is now active, so a fresh login should succeed
        void onLogin?.({
          email: email.trim(),
          password,
          ...(deviceFingerprint ? { device_fingerprint: deviceFingerprint, device_name: deviceMeta?.deviceName || getDeviceName(), deviceType: deviceMeta?.deviceType } : {}),
        });
        setMode('success');
      } else if (data && data.status === 'REVOKED') {
        stopPolling();
        setError('This device has been revoked. Please contact support.');
        setMode('credentials');
      }
    }, 5000);
  }, [deviceFingerprint, deviceMeta, email, password, onLogin, pollDeviceStatus, stopPolling]);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isProcessing || !email.trim() || !deviceFingerprint) return;

    setIsProcessing(true);
    setError(null);
    try {
      const isPinMode = usePin && pin.length > 0;
      if (!usePin && !password) return;
      const result = await onLogin({
        email: email.trim(),
        ...(isPinMode ? { pin } : { password }),
        device_fingerprint: deviceFingerprint,
        device_name: deviceMeta?.deviceName || getDeviceName(),
        deviceType: deviceMeta?.deviceType,
      });

      if (result && typeof result === 'object' && (result as any).requiresRestaurantSelection) {
        setSelection({ restaurants: (result as any).restaurants, selectionToken: (result as any).selectionToken });
        setPassword('');
        setIsProcessing(false);
        return;
      }

      // Mission 011 Step 3: OTP required — transition to OTP verification step
      if (result && typeof result === 'object' && (result as any).otpRequired) {
        setMode('otp');
        setIsProcessing(false);
        return;
      }

      // Mission 011 Step 3: Device pending approval — transition to polling screen
      if (result && typeof result === 'object' && (result as any).devicePending) {
        setMode('device-pending');
        setPendingDevice({
          deviceId: (result as any).deviceId,
          pairingCode: (result as any).pairingCode,
          deviceName: deviceMeta?.deviceName || getDeviceName(),
        });
        pollIntervalRef.current = setInterval(async () => {
          try {
            const res = await fetch(`/api/auth/device-status?deviceFingerprint=${encodeURIComponent(deviceFingerprint || '')}`);
            if (!res.ok) return;
            const data = await res.json();
            if (data.status === 'ACTIVE') {
              if (pollIntervalRef.current) {
                clearInterval(pollIntervalRef.current);
                pollIntervalRef.current = null;
              }
              setMode('success');
              setTimeout(() => {
                // Retry login now that device is active
                void onLogin({
                  email: email.trim(),
                  password,
                  ...(deviceFingerprint ? { device_fingerprint: deviceFingerprint, device_name: deviceMeta?.deviceName || getDeviceName(), deviceType: deviceMeta?.deviceType } : {}),
                });
              }, 500);
            } else if (data.status === 'REVOKED') {
              if (pollIntervalRef.current) {
                clearInterval(pollIntervalRef.current);
                pollIntervalRef.current = null;
              }
              setError('This device has been revoked. Please contact support.');
              setMode('credentials');
            }
          } catch {
            // Keep polling
          }
        }, 5000);
        setIsProcessing(false);
        return;
      }

      if (result === false || (result && typeof result === 'object' && 'error' in (result as any))) {
        // App.tsx already showed a notification. Surface error on screen too.
        const errorMsg = (result as any).error || 'Login failed';
        setError(errorMsg);
        setIsProcessing(false);
        return;
      }
    } catch (err: any) {
      // Check for OTP_REQUIRED / DEVICE_PENDING / DEVICE_REVOKED from the server response
      // The onLogin wrapper already handles HTTP errors, so we need to re-fetch to get status codes.
      // Instead, let the caller handle status codes. For now, check error message.
      const msg = err.message || '';
      if (msg.includes('OTP_REQUIRED')) {
        setMode('otp');
        setPassword('');
        setIsProcessing(false);
        return;
      }
      if (msg.includes('DEVICE_PENDING_APPROVAL')) {
        // Need device info from the failed response; re-attempt to capture
        setMode('device-pending');
        setIsProcessing(false);
        return;
      }
      console.error('Login component error:', err);
      setError(msg || 'Login failed');
      setPassword('');
      setIsProcessing(false);
      return;
    }

    setTimeout(() => {
      setIsProcessing(false);
    }, 500);
  };

  // ===== OTP SUBMIT =====
  const handleOtpSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isProcessing || !otp.trim() || otp.length !== 6) return;

    setIsProcessing(true);
    setError(null);
    try {
      const result = await onLogin({
        email: email.trim(),
        password,
        otp: otp.trim(),
        ...(deviceFingerprint ? { device_fingerprint: deviceFingerprint, device_name: deviceMeta?.deviceName || getDeviceName(), deviceType: deviceMeta?.deviceType } : {}),
      });

      if (result && typeof result === 'object' && (result as any).requiresRestaurantSelection) {
        setSelection({ restaurants: (result as any).restaurants, selectionToken: (result as any).selectionToken });
        setPassword('');
        setIsProcessing(false);
        return;
      }

      if (result && typeof result === 'object' && (result as any).otpRequired) {
        // Still OTP required — show error and stay in OTP mode
        setError('Invalid verification code. Please try again.');
        setIsProcessing(false);
        return;
      }

      if (result && typeof result === 'object' && (result as any).devicePending) {
        setMode('device-pending');
        setPendingDevice({
          deviceId: (result as any).deviceId,
          pairingCode: (result as any).pairingCode,
          deviceName: deviceMeta?.deviceName || getDeviceName(),
        });
        pollIntervalRef.current = setInterval(async () => {
          try {
            const res = await fetch(`/api/auth/device-status?deviceFingerprint=${encodeURIComponent(deviceFingerprint || '')}`);
            if (!res.ok) return;
            const data = await res.json();
            if (data.status === 'ACTIVE') {
              if (pollIntervalRef.current) {
                clearInterval(pollIntervalRef.current);
                pollIntervalRef.current = null;
              }
              setMode('success');
              setTimeout(() => {
                void onLogin({
                  email: email.trim(),
                  otp: otp.trim(),
                  ...(deviceFingerprint ? { device_fingerprint: deviceFingerprint, device_name: deviceMeta?.deviceName || getDeviceName(), deviceType: deviceMeta?.deviceType } : {}),
                });
              }, 500);
            } else if (data.status === 'REVOKED') {
              if (pollIntervalRef.current) {
                clearInterval(pollIntervalRef.current);
                pollIntervalRef.current = null;
              }
              setError('This device has been revoked. Please contact support.');
              setMode('credentials');
            }
          } catch {
            // Keep polling
          }
        }, 5000);
        setIsProcessing(false);
        return;
      }

      if (result === false) {
        setIsProcessing(false);
        return;
      }
    } catch (err: any) {
      console.error('OTP login error:', err);
      setError(err.message || 'Invalid verification code');
      setPassword('');
      setIsProcessing(false);
      return;
    }

    setTimeout(() => {
      setIsProcessing(false);
    }, 500);
  };

  // ===== RESTAURANT SELECT =====
  const handleRestaurantSelect = async (restaurantId: string) => {
    if (!selection || isProcessing) return;

    setIsProcessing(true);
    setError(null);
    try {
      const result = await onLogin({
        email: email.trim(),
        selection_token: selection.selectionToken,
        restaurant_id: restaurantId,
        ...(deviceFingerprint ? { device_fingerprint: deviceFingerprint, device_name: deviceMeta?.deviceName || getDeviceName(), deviceType: deviceMeta?.deviceType } : {}),
      });

      if (result && typeof result === 'object' && (result as any).requiresRestaurantSelection) {
        setSelection({ restaurants: (result as any).restaurants, selectionToken: (result as any).selectionToken });
        setIsProcessing(false);
        return;
      }
      if (result && typeof result === 'object' && (result as any).otpRequired) {
        setMode('otp');
        setIsProcessing(false);
        return;
      }
      if (result && typeof result === 'object' && (result as any).devicePending) {
        setMode('device-pending');
        setPendingDevice({
          deviceId: (result as any).deviceId,
          pairingCode: (result as any).pairingCode,
          deviceName: deviceMeta?.deviceName || getDeviceName(),
        });
        pollIntervalRef.current = setInterval(async () => {
          try {
            const res = await fetch(`/api/auth/device-status?deviceFingerprint=${encodeURIComponent(deviceFingerprint || '')}`);
            if (!res.ok) return;
            const data = await res.json();
            if (data.status === 'ACTIVE') {
              if (pollIntervalRef.current) {
                clearInterval(pollIntervalRef.current);
                pollIntervalRef.current = null;
              }
              setMode('success');
              setTimeout(() => {
                void onLogin({
                  email: email.trim(),
                  selection_token: selection.selectionToken,
                  restaurant_id: selection.restaurants.find((r: any) => r.restaurant_id === (result as any).restaurantId)?.restaurant_id,
                  ...(deviceFingerprint ? { device_fingerprint: deviceFingerprint, device_name: deviceMeta?.deviceName || getDeviceName(), deviceType: deviceMeta?.deviceType } : {}),
                });
              }, 500);
            } else if (data.status === 'REVOKED') {
              if (pollIntervalRef.current) {
                clearInterval(pollIntervalRef.current);
                pollIntervalRef.current = null;
              }
              setError('This device has been revoked. Please contact support.');
              setMode('credentials');
            }
          } catch {
            // Keep polling
          }
        }, 5000);
        setIsProcessing(false);
        return;
      }
      if (result === false) {
        setIsProcessing(false);
        return;
      }
      setSelection(null);
    } catch (err: any) {
      console.error('Restaurant selection error:', err);
      setError(err.message || 'Restaurant selection failed');
      setSelection(null);
      setIsProcessing(false);
    }
  };

  // ===== PAIRING REDEEM =====
  const handlePairingRedeem = async () => {
    if (!pairingToken.trim() || pairingRedeeming) return;
    if (!deviceFingerprint || !deviceMeta) return;

    setPairingRedeeming(true);
    setError(null);
    try {
      const res = await fetch('/api/terminals/redeem-pairing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pairingToken: pairingToken.trim(),
          deviceFingerprint,
          deviceName: deviceMeta.deviceName,
          deviceType: deviceMeta.deviceType,
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      const data = await res.json();
      // Pairing succeeded — device is now ACTIVE. Proceed to login.
      setMode('device-pending');
      setPendingDevice({ deviceId: data.deviceId, pairingCode: '', deviceName: deviceMeta.deviceName });
      // Poll until active then login
      startDevicePolling(data.deviceId, '', deviceMeta.deviceName);
    } catch (err: any) {
      setError(err.message || 'Failed to redeem pairing token');
    } finally {
      setPairingRedeeming(false);
    }
  };

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
  };

  const inputClass = 'w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500 placeholder:text-slate-600';
  const buttonPrimary = 'px-6 py-3 rounded-xl text-sm font-black bg-gold-500 hover:bg-gold-600 text-black transition-all disabled:opacity-50 flex items-center gap-2';

  // ---- CREDENTIALS MODE ----
  if (mode === 'credentials') {
    return (
      <div className="min-h-screen bg-[#020617] flex items-center justify-center p-4 lg:p-6 relative overflow-hidden">
        <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-transparent via-gold-500 to-transparent opacity-30"></div>
        <div className="absolute bottom-0 right-0 w-96 h-96 bg-blue-900/10 rounded-full blur-[128px]"></div>

        <div className="w-full max-w-5xl grid grid-cols-1 lg:grid-cols-2 gap-8 lg:gap-12 items-center relative z-10">
          <div className="hidden lg:flex flex-col justify-center">
            <div className="mb-6 inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-slate-900 border border-slate-800 shadow-2xl text-gold-500">
              <Shield size={32} />
            </div>
            <h1 className="text-4xl lg:text-5xl font-serif font-bold text-white mb-4 leading-tight">
              {restaurantName || 'Fireflow'} <br />
              <span className="text-transparent bg-clip-text bg-gradient-to-r from-gold-400 to-gold-600">Secure Access</span>
            </h1>
            <p className="text-slate-400 text-sm max-w-sm leading-relaxed mb-6">
              Sign in with your FireFlow owner or manager email and password. Staff PIN fast-switching is available inside trusted restaurant terminals.
            </p>
            <div className="flex items-center gap-3 text-xs font-medium text-slate-500">
              <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-900 border border-slate-800">
                <Lock size={12} /> 256-Bit Encrypted
              </div>
              <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-900 border border-slate-800">
                <User size={12} /> Role Verified
              </div>
            </div>
          </div>

          <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 p-6 md:p-8 rounded-3xl shadow-2xl w-full max-w-md mx-auto">
            {selection ? (
              <div>
                <div className="text-center mb-6">
                  <div className="inline-flex items-center justify-center w-10 h-10 rounded-xl bg-gold-500/10 border border-gold-500/30 mb-3">
                    <Store size={20} className="text-gold-500" />
                  </div>
                  <h2 className="text-white text-lg font-bold tracking-wide">Select Restaurant</h2>
                  <p className="text-slate-500 text-[9px] uppercase font-black tracking-widest mt-1">
                    {selection.restaurants.length} workspaces on this account
                  </p>
                </div>
                <div className="space-y-2 mb-5">
                  {selection.restaurants.map((r) => (
                    <button
                      key={r.restaurant_id}
                      type="button"
                      onClick={() => handleRestaurantSelect(r.restaurant_id)}
                      disabled={isProcessing}
                      className="w-full text-left px-4 py-3.5 rounded-xl bg-slate-950 border border-slate-800 hover:border-gold-500/50 transition-all flex items-center justify-between gap-3 disabled:opacity-50"
                    >
                      <span className="min-w-0">
                        <span className="block text-white text-sm font-medium truncate">{r.name}</span>
                        <span className="block text-[10px] text-slate-500 uppercase tracking-widest">{r.role}</span>
                      </span>
                      <ArrowRight size={16} className="text-gold-500 shrink-0" />
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => { setSelection(null); setError(null); }}
                  className="w-full py-2 rounded-xl text-[10px] uppercase font-black tracking-widest text-slate-500 hover:text-slate-300 transition-colors"
                >
                  Sign in with a different account
                </button>
              </div>
            ) : (
              <form onSubmit={handleSubmit}>
                <div className="text-center mb-6">
                  <div className="lg:hidden mb-3 inline-flex items-center justify-center w-10 h-10 rounded-xl bg-slate-900 border border-slate-800 text-gold-500">
                    <Shield size={20} />
                  </div>
                  <div className="mb-3 flex justify-center">
                    <div className="relative">
                      <div className="w-16 h-16 rounded-full overflow-hidden border-[3px] border-slate-800 bg-gradient-to-br from-gold-500 to-gold-600 flex items-center justify-center text-white shadow-xl">
                        <User size={28} />
                      </div>
                      <div className="absolute bottom-0 right-0 w-5 h-5 bg-green-500 rounded-full border-4 border-slate-900 shadow-lg"></div>
                    </div>
                  </div>
                  <h2 className="text-white text-lg font-bold tracking-wide">
                    {restaurantName ? `Sign In: ${restaurantName}` : 'FireFlow Sign In'}
                  </h2>
                  <p className="text-slate-500 text-[9px] uppercase font-black tracking-widest mt-1">
                    Owner &amp; Manager Email Authentication
                  </p>
                </div>

                {error && (
                  <div className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs font-semibold text-red-300 text-center">
                    {error}
                  </div>
                )}

                <div className="space-y-3 mb-5">
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => { setEmail(e.target.value); setError(null); }}
                    placeholder="Email address"
                    autoComplete="email"
                    className={inputClass}
                  />
                  {usePin ? (
                    <input
                      type="password"
                      value={pin}
                      onChange={(e) => { setPin(e.target.value); setError(null); }}
                      placeholder="Fast PIN (6 digits)"
                      autoComplete="current-password"
                      className={inputClass}
                      maxLength={6}
                    />
                  ) : (
                    <input
                      type="password"
                      value={password}
                      onChange={(e) => { setPassword(e.target.value); setError(null); }}
                      placeholder="Password"
                      autoComplete="current-password"
                      className={inputClass}
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => { setUsePin(!usePin); setError(null); setPassword(''); setPin(''); }}
                    className="w-full py-2 rounded-xl text-[9px] uppercase font-black tracking-widest text-slate-400 hover:text-gold-400 transition-colors border border-slate-700 hover:border-gold-500/50"
                  >
                    {usePin ? 'Use Password' : 'Use Fast PIN'}
                  </button>
                </div>

                <button
                  type="submit"
                  disabled={!email.trim() || !deviceFingerprint || (usePin ? pin.length !== 6 : !password) || isProcessing}
                  className={buttonPrimary}
                >
                  {isProcessing ? 'Verifying...' : <span className="flex items-center gap-2">Sign In <ArrowRight size={16} /></span>}
                </button>

                {onCreateNew && (
                  <button
                    type="button"
                    onClick={onCreateNew}
                    className="w-full py-2 mt-3 rounded-xl text-[10px] uppercase font-black tracking-widest text-slate-500 hover:text-gold-400 transition-colors"
                  >
                    Create a new restaurant
                  </button>
                )}

                {/* Pairing redemption link */}
                <button
                  type="button"
                  onClick={() => setMode('pairing-redeem')}
                  className="w-full py-2 mt-4 rounded-xl text-[10px] uppercase font-black tracking-widest text-slate-400 hover:text-gold-400 transition-colors border border-slate-700 hover:border-gold-500/50"
                >
                  <Smartphone size={14} className="mr-1" /> Enroll via Pairing Token
                </button>
              </form>
            )}
          </div>
        </div>

        <div className="absolute bottom-4 left-0 w-full flex flex-col items-center pointer-events-none opacity-40 px-4 text-center">
          <div className="flex flex-col items-center gap-1">
            <div className="flex flex-col md:flex-row items-center gap-1 md:gap-2 grayscale brightness-200">
              <span className="text-[8px] md:text-[10px] font-black tracking-[0.2em] text-slate-500 uppercase">Powered By</span>
              <span className="text-xs md:text-sm font-black tracking-widest text-gold-500">{restaurantName?.toUpperCase() || 'FIREFLOW POS'}</span>
            </div>
            <div className="flex flex-col items-center">
              <span className="text-[8px] md:text-[9px] text-slate-500 font-bold tracking-wider">© 2026 Cravex Solutions. All rights reserved.</span>
              <span className="text-[7px] md:text-[8px] text-slate-600 font-mono mt-0.5">SECURE TERMINAL V2.5.0-CRAVEX</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ---- OTP MODE ----
  if (mode === 'otp') {
    return (
      <div className="min-h-screen bg-[#020617] flex items-center justify-center p-4 lg:p-6 relative overflow-hidden">
        <div className="w-full max-w-md mx-auto">
          <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 p-8 rounded-3xl shadow-2xl text-center">
            <Mail size={32} className="mx-auto text-gold-500 mb-6" />
            <h2 className="text-white font-bold text-lg mb-2">Enter Verification OTP</h2>
            <p className="text-slate-400 text-sm mb-6">
              Enter the 6-digit verification OTP provided upon approval for{' '}
              <span className="text-white font-bold">{email}</span>
            </p>

            {error && (
              <div className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs font-semibold text-red-300">
                {error}
              </div>
            )}

            <div className="flex justify-center gap-2 mb-6">
              {[1, 2, 3, 4, 5, 6].map((i) => (
                <input
                  key={i}
                  type="text"
                  maxLength={1}
                  value={otp[i - 1] || ''}
                  onChange={(e) => {
                    const val = e.target.value.replace(/\D/g, '');
                    setOtp((prev) => prev.substring(0, i - 1) + val + prev.substring(i));
                  }}
                  autoFocus={i === 1}
                  autoComplete="one-time-code"
                  className="w-8 h-12 bg-slate-950 border border-slate-800 rounded-xl text-center text-xl font-mono text-white outline-none focus:border-gold-500"
                />
              ))}
            </div>

            <button
              onClick={handleOtpSubmit}
              disabled={isProcessing || otp.length !== 6}
              className={buttonPrimary}
            >
              {isProcessing ? <Loader2 size={16} className="animate-spin" /> : 'Verify OTP'}
            </button>

            <button
              type="button"
              onClick={() => { setMode('credentials'); setError(null); }}
              className="mt-4 text-[10px] font-black uppercase tracking-widest text-slate-500 hover:text-gold-400 transition-colors"
            >
              Back to password entry
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ---- DEVICE PENDING MODE ----
  if (mode === 'device-pending') {
    return (
      <div className="min-h-screen bg-[#020617] flex items-center justify-center p-4 lg:p-6 relative overflow-hidden">
        <div className="w-full max-w-md mx-auto">
          <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 p-8 rounded-3xl shadow-2xl text-center">
            <Monitor size={32} className="mx-auto text-amber-500 mb-6" />
            <h2 className="text-white font-bold text-lg mb-2">Device Pending Approval</h2>
            <p className="text-slate-400 text-sm mb-6">
              Your device <span className="text-white font-bold">{pendingDevice?.deviceName || 'Unknown'}</span> has been registered and is waiting for admin approval.
            </p>

            <div className="space-y-3 mb-6">
              <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl text-left">
                <div className="flex items-center gap-2 text-[10px] font-black uppercase text-slate-500 mb-2">
                  <Smartphone size={12} /> Pairing Code
                </div>
                <div className="flex items-center justify-between mb-2">
                  <span className="font-mono text-lg font-bold text-amber-400">{pendingDevice?.pairingCode || '—'}</span>
                  <button
                    onClick={() => copyToClipboard(pendingDevice?.pairingCode || '')}
                    disabled={!pendingDevice?.pairingCode}
                    className="p-1.5 rounded border border-slate-700 text-slate-400 hover:text-white hover:border-slate-600 transition-all disabled:opacity-30"
                    title="Copy pairing code"
                  >
                    <Copy size={14} />
                  </button>
                </div>
                <p className="text-[10px] text-slate-500 font-mono">
                  Device ID: {pendingDevice?.deviceId?.slice(0, 8)}…
                </p>
              </div>
              <div className="flex items-center gap-3">
                <div className="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></div>
                <span className="text-amber-400 text-[10px] font-black uppercase tracking-widest">
                  Polling for approval every 5 seconds…
                </span>
              </div>
            </div>

            {error && (
              <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs font-semibold text-red-300">
                {error}
              </div>
            )}

            <button
              type="button"
              onClick={() => { setMode('credentials'); stopPolling(); }}
              className="mt-4 w-full py-2 rounded-xl text-[10px] uppercase font-black tracking-widest text-slate-500 hover:text-gold-400 transition-colors border border-slate-700"
            >
              Back to sign in
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ---- PAIRING REDEEM MODE ----
  if (mode === 'pairing-redeem') {
    return (
      <div className="min-h-screen bg-[#020617] flex items-center justify-center p-4 lg:p-6 relative overflow-hidden">
        <div className="w-full max-w-md mx-auto">
          <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 p-8 rounded-3xl shadow-2xl text-center">
            <Type size={32} className="mx-auto text-cyan-500 mb-6" />
            <h2 className="text-white font-bold text-lg mb-2">Enroll via Pairing Token</h2>
            <p className="text-slate-400 text-sm mb-6">
              Enter the 15-minute pairing token provided by your restaurant admin, or it may be pre-filled from your invitation link.
            </p>

            {error && (
              <div className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs font-semibold text-red-300">
                {error}
              </div>
            )}

            <input
              type="text"
              value={pairingToken}
              onChange={(e) => { setPairingToken(e.target.value); setError(null); }}
              placeholder="Enter pairing token (e.g. a1b2c3d4…)"
              autoComplete="off"
              className={inputClass}
            />

            <button
              onClick={handlePairingRedeem}
              disabled={pairingRedeeming || !pairingToken.trim()}
              className={buttonPrimary}
            >
              {pairingRedeeming ? <Loader2 size={16} className="animate-spin" /> : <span>Redeem Token</span>}
            </button>

            <button
              type="button"
              onClick={() => setMode('credentials')}
              className="mt-4 text-[10px] font-black uppercase tracking-widest text-slate-500 hover:text-gold-400 transition-colors"
            >
              Back to sign in
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ---- SUCCESS MODE ----
  if (mode === 'success') {
    return (
      <div className="min-h-screen bg-[#020617] flex flex-col items-center justify-center p-6">
        <div className="bg-slate-900 border border-gold-500/30 rounded-2xl p-8 text-center max-w-md">
          <CheckCircle2 size={48} className="mx-auto text-gold-500 mb-6" />
          <h2 className="text-white font-bold text-lg mb-2">Device Activated</h2>
          <p className="text-slate-400 text-sm mb-6">
            Your device is now active. Redirecting to the application…
          </p>
          <Loader2 className="animate-spin text-gold-500 mx-auto" size={24} />
        </div>
      </div>
    );
  }

  return null;
};

export default LoginView;
