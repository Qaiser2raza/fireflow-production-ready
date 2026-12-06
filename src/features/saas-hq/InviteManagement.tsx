// src/features/saas-hq/InviteManagement.tsx
// Mission 011 Step 2 — SaaS Control Panel: Invite Links + Onboarding Approval
// Follows SuperAdminView.tsx styling: bg-[#020617], slate-900/950, gold-500 accents.

import React, { useState, useEffect, useCallback } from 'react';
import {
  Copy, Mail, Plus, Shield, AlertTriangle,
  CheckCircle2, Loader2, ExternalLink,
} from 'lucide-react';
import {
  createInvite,
  listOnboardingRequests,
  approveOnboardingRequest,
  type InviteLink,
  type OnboardingRequest,
  type ApproveOnboardingRequestBody,
} from './saasHqApi';

const INPUT_CLASS = 'w-full bg-slate-950/60 border border-slate-800 rounded-xl px-4 py-3 text-white text-sm outline-none focus:border-gold-500/50 transition-all placeholder:text-slate-600';
const LABEL_CLASS = 'block text-[10px] font-black uppercase tracking-widest text-slate-500 mb-1.5';
const BUTTON_PRIMARY = 'px-6 py-3 rounded-xl text-sm font-black bg-gold-500 hover:bg-gold-600 text-black transition-all disabled:opacity-50 flex items-center gap-2';
const BUTTON_SUCCESS = 'px-4 py-2 rounded-xl text-sm font-black bg-emerald-500 hover:bg-emerald-600 text-black transition-all disabled:opacity-50 flex items-center gap-2';

const PLAN_OPTIONS: { value: 'TRIAL_14D' | 'STARTER' | 'PRO' | 'ENTERPRISE'; label: string }[] = [
  { value: 'TRIAL_14D', label: 'Trial (14 days)' },
  { value: 'STARTER', label: 'Starter' },
  { value: 'PRO', label: 'Pro' },
  { value: 'ENTERPRISE', label: 'Enterprise' },
];

export interface InviteManagementProps {
  onRefresh?: () => void;
}

