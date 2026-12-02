import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Modal, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";

import Avatar from "../../components/Avatar";
import ActionSheet, { type ActionSheetAction } from "../../components/ActionSheet";
import {
  bulkAddUsers, changeUserRole, deactivateAllStudents, getActivitySummary, getAdminUsers, getAuditLog,
  getDeletedMessages, getPermissions, getSecurityEvents, getSystemHealth, promoteByEmail, removeUser,
  setPermissions, setSuperAdmin, setUserActive,
  type ActivitySummary, type AuditLogEntry, type DeletedMessage, type SecurityEvent, type SystemHealth,
  type WorkspacePermissions,
} from "../../api/admin";
import { getHome } from "../../api/home";
import { apiErrorMessage } from "../../api/client";
import { timeLabel } from "../../lib/format";
import { useAuthStore } from "../../state/authStore";
import { useThemeColors } from "../../state/themeStore";
import { confirmAsync } from "../../components/ConfirmDialog";
import type { User } from "../../types/api";

const ROLES = ["student", "faculty", "admin", "examcell", "coordinator"] as const;
const TABS = [
  { id: "members", label: "Members" },
  { id: "permissions", label: "Permissions" },
  { id: "activity", label: "Activity" },
  { id: "security", label: "Security" },
  { id: "audit", label: "Audit log" },
  { id: "deleted", label: "Deleted" },
] as const;

export default function AdminScreen() {
  const colors = useThemeColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("members");

  return (
    <View style={styles.container}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tabRow} contentContainerStyle={styles.tabRowContent}>
        {TABS.map((t) => (
          <Pressable key={t.id} onPress={() => setTab(t.id)} style={[styles.tab, tab === t.id && styles.tabActive]}>
            <Text style={[styles.tabText, tab === t.id && styles.tabTextActive]}>{t.label}</Text>
          </Pressable>
        ))}
      </ScrollView>
      <View style={styles.tabContent}>
        {tab === "members" ? <MembersTab />
          : tab === "permissions" ? <PermissionsTab />
          : tab === "activity" ? <ActivityTab />
          : tab === "security" ? <SecurityTab />
          : tab === "audit" ? <AuditTab />
          : <DeletedTab />}
      </View>
    </View>
  );
}

/** Slack-style "who can create channels" toggle. Off (default) lets any
 *  member create a channel, on restricts it to workspace admins. Direct
 *  messages are never affected. */
