import React, { useState, useEffect } from 'react';
import { Delete, Shield, UserCheck, X, AlertTriangle } from 'lucide-react';
import {
  getTrustedDeviceFingerprint,
  getDeviceName,
  getCachedTerminalRoster,
  isTerminalTrusted,
  syncTerminalTrust,
  type TrustedStaffMember,
} from '../../shared/lib/deviceFingerprint';

interface StaffPinSwitcherModalProps {
  open: boolean;
  restaurantId: string;
  currentStaffEmail?: string;
  onClose: () => void;
  onSwitched: (loginResponseData: any) => void;
}

export const StaffPinSwitcherModal: React.FC<StaffPinSwitcherModalProps> = ({
  open,
  restaurantId,
  currentStaffEmail,
  onClose,
  onSwitched,
}) => {
  const [roster, setRoster] = useState<TrustedStaffMember[]>([]);
  const [selectedEmail, setSelectedEmail] = useState(currentStaffEmail || '');
  const [pin, setPin] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPin('');
    setErrorMessage(null);
    const cached = getCachedTerminalRoster(restaurantId);
    setRoster(cached);
    if (!selectedEmail && cached[0]?.email) {
      setSelectedEmail(cached[0].email);
    }
    syncTerminalTrust(restaurantId).then((status) => {
      setRoster(status.staff_roster || []);
      if (!selectedEmail && status.staff_roster?.[0]?.email) {
        setSelectedEmail(status.staff_roster[0].email);
      }
    });
  }, [open, restaurantId]);

  if (!open) return null;

  const trusted = isTerminalTrusted(restaurantId);

  const submitPinSwitch = async (pinValue: string) => {
    if (submitting || !selectedEmail.trim() || pinValue.length !== 6) return;
    setSubmitting(true);
    setErrorMessage(null);

    try {
      const fingerprint = await getTrustedDeviceFingerprint();
      if (!fingerprint || !isTerminalTrusted(restaurantId)) {
        setErrorMessage('This browser is not a trusted terminal.');
        setSubmitting(false);
        return;
      }

      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          email: selectedEmail.trim().toLowerCase(),
          pin: pinValue,
          device_fingerprint: fingerprint,
          device_name: getDeviceName(),
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (data?.code === 'PIN_EXPIRED') {
          setErrorMessage('This PIN has expired and cannot be used. Request a new PIN from FireFlow support.');
        } else {
          setErrorMessage(data?.error || 'Invalid credentials');
        }
        setPin('');
        setSubmitting(false);
        return;
      }

      onSwitched(data);
      onClose();
    } catch (err: any) {
      setErrorMessage(err?.message || 'Switch failed');
      setPin('');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDigit = (d: string) => {
    if (submitting || pin.length >= 6) return;
    const next = pin + d;
    setPin(next);
    setErrorMessage(null);
    if (next.length === 6) {
      void submitPinSwitch(next);
    }
  };

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
      <div className="bg-slate-900 border border-slate-800 rounded-3xl w-full max-w-md p-6 shadow-2xl">
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-gold-500/10 text-gold-400 border border-gold-500/30">
              <UserCheck size={18} />
            </div>
            <div>
              <h3 className="text-white font-bold text-base">Switch Staff (PIN)</h3>
              <p className="text-[10px] uppercase tracking-widest text-slate-500 font-bold">Trusted Terminal Fast-Auth</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-500 hover:text-white hover:bg-slate-800 transition-colors"
          >
            <X size={18} />
          </button>
        </div>

        {!trusted ? (
          <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs flex items-start gap-2.5">
            <AlertTriangle size={16} className="shrink-0 mt-0.5" />
            <span>
              This terminal is not trusted. An owner or manager must enable <strong>Trust this terminal</strong> in Settings &rarr; Trusted Terminals first.
            </span>
          </div>
        ) : (
          <>
            {errorMessage && (
              <div className="mb-4 p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300 text-xs font-semibold">
                {errorMessage}
              </div>
            )}

            <div className="mb-4">
              <label className="block text-[10px] font-black uppercase tracking-widest text-slate-500 mb-1.5">
                Staff Member
              </label>
              {roster.length > 0 ? (
                <select
                  value={selectedEmail}
                  onChange={(e) => { setSelectedEmail(e.target.value); setPin(''); setErrorMessage(null); }}
                  className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2.5 text-sm text-white outline-none focus:border-gold-500"
                >
                  {roster.map((m) => (
                    <option key={m.id} value={m.email || ''}>
                      {m.name} ({m.role})
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="email"
                  value={selectedEmail}
                  onChange={(e) => { setSelectedEmail(e.target.value); setErrorMessage(null); }}
                  placeholder="Staff email"
                  className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2.5 text-sm text-white outline-none focus:border-gold-500"
                />
              )}
            </div>

            <div className="mb-5 flex justify-center gap-2.5 h-8 items-center">
              {[...Array(6)].map((_, idx) => (
                <div
                  key={idx}
                  className={`w-3 h-3 rounded-full transition-all ${
                    idx < pin.length ? 'bg-gold-500 scale-110' : 'bg-slate-800'
                  } ${errorMessage ? 'bg-red-500' : ''}`}
                />
              ))}
            </div>

            <div className="grid grid-cols-3 gap-2 max-w-[240px] mx-auto mb-4">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((digit) => (
                <button
                  key={digit}
                  type="button"
                  onClick={() => handleDigit(digit)}
                  disabled={submitting}
                  className="aspect-square rounded-2xl bg-slate-800 hover:bg-slate-700 text-white text-lg font-mono font-bold transition-all active:scale-95"
                >
                  {digit}
                </button>
              ))}
              <div className="flex items-center justify-center">
                <Shield size={16} className="text-slate-600" />
              </div>
              <button
                type="button"
                onClick={() => handleDigit('0')}
                disabled={submitting}
                className="aspect-square rounded-2xl bg-slate-800 hover:bg-slate-700 text-white text-lg font-mono font-bold transition-all active:scale-95"
              >
                0
              </button>
              <button
                type="button"
                onClick={() => { setPin((p) => p.slice(0, -1)); setErrorMessage(null); }}
                disabled={submitting}
                className="aspect-square rounded-2xl bg-slate-800/60 hover:bg-red-900/30 text-slate-400 hover:text-red-300 flex items-center justify-center transition-all"
              >
                <Delete size={18} />
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