export const InviteManagement: React.FC<InviteManagementProps> = ({ onRefresh }) => {
  const [requests, setRequests] = useState<OnboardingRequest[]>([]);
  const [loading, setLoading] = useState(false);
  const [inviteLoading, setInviteLoading] = useState(false);
  const [approving, setApproving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [generatedInvite, setGeneratedInvite] = useState<InviteLink | null>(null);
  const [otpResult, setOtpResult] = useState<{ otp: string; restaurantName: string } | null>(null);

  // Generate invite form state
  const [restaurantHint, setRestaurantHint] = useState('');
  const [ownerEmailHint, setOwnerEmailHint] = useState('');

  // Inline approval form state (keyed by inviteId)
  const [planSelection, setPlanSelection] = useState<Record<string, string>>({});
  const [maxDevices, setMaxDevices] = useState<Record<string, number>>({});

  const fetchRequests = useCallback(async () => {
    setLoading(true);
    try {
      const data = await listOnboardingRequests();
      setRequests(data);
      // Initialize per-request form defaults
      const nextPlan: Record<string, string> = {};
      const nextDevices: Record<string, number> = {};
      data.forEach((r) => {
        nextPlan[r.inviteId] = 'TRIAL_14D';
        nextDevices[r.inviteId] = 3;
      });
      setPlanSelection(nextPlan);
      setMaxDevices(nextDevices);
    } catch (err: any) {
      setError(err.message || 'Failed to load onboarding requests');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchRequests();
  }, [fetchRequests]);

  const handleGenerateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInviteLoading(true);
    try {
      const res = await createInvite({
        restaurantHint: restaurantHint.trim() || undefined,
        ownerEmailHint: ownerEmailHint.trim() || undefined,
      });
      const link: InviteLink = {
        inviteId: res.inviteId,
        token: res.token,
        shareUrl: `${typeof window !== 'undefined' ? window.location.origin : ''}${res.invitePath}`,
        expiresAt: res.expiresAt,
      };
      setGeneratedInvite(link);
      setRestaurantHint('');
      setOwnerEmailHint('');
      await fetchRequests();
    } catch (err: any) {
      setError(err.message || 'Failed to create invite');
    } finally {
      setInviteLoading(false);
    }
  };

  const handleApprove = async (inviteId: string, restaurantName: string) => {
    const plan = planSelection[inviteId] as 'TRIAL_14D' | 'STARTER' | 'PRO' | 'ENTERPRISE' | undefined;
    const devices = maxDevices[inviteId];
    if (!plan) {
      setError('Select a subscription plan');
      return;
    }
    if (!devices || devices < 1) {
      setError('Max devices must be at least 1');
      return;
    }

    setApproving(inviteId);
    setError(null);
    try {
      const body: ApproveOnboardingRequestBody = {
        subscriptionPlan: plan,
        maxDevices: devices,
      };
      if (plan === 'TRIAL_14D') body.trialDays = 14;

      const result = await approveOnboardingRequest(inviteId, body);
      setOtpResult({ otp: result.otpPreview, restaurantName: restaurantName || 'Unknown' });
      setApproving(null);
      await fetchRequests();
      onRefresh?.();
    } catch (err: any) {
      setApproving(null);
      setError(err.message || 'Failed to approve onboarding request');
    }
  };

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback for environments without Clipboard API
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

  if (loading) {
    return (
      <div className="flex flex-col items-center gap-4 py-20">
        <Loader2 className="animate-spin text-gold-500" size={32} />
        <p className="text-slate-500 text-xs font-bold uppercase tracking-widest">Loading onboarding requests…</p>
      </div>
    );
  }

  return (
    <div className="space-y-8 animate-in fade-in duration-500">
      {/* Section header */}
      <div className="flex items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-serif font-bold text-white leading-none">Invite & Onboarding</h2>
          <p className="text-slate-500 text-xs uppercase tracking-widest mt-1">
            Generate restaurant invite links and approve pending onboarding requests
          </p>
        </div>
        {error && (
          <div className="flex items-center gap-2 bg-red-500/10 border border-red-500/20 text-red-400 text-sm rounded-xl px-4 py-3">
            <AlertTriangle size={16} /> {error}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* ===== Generate Invite Card ===== */}
        <div className="lg:col-span-1 bg-slate-900/50 border border-slate-800 rounded-2xl p-6">
          <div className="flex items-center gap-3 mb-6">
            <Shield className="text-gold-500" size={20} />
            <h3 className="text-white font-black text-lg">Generate Invite Link</h3>
          </div>

          <form onSubmit={handleGenerateInvite} className="space-y-4">
            <div>
              <label className={LABEL_CLASS}>Restaurant name hint (optional)</label>
              <input
                className={INPUT_CLASS}
                value={restaurantHint}
                onChange={(e) => setRestaurantHint(e.target.value)}
                placeholder="e.g. Bistro Lahore"
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>Owner email hint (optional)</label>
              <input
                className={INPUT_CLASS}
                type="email"
                value={ownerEmailHint}
                onChange={(e) => setOwnerEmailHint(e.target.value)}
                placeholder="owner@example.com"
                autoComplete="off"
              />
            </div>
            <button
              type="submit"
              disabled={inviteLoading}
              className={BUTTON_PRIMARY}
            >
              {inviteLoading ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />} Generate Invite
            </button>
          </form>
        </div>

        {/* ===== Invite Link Result ===== */}
        {generatedInvite && (
          <div className="lg:col-span-1 bg-slate-900 border border-gold-500/30 rounded-2xl p-6 flex flex-col justify-between">
            <div>
              <h3 className="text-white font-black text-lg">Shareable Invite Link</h3>
              <p className="text-slate-500 text-xs mt-1">
                Copy and send this link to the restaurant owner. Expires{' '}
                <span className="text-white font-mono text-xs">{formatDate(generatedInvite.expiresAt)}</span>.
              </p>
            </div>
            <div className="mt-4 flex flex-col gap-3">
              <div className="flex items-center gap-3 bg-slate-950/60 border border-slate-800 rounded-xl px-4 py-3">
                <span className="flex-1 text-gold-400 font-mono text-xs break-all select-all" title={generatedInvite.shareUrl}>
                  {generatedInvite.shareUrl}
                </span>
                <button
                  onClick={() => copyToClipboard(generatedInvite.shareUrl)}
                  className="p-2 rounded-lg border border-slate-700 text-slate-400 hover:text-white hover:border-slate-600 transition-all"
                  title="Copy link"
                >
                  <Copy size={16} />
                </button>
              </div>
              <a
                href={generatedInvite.shareUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 text-sm font-bold text-gold-500 hover:text-gold-400 underline"
              >
                <ExternalLink size={14} /> Open invite page
              </a>
            </div>
          </div>
        )}

        {/* ===== OTP Result Banner ===== */}
        {otpResult && (
          <div className="lg:col-span-1 bg-emerald-500/10 border border-emerald-500/30 rounded-2xl p-6 flex flex-col justify-between">
            <div>
              <h3 className="text-emerald-400 font-black text-lg flex items-center gap-2">
                <CheckCircle2 size={18} /> OTP Ready
              </h3>
              <p className="text-emerald-300 text-xs mt-1">
                Send this 6-digit code to the owner of <span className="text-white font-bold">{otpResult.restaurantName}</span>.
              </p>
            </div>
            <div className="mt-4 flex flex-col gap-3">
              <div className="flex items-center gap-3 bg-slate-950/60 border border-emerald-500/30 rounded-xl px-4 py-3">
                <span className="flex-1 font-mono text-xl font-black tracking-[0.3em] text-emerald-400 select-all" title={otpResult.otp}>
                  {otpResult.otp}
                </span>
                <button
                  onClick={() => copyToClipboard(otpResult.otp)}
                  className="p-2 rounded-lg border border-emerald-500/30 text-emerald-400 hover:text-emerald-300 hover:border-emerald-500 transition-all"
                  title="Copy OTP"
                >
                  <Copy size={16} />
                </button>
              </div>
              <p className="text-slate-500 text-[10px] font-black uppercase tracking-widest">
                Code expires in 15 minutes
              </p>
            </div>
          </div>
        )}
      </div>

      {/* ===== Pending Onboarding Requests Table ===== */}
      <div className="bg-slate-900/50 border border-slate-800 rounded-2xl overflow-hidden">
        <div className="bg-slate-800/50 border-b border-slate-800 px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Mail size={18} className="text-gold-500" />
            <span className="text-white font-black text-sm uppercase tracking-widest">Pending Onboarding Requests</span>
            <span className="ml-2 px-2 py-0.5 rounded text-[9px] font-black bg-slate-700 text-slate-400 border border-slate-600">
              {requests.length} submitted
            </span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-800/50">
                <th className="px-6 py-4 text-left text-xs font-black uppercase text-slate-500 tracking-widest">Restaurant</th>
                <th className="px-6 py-4 text-left text-xs font-black uppercase text-slate-500 tracking-widest">Owner</th>
                <th className="px-6 py-4 text-left text-xs font-black uppercase text-slate-500 tracking-widest">Submitted</th>
                <th className="px-6 py-4 text-left text-xs font-black uppercase text-slate-500 tracking-widest">Primary Device</th>
                <th className="px-6 py-4 text-right text-xs font-black uppercase text-slate-500 tracking-widest">Approve</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {requests.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-20 text-center">
                    <Shield size={48} className="mx-auto text-slate-800 mb-4" />
                    <p className="text-slate-600 font-bold uppercase tracking-widest text-xs">No pending onboarding requests</p>
                    <p className="text-slate-500 text-[10px] mt-1">
                      Restaurant owners submit via invite link; they appear here for approval.
                    </p>
                  </td>
                </tr>
              ) : (
                requests.map((req) => (
                  <tr key={req.inviteId} className="hover:bg-slate-800/30 transition-colors group">
                    <td className="px-6 py-5">
                      <div className="text-white font-bold">{req.restaurantName || req.restaurantHint || 'Unnamed'}</div>
                      {req.restaurantSlug && (
                        <div className="text-slate-500 text-[10px] font-mono">/{req.restaurantSlug}</div>
                      )}
                    </td>
                    <td className="px-6 py-5">
                      <div className="text-white font-bold">{req.ownerEmailHint || '—'}</div>
                      <div className="text-slate-500 text-[10px]">{req.ownerEmailHint ? 'Owner email hint' : 'No email on file'}</div>
                    </td>
                    <td className="px-6 py-5 text-slate-500 text-[10px] font-mono">
                      {formatDate(req.createdAt)}
                    </td>
                    <td className="px-6 py-5">
                      {req.submittedDevice ? (
                        <div className="space-y-1">
                          <div className="text-xs font-bold text-white">{req.submittedDevice.device_name || 'Unknown Device'}</div>
                          <div className="flex items-center gap-2 text-slate-400 text-[10px]">
                            <span className={`px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-bold border border-slate-700`}>
                              {req.submittedDevice.device_type || '—'}
                            </span>
                            {req.submittedDevice.pairing_code && (
                              <>
                                <span className="text-[10px]">·</span>
                                <span className="font-mono text-xs text-gold-400">{req.submittedDevice.pairing_code}</span>
                              </>
                            )}
                            {req.submittedDevice.last_ip && (
                              <>
                                <span className="text-[10px]">·</span>
                                <span className="text-[10px]">{req.submittedDevice.last_ip}</span>
                              </>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="text-slate-500 text-[10px] italic">No device registered</div>
                      )}
                    </td>
                    <td className="px-6 py-5 text-right">
                      <div className="flex flex-col items-end gap-2">
                        <div className="flex items-center gap-2">
                          <select
                            value={planSelection[req.inviteId] || 'TRIAL_14D'}
                            onChange={(e) => setPlanSelection({ ...planSelection, [req.inviteId]: e.target.value })}
                            className="w-32 bg-slate-950/60 border border-slate-800 rounded-lg px-3 py-2 text-white text-[10px] outline-none focus:border-gold-500/50"
                          >
                            {PLAN_OPTIONS.map((p) => (
                              <option key={p.value} value={p.value}>
                                {p.label}
                              </option>
                            ))}
                          </select>
                          <input
                            type="number"
                            min="1"
                            value={maxDevices[req.inviteId] || 3}
                            onChange={(e) => setMaxDevices({ ...maxDevices, [req.inviteId]: Number(e.target.value) || 3 })}
                            className="w-20 bg-slate-950/60 border border-slate-800 rounded-lg px-3 py-2 text-white text-[10px] outline-none focus:border-gold-500/50"
                            placeholder="3"
                          />
                        </div>
                        <button
                          onClick={() => handleApprove(req.inviteId, req.restaurantName || '')}
                          disabled={approving === req.inviteId}
                          className={BUTTON_SUCCESS}
                          title="Approve onboarding and generate owner OTP"
                        >
                          {approving === req.inviteId ? (
                            <Loader2 size={16} className="animate-spin" />
                          ) : (
                            <>
                              <CheckCircle2 size={14} /> Approve & Generate OTP
                            </>
                          )}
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
    </div>
  );
};