function PermissionsTab() {
  const colors = useThemeColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [perms, setPerms] = useState<WorkspacePermissions | null>(null);
  const [channels, setChannels] = useState<{ id: string; name: string }[]>([]);
  const [channelPickerOpen, setChannelPickerOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [birthdaySaving, setBirthdaySaving] = useState(false);
  const queryClient = useQueryClient();

  useEffect(() => { getPermissions().then(setPerms).catch((e) => setError(apiErrorMessage(e))); }, []);
  // Only the channels this admin is actually a member of — good enough for
  // picking a celebrations channel (there's no separate "every channel in
  // the workspace" admin endpoint).
  useEffect(() => { getHome().then((d) => setChannels(d.channels)).catch(() => {}); }, []);

  const setBirthdayChannel = async (channelId: string | null) => {
    setChannelPickerOpen(false);
    setBirthdaySaving(true);
    try {
      const updated = await setPermissions({ birthday_channel_id: channelId });
      setPerms(updated);
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBirthdaySaving(false);
    }
  };

  const toggle = async () => {
    if (!perms) return;
    const next = !perms.restrict_channel_creation;
    setSaving(true);
    try {
      const updated = await setPermissions({ restrict_channel_creation: next });
      setPerms(updated);
      // HomeScreen's FAB/add-channel entry points read this same endpoint
      // through react-query with a 60s staleTime — without this the toggle
      // would silently take up to a minute to actually take effect.
      queryClient.setQueryData(["permissions"], updated);
      queryClient.invalidateQueries({ queryKey: ["permissions"] });
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  if (error) return <Text style={styles.error}>{error}</Text>;
  if (!perms) return <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} />;

  return (
    <View>
      <Text style={styles.sectionLabel}>WHO CAN CREATE CHANNELS</Text>
      <View style={styles.permRow}>
        <View style={{ flex: 1, paddingRight: 10 }}>
          <Text style={styles.permTitle}>Restrict channel creation to admins</Text>
          <Text style={styles.permDetail}>
            {perms.restrict_channel_creation
              ? "Only workspace admins can create channels right now."
              : "Any member can create a (public) channel. Private channels are always admin-only."}
          </Text>
          <Text style={styles.permDetail}>Starting a direct message is never affected by this.</Text>
        </View>
        <Switch value={perms.restrict_channel_creation} onValueChange={toggle} disabled={saving} />
      </View>

      <Text style={styles.sectionLabel}>BIRTHDAY BOT</Text>
      <Pressable style={styles.permRow} onPress={() => setChannelPickerOpen(true)} disabled={birthdaySaving}>
        <View style={{ flex: 1, paddingRight: 10 }}>
          <Text style={styles.permTitle}>Celebrations channel</Text>
          <Text style={styles.permDetail}>
            {perms.birthday_channel_id
              ? `Posts in #${channels.find((c) => c.id === perms.birthday_channel_id)?.name ?? "…"} every morning for anyone with a birthday today.`
              : "Not set — Birthday Bot stays quiet until a channel is chosen."}
          </Text>
        </View>
        {birthdaySaving ? <ActivityIndicator color={colors.primary} /> : <Text style={{ color: colors.primary, fontSize: 13 }}>Change</Text>}
      </Pressable>

      <ActionSheet
        visible={channelPickerOpen}
        title="Celebrations channel"
        actions={[
          { key: "none", label: "None", icon: "close-circle-outline", onPress: () => setBirthdayChannel(null) },
          ...channels.map((c) => ({
            key: c.id,
            label: `#${c.name}`,
            icon: "megaphone-outline" as const,
            onPress: () => setBirthdayChannel(c.id),
          })),
        ]}
        onClose={() => setChannelPickerOpen(false)}
      />
    </View>
  );
}

function MembersTab() {
  const colors = useThemeColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const selfId = useAuthStore((s) => s.user?.id);
  const isSuperAdmin = useAuthStore((s) => !!s.user?.is_superadmin);
  const [users, setUsers] = useState<User[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bulkEmails, setBulkEmails] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [promoteEmail, setPromoteEmail] = useState("");
  const [promoteBusy, setPromoteBusy] = useState(false);
  const [promoteModalOpen, setPromoteModalOpen] = useState(false);
  const [memberSearch, setMemberSearch] = useState("");
  const [fabOpen, setFabOpen] = useState(false);
  const [rowMenuUser, setRowMenuUser] = useState<User | null>(null);
  const [statFilter, setStatFilter] = useState<"all" | "admin" | "superadmin">("all");

  const load = () => getAdminUsers().then(setUsers).catch((e) => setError(apiErrorMessage(e)));
  useEffect(() => { load(); }, []);

  const onRoleChange = (user: User) => {
    // Promoting to/from admin is superadmin-only (enforced server-side
    // too) — a plain admin viewing another admin's row only gets the
    // non-admin roles offered, same reasoning as hiding it on web.
    const options = ROLES.filter((r) => r !== "admin" || isSuperAdmin || user.role === "admin");
    Alert.alert(
      "Change role",
      user.name,
      options.map((r) => ({ text: r, onPress: () => changeUserRole(user.id, r).then(load).catch((e) => setError(apiErrorMessage(e))) }))
    );
  };

  const onToggleSuperAdmin = async (user: User) => {
    try { await setSuperAdmin(user.id, !user.is_superadmin); load(); } catch (e) { setError(apiErrorMessage(e)); }
  };

  const onToggleActive = async (user: User) => {
    try { await setUserActive(user.id, user.is_active === false); load(); } catch (e) { setError(apiErrorMessage(e)); }
  };

  const onRemove = async (user: User) => {
    const ok = await confirmAsync({ title: "Remove member", message: `Remove ${user.name} from the workspace?`, confirmText: "Remove", destructive: true });
    if (!ok) return;
    try { await removeUser(user.id); load(); } catch (e) { setError(apiErrorMessage(e)); }
  };

  const onBulkAdd = async () => {
    setBulkBusy(true);
    try {
      const emails = bulkEmails.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
      const result = await bulkAddUsers(emails);
      Alert.alert("Bulk add", `${result.added.length} added, ${result.skipped.length} skipped`);
      setBulkEmails("");
      setBulkModalOpen(false);
      load();
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setBulkBusy(false);
    }
  };

  const onPromote = async () => {
    setPromoteBusy(true);
    try {
      await promoteByEmail(promoteEmail.trim().toLowerCase());
      Alert.alert("Promoted", `${promoteEmail.trim()} is now an admin.`);
      setPromoteEmail("");
      setPromoteModalOpen(false);
      load();
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setPromoteBusy(false);
    }
  };

  const [deactivatingStudents, setDeactivatingStudents] = useState(false);
  const onDeactivateAllStudents = async () => {
    const ok = await confirmAsync({
      title: "Deactivate every student account?",
      message: "This locks out every current student member immediately. Not a delete — reversible one at a time.",
      confirmText: "Deactivate all",
      destructive: true,
    });
    if (!ok) return;
    setDeactivatingStudents(true);
    try {
      const { deactivated } = await deactivateAllStudents();
      Alert.alert("Done", `${deactivated} student account(s) deactivated.`);
      load();
    } catch (e) {
      setError(apiErrorMessage(e));
    } finally {
      setDeactivatingStudents(false);
    }
  };

  if (error) return <Text style={styles.error}>{error}</Text>;
  if (!users) return <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} />;

  const filteredUsers = users.filter((u) => {
    if (statFilter === "admin" && u.role !== "admin") return false;
    if (statFilter === "superadmin" && !u.is_superadmin) return false;
    const q = memberSearch.trim().toLowerCase();
    if (!q) return true;
    const email = (u.campusEmail || u.campus_email || u.email || "").toLowerCase();
    return u.name?.toLowerCase().includes(q) || email.includes(q);
  });

  const adminCount = users.filter((u) => u.role === "admin").length;
  const superadminCount = users.filter((u) => u.is_superadmin).length;

  const fabActions: ActionSheetAction[] = [];
  if (isSuperAdmin) {
    fabActions.push({
      key: "promote", label: "Promote to admin by email", icon: "person-add-outline",
      onPress: () => setPromoteModalOpen(true),
    });
  }
  fabActions.push({
    key: "bulk", label: "Bulk add by campus email", icon: "people-outline",
    onPress: () => setBulkModalOpen(true),
  });
  if (isSuperAdmin) {
    fabActions.push({
      key: "deactivate-students", label: "Deactivate all students", icon: "close-circle-outline",
      destructive: true, onPress: onDeactivateAllStudents,
    });
  }

  const rowMenuActions: ActionSheetAction[] = rowMenuUser ? [
    ...(isSuperAdmin && rowMenuUser.role === "admin" ? [{
      key: "superadmin", label: rowMenuUser.is_superadmin ? "Revoke superadmin" : "Make superadmin",
      icon: "shield-checkmark-outline" as const, onPress: () => onToggleSuperAdmin(rowMenuUser),
    }] : []),
    ...(isSuperAdmin && rowMenuUser.role === "admin" ? [{
      key: "remove-admin", label: "Remove admin",
      icon: "person-remove-outline" as const, onPress: () => changeUserRole(rowMenuUser.id, "student").then(load).catch((e: unknown) => setError(apiErrorMessage(e))),
    }] : []),
    ...(isSuperAdmin && rowMenuUser.role !== "admin" ? [{
      key: "make-admin", label: "Make admin",
      icon: "person-add-outline" as const, onPress: () => changeUserRole(rowMenuUser.id, "admin").then(load).catch((e: unknown) => setError(apiErrorMessage(e))),
    }] : []),
    {
      key: "active", label: rowMenuUser.is_active === false ? "Reactivate" : "Deactivate",
      icon: "power-outline", onPress: () => onToggleActive(rowMenuUser),
    },
    {
      key: "remove", label: "Remove from workspace", icon: "trash-outline",
      destructive: true, onPress: () => onRemove(rowMenuUser),
    },
  ] : [];

  return (
    <>
      <FlatList
        data={filteredUsers}
        keyExtractor={(u) => u.id}
        contentContainerStyle={{ paddingBottom: 24 }}
        ListHeaderComponent={
          <View>
            <View style={styles.statRow}>
              <StatTile label="Members" value={users.length} active={statFilter === "all"} onPress={() => setStatFilter("all")} />
              <StatTile label="Admins" value={adminCount} active={statFilter === "admin"} onPress={() => setStatFilter(statFilter === "admin" ? "all" : "admin")} />
              <StatTile label="Superadmin" value={superadminCount} active={statFilter === "superadmin"} onPress={() => setStatFilter(statFilter === "superadmin" ? "all" : "superadmin")} />
            </View>
            {statFilter !== "all" && (
              <Pressable onPress={() => setStatFilter("all")} style={{ paddingHorizontal: 4, paddingBottom: 8 }}>
                <Text style={{ color: colors.primary, fontSize: 12 }}>
                  Showing only {statFilter === "admin" ? "admins" : "superadmins"} · Clear
                </Text>
              </Pressable>
            )}

            <View style={styles.toolbarRow}>
              <TextInput
                value={memberSearch}
                onChangeText={setMemberSearch}
                placeholder="Search members by name or email"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                style={[styles.bulkInput, { flex: 1, minHeight: 0 }]}
              />
              <Pressable onPress={() => setFabOpen(true)} style={styles.fabPlus}>
                <Text style={{ color: colors.primaryText, fontSize: 20, fontWeight: "700", lineHeight: 22 }}>＋</Text>
              </Pressable>
            </View>

            <Text style={styles.sectionLabel}>ALL MEMBERS</Text>
          </View>
        }
        renderItem={({ item }) => (
          <View style={styles.memberRow}>
            <Avatar name={item.name} url={item.avatarUrl} size={36} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.memberName}>
                {item.name}
                {item.is_superadmin ? <Text style={styles.superadminChip}>  SUPER</Text> : null}
              </Text>
              <Text style={styles.memberEmail}>{item.campusEmail || item.campus_email || item.email}</Text>
              <View style={styles.memberMetaRow}>
                <Pressable
                  onPress={() => onRoleChange(item)}
                  disabled={item.id === selfId || (item.role === "admin" && !isSuperAdmin)}
                >
                  <Text style={styles.roleChip}>{item.role}</Text>
                </Pressable>
                {item.is_active === false ? <Text style={styles.deactivatedChip}>Deactivated</Text> : null}
              </View>
            </View>
            {item.id !== selfId ? (
              <Pressable onPress={() => setRowMenuUser(item)} hitSlop={10} style={{ padding: 4 }}>
                <Text style={{ color: colors.textMuted, fontSize: 18 }}>⋮</Text>
              </Pressable>
            ) : null}
          </View>
        )}
      />

      <ActionSheet
        visible={fabOpen}
        title="Add & manage members"
        actions={fabActions}
        onClose={() => setFabOpen(false)}
      />

      <ActionSheet
        visible={!!rowMenuUser}
        title={rowMenuUser?.name || ""}
        actions={rowMenuActions}
        onClose={() => setRowMenuUser(null)}
      />

      <Modal visible={promoteModalOpen} transparent animationType="fade" onRequestClose={() => setPromoteModalOpen(false)}>
        <Pressable style={styles.modalBackdrop} onPress={() => setPromoteModalOpen(false)}>
          <Pressable style={styles.modalCard} onPress={(e) => e.stopPropagation()}>
            <Text style={styles.modalTitle}>Promote to admin by email</Text>
            <Text style={styles.permDetail}>Creates the account if they haven't signed in yet. Grant superadmin separately, from their row.</Text>
            <TextInput
              value={promoteEmail}
              onChangeText={setPromoteEmail}
              placeholder="name@cutm.ac.in"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              keyboardType="email-address"
              autoFocus
              style={[styles.bulkInput, { minHeight: 0, marginTop: 10 }]}
            />
            <View style={styles.modalActions}>
              <Pressable onPress={() => setPromoteModalOpen(false)}><Text style={styles.linkText}>Cancel</Text></Pressable>
              <Pressable onPress={onPromote} disabled={promoteBusy || !promoteEmail.trim()}>
                <Text style={styles.bulkButtonText2}>{promoteBusy ? "Promoting…" : "Promote"}</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      <Modal visible={bulkModalOpen} transparent animationType="fade" onRequestClose={() => setBulkModalOpen(false)}>
        <Pressable style={styles.modalBackdrop} onPress={() => setBulkModalOpen(false)}>
          <Pressable style={styles.modalCard} onPress={(e) => e.stopPropagation()}>
            <Text style={styles.modalTitle}>Bulk add by campus email</Text>
            <Text style={styles.permDetail}>Comma or newline separated.</Text>
            <TextInput
              value={bulkEmails}
              onChangeText={setBulkEmails}
              placeholder="one@cutm.ac.in, two@cutmap.ac.in ..."
              placeholderTextColor={colors.textMuted}
              multiline
              autoFocus
              style={[styles.bulkInput, { marginTop: 10 }]}
            />
            <View style={styles.modalActions}>
              <Pressable onPress={() => setBulkModalOpen(false)}><Text style={styles.linkText}>Cancel</Text></Pressable>
              <Pressable onPress={onBulkAdd} disabled={bulkBusy || !bulkEmails.trim()}>
                <Text style={styles.bulkButtonText2}>{bulkBusy ? "Adding…" : "Add"}</Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

function AuditTab() {
  const colors = useThemeColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [entries, setEntries] = useState<AuditLogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { getAuditLog().then(setEntries).catch((e) => setError(apiErrorMessage(e))); }, []);

  if (error) return <Text style={styles.error}>{error}</Text>;
  if (!entries) return <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} />;
  if (entries.length === 0) return <Text style={styles.empty}>No admin actions logged yet.</Text>;

  return (
    <FlatList
      data={entries}
      keyExtractor={(e) => e.id}
      renderItem={({ item }) => (
        <View style={styles.logRow}>
          <View style={styles.memberMetaRow}>
            <Text style={styles.logAction}>{item.action}</Text>
            <Text style={styles.logTime}>{timeLabel(new Date(item.createdAt).getTime())}</Text>
          </View>
          <Text style={styles.logDetail}>
            {item.actor_name} {item.target_type ? `→ ${item.target_type}` : ""} {item.detail ? `— ${item.detail}` : ""}
          </Text>
        </View>
      )}
    />
  );
}

