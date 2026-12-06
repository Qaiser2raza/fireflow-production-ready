// src/auth/views/HqLoginView.tsx
// Dedicated SaaS HQ Control Plane login — isolated from restaurant POS login.
// Only SUPER_ADMIN role may authenticate here.

import React, { useState, useEffect, useCallback } from 'react';
import { Shield, ArrowRight, Loader2, Building2 } from 'lucide-react';
import type { LoginResult } from '../../shared/types';
import { useAppContext } from '../../client/contexts/AppContext';
import { getTrustedDeviceFingerprint } from '../../shared/lib/deviceFingerprint';

interface HqLoginViewProps {
  onLogin: (credentials: {
    email: string;
    password?: string;
    device_fingerprint?: string;
    device_name?: string;
    deviceType?: string;
  }) => Promise<LoginResult | void> | void;
}

export const HqLoginView: React.FC<HqLoginViewProps> = ({ onLogin }) => {
  const { currentUser, logout } = useAppContext();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [deviceFingerprint, setDeviceFingerprint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);

  // Initialize device fingerprint for HQ device governance bypass
  useEffect(() => {
    const init = async () => {
      const fp = await getTrustedDeviceFingerprint();
      setDeviceFingerprint(fp);
    };
    init();
  }, []);

  // If a non-SUPER_ADMIN is already authenticated, log them out and show an error.
  // HQ is strictly restricted to System Administrators.
  useEffect(() => {
    if (currentUser && currentUser.role !== 'SUPER_ADMIN') {
      logout();
      setError('This portal is restricted to System Administrators.');
    }
  }, [currentUser, logout]);

  const handleSubmit = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault();
      if (isProcessing || !email.trim() || !password) return;
      setIsProcessing(true);
      setError(null);
      try {
        const result = await onLogin({
          email: email.trim(),
          password,
          ...(deviceFingerprint ? { device_fingerprint: deviceFingerprint } : {}),
        });
        if (result === false || (result && typeof result === 'object' && 'error' in (result as any))) {
          setError((result as any).error || 'Login failed');
          setIsProcessing(false);
          return;
        }
      } catch (err: any) {
        setError(err.message || 'HQ login failed');
        setIsProcessing(false);
        return;
      }
      setTimeout(() => setIsProcessing(false), 500);
    },
    [email, password, isProcessing, onLogin]
  );

  return (
    <div className="min-h-screen bg-[#020617] flex items-center justify-center p-4 relative overflow-hidden">
      <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-transparent via-gold-500 to-transparent opacity-30"></div>

      <div className="w-full max-w-md relative z-10">
        <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 p-8 md:p-12 rounded-3xl shadow-2xl w-full">
          <div className="text-center mb-8">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-slate-900 border border-gold-500/30 shadow-2xl text-gold-500 mx-auto mb-4">
              <Shield size={32} />
            </div>
            <div className="w-12 h-12 rounded-xl bg-gold-500/10 border border-gold-500/20 flex items-center justify-center text-gold-500 mx-auto mb-4">
              <Building2 size={28} />
            </div>
            <h1 className="text-3xl font-serif font-bold text-white mb-2 leading-tight">
              FireFlow <span className="text-gold-400">HQ</span>
            </h1>
            <p className="text-slate-400 text-sm">SaaS Control Plane — System Admin Access</p>
          </div>

          {error && (
            <div className="mb-6 p-3 rounded-xl bg-red-900/20 border border-red-500/30 text-red-400 text-xs font-bold uppercase tracking-widest">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-[10px] font-black uppercase text-slate-500 mb-2">System Admin Email</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500 placeholder:text-slate-600"
                placeholder="admin@fireflow.example"
              />
            </div>
            <div>
              <label className="block text-[10px] font-black uppercase text-slate-500 mb-2">Control Plane Password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500 placeholder:text-slate-600"
                placeholder="••••••••"
              />
            </div>
            <button
              type="submit"
              disabled={isProcessing}
              className="w-full px-6 py-3 rounded-xl text-sm font-black bg-gold-500 hover:bg-gold-600 text-black transition-all disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {isProcessing ? <Loader2 size={16} className="animate-spin" /> : <ArrowRight size={16} />}
              Enter Control Plane
            </button>
          </form>

          <p className="mt-6 text-center text-[10px] text-slate-500">
            Restricted to SUPER_ADMIN role. Restaurant owners and staff cannot access this portal.
          </p>
        </div>
      </div>
    </div>
  );
};
