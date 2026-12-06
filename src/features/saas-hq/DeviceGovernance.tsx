// src/features/saas-hq/DeviceGovernance.tsx
// Mission 011 Step 2 — SaaS Control Panel: Global Device Governance + Seat Quotas
// Follows SuperAdminView.tsx styling: bg-[#020617], slate-900/950, gold-500 accents.

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Smartphone, Tablet, Monitor, Shield, Plus, Copy, Loader2,
  RefreshCw, AlertTriangle, CheckCircle2, Trash2, Link, Pencil,
} from 'lucide-react';
import {
  listDevices,
  approveDevice,
  revokeDevice,
  setDeviceLimit,
  generatePairingToken,
  type DeviceRow,
} from './saasHqApi';

const SELECT_CLASS = 'bg-slate-950/60 border border-slate-800 rounded-xl px-4 py-3 text-white text-sm outline-none focus:border-gold-500/50 transition-all';
const BUTTON_PRIMARY = 'px-6 py-3 rounded-xl text-sm font-black bg-gold-500 hover:bg-gold-600 text-black transition-all disabled:opacity-50 flex items-center gap-2';
const BUTTON_GHOST = 'px-3 py-2 rounded-xl text-sm font-bold text-slate-400 hover:text-white border border-slate-800 hover:border-slate-700 transition-all';
const BUTTON_SUCCESS = 'px-3 py-2 rounded-xl text-sm font-black bg-emerald-500 hover:bg-emerald-600 text-black transition-all disabled:opacity-50 flex items-center gap-1.5';
const BUTTON_DANGER = 'px-3 py-2 rounded-xl text-sm font-black bg-red-500 hover:bg-red-600 text-black transition-all disabled:opacity-50 flex items-center gap-1.5';