function DeletedTab() {
  const colors = useThemeColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [messages, setMessages] = useState<DeletedMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { getDeletedMessages().then(setMessages).catch((e) => setError(apiErrorMessage(e))); }, []);

  if (error) return <Text style={styles.error}>{error}</Text>;
  if (!messages) return <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} />;
  if (messages.length === 0) return <Text style={styles.empty}>No deleted messages.</Text>;

  return (
    <FlatList
      data={messages}
      keyExtractor={(m) => m.id}
      renderItem={({ item }) => (
        <View style={styles.logRow}>
          <View style={styles.memberMetaRow}>
            <Text style={styles.logAction}>{item.sender_name}</Text>
            <Text style={styles.logTime}>deleted {timeLabel(new Date(item.deleted_at).getTime())}</Text>
          </View>
          <Text style={styles.logDetail}>{item.text}</Text>
        </View>
      )}
    />
  );
}

const formatGB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const formatUptime = (seconds: number) => {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
};

function HealthBar({ label, percent, detail }: { label: string; percent: number; detail?: string }) {
  const colors = useThemeColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const barColor = percent >= 90 ? colors.danger : percent >= 70 ? colors.warning : colors.success;
  return (
    <View style={styles.healthCard}>
      <View style={styles.healthCardHeader}>
        <Text style={styles.healthLabel}>{label}</Text>
        <Text style={styles.healthPercent}>{percent}%</Text>
      </View>
      <View style={styles.healthTrack}>
        <View style={[styles.healthFill, { width: `${Math.min(100, percent)}%`, backgroundColor: barColor }]} />
      </View>
      {detail ? <Text style={styles.healthDetail}>{detail}</Text> : null}
    </View>
  );
}

