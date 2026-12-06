// src/auth/components/FastPinSetupModal.tsx
// Optional Fast PIN Setup Modal — called after login on an ACTIVE device
// or from Profile/Security menu. Calls POST /api/auth/setup-pin.

import React, { useState, useEffect } from 'react';
import { ArrowRight, X, Loader2 } from 'lucide-react';
import { fetchWithAuth } from '../../shared/lib/authInterceptor';
import { getTrustedDeviceFingerprint } from '../../shared/lib/deviceFingerprint';
import { useAppContext } from '../../client/contexts/AppContext';

interface FastPinSetupModalProps {
  open: boolean;
  onClose: () => void;
  onSuccess?: () => void;
}

export const FastPinSetupModal: React.FC<FastPinSetupModalProps> = ({ open, onClose, onSuccess }) => {
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deviceFingerprint, setDeviceFingerprint] = useState<string | null>(null);
  const { addNotification } = useAppContext();

  useEffect(() => {
    if (open) {
      getTrustedDeviceFingerprint().then(setDeviceFingerprint).catch(() => setDeviceFingerprint(null));
      setPin('');
      setConfirmPin('');
      setError(null);
    }
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pin || !confirmPin) {
      setError('Please enter PIN in both fields.');
      return;
    }
    if (pin !== confirmPin) {
      setError('PINs do not match.');
      return;
    }
    if (!/^\d{4,6}$/.test(pin)) {
      setError('PIN must be 4–6 digits.');
      return;
    }
    if (!deviceFingerprint) {
      setError('Device fingerprint not available.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetchWithAuth('/api/auth/setup-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin, deviceFingerprint }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data.code === 'DEVICE_NOT_ACTIVE') {
          setError('Your device is not active. Contact your restaurant admin.');
        } else if (data.code === 'DEVICE_ASSIGNED_TO_OTHER_USER') {
          setError('This device is assigned to another user.');
        } else {
          setError(data.error || 'Failed to set up PIN.');
        }
        setSubmitting(false);
        return;
      }

      setSubmitting(false);
      onClose();
      onSuccess?.();
      addNotification('success', 'Fast PIN set up. You can now use PIN fast-switching on this terminal.');
    } catch {
      setError('Failed to set up PIN.');
      setSubmitting(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm" onClick={onClose}>
      <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 md:p-8 w-full max-w-md shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-6">
          <h2 className="text-white font-bold text-lg">Set Up Fast PIN</h2>
          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-white transition-colors"
          >
            <X size={20} />
          </button>
        </div>

        <p className="text-slate-400 text-sm mb-6">
          Create a 4–6 digit Fast PIN for quick staff switching on this terminal.
        </p>

        {error && (
          <div className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs font-semibold text-red-300">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="block text-[10px] font-black uppercase text-slate-500 mb-1.5">Fast PIN (4–6 digits)</label>
            <input
              type="password"
              value={pin}
              onChange={(e) => { setPin(e.target.value.replace(/\D/g, '')); setError(null); }}
              maxLength={6}
              placeholder="••••••"
              autoComplete="new-password"
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500 text-center font-mono tracking-widest"
            />
          </div>
          <div>
            <label className="block text-[10px] font-black uppercase text-slate-500 mb-1.5">Confirm PIN</label>
            <input
              type="password"
              value={confirmPin}
              onChange={(e) => { setConfirmPin(e.target.value.replace(/\D/g, '')); setError(null); }}
              maxLength={6}
              placeholder="••••••"
              autoComplete="new-password"
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-4 py-3 text-sm text-white outline-none focus:border-gold-500 text-center font-mono tracking-widest"
            />
          </div>
          <button
            type="submit"
            disabled={submitting || !pin || !confirmPin || pin !== confirmPin || !/^\d{4,6}$/.test(pin)}
            className="w-full py-3 rounded-xl font-bold text-sm bg-gold-500 text-slate-950 hover:bg-gold-400 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
          >
            {submitting ? <Loader2 size={16} className="animate-spin" /> : <span className="flex items-center gap-2">Set Up PIN <ArrowRight size={16} /></span>}
          </button>
        </form>

        <p className="mt-4 text-[10px] text-slate-500 font-bold uppercase tracking-widest">
          Optional — skip to continue without Fast PIN.
        </p>
      </div>
    </div>
  );
};