const STATUS_CONFIG: Record<string, { label: string; color: string }> = {
  PENDING: { label: 'PENDING', color: 'text-amber-400 bg-amber-500/10 border-amber-500/20' },
  ACTIVE: { label: 'ACTIVE', color: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20' },
  REVOKED: { label: 'REVOKED', color: 'text-red-400 bg-red-500/10 border-red-500/20' },
};

const MODE_CONFIG: Record<string, { label: string; icon: React.ElementType }> = {
  SHARED_TERMINAL: { label: 'Shared', icon: Monitor },
  PERSONAL_DEVICE: { label: 'Personal', icon: Smartphone },
};

const TYPE_ICONS: Record<string, React.ElementType> = {
  DESKTOP: Monitor,
  TABLET: Tablet,
  MOBILE: Smartphone,
};

export interface DeviceGovernanceProps {
  onRefresh?: () => void;
}

export const DeviceGovernance: React.FC<DeviceGovernanceProps> = ({ onRefresh }) => {
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approving, setApproving] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [editingLimit, setEditingLimit] = useState<string | null>(null);
  const [pairing, setPairing] = useState<string | null>(null);
  const [pairingResult, setPairingResult] = useState<{ token: string; expiresAt: string; restaurantName: string } | null>(null);

  // Filters
  const [restaurantFilter, setRestaurantFilter] = useState('all'); // 'all' or restaurantId
  const [statusFilter, setStatusFilter] = useState('ALL'); // ALL | PENDING | ACTIVE | REVOKED

  // Per-restaurant limit edit state
  const [limitValue, setLimitValue] = useState<Record<string, number>>({});

  const fetchDevices = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await listDevices();
      setDevices(data);
      // Initialize limit values per restaurant
      const next: Record<string, number> = {};
      data.forEach((d) => {
        if (!next[d.restaurantId]) next[d.restaurantId] = d.maxDevices;
      });
      setLimitValue(next);
    } catch (err: any) {
      setError(err.message || 'Failed to load devices');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchDevices();
  }, [fetchDevices]);

  const filteredDevices = useMemo(() => {
    return devices.filter((d) => {
      const matchRestaurant = restaurantFilter === 'all' || d.restaurantId === restaurantFilter;
      const matchStatus = statusFilter === 'ALL' || d.deviceStatus === statusFilter;
      return matchRestaurant && matchStatus;
    });
  }, [devices, restaurantFilter, statusFilter]);

  // Unique restaurants for filter dropdown
  const restaurants = useMemo(() => {
    const map = new Map<string, string>();
    devices.forEach((d) => {
      if (d.restaurantId && d.restaurantName) {
        map.set(d.restaurantId, d.restaurantName);
      }
    });
    return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
  }, [devices]);

  const handleApprove = async (deviceId: string) => {
    setApproving(deviceId);
    try {
      await approveDevice(deviceId);
      setApproving(null);
      await fetchDevices();
      onRefresh?.();
    } catch (err: any) {
      setApproving(null);
      setError(err.message || 'Failed to approve device');
    }
  };

  const handleRevoke = async (deviceId: string) => {
    if (!window.confirm('Revoke this device? This will free its seat quota.')) return;
    setRevoking(deviceId);
    try {
      await revokeDevice(deviceId);
      setRevoking(null);
      await fetchDevices();
      onRefresh?.();
    } catch (err: any) {
      setRevoking(null);
      setError(err.message || 'Failed to revoke device');
    }
  };

  const handleSaveLimit = async (restaurantId: string) => {
    const val = limitValue[restaurantId];
    if (!val || val < 1) {
      setError('Max devices must be at least 1');
      return;
    }
    setEditingLimit(restaurantId);
    try {
      await setDeviceLimit(restaurantId, val);
      setEditingLimit(null);
      await fetchDevices();
      onRefresh?.();
    } catch (err: any) {
      setEditingLimit(null);
      setError(err.message || 'Failed to update device limit');
    }
  };

  const handleGeneratePairingToken = async (restaurantId: string) => {
    setPairing(restaurantId);
    try {
      const result = await generatePairingToken(restaurantId);
      const r = restaurants.find((x) => x.id === restaurantId);
      setPairingResult({ token: result.pairingToken, expiresAt: result.expiresAt, restaurantName: r?.name || 'Unknown' });
      setPairing(null);
    } catch (err: any) {
      setPairing(null);
      setError(err.message || 'Failed to generate pairing token');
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

  const formatDate = (iso: string | null | undefined): string => {
    if (!iso) return '—';
    return new Date(iso).toLocaleString(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  };

  const statusPill = (status: string) => {
    const config = STATUS_CONFIG[status] || STATUS_CONFIG.PENDING;
    return (
      <span className={`px-2.5 py-1 rounded-lg text-[9px] font-black tracking-widest uppercase border ${config.color}`}>
        {config.label}
      </span>
    );
  };

  const modeBadge = (mode: string | null) => {
    const config = MODE_CONFIG[mode || 'SHARED_TERMINAL'] || MODE_CONFIG.SHARED_TERMINAL;
    const Icon = config.icon;
    return (
      <span className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-slate-800/50 text-[10px] font-bold border border-slate-700 text-slate-300">
        <Icon size={12} /> {config.label}
      </span>
    );
  };

  const typeIcon = (type: string | null) => {
    const Icon = TYPE_ICONS[type || 'DESKTOP'] || Monitor;
    return <Icon size={14} className="text-slate-500" />;
  };

  if (loading) {
    return (
      <div className="flex flex-col items-center gap-4 py-20">
        <Loader2 className="animate-spin text-gold-500" size={32} />
        <p className="text-slate-500 text-xs font-bold uppercase tracking-widest">Loading devices…</p>
      </div>
    );
  }

  // Seat summary per restaurant (filtered)
  const seatSummary = useMemo(() => {
    const map = new Map<string, { name: string; active: number; max: number }>();
    filteredDevices.forEach((d) => {
      if (!d.restaurantId) return;
      const existing = map.get(d.restaurantId) || { name: d.restaurantName || 'Unknown', active: 0, max: d.maxDevices };
      if (d.deviceStatus === 'ACTIVE') existing.active += 1;
      existing.max = d.maxDevices;
      map.set(d.restaurantId, existing);
    });
    return Array.from(map.entries());
  }, [filteredDevices]);

  return (
    <div className="space-y-8 animate-in fade-in duration-500">
      {/* Section header */}
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-serif font-bold text-white leading-none">Device Governance</h2>
          <p className="text-slate-500 text-xs uppercase tracking-widest mt-1">
            Global connected devices, seat quotas, and pairing token issuance
          </p>
        </div>
        {error && (
          <div className="flex items-center gap-2 bg-red-500/10 border border-red-500/20 text-red-400 text-sm rounded-xl px-4 py-3">
            <AlertTriangle size={16} /> {error}
          </div>
        )}
      </div>

      {/* ===== Filters + Actions ===== */}
      <div className="bg-slate-900/50 border border-slate-800 rounded-2xl p-6 flex flex-col md:flex-row gap-4 items-end">
        <div className="flex flex-col md:flex-row gap-3 w-full md:w-auto">
          <div className="flex items-center gap-2">
            <label className="text-[10px] font-black uppercase text-slate-500">Restaurant</label>
            <select
              value={restaurantFilter}
              onChange={(e) => setRestaurantFilter(e.target.value)}
              className={SELECT_CLASS}
            >
              <option value="all">All Restaurants</option>
              {restaurants.map((r) => (
                <option key={r.id} value={r.id}>{r.name}</option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <label className="text-[10px] font-black uppercase text-slate-500">Status</label>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as any)}
              className={SELECT_CLASS}
            >
              <option value="ALL">All Statuses</option>
              <option value="PENDING">Pending</option>
              <option value="ACTIVE">Active</option>
              <option value="REVOKED">Revoked</option>
            </select>
          </div>
          <button
            onClick={fetchDevices}
            className={BUTTON_GHOST}
            title="Refresh device list"
          >
            <RefreshCw size={16} />
          </button>
        </div>

        <div className="flex items-center gap-2 w-full md:w-auto justify-end">
          <span className="text-slate-500 text-[10px] font-black uppercase tracking-widest hidden sm:block">
            {filteredDevices.length} device{filteredDevices.length !== 1 ? 's' : ''}
          </span>
        </div>
      </div>

      {/* ===== Pairing Token Result ===== */}
      {pairingResult && (
        <div className="bg-gold-500/10 border border-gold-500/30 rounded-2xl p-6 flex flex-col justify-between">
          <div>
            <h3 className="text-gold-500 font-black text-lg flex items-center gap-2">
              <Link size={18} /> Pairing Token Issued
            </h3>
            <p className="text-gold-300 text-xs mt-1">
              Share this 15-min code with {pairingResult.restaurantName} to enroll an additional device.
            </p>
          </div>
          <div className="mt-4 flex flex-col gap-3">
            <div className="flex items-center gap-3 bg-slate-950/60 border border-gold-500/30 rounded-xl px-4 py-3">
              <span className="flex-1 font-mono text-lg font-black tracking-[0.2em] text-gold-400 select-all" title={pairingResult.token}>
                {pairingResult.token}
              </span>
              <button
                onClick={() => copyToClipboard(pairingResult.token)}
                className="p-2 rounded-lg border border-gold-500/30 text-gold-400 hover:text-gold-300 hover:border-gold-500 transition-all"
                title="Copy pairing token"
              >
                <Copy size={16} />
              </button>
            </div>
            <p className="text-slate-500 text-[10px] font-black uppercase tracking-widest">
              Expires {formatDate(pairingResult.expiresAt)}
            </p>
          </div>
        </div>
      )}

      {/* ===== Seat Quota Summary ===== */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {seatSummary.map(([restaurantId, summary]) => {
          const pct = summary.max > 0 ? (summary.active / summary.max) * 100 : 0;
          const atLimit = summary.active >= summary.max;
          return (
            <div key={restaurantId} className="bg-slate-900/50 border border-slate-800 rounded-2xl p-5">
              <div className="flex justify-between items-start mb-3">
                <div>
                  <p className="text-slate-500 text-[10px] font-black uppercase tracking-widest">{summary.name}</p>
                  <p className="text-white font-bold text-sm">{restaurantId.substring(0, 8)}…</p>
                </div>
                {editingLimit === restaurantId ? (
                  <button
                    onClick={() => setEditingLimit(null)}
                    className="p-1 text-slate-500 hover:text-white"
                    title="Cancel"
                  >
                    <Trash2 size={16} />
                  </button>
                ) : null}
              </div>
              <div className="space-y-2">
                <div className="flex justify-between text-[10px] font-black text-slate-500 uppercase tracking-tighter">
                  <span>Active Devices</span>
                  <span className="text-white">{summary.active}</span>
                </div>
                <div className="flex justify-between text-[10px] font-black text-slate-500 uppercase tracking-tighter">
                  <span>Max Devices</span>
                  <span className="text-white">{summary.max}</span>
                </div>
                <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${atLimit ? 'bg-red-500' : 'bg-gold-500'}`}
                    style={{ width: `${Math.min(pct, 100)}%` }}
                  />
                </div>
                {editingLimit === restaurantId ? (
                  <div className="mt-3 flex items-center gap-2">
                    <input
                      type="number"
                      min="1"
                      value={limitValue[restaurantId] || summary.max}
                      onChange={(e) => setLimitValue({ ...limitValue, [restaurantId]: Number(e.target.value) || 1 })}
                      className="w-20 bg-slate-950/60 border border-slate-800 rounded-lg px-3 py-2 text-white text-xs outline-none focus:border-gold-500/50"
                    />
                    <button
                      onClick={() => handleSaveLimit(restaurantId)}
                      disabled={editingLimit !== restaurantId}
                      className="px-4 py-2 rounded-lg text-xs font-black bg-gold-500 hover:bg-gold-600 text-black transition-all disabled:opacity-50"
                    >
                      Save
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setEditingLimit(restaurantId)}
                    className="mt-3 w-full py-2 rounded-lg text-xs font-bold text-gold-400 hover:text-gold-500 hover:bg-gold-500/10 border border-gold-500/20 transition-all"
                    title="Edit device limit"
                  >
                    <Pencil size={14} /> Edit Limit
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* ===== Device Rows Table ===== */}
      <div className="bg-slate-900/50 border border-slate-800 rounded-2xl overflow-hidden">
        <div className="bg-slate-800/50 border-b border-slate-800 px-6 py-3 flex items-center justify-between">
          <span className="text-white font-black text-sm uppercase tracking-widest">Connected Devices</span>
          <button
            onClick={() => {
              // Show pairing token dialog for all restaurants - user picks from filter
              setRestaurantFilter('all');
            }}
            className={BUTTON_PRIMARY}
          >
            <Plus size={16} /> Generate Pairing Token
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-800/50">
                <th className="px-6 py-3 text-left text-[10px] font-black uppercase text-slate-500 tracking-widest">Restaurant</th>
                <th className="px-6 py-3 text-left text-[10px] font-black uppercase text-slate-500 tracking-widest">Device Label</th>
                <th className="px-6 py-3 text-left text-[10px] font-black uppercase text-slate-500 tracking-widest">Mode</th>
                <th className="px-6 py-3 text-left text-[10px] font-black uppercase text-slate-500 tracking-widest">Assigned User</th>
                <th className="px-6 py-3 text-left text-[10px] font-black uppercase text-slate-500 tracking-widest">Pairing Code</th>
                <th className="px-6 py-3 text-left text-[10px] font-black uppercase text-slate-500 tracking-widest">Last IP & Seen</th>
                <th className="px-6 py-3 text-left text-[10px] font-black uppercase text-slate-500 tracking-widest">Status</th>
                <th className="px-6 py-3 text-right text-[10px] font-black uppercase text-slate-500 tracking-widest">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {filteredDevices.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-6 py-20 text-center">
                    <Shield size={48} className="mx-auto text-slate-800 mb-4" />
                    <p className="text-slate-600 font-bold uppercase tracking-widest text-xs">No devices match filters</p>
                  </td>
                </tr>
              ) : (
                filteredDevices.map((d) => (
                  <tr key={d.id} className="hover:bg-slate-800/30 transition-colors group">
                    <td className="px-6 py-4">
                      <div className="text-white font-bold text-sm">{d.restaurantName || 'Unknown'}</div>
                      <div className="text-slate-500 text-[10px]">{d.restaurantId?.substring(0, 8)}…</div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="flex items-center gap-2">
                        {typeIcon(d.deviceType)}
                        <div className="text-white font-bold text-sm">{d.deviceName || 'Unnamed Device'}</div>
                      </div>
                      <div className="text-slate-500 text-[10px]">{d.deviceType || '—'}</div>
                    </td>
                    <td className="px-6 py-4">{modeBadge(d.deviceMode)}</td>
                    <td className="px-6 py-4">
                      <div className="text-slate-400 text-[10px]">{d.userName || '—'}</div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="text-slate-400 text-[10px] font-mono">{d.pairingCode || '—'}</div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="text-slate-400 text-[10px]">{d.lastIp || '—'}</div>
                      <div className="text-slate-500 text-[10px]">{formatDate(d.lastSeenAt)}</div>
                    </td>
                    <td className="px-6 py-4">{statusPill(d.deviceStatus)}</td>
                    <td className="px-6 py-4 text-right">
                      <div className="flex justify-end gap-1">
                        {d.deviceStatus === 'PENDING' && (
                          <button
                            onClick={() => handleApprove(d.id)}
                            disabled={approving === d.id}
                            className={BUTTON_SUCCESS}
                            title="Approve device"
                          >
                            {approving === d.id ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                          </button>
                        )}
                        <button
                          onClick={() => handleRevoke(d.id)}
                          disabled={revoking === d.id || d.deviceStatus === 'REVOKED'}
                          className={d.deviceStatus === 'REVOKED'
                            ? 'px-3 py-2 rounded-lg text-xs font-bold text-slate-600 bg-slate-800 border border-slate-700 cursor-not-allowed'
                            : BUTTON_DANGER}
                          title="Revoke device"
                        >
                          {revoking === d.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ===== Per-Restaurant Pairing Token Generation ===== */}
      <div className="bg-slate-900/50 border border-slate-800 rounded-2xl p-6">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-white font-black text-lg">Generate Device Pairing Token</h3>
          <span className="text-slate-500 text-[10px] font-black uppercase tracking-widest">
            15-minute single-use enrollment token
          </span>
        </div>
        <div className="flex flex-col sm:flex-row gap-4">
          <select
            value={pairing === null ? 'all' : pairing}
            onChange={(e) => {
              const val = e.target.value;
              if (val === 'all') setPairing(null);
              else setPairing(val);
            }}
            className={SELECT_CLASS}
          >
            <option value="all">Select a restaurant…</option>
            {restaurants.map((r) => (
              <option key={r.id} value={r.id}>{r.name}</option>
            ))}
          </select>
          <button
            onClick={() => {
              const target = pairing;
              if (!target) {
                setError('Select a restaurant first');
                return;
              }
              handleGeneratePairingToken(target);
            }}
            disabled={pairing !== null || !pairing}
            className={BUTTON_PRIMARY}
          >
            {pairing !== null ? (
              <Loader2 size={16} className="animate-spin" />
            ) : (
              <>
                <Plus size={16} /> Generate Token
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
