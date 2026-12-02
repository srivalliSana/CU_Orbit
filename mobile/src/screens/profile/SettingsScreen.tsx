import { useEffect, useState } from "react";
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import DateTimePicker from "@react-native-community/datetimepicker";

import Avatar from "../../components/Avatar";
import { useThemeColors, useThemeStore, type ThemeMode } from "../../state/themeStore";
import { useAuthStore } from "../../state/authStore";
import { useNotificationStatusStore } from "../../state/notificationStatusStore";
import { registerForPushNotifications } from "../../hooks/useNotifications";
import { setDoNotDisturb } from "../../api/conversations";
import { getBlockedUsers, unblockUser, updateProfile } from "../../api/users";
import { confirmTwoFactorEnroll, disableTwoFactor, startTwoFactorEnroll } from "../../api/auth";
import type { User } from "../../types/api";

const THEME_OPTIONS: { value: ThemeMode; label: string; icon: keyof typeof Ionicons.glyphMap }[] = [
  { value: "system", label: "System default", icon: "phone-portrait-outline" },
  { value: "light", label: "Light", icon: "sunny-outline" },
  { value: "dark", label: "Dark", icon: "moon-outline" },
];

const DND_OPTIONS = [
  { minutes: 60, label: "For 1 hour" },
  { minutes: 480, label: "For 8 hours" },
  { minutes: 1440, label: "Until tomorrow" },
];

