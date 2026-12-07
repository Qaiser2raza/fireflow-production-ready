// src/auth/views/InviteSetupView.tsx
// Public Restaurant Invite Setup View — /invite/:token
// Allows a restaurant owner to complete self-onboarding via an invite link.

import React, { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Shield, AlertCircle, Mail, User, Lock, CheckCircle2, Loader2, ArrowRight } from 'lucide-react';
import { getDeviceMetadata } from '../../shared/lib/deviceFingerprint';

interface InviteValidation {
  valid: boolean;
  restaurantHint: string | null;
  ownerEmailHint: string | null;
  expiresAt: string;
}

interface InviteSetupViewProps {
  onComplete?: () => void;
  token?: string;
}

/** Parse invite token from a hash string like "#/invite?token=abc" or "#/invite/abc". */
function parseTokenFromHash(hash: string): string | null {
  if (!hash) return null;
  // Remove leading #
  const h = hash.replace(/^#\/?/, '');
  // Try query param: /invite?token=abc or /invite/?token=abc
  const qm = h.match(/\/invite\/?\?token=([^&]+)/);
  if (qm) return qm[1];
  // Try path segment: /invite/abc
  const pm = h.match(/\/invite\/(.+)$/);
  if (pm) return pm[1];
  return null;
}

export const InviteSetupView: React.FC<InviteSetupViewProps> = ({ onComplete, token: tokenProp }) => {
  const navigate = useNavigate();

  // Resolve token: prop (from App.tsx) > hash query param > hash path segment
  const hashToken = typeof window !== 'undefined' ? parseTokenFromHash(window.location.hash) : null;
  const token = tokenProp ?? hashToken;

  const [invite, setInvite] = useState<InviteValidation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [deviceMeta, setDeviceMeta] = useState<{ deviceFingerprint: string; deviceName: string; deviceType: string } | null>(null);

  // Form state
  const [restaurantName, setRestaurantName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  useEffect(() => {
    const loadInvite = async () => {
      if (!token) {
        setError('Invite token is missing.');
        setLoading(false);
        return;
      }
      setLoading(true);
      try {
        const res = await fetch(`/api/auth/invite/${encodeURIComponent(token)}`);
        if (res.status === 404 || res.status === 410) {
          const data = await res.json().catch(() => ({}));
          setError(data.error || 'Invite is invalid or has expired.');
          setLoading(false);
          return;
        }
        if (!res.ok) {
          setError('Failed to validate invite.');
          setLoading(false);
          return;
        }
        const data = await res.json();
        setInvite(data);
        // Pre-fill hints
        if (data.restaurantHint) setRestaurantName(data.restaurantHint);
        if (data.ownerEmailHint) setOwnerEmail(data.ownerEmailHint);
      } catch {
        setError('Failed to validate invite.');
      } finally {
        setLoading(false);
      }
    };

    loadInvite();

    // Generate device metadata for the submission
    getDeviceMetadata().then(setDeviceMeta).catch(() => {
      setDeviceMeta({
        deviceFingerprint: crypto.randomUUID().replace(/-/g, '').slice(0, 64),
        deviceName: 'Unknown Device',
        deviceType: 'DESKTOP',
      });
    });
  }, [token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    if (!restaurantName || !ownerName || !ownerEmail || !password || !confirmPassword) {
      setError('All fields are required.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    if (!deviceMeta) {
      setError('Device fingerprint not initialized.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/auth/invite/${encodeURIComponent(token)}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          restaurantName: restaurantName.trim(),
          ownerName: ownerName.trim(),
          ownerEmail: ownerEmail.trim().toLowerCase(),
          password,
          deviceFingerprint: deviceMeta.deviceFingerprint,
          deviceName: deviceMeta.deviceName,
          deviceType: deviceMeta.deviceType,
        }),
      });

      if (res.status === 410 || res.status === 404) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || 'Invite is no longer valid.');
        setSubmitting(false);
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        setError(data.error || 'Failed to submit invite.');
        setSubmitting(false);
        return;
      }

      await res.json();
      setSubmitted(true);
    } catch {
      setError('Failed to submit invite.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogin = () => {
    navigate('/login');
    onComplete?.();
  };

  // ===== LOADING =====
  if (loading) {
    return (
      <div className="min-h-screen bg-[#020617] flex flex-col items-center justify-center gap-4">
        <Loader2 className="animate-spin text-gold-500" size={32} />
        <p className="text-xs uppercase tracking-widest text-slate-500">Validating invite…</p>
      </div>
    );
  }

  // ===== ERROR =====
  if (error && !invite) {
    return (
      <div className="min-h-screen bg-[#020617] flex flex-col items-center justify-center p-6">
        <div className="bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center max-w-md">
          <AlertCircle size={48} className="mx-auto text-red-500 mb-6" />
          <h2 className="text-white font-bold text-lg mb-2">Invite Not Valid</h2>
          <p className="text-slate-400 text-sm mb-6">{error}</p>
          <button
            onClick={handleLogin}
            className="w-full py-3 rounded-xl bg-gold-500 text-slate-950 font-bold text-sm uppercase tracking-widest hover:bg-gold-400 transition-all"
          >
            Go to Sign In
          </button>
        </div>
      </div>
    );
  }

  // ===== SUBMITTED / CONFIRMATION =====
  if (submitted && invite) {
    return (
      <div className="min-h-screen bg-[#020617] flex flex-col items-center justify-center p-6">
        <div className="bg-slate-900 border border-gold-500/30 rounded-2xl p-8 text-center max-w-md">
          <CheckCircle2 size={48} className="mx-auto text-gold-500 mb-6" />
          <h2 className="text-white font-bold text-lg mb-2">Restaurant Registered</h2>
          <p className="text-slate-400 text-sm mb-6">
            Your restaurant <span className="text-white font-bold">{restaurantName}</span> has been created and is pending approval.
          </p>
          <div className="space-y-4 mb-6">
            <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl text-left">
              <div className="flex items-center gap-2 text-[10px] font-black uppercase text-slate-500 mb-2">
                <Mail size={12} /> Pairing Code
              </div>
              <div className="flex items-center justify-between">
                <span className="font-mono text-lg font-bold text-white">{invite.restaurantHint || '—'}</span>
              </div>
            </div>
          </div>
          <p className="text-slate-400 text-[10px] uppercase font-black tracking-widest mb-4">
            Once your SaaS admin approves the onboarding, you will receive a 6-digit OTP. Use it to sign in at:
          </p>
          <button
            onClick={handleLogin}
            className="w-full py-3 rounded-xl bg-gold-500 text-slate-950 font-bold text-sm uppercase tracking-widest hover:bg-gold-400 transition-all"
          >
            Go to Sign In <ArrowRight size={16} />
          </button>
        </div>
      </div>
    );
  }

  // ===== FORM =====
  return (
    <div className="min-h-screen bg-[#020617] flex items-center justify-center p-4 lg:p-6 relative overflow-hidden">
      <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-transparent via-gold-500 to-transparent opacity-30"></div>
      <div className="absolute bottom-0 right-0 w-96 h-96 bg-blue-900/10 rounded-full blur-[128px]"></div>

      <div className="w-full max-w-2xl grid grid-cols-1 lg:grid-cols-2 gap-8 lg:gap-12 items-center relative z-10">
        <div className="hidden lg:flex flex-col justify-center">
          <div className="mb-6 inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-slate-900 border border-slate-800 shadow-2xl text-gold-500">
            <Shield size={32} />
          </div>
          <h1 className="text-4xl lg:text-5xl font-serif font-bold text-white mb-4 leading-tight">
            {invite?.restaurantHint || 'Fireflow'} <br />
            <span className="text-transparent bg-clip-text bg-gradient-to-r from-gold-400 to-gold-600">Owner Setup</span>
          </h1>
          <p className="text-slate-400 text-sm max-w-sm leading-relaxed mb-6">
            Complete your restaurant setup using the invite link provided by your SaaS administrator.
          </p>
          <div className="flex items-center gap-3 text-xs font-medium text-slate-500">
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-900 border border-slate-800">
              <Lock size={12} /> Secure Setup
            </div>
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-slate-900 border border-slate-800">
              <User size={12} /> Owner Account
            </div>
          </div>
        </div>

        <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 p-6 md:p-8 rounded-3xl shadow-2xl w-full max-w-md mx-auto">
          <div className="text-center mb-6">
            <div className="lg:hidden mb-3 inline-flex items-center justify-center w-10 h-10 rounded-xl bg-slate-900 border border-slate-800 text-gold-500">
              <Shield size={20} />
            </div>
            <h2 className="text-white text-lg font-bold tracking-wide">
              {invite ? `Set Up: ${invite.restaurantHint || 'New Restaurant'}` : 'Restaurant Setup'}
            </h2>
            <p className="text-slate-500 text-[9px] uppercase font-black tracking-widest mt-1">
              Owner self-onboarding via invite link
            </p>
          </div>

          {error && (
            <div className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs font-semibold text-red-300 text-center">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-3 mb-5">
            <div>
              <label className="block text-[10px] font-black uppercase text-slate-500 mb-1.5">Restaurant Name</label>
              <input
                type="text"
                value={restaurantName}
                onChange={(e) => { setRestaurantName(e.target.value); setError(null); }}
                placeholder="e.g. Bistro Lahore"
                autoComplete="off"
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500"
              />
            </div>
            <div>
              <label className="block text-[10px] font-black uppercase text-slate-500 mb-1.5">Owner Name</label>
              <input
                type="text"
                value={ownerName}
                onChange={(e) => { setOwnerName(e.target.value); setError(null); }}
                placeholder="e.g. Ahmed Khan"
                autoComplete="name"
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500"
              />
            </div>
            <div>
              <label className="block text-[10px] font-black uppercase text-slate-500 mb-1.5">Owner Email</label>
              <input
                type="email"
                value={ownerEmail}
                onChange={(e) => { setOwnerEmail(e.target.value); setError(null); }}
                placeholder="owner@example.com"
                autoComplete="email"
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500"
              />
            </div>
            <div>
              <label className="block text-[10px] font-black uppercase text-slate-500 mb-1.5">Password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => { setPassword(e.target.value); setError(null); }}
                placeholder="•••••••• (min 8 chars)"
                autoComplete="new-password"
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500"
              />
            </div>
            <div>
              <label className="block text-[10px] font-black uppercase text-slate-500 mb-1.5">Confirm Password</label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => { setConfirmPassword(e.target.value); setError(null); }}
                placeholder="••••••••"
                autoComplete="new-password"
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500"
              />
            </div>
            <button
              type="submit"
              disabled={submitting || !restaurantName || !ownerName || !ownerEmail || !password || !confirmPassword}
              className={`w-full py-3 rounded-xl font-bold uppercase tracking-widest text-sm flex items-center justify-center gap-2 transition-all ${
                restaurantName && ownerName && ownerEmail && password && confirmPassword
                  ? 'bg-gold-500 text-slate-950 hover:bg-gold-400 shadow-lg'
                  : 'bg-slate-800 text-slate-600 cursor-not-allowed'
              }`}
            >
              {submitting ? <Loader2 size={16} className="animate-spin" /> : <span className="flex items-center gap-2">Register Restaurant <ArrowRight size={16} /></span>}
            </button>
          </form>

          <div className="flex items-center justify-between pt-4 border-t border-slate-800">
            <button
              onClick={handleLogin}
              className="text-[10px] font-black uppercase tracking-widest text-slate-500 hover:text-gold-400 transition-colors"
            >
              Already have an account? Sign in
            </button>
          </div>
        </div>
      </div>

      <div className="absolute bottom-4 left-0 w-full flex flex-col items-center pointer-events-none opacity-40 px-4 text-center">
        <div className="flex flex-col items-center gap-1">
          <div className="flex flex-col md:flex-row items-center gap-1 md:gap-2 grayscale brightness-200">
            <span className="text-[8px] md:text-[10px] font-black tracking-[0.2em] text-slate-500 uppercase">Powered By</span>
            <span className="text-xs md:text-sm font-black tracking-widest text-gold-500">{invite?.restaurantHint?.toUpperCase() || 'FIREFLOW POS'}</span>
          </div>
          <div className="flex flex-col items-center">
            <span className="text-[8px] md:text-[9px] text-slate-500 font-bold tracking-wider">© 2026 Cravex Solutions. All rights reserved.</span>
            <span className="text-[7px] md:text-[8px] text-slate-600 font-mono mt-0.5">SECURE TERMINAL V2.5.0-CRAVEX</span>
          </div>
        </div>
      </div>
    </div>
  );
};

export default InviteSetupView;