function StatTile({
  label, value, active, onPress,
}: { label: string; value: string | number; active?: boolean; onPress?: () => void }) {
  const colors = useThemeColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const content = (
    <View style={[styles.statTile, active ? { borderColor: colors.primary, borderWidth: 1 } : null]}>
      <Text style={styles.statValue}>{value}</Text>
      <Text style={styles.statLabel}>{label}</Text>
    </View>
  );
  if (!onPress) return content;
  return <Pressable onPress={onPress}>{content}</Pressable>;
}

/** Server health (CPU/memory/disk/uptime) + a live activity snapshot — polls every 8s while open. */
function ActivityTab() {
  const colors = useThemeColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [health, setHealth] = useState<SystemHealth | null>(null);
  const [summary, setSummary] = useState<ActivitySummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      Promise.all([getSystemHealth(), getActivitySummary()])
        .then(([h, s]) => { if (!cancelled) { setHealth(h); setSummary(s); } })
        .catch((e) => { if (!cancelled) setError(apiErrorMessage(e)); });
    };
    load();
    const interval = setInterval(load, 8000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  if (error) return <Text style={styles.error}>{error}</Text>;
  if (!health || !summary) return <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} />;

  return (
    <ScrollView>
      <Text style={styles.sectionLabel}>SERVER HEALTH</Text>
      <View style={styles.healthGrid}>
        <HealthBar label="CPU" percent={health.cpu.usagePercent} detail={`load ${health.cpu.load1.toFixed(2)} / ${health.cpu.cores} cores`} />
        <HealthBar label="Memory" percent={health.memory.usagePercent} detail={`${formatGB(health.memory.usedBytes)} / ${formatGB(health.memory.totalBytes)}`} />
        {health.disk ? (
          <HealthBar label="Disk" percent={health.disk.usagePercent} detail={`${formatGB(health.disk.usedBytes)} / ${formatGB(health.disk.totalBytes)}`} />
        ) : (
          <View style={styles.healthCard}><Text style={styles.healthDetail}>Disk usage unavailable</Text></View>
        )}
        <View style={styles.healthCard}>
          <Text style={styles.healthLabel}>Server uptime</Text>
          <Text style={styles.uptimeValue}>{formatUptime(health.systemUptimeSeconds)}</Text>
          <Text style={styles.healthDetail}>process up {formatUptime(health.processUptimeSeconds)}</Text>
        </View>
      </View>

      <Text style={styles.sectionLabel}>RIGHT NOW</Text>
      <View style={styles.healthGrid}>
        <StatTile label="Online now" value={summary.onlineUsers} />
        <StatTile label="Total members" value={summary.totalUsers} />
        <StatTile label="Messages (24h)" value={summary.messagesToday} />
        <StatTile label="Active channels" value={`${summary.activeChannels}/${summary.totalChannels}`} />
      </View>
    </ScrollView>
  );
}