export default function SettingsScreen() {
  const colors = useThemeColors();
  const mode = useThemeStore((s) => s.mode);
  const setMode = useThemeStore((s) => s.setMode);
  const user = useAuthStore((s) => s.user);
  const [dndBusy, setDndBusy] = useState(false);
  const [digestBusy, setDigestBusy] = useState(false);
  const [twofaStage, setTwofaStage] = useState<"idle" | "enrolling" | "busy">("idle");
  const [twofaCode, setTwofaCode] = useState("");
  const [twofaError, setTwofaError] = useState<string | null>(null);

  const pushStatus = useNotificationStatusStore((s) => s.status);
  const pushError = useNotificationStatusStore((s) => s.error);

  const [blocked, setBlocked] = useState<User[] | null>(null);
  useEffect(() => { getBlockedUsers().then(setBlocked).catch(() => setBlocked([])); }, []);

  const unblock = async (id: string) => {
    await unblockUser(id).catch(() => {});
    setBlocked((rows) => rows?.filter((r) => r.id !== id) ?? rows);
  };

  const startTwofaEnroll = async () => {
    setTwofaError(null);
    setTwofaStage("busy");
    try {
      await startTwoFactorEnroll();
      setTwofaStage("enrolling");
    } catch (e) {
      setTwofaError(e instanceof Error ? e.message : "Could not send a code.");
      setTwofaStage("idle");
    }
  };

  const confirmTwofaEnroll = async () => {
    setTwofaError(null);
    setTwofaStage("busy");
    try {
      const updated = await confirmTwoFactorEnroll(twofaCode.trim());
      useAuthStore.getState().updateUser(updated);
      setTwofaStage("idle");
      setTwofaCode("");
    } catch (e) {
      setTwofaError(e instanceof Error ? e.message : "Wrong code.");
      setTwofaStage("enrolling");
    }
  };

  const turnOffTwofa = async () => {
    setTwofaError(null);
    setTwofaStage("busy");
    try {
      const updated = await disableTwoFactor();
      useAuthStore.getState().updateUser(updated);
    } catch (e) {
      setTwofaError(e instanceof Error ? e.message : "Could not turn off two-factor authentication.");
    } finally {
      setTwofaStage("idle");
    }
  };

  const dndUntil = user?.dnd_until ? new Date(user.dnd_until) : null;
  const dndActive = !!dndUntil && dndUntil.getTime() > Date.now();

  const applyDnd = async (minutes: number) => {
    setDndBusy(true);
    try {
      const { dnd_until } = await setDoNotDisturb(minutes);
      if (user) useAuthStore.getState().updateUser({ ...user, dnd_until });
    } finally {
      setDndBusy(false);
    }
  };

  const toggleDigest = async () => {
    setDigestBusy(true);
    try {
      const updated = await updateProfile({ email_digest_opt_out: !user?.email_digest_opt_out });
      useAuthStore.getState().updateUser(updated);
    } finally {
      setDigestBusy(false);
    }
  };

  // "MM-DD" only, no year — Birthday Bot's source of truth. The picker
  // still shows a full date (no month/day-only picker on either platform);
  // a placeholder year is discarded in saveBirthday below.
  const [birthdayBusy, setBirthdayBusy] = useState(false);
  const [birthdayPickerOpen, setBirthdayPickerOpen] = useState(false);
  const birthdayDate = user?.birthday
    ? new Date(2000, Number(user.birthday.slice(0, 2)) - 1, Number(user.birthday.slice(3, 5)))
    : new Date(2000, 0, 1);

  const saveBirthday = async (date: Date | null) => {
    setBirthdayBusy(true);
    try {
      const value = date ? `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}` : null;
      const updated = await updateProfile({ birthday: value });
      useAuthStore.getState().updateUser(updated);
    } finally {
      setBirthdayBusy(false);
    }
  };

  return (
    <ScrollView style={{ backgroundColor: colors.background }} contentContainerStyle={styles.container}>
      <Text style={[styles.sectionTitle, { color: colors.textMuted }]}>Theme</Text>
      <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        {THEME_OPTIONS.map((opt, i) => (
          <Pressable
            key={opt.value}
            onPress={() => setMode(opt.value)}
            style={[
              styles.row,
              i < THEME_OPTIONS.length - 1 && { borderBottomWidth: 1, borderBottomColor: colors.border },
            ]}
          >
            <View style={[styles.menuIcon, { backgroundColor: `${colors.primary}1a` }]}>
              <Ionicons name={opt.icon} size={16} color={colors.primary} />
            </View>
            <Text style={[styles.rowText, { color: colors.text, flex: 1 }]}>{opt.label}</Text>
            {mode === opt.value && <Ionicons name="checkmark" size={20} color={colors.primary} />}
          </Pressable>
        ))}
      </View>

      <Text style={[styles.sectionTitle, { color: colors.textMuted }]}>Notifications</Text>
      <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.rowText, { color: colors.text }]}>Push notifications</Text>
            <Text style={[styles.hint, { color: pushStatus === "registered" ? colors.textMuted : colors.danger, padding: 0, marginTop: 2 }]}>
              {pushStatus === "registered"
                ? "This device is registered to receive pushes."
                : pushStatus === "registering"
                ? "Registering this device…"
                : pushStatus === "permission_denied"
                ? "Notification permission is off — enable it in your phone's system settings for this app."
                : pushStatus === "error"
                ? `Couldn't register this device${pushError ? `: ${pushError}` : "."}`
                : "Not yet registered."}
            </Text>
          </View>
          {pushStatus === "registering" ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : pushStatus !== "registered" ? (
            <Pressable onPress={() => registerForPushNotifications()}>
              <Text style={[styles.rowText, { color: colors.primary, fontSize: 13 }]}>Retry</Text>
            </Pressable>
          ) : null}
        </View>
        <View style={[styles.row, { borderTopWidth: 1, borderTopColor: colors.border }]}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.rowText, { color: colors.text }]}>Do not disturb</Text>
            <Text style={[styles.hint, { color: colors.textMuted, padding: 0, marginTop: 2 }]}>
              {dndActive
                ? `Paused until ${dndUntil!.toLocaleString([], { hour: "2-digit", minute: "2-digit", month: "short", day: "numeric" })}`
                : "All push notifications are on."}
            </Text>
          </View>
          {dndBusy && <ActivityIndicator size="small" color={colors.primary} />}
          {dndActive && !dndBusy && (
            <Pressable onPress={() => applyDnd(0)}>
              <Text style={[styles.rowText, { color: colors.primary, fontSize: 13 }]}>Turn off</Text>
            </Pressable>
          )}
        </View>
        {!dndActive && (
          <View style={[styles.dndOptionsRow, { borderTopWidth: 1, borderTopColor: colors.border }]}>
            {DND_OPTIONS.map((opt) => (
              <Pressable key={opt.minutes} onPress={() => applyDnd(opt.minutes)} disabled={dndBusy} style={styles.dndOption}>
                <Text style={[styles.dndOptionText, { color: colors.primary }]}>{opt.label}</Text>
              </Pressable>
            ))}
          </View>
        )}
        <View style={[styles.row, { borderTopWidth: 1, borderTopColor: colors.border }]}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.rowText, { color: colors.text }]}>Email digest</Text>
            <Text style={[styles.hint, { color: colors.textMuted, padding: 0, marginTop: 2 }]}>
              A daily email summarizing unread mentions and messages.
            </Text>
          </View>
          {digestBusy ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : (
            <Switch value={!user?.email_digest_opt_out} onValueChange={toggleDigest} />
          )}
        </View>
      </View>

      <Text style={[styles.sectionTitle, { color: colors.textMuted }]}>Birthday</Text>
      <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.rowText, { color: colors.text }]}>Your birthday</Text>
            <Text style={[styles.hint, { color: colors.textMuted, padding: 0, marginTop: 2 }]}>
              {user?.birthday
                ? `Birthday Bot will celebrate you on ${birthdayDate.toLocaleDateString(undefined, { month: "long", day: "numeric" })}.`
                : "Opt in to have Birthday Bot celebrate you — day and month only, no year."}
            </Text>
          </View>
          {birthdayBusy ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : (
            <Pressable onPress={() => setBirthdayPickerOpen(true)}>
              <Text style={[styles.rowText, { color: colors.primary, fontSize: 13 }]}>{user?.birthday ? "Change" : "Set"}</Text>
            </Pressable>
          )}
        </View>
        {user?.birthday && !birthdayBusy ? (
          <View style={[styles.row, { borderTopWidth: 1, borderTopColor: colors.border }]}>
            <Pressable onPress={() => saveBirthday(null)}>
              <Text style={[styles.rowText, { color: colors.danger, fontSize: 13 }]}>Clear birthday</Text>
            </Pressable>
          </View>
        ) : null}
        {birthdayPickerOpen && Platform.OS === "android" && (
          <DateTimePicker
            value={birthdayDate}
            mode="date"
            onChange={(event, picked) => {
              setBirthdayPickerOpen(false);
              if (event.type !== "dismissed" && picked) saveBirthday(picked);
            }}
          />
        )}
        {birthdayPickerOpen && Platform.OS === "ios" && (
          <View style={[styles.row, { borderTopWidth: 1, borderTopColor: colors.border }]}>
            <DateTimePicker
              value={birthdayDate}
              mode="date"
              display="spinner"
              onChange={(_, picked) => picked && saveBirthday(picked)}
            />
            <Pressable onPress={() => setBirthdayPickerOpen(false)}>
              <Text style={[styles.rowText, { color: colors.primary, fontSize: 13, fontWeight: "700" }]}>Done</Text>
            </Pressable>
          </View>
        )}
      </View>

      <Text style={[styles.sectionTitle, { color: colors.textMuted }]}>Security</Text>
      <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.rowText, { color: colors.text }]}>Two-factor authentication</Text>
            <Text style={[styles.hint, { color: colors.textMuted, padding: 0, marginTop: 2 }]}>
              {user?.twofa_enabled
                ? "On — signing in with Google also asks for an emailed code."
                : "Adds a second emailed code when signing in with Google."}
            </Text>
          </View>
          {twofaStage === "busy" ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : user?.twofa_enabled ? (
            <Pressable onPress={turnOffTwofa}>
              <Text style={[styles.rowText, { color: colors.primary, fontSize: 13 }]}>Turn off</Text>
            </Pressable>
          ) : twofaStage === "idle" ? (
            <Pressable onPress={startTwofaEnroll}>
              <Text style={[styles.rowText, { color: colors.primary, fontSize: 13 }]}>Turn on</Text>
            </Pressable>
          ) : null}
        </View>
        {twofaStage === "enrolling" && (
          <View style={[styles.dndOptionsRow, { borderTopWidth: 1, borderTopColor: colors.border, flexWrap: "nowrap" }]}>
            <TextInput
              value={twofaCode}
              onChangeText={setTwofaCode}
              placeholder="6-digit code"
              placeholderTextColor={colors.textMuted}
              keyboardType="number-pad"
              maxLength={6}
              autoFocus
              style={[styles.codeInput, { color: colors.text, borderColor: colors.border }]}
            />
            <Pressable onPress={confirmTwofaEnroll} disabled={!twofaCode.trim()}>
              <Text style={[styles.rowText, { color: colors.primary, fontSize: 13, fontWeight: "700" }]}>Confirm</Text>
            </Pressable>
            <Pressable onPress={() => setTwofaStage("idle")}>
              <Text style={[styles.rowText, { color: colors.textMuted, fontSize: 13 }]}>Cancel</Text>
            </Pressable>
          </View>
        )}
        {twofaError ? <Text style={[styles.hint, { color: colors.danger }]}>{twofaError}</Text> : null}
      </View>

      <Text style={[styles.sectionTitle, { color: colors.textMuted }]}>Privacy</Text>
      <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <View style={styles.row}>
          <Text style={[styles.rowText, { color: colors.text }]}>Profile visibility</Text>
          <Text style={[styles.rowValue, { color: colors.textMuted }]}>Campus directory</Text>
        </View>
        <Text style={[styles.hint, { color: colors.textMuted }]}>
          Your name, avatar, and status are visible to other Let's Connect users in
          your channels and DMs. Your campus email is only shown to people
          you message directly.
        </Text>
        <View style={[styles.row, { borderTopWidth: 1, borderTopColor: colors.border, flexDirection: "column", alignItems: "flex-start" }]}>
          <Text style={[styles.rowText, { color: colors.text }]}>Blocked</Text>
          {blocked === null ? (
            <Text style={[styles.hint, { color: colors.textMuted, padding: 0, marginTop: 4 }]}>Loading…</Text>
          ) : blocked.length === 0 ? (
            <Text style={[styles.hint, { color: colors.textMuted, padding: 0, marginTop: 4 }]}>
              Nobody's blocked. Block someone from their profile card.
            </Text>
          ) : (
            <View style={{ marginTop: 8, width: "100%", gap: 10 }}>
              {blocked.map((b) => (
                <View key={b.id} style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                  <Avatar name={b.name} url={b.avatarUrl} size={28} />
                  <Text style={[styles.rowText, { color: colors.text, flex: 1 }]} numberOfLines={1}>{b.name}</Text>
                  <Pressable onPress={() => unblock(b.id)}>
                    <Text style={[styles.rowText, { color: colors.primary, fontSize: 13, fontWeight: "600" }]}>Unblock</Text>
                  </Pressable>
                </View>
              ))}
            </View>
          )}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    padding: 16,
    gap: 4,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "700",
    textTransform: "uppercase",
    marginTop: 20,
    marginBottom: 8,
  },
  card: {
    borderWidth: 1,
    borderRadius: 12,
    overflow: "hidden",
  },
  menuIcon: {
    width: 30,
    height: 30,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 14,
    paddingHorizontal: 14,
  },
  rowText: {
    fontSize: 15,
  },
  rowValue: {
    fontSize: 13,
  },
  hint: {
    fontSize: 12,
    lineHeight: 17,
    padding: 14,
    paddingTop: 0,
  },
  dndOptionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    padding: 14,
  },
  dndOption: {
    paddingVertical: 6,
    paddingHorizontal: 10,
  },
  dndOptionText: {
    fontSize: 13,
    fontWeight: "600",
  },
  codeInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 14,
  },
});
