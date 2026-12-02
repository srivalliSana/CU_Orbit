import React, { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import Avatar from './Avatar';
import {
  bulkAddUsers, changeUserRole, deactivateAllStudents, getActivitySummary, getAdminUsers, getAuditLog,
  getDeletedMessages, getPermissions, getSecurityEvents, getSystemHealth, promoteByEmail, removeUser,
  setPermissions, setSuperAdmin, setUserActive,
} from '../api/admin';
import { timeLabel } from '../lib/format';
import { getHome } from '../api/chat';
import AppsTab from './admin/AppsTab';

const ROLES = ['student', 'faculty', 'admin', 'examcell', 'coordinator'];
const TABS = [
  { id: 'members', label: 'Members' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'activity', label: 'Activity monitor' },
  { id: 'security', label: 'Security monitor' },
  { id: 'apps', label: 'Apps' },
  { id: 'audit', label: 'Audit log' },
  { id: 'deleted', label: 'Deleted messages' },
];

/** Superadmin-only workspace administration: members/roles, audit trail, deleted-message review. */
export default function AdminPanel({ currentUser, onClose }) {
  const [tab, setTab] = useState('members');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
      <div className="flex h-full max-h-[720px] w-full max-w-3xl flex-col rounded-2xl bg-white shadow-xl dark:bg-slate-900">
        <header className="flex items-center justify-between border-b border-slate-200 px-5 py-3 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-100">Admin</h2>
          <button onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-600">✕</button>
        </header>

        <div className="flex gap-1 border-b border-slate-200 px-5 pt-3 dark:border-slate-800">
          {TABS.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`rounded-t-lg px-3 py-2 text-xs font-medium ${
                tab === t.id
                  ? 'border-b-2 border-accent-600 text-accent-600'
                  : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {tab === 'members' && <MembersTab currentUser={currentUser} />}
          {tab === 'permissions' && <PermissionsTab />}
          {tab === 'activity' && <ActivityTab />}
          {tab === 'security' && <SecurityTab />}
          {tab === 'apps' && <AppsTab />}
          {tab === 'audit' && <AuditTab />}
          {tab === 'deleted' && <DeletedTab />}
        </div>
      </div>
    </div>
  );
}

function MembersTab({ currentUser }) {
  const [users, setUsers] = useState(null);
  const [error, setError] = useState(null);
  const [bulkEmails, setBulkEmails] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkResult, setBulkResult] = useState(null);
  const [promoteEmail, setPromoteEmail] = useState('');
  const [promoteBusy, setPromoteBusy] = useState(false);
  const [promoteDone, setPromoteDone] = useState(false);
  const [memberSearch, setMemberSearch] = useState('');
  const [statFilter, setStatFilter] = useState('all');
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [promoteModalOpen, setPromoteModalOpen] = useState(false);
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [rowMenuId, setRowMenuId] = useState(null);

  const load = () => getAdminUsers().then(setUsers).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);

  const isSuperAdmin = !!currentUser?.is_superadmin;

  const onRoleChange = async (id, role) => {
    try { await changeUserRole(id, role); load(); } catch (e) { setError(e.message); }
  };

  const onToggleSuperAdmin = async (u) => {
    try { await setSuperAdmin(u.id, !u.is_superadmin); load(); } catch (e) { setError(e.message); }
  };

  const onToggleActive = async (u) => {
    try { await setUserActive(u.id, !u.is_active); load(); } catch (e) { setError(e.message); }
  };

  const [deactivatingStudents, setDeactivatingStudents] = useState(false);
  const onDeactivateAllStudents = async () => {
    if (!confirm('Deactivate every student account? This locks out every current student member immediately. Not a delete — reversible one at a time.')) return;
    setDeactivatingStudents(true);
    try {
      const { deactivated } = await deactivateAllStudents();
      alert(`${deactivated} student account(s) deactivated.`);
      load();
    } catch (e) {
      setError(e.message);
    } finally {
      setDeactivatingStudents(false);
    }
  };

  const onRemove = async (u) => {
    if (!confirm(`Remove ${u.name} from the workspace? They'll be dropped from every channel.`)) return;
    try { await removeUser(u.id); load(); } catch (e) { setError(e.message); }
  };

  const onBulkAdd = async (e) => {
    e.preventDefault();
    setBulkBusy(true);
    setBulkResult(null);
    try {
      const emails = bulkEmails.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
      const result = await bulkAddUsers(emails);
      setBulkResult(result);
      setBulkEmails('');
      setBulkModalOpen(false);
      load();
    } catch (e) {
      setError(e.message);
    } finally {
      setBulkBusy(false);
    }
  };

  const onPromote = async (e) => {
    e.preventDefault();
    setPromoteBusy(true);
    setError(null);
    try {
      await promoteByEmail(promoteEmail.trim().toLowerCase());
      setPromoteEmail('');
      setPromoteDone(true);
      setPromoteModalOpen(false);
      setTimeout(() => setPromoteDone(false), 2500);
      load();
    } catch (e) {
      setError(e.message);
    } finally {
      setPromoteBusy(false);
    }
  };

  if (error) return <p role="alert" className="text-sm text-red-600">{error}</p>;
  if (!users) return <p className="text-sm text-slate-400">Loading…</p>;

  const adminCount = users.filter((u) => u.role === 'admin').length;
  const superadminCount = users.filter((u) => u.is_superadmin).length;
  const filteredUsers = users.filter((u) => {
    if (statFilter === 'admin' && u.role !== 'admin') return false;
    if (statFilter === 'superadmin' && !u.is_superadmin) return false;
    const q = memberSearch.trim().toLowerCase();
    if (!q) return true;
    return u.name?.toLowerCase().includes(q) || (u.campus_email || u.email || '').toLowerCase().includes(q);
  });

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-3 gap-3">
        <StatCard label="Members" value={users.length} active={statFilter === 'all'} onClick={() => setStatFilter('all')} />
        <StatCard label="Admins" value={adminCount} active={statFilter === 'admin'} onClick={() => setStatFilter(statFilter === 'admin' ? 'all' : 'admin')} />
        <StatCard label="Superadmin" value={superadminCount} accent active={statFilter === 'superadmin'} onClick={() => setStatFilter(statFilter === 'superadmin' ? 'all' : 'superadmin')} />
      </div>
      {statFilter !== 'all' && (
        <p className="text-xs text-slate-400">
          Showing only {statFilter === 'admin' ? 'admins' : 'superadmins'}.{' '}
          <button onClick={() => setStatFilter('all')} className="text-accent-600 hover:underline">Clear</button>
        </p>
      )}

      <div className="flex items-center gap-2">
        <input
          value={memberSearch}
          onChange={(e) => setMemberSearch(e.target.value)}
          placeholder="Search members by name or email"
          className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-transparent px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-accent-500/40 dark:border-slate-700 dark:text-slate-100"
        />
        <div className="relative shrink-0">
          <button
            onClick={() => setAddMenuOpen((v) => !v)}
            className="flex h-[38px] w-[38px] items-center justify-center rounded-lg bg-accent-600 text-lg font-bold text-white hover:bg-accent-700"
          >
            +
          </button>
          {addMenuOpen && (
            <>
              <div className="fixed inset-0 z-10" onClick={() => setAddMenuOpen(false)} />
              <div className="absolute right-0 top-10 z-20 w-64 rounded-xl border border-slate-200 bg-white py-1.5 shadow-lg dark:border-slate-700 dark:bg-slate-800">
                {isSuperAdmin && (
                  <MenuItem label="Promote to admin by email" onClick={() => { setAddMenuOpen(false); setPromoteModalOpen(true); }} />
                )}
                <MenuItem label="Bulk add by campus email" onClick={() => { setAddMenuOpen(false); setBulkModalOpen(true); }} />
                {isSuperAdmin && (
                  <MenuItem label="Deactivate all students" danger onClick={() => { setAddMenuOpen(false); onDeactivateAllStudents(); }} />
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {bulkResult && (
        <p className="text-xs text-slate-500">{bulkResult.added.length} added, {bulkResult.skipped.length} skipped</p>
      )}

      <div className="overflow-hidden rounded-2xl border border-slate-200 dark:border-slate-700/60">
        <table className="w-full min-w-[560px] text-left text-sm">
          <thead className="bg-slate-50 dark:bg-slate-800/60">
            <tr className="text-xs uppercase tracking-wide text-slate-400">
              <th className="px-3.5 py-2.5">Member</th>
              <th className="px-3.5 py-2.5">Role</th>
              <th className="px-3.5 py-2.5">Status</th>
              <th className="px-3.5 py-2.5" />
            </tr>
          </thead>
          <tbody>
            {filteredUsers.map((u) => (
              <tr key={u.id} className="border-t border-slate-100 dark:border-slate-800">
                <td className="px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <Avatar name={u.name} url={u.avatarUrl} size={28} />
                    <div className="min-w-0">
                      <p className="truncate font-medium text-slate-800 dark:text-slate-100">
                        {u.name}
                        {u.is_superadmin && <span className="ml-1.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">Super</span>}
                      </p>
                      <p className="truncate text-xs text-slate-400">{u.campus_email || u.email}</p>
                    </div>
                  </div>
                </td>
                <td className="px-3.5 py-2.5">
                  <select
                    value={u.role}
                    onChange={(e) => onRoleChange(u.id, e.target.value)}
                    // Promoting to/from admin is superadmin-only (enforced
                    // server-side too) — disable the control entirely for
                    // a plain admin viewing another admin's row, rather
                    // than let them pick a change the server will 403.
                    disabled={u.id === currentUser?.id || (u.role === 'admin' && !isSuperAdmin)}
                    className="rounded border border-slate-200 bg-transparent px-2 py-1 text-xs dark:border-slate-700"
                  >
                    {ROLES.filter((r) => r !== 'admin' || isSuperAdmin || u.role === 'admin').map((r) => <option key={r} value={r}>{r}</option>)}
                  </select>
                </td>
                <td className="px-3.5 py-2.5">
                  {u.is_active === false
                    ? <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">Deactivated</span>
                    : <span className="rounded-full bg-green-50 px-2 py-0.5 text-xs text-green-700 dark:bg-green-950 dark:text-green-300">Active</span>}
                </td>
                <td className="px-3.5 py-2.5 text-right">
                  {u.id !== currentUser?.id && (
                    <div className="relative inline-block">
                      <button
                        onClick={() => setRowMenuId(rowMenuId === u.id ? null : u.id)}
                        className="rounded px-2 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-700"
                      >
                        ⋮
                      </button>
                      {rowMenuId === u.id && (
                        <>
                          <div className="fixed inset-0 z-10" onClick={() => setRowMenuId(null)} />
                          <div className="absolute right-0 top-8 z-20 w-56 rounded-xl border border-slate-200 bg-white py-1.5 shadow-lg dark:border-slate-700 dark:bg-slate-800">
                            {isSuperAdmin && u.role === 'admin' && (
                              <MenuItem
                                label={u.is_superadmin ? 'Revoke superadmin' : 'Make superadmin'}
                                onClick={() => { setRowMenuId(null); onToggleSuperAdmin(u); }}
                              />
                            )}
                            {isSuperAdmin && u.role === 'admin' && (
                              <MenuItem
                                label="Remove admin"
                                onClick={() => { setRowMenuId(null); onRoleChange(u.id, 'student'); }}
                              />
                            )}
                            {isSuperAdmin && u.role !== 'admin' && (
                              <MenuItem
                                label="Make admin"
                                onClick={() => { setRowMenuId(null); onRoleChange(u.id, 'admin'); }}
                              />
                            )}
                            <MenuItem
                              label={u.is_active === false ? 'Reactivate' : 'Deactivate'}
                              onClick={() => { setRowMenuId(null); onToggleActive(u); }}
                            />
                            <MenuItem label="Remove from workspace" danger onClick={() => { setRowMenuId(null); onRemove(u); }} />
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {promoteModalOpen && (
        <Modal onClose={() => setPromoteModalOpen(false)} title="Promote to admin by email">
          <form onSubmit={onPromote} className="space-y-3">
            <p className="text-xs text-slate-400">
              Creates the account if they haven't signed in yet, then makes them an app admin. Grant superadmin separately, from their row.
            </p>
            <input
              type="email"
              required
              autoFocus
              value={promoteEmail}
              onChange={(e) => setPromoteEmail(e.target.value)}
              placeholder="name@cutm.ac.in"
              className="w-full rounded-lg border border-slate-200 bg-transparent px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-accent-500/40 dark:border-slate-700 dark:text-slate-100"
            />
            <div className="flex justify-end gap-3">
              <button type="button" onClick={() => setPromoteModalOpen(false)} className="text-sm text-slate-500 hover:text-slate-700">Cancel</button>
              <button
                type="submit"
                disabled={promoteBusy || !promoteEmail.trim()}
                className="rounded-lg bg-accent-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-700 disabled:opacity-50"
              >
                {promoteBusy ? 'Promoting…' : promoteDone ? 'Done ✓' : 'Promote'}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {bulkModalOpen && (
        <Modal onClose={() => setBulkModalOpen(false)} title="Bulk add by campus email">
          <form onSubmit={onBulkAdd} className="space-y-3">
            <p className="text-xs text-slate-400">Comma or newline separated.</p>
            <textarea
              value={bulkEmails}
              onChange={(e) => setBulkEmails(e.target.value)}
              placeholder="one@cutm.ac.in, two@cutmap.ac.in ..."
              rows={3}
              autoFocus
              className="w-full rounded-lg border border-slate-200 bg-transparent px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-accent-500/40 dark:border-slate-700 dark:text-slate-100"
            />
            <div className="flex justify-end gap-3">
              <button type="button" onClick={() => setBulkModalOpen(false)} className="text-sm text-slate-500 hover:text-slate-700">Cancel</button>
              <button
                type="submit"
                disabled={bulkBusy || !bulkEmails.trim()}
                className="rounded-lg bg-accent-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-700 disabled:opacity-50"
              >
                {bulkBusy ? 'Adding…' : 'Add'}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

function StatCard({ label, value, accent, active, onClick }) {
  return (
    <button
      onClick={onClick}
      className={`rounded-2xl border p-3 text-center transition ${
        active
          ? 'border-accent-500 bg-accent-50 dark:border-accent-500 dark:bg-accent-950/40'
          : 'border-slate-200 bg-slate-50 hover:bg-slate-100 dark:border-slate-700/60 dark:bg-slate-800/40 dark:hover:bg-slate-800/70'
      }`}
    >
      <p className={`text-lg font-extrabold ${accent ? 'text-amber-500' : 'text-slate-800 dark:text-slate-100'}`}>{value}</p>
      <p className="text-[11px] font-semibold text-slate-400">{label}</p>
    </button>
  );
}

function MenuItem({ label, onClick, danger }) {
  return (
    <button
      onClick={onClick}
      className={`block w-full px-3.5 py-2 text-left text-sm hover:bg-slate-50 dark:hover:bg-slate-700/60 ${
        danger ? 'text-red-600 dark:text-red-400' : 'text-slate-700 dark:text-slate-200'
      }`}
    >
      {label}
    </button>
  );
}

function Modal({ title, onClose, children }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" onClick={onClose}>
      <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-xl dark:bg-slate-900" onClick={(e) => e.stopPropagation()}>
        <h3 className="mb-3 text-sm font-semibold text-slate-800 dark:text-slate-100">{title}</h3>
        {children}
      </div>
    </div>
  );
}

/** Slack-style workspace permission toggles: who can create channels, plus
 *  Birthday Bot's one celebrations channel. Off (default) lets any member
 *  create a channel, on restricts it to workspace admins; direct messages
 *  are never affected either way. */
function PermissionsTab() {
  const [perms, setPerms] = useState(null);
  const [channels, setChannels] = useState([]);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [birthdaySaving, setBirthdaySaving] = useState(false);
  const queryClient = useQueryClient();

  useEffect(() => { getPermissions().then(setPerms).catch((e) => setError(e.message)); }, []);
  // Only the channels this admin is actually a member of — good enough for
  // picking a celebrations channel (same as everywhere else here: no
  // separate "list every channel in the workspace" admin endpoint exists).
  useEffect(() => { getHome().then((d) => setChannels(d.channels || [])).catch(() => {}); }, []);

  const setBirthdayChannel = async (channelId) => {
    setBirthdaySaving(true);
    setError(null);
    try {
      const updated = await setPermissions({ birthday_channel_id: channelId || null });
      setPerms(updated);
    } catch (e) {
      setError(e.message);
    } finally {
      setBirthdaySaving(false);
    }
  };

  const toggleRestrict = async () => {
    const next = !perms.restrict_channel_creation;
    setSaving(true);
    setError(null);
    try {
      const updated = await setPermissions({ restrict_channel_creation: next });
      setPerms(updated);
      // ChatList's "Create channel" button reads this same endpoint through
      // react-query with a 60s staleTime — without this, toggling here would
      // silently take up to a minute to actually take effect for anyone,
      // including the admin who just flipped it.
      queryClient.setQueryData(['permissions'], updated);
      queryClient.invalidateQueries({ queryKey: ['permissions'] });
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  if (error) return <p role="alert" className="text-sm text-red-600">{error}</p>;
  if (!perms) return <p className="text-sm text-slate-400">Loading…</p>;

  return (
    <div className="space-y-4">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-400">Who can create channels</h3>
      <label className="flex items-center justify-between gap-4 rounded-xl border border-slate-200 p-3 dark:border-slate-800">
        <span>
          <span className="block text-sm font-medium text-slate-700 dark:text-slate-200">Restrict channel creation to admins</span>
          <span className="mt-0.5 block text-xs text-slate-400">
            {perms.restrict_channel_creation
              ? 'Only workspace admins can create channels right now.'
              : 'Any member can create a (public) channel. Private channels are always admin-only.'}
          </span>
          <span className="mt-0.5 block text-xs text-slate-400">Starting a direct message is never affected by this.</span>
        </span>
        <input
          type="checkbox"
          checked={perms.restrict_channel_creation}
          onChange={toggleRestrict}
          disabled={saving}
          className="h-5 w-5 shrink-0"
        />
      </label>

      <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-400">Birthday Bot</h3>
      <label className="flex items-center justify-between gap-4 rounded-xl border border-slate-200 p-3 dark:border-slate-800">
        <span>
          <span className="block text-sm font-medium text-slate-700 dark:text-slate-200">Celebrations channel</span>
          <span className="mt-0.5 block text-xs text-slate-400">
            {perms.birthday_channel_id
              ? 'Birthday Bot posts here every morning for anyone with a birthday today.'
              : 'Not set — Birthday Bot stays quiet until a channel is chosen.'}
          </span>
        </span>
        <select
          value={perms.birthday_channel_id || ''}
          onChange={(e) => setBirthdayChannel(e.target.value)}
          disabled={birthdaySaving}
          className="shrink-0 rounded-lg bg-slate-100 px-2 py-1.5 text-xs text-slate-700 outline-none dark:bg-slate-800 dark:text-slate-200"
        >
          <option value="">None</option>
          {channels.map((c) => (
            <option key={c.id} value={c.id}>#{c.name}</option>
          ))}
        </select>
      </label>
    </div>
  );
}

const formatGB = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const formatUptime = (seconds) => {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
};

function HealthBar({ label, percent, detail }) {
  const color = percent >= 90 ? 'bg-red-500' : percent >= 70 ? 'bg-amber-500' : 'bg-emerald-500';
  return (
    <div className="rounded-lg border border-slate-100 p-3 dark:border-slate-800">
      <div className="mb-1.5 flex items-baseline justify-between">
        <span className="text-xs font-medium text-slate-600 dark:text-slate-300">{label}</span>
        <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">{percent}%</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
        <div className={`h-full ${color}`} style={{ width: `${Math.min(100, percent)}%` }} />
      </div>
      {detail && <p className="mt-1 text-[11px] text-slate-400">{detail}</p>}
    </div>
  );
}

function StatTile({ label, value }) {
  return (
    <div className="rounded-lg border border-slate-100 p-3 text-center dark:border-slate-800">
      <p className="text-xl font-semibold text-slate-800 dark:text-slate-100">{value}</p>
      <p className="text-[11px] text-slate-400">{label}</p>
    </div>
  );
}

/** Server health (CPU/memory/disk/uptime) + a live activity snapshot — polls every 8s while open. */
function ActivityTab() {
  const [health, setHealth] = useState(null);
  const [summary, setSummary] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      Promise.all([getSystemHealth(), getActivitySummary()])
        .then(([h, s]) => { if (!cancelled) { setHealth(h); setSummary(s); } })
        .catch((e) => { if (!cancelled) setError(e.message); });
    };
    load();
    const interval = setInterval(load, 8000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  if (error) return <p role="alert" className="text-sm text-red-600">{error}</p>;
  if (!health || !summary) return <p className="text-sm text-slate-400">Loading…</p>;

  return (
    <div className="space-y-5">
      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Server health</h3>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <HealthBar label="CPU" percent={health.cpu.usagePercent} detail={`load ${health.cpu.load1.toFixed(2)} / ${health.cpu.cores} cores`} />
          <HealthBar label="Memory" percent={health.memory.usagePercent} detail={`${formatGB(health.memory.usedBytes)} / ${formatGB(health.memory.totalBytes)}`} />
          {health.disk ? (
            <HealthBar label="Disk" percent={health.disk.usagePercent} detail={`${formatGB(health.disk.usedBytes)} / ${formatGB(health.disk.totalBytes)}`} />
          ) : (
            <div className="rounded-lg border border-slate-100 p-3 text-xs text-slate-400 dark:border-slate-800">Disk usage unavailable</div>
          )}
          <div className="rounded-lg border border-slate-100 p-3 dark:border-slate-800">
            <p className="text-xs font-medium text-slate-600 dark:text-slate-300">Server uptime</p>
            <p className="mt-1.5 text-lg font-semibold text-slate-800 dark:text-slate-100">{formatUptime(health.systemUptimeSeconds)}</p>
            <p className="text-[11px] text-slate-400">process up {formatUptime(health.processUptimeSeconds)}</p>
          </div>
        </div>
      </div>

      <div>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Right now</h3>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <StatTile label="Online now" value={summary.onlineUsers} />
          <StatTile label="Total members" value={summary.totalUsers} />
          <StatTile label="Messages (24h)" value={summary.messagesToday} />
          <StatTile label="Active channels" value={`${summary.activeChannels}/${summary.totalChannels}`} />
        </div>
      </div>
    </div>
  );
}

const SECURITY_EVENT_LABELS = {
  invalid_google_token: 'Invalid Google token',
  non_campus_login_attempt: 'Non-campus login attempt',
  invalid_otp: 'Wrong OTP code',
  otp_lockout: 'OTP lockout (too many wrong tries)',
  invalid_release_token: 'Invalid release-registration token',
};

/** Security monitor — failed logins, invalid tokens, lockouts, each with an offline geo-IP location. */
function SecurityTab() {
  const [events, setEvents] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { getSecurityEvents().then(setEvents).catch((e) => setError(e.message)); }, []);

  if (error) return <p role="alert" className="text-sm text-red-600">{error}</p>;
  if (!events) return <p className="text-sm text-slate-400">Loading…</p>;
  if (events.length === 0) return <p className="text-sm text-slate-400">No suspicious activity logged.</p>;

  return (
    <ul className="space-y-2">
      {events.map((e) => (
        <li key={e.id} className="rounded-lg border border-slate-100 px-3 py-2 text-sm dark:border-slate-800">
          <div className="flex items-baseline justify-between gap-3">
            <span className="font-medium text-red-600 dark:text-red-400">{SECURITY_EVENT_LABELS[e.type] || e.type}</span>
            <span className="shrink-0 text-xs text-slate-400">{timeLabel(e.createdAt)}</span>
          </div>
          <p className="text-xs text-slate-500">
            {e.ip || 'unknown IP'}{e.location ? ` — ${e.location}` : ''}{e.detail ? ` — ${e.detail}` : ''}
          </p>
        </li>
      ))}
    </ul>
  );
}

function AuditTab() {
  const [entries, setEntries] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { getAuditLog().then(setEntries).catch((e) => setError(e.message)); }, []);

  if (error) return <p role="alert" className="text-sm text-red-600">{error}</p>;
  if (!entries) return <p className="text-sm text-slate-400">Loading…</p>;
  if (entries.length === 0) return <p className="text-sm text-slate-400">No admin actions logged yet.</p>;

  return (
    <ul className="space-y-2">
      {entries.map((e) => (
        <li key={e.id} className="rounded-lg border border-slate-100 px-3 py-2 text-sm dark:border-slate-800">
          <div className="flex items-baseline justify-between gap-3">
            <span className="font-medium text-slate-800 dark:text-slate-100">{e.action}</span>
            <span className="shrink-0 text-xs text-slate-400">{timeLabel(e.createdAt)}</span>
          </div>
          <p className="text-xs text-slate-500">
            {e.actor_name} {e.target_type ? `→ ${e.target_type}` : ''} {e.detail ? `— ${e.detail}` : ''}
          </p>
        </li>
      ))}
    </ul>
  );
}

function DeletedTab() {
  const [messages, setMessages] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { getDeletedMessages().then(setMessages).catch((e) => setError(e.message)); }, []);

  if (error) return <p role="alert" className="text-sm text-red-600">{error}</p>;
  if (!messages) return <p className="text-sm text-slate-400">Loading…</p>;
  if (messages.length === 0) return <p className="text-sm text-slate-400">No deleted messages.</p>;

  return (
    <ul className="space-y-2">
      {messages.map((m) => (
        <li key={m.id} className="rounded-lg border border-slate-100 px-3 py-2 text-sm dark:border-slate-800">
          <div className="flex items-baseline justify-between gap-3">
            <span className="font-medium text-slate-800 dark:text-slate-100">{m.sender_name}</span>
            <span className="shrink-0 text-xs text-slate-400">deleted {timeLabel(m.deleted_at)}</span>
          </div>
          <p className="text-slate-600 dark:text-slate-300">{m.text}</p>
        </li>
      ))}
    </ul>
  );
}