const SECURITY_EVENT_LABELS: Record<string, string> = {
  invalid_google_token: "Invalid Google token",
  non_campus_login_attempt: "Non-campus login attempt",
  invalid_otp: "Wrong OTP code",
  otp_lockout: "OTP lockout (too many wrong tries)",
  invalid_release_token: "Invalid release-registration token",
};

/** Security monitor — failed logins, invalid tokens, lockouts, each with an offline geo-IP location. */
function SecurityTab() {
  const colors = useThemeColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [events, setEvents] = useState<SecurityEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { getSecurityEvents().then(setEvents).catch((e) => setError(apiErrorMessage(e))); }, []);

  if (error) return <Text style={styles.error}>{error}</Text>;
  if (!events) return <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} />;
  if (events.length === 0) return <Text style={styles.empty}>No suspicious activity logged.</Text>;

  return (
    <FlatList
      data={events}
      keyExtractor={(e) => String(e.id)}
      renderItem={({ item }) => (
        <View style={styles.logRow}>
          <View style={styles.memberMetaRow}>
            <Text style={styles.securityAction}>{SECURITY_EVENT_LABELS[item.type] || item.type}</Text>
            <Text style={styles.logTime}>{timeLabel(new Date(item.createdAt).getTime())}</Text>
          </View>
          <Text style={styles.logDetail}>
            {item.ip || "unknown IP"}{item.location ? ` — ${item.location}` : ""}{item.detail ? ` — ${item.detail}` : ""}
          </Text>
        </View>
      )}
    />
  );
}

