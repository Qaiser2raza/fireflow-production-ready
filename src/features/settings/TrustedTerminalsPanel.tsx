import React, { useState, useEffect, useCallback } from 'react';
import {
  Monitor, RefreshCw, Shield, CheckCircle2, XCircle, Trash2,
  Plus, Copy, Loader2, AlertTriangle,
} from 'lucide-react';
import { fetchWithAuth } from '../../shared/lib/authInterceptor';
import { useAppContext } from '../../client/contexts/AppContext';
import {
  getTrustedDeviceFingerprint,
  getDeviceName,
  setTerminalTrustState,
} from '../../shared/lib/deviceFingerprint';

interface TerminalRecord {
  id: string;
  restaurant_id: string;
  device_fingerprint: string;
  device_name: string;
  trusted_by: string;
  trusted_by_name: string | null;
  device_status: 'PENDING' | 'ACTIVE' | 'REVOKED';
  last_used_at: string | null;
  created_at: string;
  device_mode?: string | null;
}

interface PairingTokenResult {
  pairingToken: string;
  expiresAt: string;
}

export const TrustedTerminalsPanel: React.FC = () => {
  const { currentUser, addNotification } = useAppContext();
  const [terminals, setTerminals] = useState<TerminalRecord[]>([]);
  const [currentFingerprint, setCurrentFingerprint] = useState<string | null>(null);
  const [terminalName, setTerminalName] = useState<string>(() => getDeviceName());
  const [loading, setLoading] = useState(true);
  const [trusting, setTrusting] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const [pairingResult, setPairingResult] = useState<PairingTokenResult | null>(null);

  const loadTerminals = useCallback(async () => {
    setLoading(true);
    try {
      const fp = await getTrustedDeviceFingerprint();
      setCurrentFingerprint(fp);
      const res = await fetchWithAuth('/api/terminals');
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to load trusted terminals');
      }
      const data = await res.json();
      const list: TerminalRecord[] = Array.isArray(data?.terminals) ? data.terminals : [];
      setTerminals(list);

      if (currentUser?.restaurant_id && fp) {
        const selfActive = list.some(
          (t) => t.device_fingerprint === fp && t.device_status === 'ACTIVE'
        );
        setTerminalTrustState(currentUser.restaurant_id, selfActive);
      }
    } catch (err: any) {
      addNotification('error', `Failed to load terminals: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }, [addNotification, currentUser?.restaurant_id]);

  useEffect(() => {
    loadTerminals();
  }, [loadTerminals]);

  const activeCount = terminals.filter((t) => t.device_status === 'ACTIVE').length;
  const pendingCount = terminals.filter((t) => t.device_status === 'PENDING').length;

  const handleTrustThisTerminal = async () => {
    if (!currentFingerprint || trusting) return;
    setTrusting(true);
    try {
      const res = await fetchWithAuth('/api/terminals/trust', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device_fingerprint: currentFingerprint,
          device_name: terminalName.trim() || getDeviceName(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to trust terminal');
      }
      if (currentUser?.restaurant_id) {
        setTerminalTrustState(
          currentUser.restaurant_id,
          true,
          Array.isArray(data?.staff_roster) ? data.staff_roster : undefined
        );
      }
      addNotification('success', 'This browser is now a trusted POS terminal.');
      await loadTerminals();
    } catch (err: any) {
      addNotification('error', err.message || 'Failed to trust terminal');
    } finally {
      setTrusting(false);
    }
  };

  const handleApprovePending = async (terminal: TerminalRecord) => {
    if (trusting) return;
    setTrusting(true);
    try {
      const res = await fetchWithAuth('/api/terminals/trust', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device_fingerprint: terminal.device_fingerprint,
          device_name: terminal.device_name,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to approve device');
      }
      addNotification('success', `Device "${terminal.device_name}" approved.`);
      await loadTerminals();
    } catch (err: any) {
      addNotification('error', `Approve failed: ${err.message}`);
    } finally {
      setTrusting(false);
    }
  };

  const handleRevokeTerminal = async (terminal: TerminalRecord) => {
    if (revokingId) return;
    setRevokingId(terminal.id);
    try {
      const res = await fetchWithAuth(`/api/terminals/${terminal.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Failed to revoke terminal');
      }
      if (currentUser?.restaurant_id && terminal.device_fingerprint === currentFingerprint) {
        setTerminalTrustState(currentUser.restaurant_id, false, []);
      }
      addNotification('success', 'Terminal trust revoked.');
      await loadTerminals();
    } catch (err: any) {
      addNotification('error', `Revoke failed: ${err.message}`);
    } finally {
      setRevokingId(null);
    }
  };

  const handleGeneratePairingToken = async () => {
    if (pairing) return;
    setPairing(true);
    try {
      const res = await fetchWithAuth('/api/terminals/pairing-token', {
        method: 'POST',
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data.code === 'DEVICE_LIMIT_REACHED') {
          addNotification('error', 'Device limit reached. Increase max devices or revoke an existing device.');
        } else {
          addNotification('error', data.error || 'Failed to generate pairing token');
        }
        return;
      }
      const data: PairingTokenResult = await res.json();
      setPairingResult(data);
      addNotification('success', 'Pairing token generated. Share it with the device to enroll.');
      await loadTerminals();
    } catch (err: any) {
      addNotification('error', err.message || 'Failed to generate pairing token');
    } finally {
      setPairing(false);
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

  const formatDate = (date: string | null) => {
    if (!date) return 'Never';
    return new Date(date).toLocaleString();
  };

  const currentTerminal = currentFingerprint
    ? terminals.find((t) => t.device_fingerprint === currentFingerprint && t.device_status === 'ACTIVE')
    : undefined;

  return (
    <div className="p-6 space-y-6 overflow-y-auto h-full">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-black text-white uppercase tracking-tight">Trusted Terminals</h2>
          <p className="text-[10px] text-slate-500 font-bold uppercase tracking-widest mt-1">
            Manage restaurant devices, seat quotas, and pairing tokens
          </p>
        </div>
        <button
          type="button"
          onClick={loadTerminals}
          className="p-2.5 bg-slate-900 border border-slate-800 rounded-xl text-slate-400 hover:text-white transition-all"
          title="Refresh terminals"
        >
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* Quota Summary */}
      <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-5">
        <div className="flex items-center justify-between mb-3">
          <span className="text-white font-bold text-sm">Device Seats</span>
          <span className="text-[10px] font-black text-slate-500 uppercase tracking-widest">
            {activeCount} Active{pendingCount > 0 ? ` Â· {pendingCount} Pending` : ''}
          </span>
        </div>
        <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
          <div
            className="h-full rounded-full bg-gold-500 transition-all duration-500"
            style={{ width: `${Math.min((activeCount / Math.max(activeCount + pendingCount, 1)) * 100, 100)}%` }}
          />
        </div>
        <p className="text-[10px] text-slate-500 font-black mt-1 uppercase tracking-tighter">
          Active terminals for this restaurant
        </p>
      </div>

      {/* Pairing Token Generation */}
      <div className="bg-slate-900/70 border border-slate-800 rounded-2xl p-5">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h3 className="text-white font-bold text-sm">Generate Pairing Token</h3>
            <p className="text-[10px] text-slate-500 font-black uppercase tracking-widest mt-1">
              15-minute single-use enrollment token for new tablets/PCs
            </p>
          </div>
          {pairingResult && (
            <button
              onClick={() => copyToClipboard(pairingResult.pairingToken)}
              className="p-2 rounded-lg border border-gold-500/30 text-gold-400 hover:text-gold-300 hover:border-gold-500 transition-all"
              title="Copy pairing token"
            >
              <Copy size={16} />
            </button>
          )}
        </div>
        {pairingResult && (
          <div className="flex items-center gap-3 bg-slate-950/60 border border-gold-500/30 rounded-xl px-4 py-3">
            <span className="flex-1 font-mono text-sm font-bold text-gold-400 select-all" title={pairingResult.pairingToken}>
              {pairingResult.pairingToken}
            </span>
            <p className="text-[10px] text-slate-500 font-black uppercase tracking-tighter">
              Expires {new Date(pairingResult.expiresAt).toLocaleString([], { hour: '2-digit', minute: '2-digit' })}
            </p>
          </div>
        )}
        <button
          onClick={handleGeneratePairingToken}
          disabled={pairing}
          className="mt-4 w-full py-2 rounded-xl text-xs font-black bg-gold-500 hover:bg-gold-400 text-slate-950 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
        >
          {pairing ? <Loader2 size={14} className="animate-spin" /> : <><Plus size={14} /> Generate Token</>}
        </button>
      </div>

      {/* Current browser card */}
      <div className="p-5 bg-slate-900/70 border border-slate-800 rounded-2xl space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className={`p-2.5 rounded-xl border ${currentTerminal ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400' : 'bg-amber-500/10 border-amber-500/30 text-amber-400'}`}>
              <Shield size={18} />
            </div>
            <div>
              <div className="text-sm font-bold text-white flex items-center gap-2">
                Current Browser Terminal
                {currentTerminal ? (
                  <span className="px-2 py-0.5 text-[10px] font-black uppercase rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                    Trusted
                  </span>
                ) : (
                  <span className="px-2 py-0.5 text-[10px] font-black uppercase rounded-full bg-slate-800 text-slate-400 border border-slate-700">
                    Untrusted
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-0.5 font-mono">
                Fingerprint: {currentFingerprint ? `${currentFingerprint.slice(0, 16)}â€¦` : 'Unavailable'}
              </p>
            </div>
          </div>

          {!currentTerminal && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={terminalName}
                onChange={(e) => setTerminalName(e.target.value)}
                placeholder="Terminal name (e.g. Front Counter 1)"
                className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-white outline-none focus:border-gold-500 w-60"
              />
              <button
                type="button"
                onClick={handleTrustThisTerminal}
                disabled={trusting || !currentFingerprint}
                className="px-4 py-2 rounded-xl bg-gold-500 hover:bg-gold-400 text-slate-950 font-black text-xs uppercase tracking-widest disabled:opacity-50 transition-all"
              >
                {trusting ? 'Trustingâ€¦' : 'Trust this terminal'}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Terminal list */}
      {loading ? (
        <div className="space-y-3">
          {[1, 2].map((i) => (
            <div key={i} className="h-20 bg-slate-900/50 rounded-xl animate-pulse border border-slate-800" />
          ))}
        </div>
      ) : terminals.length === 0 ? (
        <div className="p-8 text-center bg-slate-900/40 border border-slate-800 rounded-2xl text-slate-500 text-xs uppercase tracking-widest font-bold">
          No terminals registered for this restaurant yet.
        </div>
      ) : (
        <div className="space-y-3">
          {terminals.map((t) => {
            const isCurrent = t.device_fingerprint === currentFingerprint;
            const isActive = t.device_status === 'ACTIVE';
            const isPending = t.device_status === 'PENDING';
            return (
              <div
                key={t.id}
                className="p-4 bg-slate-900/60 border border-slate-800 rounded-2xl flex flex-wrap items-center justify-between gap-4"
              >
                <div className="flex items-start gap-3 min-w-0">
                  <div className={`p-2.5 rounded-xl border ${isActive ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400' : isPending ? 'bg-amber-500/10 border-amber-500/30 text-amber-400' : 'bg-slate-950 border-slate-800 text-slate-300'}`}>
                    <Monitor size={18} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-bold text-white truncate">{t.device_name}</span>
                      {isCurrent && (
                        <span className="px-2 py-0.5 text-[9px] font-black uppercase rounded-full bg-gold-500/15 text-gold-400 border border-gold-500/30">
                          This browser
                        </span>
                      )}
                      {isActive ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[9px] font-black uppercase rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                          <CheckCircle2 size={10} /> ACTIVE
                        </span>
                      ) : isPending ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[9px] font-black uppercase rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/30">
                          <AlertTriangle size={10} /> PENDING
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[9px] font-black uppercase rounded-full bg-red-500/15 text-red-400 border border-red-500/30">
                          <XCircle size={10} /> REVOKED
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-400 mt-1">
                      Trusted by: <span className="text-slate-200">{t.trusted_by_name || 'Manager'}</span> Â· Last used: {formatDate(t.last_used_at)} Â· ID: <span className="font-mono">{t.device_fingerprint.slice(0, 12)}â€¦</span>
                    </p>
                  </div>
                </div>

                <div className="flex gap-2">
                  {isPending && (
                    <button
                      type="button"
                      onClick={() => handleApprovePending(t)}
                      disabled={trusting || revokingId === t.id}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 text-xs font-bold uppercase tracking-wider disabled:opacity-50 transition-all"
                    >
                      <CheckCircle2 size={12} /> Approve
                    </button>
                  )}
                  {isActive && (
                    <button
                      type="button"
                      onClick={() => handleRevokeTerminal(t)}
                      disabled={revokingId === t.id}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-300 text-xs font-bold uppercase tracking-wider disabled:opacity-50 transition-all"
                    >
                      <Trash2 size={14} />
                      {revokingId === t.id ? 'Revokingâ€¦' : 'Revoke'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
