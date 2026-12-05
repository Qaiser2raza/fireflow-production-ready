import React, { useState, useEffect } from 'react';
import { Shield, ArrowRight, Lock, User, Store } from 'lucide-react';
import { getTrustedDeviceFingerprint, getDeviceName } from '../../shared/lib/deviceFingerprint';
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

export const LoginView: React.FC<LoginViewProps> = ({ onLogin, restaurantName, onCreateNew }) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [deviceFingerprint, setDeviceFingerprint] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [selection, setSelection] = useState<{ restaurants: RestaurantChoice[]; selectionToken: string } | null>(null);

  useEffect(() => {
    getTrustedDeviceFingerprint().then(setDeviceFingerprint).catch(() => setDeviceFingerprint(null));
  }, []);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (isProcessing || !email.trim() || !password) return;

    setIsProcessing(true);
    setError(false);
    try {
      const result = await onLogin({
        email: email.trim(),
        password,
        ...(deviceFingerprint ? { device_fingerprint: deviceFingerprint, device_name: getDeviceName() } : {}),
      });

      if (result && typeof result === 'object' && result.requiresRestaurantSelection) {
        setSelection({ restaurants: result.restaurants, selectionToken: result.selectionToken });
        setPassword('');
        setIsProcessing(false);
        return;
      }

      if (result === false) {
        throw new Error('Login failed');
      }
    } catch (err) {
      console.error('Login component error:', err);
      setError(true);
      setPassword('');
      setIsProcessing(false);
      return;
    }

    setTimeout(() => {
      setIsProcessing(false);
    }, 500);
  };

  const handleRestaurantSelect = async (restaurantId: string) => {
    if (!selection || isProcessing) return;

    setIsProcessing(true);
    setError(false);
    try {
      const result = await onLogin({
        email: email.trim(),
        selection_token: selection.selectionToken,
        restaurant_id: restaurantId,
        ...(deviceFingerprint ? { device_fingerprint: deviceFingerprint, device_name: getDeviceName() } : {}),
      });

      if (result && typeof result === 'object' && result.requiresRestaurantSelection) {
        setSelection({ restaurants: result.restaurants, selectionToken: result.selectionToken });
        setIsProcessing(false);
        return;
      }
      if (result === false) {
        throw new Error('Restaurant selection failed');
      }
      setSelection(null);
    } catch (err) {
      console.error('Restaurant selection error:', err);
      setError(true);
      setSelection(null);
      setIsProcessing(false);
    }
  };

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

        <div className="bg-slate-900/80 backdrop-blur-xl border border-slate-800 p-6 md:p-6 rounded-3xl shadow-2xl w-full max-w-md mx-auto">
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
                onClick={() => { setSelection(null); setError(false); }}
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
                  Invalid email or password.
                </div>
              )}

              <div className="space-y-3 mb-5">
                <input
                  type="email"
                  value={email}
                  onChange={(e) => { setEmail(e.target.value); setError(false); }}
                  placeholder="Email address"
                  autoComplete="email"
                  className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500"
                />
                <input
                  type="password"
                  value={password}
                  onChange={(e) => { setPassword(e.target.value); setError(false); }}
                  placeholder="Password"
                  autoComplete="current-password"
                  className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500"
                />
              </div>

              <button
                type="submit"
                disabled={!email.trim() || !password || isProcessing}
                className={`w-full py-3 rounded-xl font-bold uppercase tracking-widest text-sm flex items-center justify-center gap-2 transition-all ${
                  email.trim() && password
                    ? 'bg-gold-500 text-slate-950 hover:bg-gold-400 shadow-lg'
                    : 'bg-slate-800 text-slate-600 cursor-not-allowed'
                }`}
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
};