const makeStyles = (colors: ReturnType<typeof useThemeColors>) => StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
    padding: 16,
  },
  tabRow: {
    // Fixed, bounded height — without this, a horizontal ScrollView with
    // no explicit size can expand to fill whatever vertical space its
    // sibling below doesn't use (e.g. a tab showing just a one-line error
    // instead of a full list), and a row's default cross-axis alignItems
    // is "stretch", so every tab pill stretched to match: the exact giant
    // vertical-pill bug this was shipped with.
    height: 40,
    flexGrow: 0,
    flexShrink: 0,
    marginBottom: 12,
  },
  tabRowContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  tabContent: {
    flex: 1,
  },
  tab: {
    paddingHorizontal: 12,
    height: 32,
    justifyContent: "center",
    alignItems: "center",
    alignSelf: "center",
    borderRadius: 999,
    backgroundColor: colors.surface,
  },
  tabActive: {
    backgroundColor: colors.primary,
  },
  tabText: {
    fontSize: 12,
    fontWeight: "600",
    color: colors.textMuted,
  },
  tabTextActive: {
    color: colors.primaryText,
  },
  error: {
    color: colors.danger,
    marginTop: 16,
    textAlign: "center",
  },
  empty: {
    color: colors.textMuted,
    marginTop: 16,
    textAlign: "center",
  },
  bulkBox: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    padding: 10,
    marginBottom: 12,
  },
  statRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 12,
  },
  toolbarRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginBottom: 12,
  },
  fabPlus: {
    width: 40,
    height: 40,
    borderRadius: 10,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  modalCard: {
    width: "100%",
    maxWidth: 360,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 16,
    padding: 18,
  },
  modalTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.text,
    marginBottom: 4,
  },
  modalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 18,
    marginTop: 14,
  },
  bulkButtonText2: {
    color: colors.primary,
    fontWeight: "700",
    fontSize: 13,
  },
  dangerBox: {
    borderWidth: 1,
    borderColor: colors.danger,
    backgroundColor: `${colors.danger}14`,
    borderRadius: 10,
    padding: 10,
    marginBottom: 12,
  },
  dangerLabel: {
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    color: colors.danger,
    marginBottom: 4,
  },
  dangerButton: {
    marginTop: 8,
    alignSelf: "flex-start",
    backgroundColor: colors.danger,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  bulkLabel: {
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    color: colors.textMuted,
    marginBottom: 6,
  },
  bulkInput: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    padding: 8,
    fontSize: 13,
    color: colors.text,
    minHeight: 44,
    textAlignVertical: "top",
  },
  bulkButton: {
    marginTop: 8,
    alignSelf: "flex-start",
    backgroundColor: colors.primary,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  bulkButtonText: {
    color: colors.primaryText,
    fontSize: 12,
    fontWeight: "600",
  },
  memberRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  memberName: {
    fontSize: 14,
    fontWeight: "600",
    color: colors.text,
  },
  memberEmail: {
    fontSize: 11,
    color: colors.textMuted,
  },
  memberMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 4,
  },
  roleChip: {
    fontSize: 11,
    color: colors.primary,
    borderWidth: 1,
    borderColor: colors.primary,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 1,
  },
  deactivatedChip: {
    fontSize: 11,
    color: colors.danger,
  },
  superadminChip: {
    fontSize: 9,
    fontWeight: "800",
    color: "#06130D",
    backgroundColor: colors.warning,
    borderRadius: 999,
    overflow: "hidden",
    paddingHorizontal: 6,
  },
  permRow: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    padding: 12,
  },
  permTitle: {
    fontSize: 14,
    fontWeight: "600",
    color: colors.text,
    marginBottom: 4,
  },
  permDetail: {
    fontSize: 11,
    color: colors.textMuted,
    marginTop: 2,
  },
  linkText: {
    fontSize: 11,
    color: colors.primary,
  },
  linkTextDanger: {
    fontSize: 11,
    color: colors.danger,
  },
  logRow: {
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  logAction: {
    fontSize: 13,
    fontWeight: "600",
    color: colors.text,
  },
  logTime: {
    fontSize: 11,
    color: colors.textMuted,
  },
  logDetail: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 2,
  },
  securityAction: {
    fontSize: 13,
    fontWeight: "600",
    color: colors.danger,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    color: colors.textMuted,
    marginBottom: 8,
    marginTop: 4,
  },
  healthGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginBottom: 16,
  },
  healthCard: {
    flexBasis: "47%",
    flexGrow: 1,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    padding: 10,
  },
  healthCardHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: 6,
  },
  healthLabel: {
    fontSize: 12,
    fontWeight: "600",
    color: colors.textMuted,
  },
  healthPercent: {
    fontSize: 12,
    fontWeight: "700",
    color: colors.text,
  },
  healthTrack: {
    height: 6,
    borderRadius: 3,
    backgroundColor: colors.surface,
    overflow: "hidden",
  },
  healthFill: {
    height: "100%",
  },
  healthDetail: {
    fontSize: 10,
    color: colors.textMuted,
    marginTop: 4,
  },
  uptimeValue: {
    fontSize: 16,
    fontWeight: "700",
    color: colors.text,
    marginTop: 2,
  },
  statTile: {
    flexBasis: "47%",
    flexGrow: 1,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    padding: 10,
    alignItems: "center",
  },
  statValue: {
    fontSize: 20,
    fontWeight: "700",
    color: colors.text,
  },
  statLabel: {
    fontSize: 11,
    color: colors.textMuted,
    marginTop: 2,
  },
});
