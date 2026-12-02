import { useMemo, useState } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import DateTimePicker from "@react-native-community/datetimepicker";

import { useThemeColors } from "../state/themeStore";

export interface CreateEventParams {
  title: string;
  description?: string;
  eventAt: string;
}

export default function EventComposerModal({
  visible,
  onCreate,
  onClose,
}: {
  visible: boolean;
  onCreate: (params: CreateEventParams) => Promise<void>;
  onClose: () => void;
}) {
  const colors = useThemeColors();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [eventAt, setEventAt] = useState(() => new Date(Date.now() + 60 * 60000));
  // Same two-step (date, then time) picker Composer's "Schedule for later" uses.
  const [pickerStep, setPickerStep] = useState<"date" | "time" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setTitle("");
    setDescription("");
    setEventAt(new Date(Date.now() + 60 * 60000));
    setError(null);
  };

  const onPickerChange = (event: { type: string }, picked?: Date) => {
    if (event.type === "dismissed" || !picked) {
      setPickerStep(null);
      return;
    }
    if (Platform.OS === "android") {
      if (pickerStep === "date") {
        setEventAt(picked);
        setPickerStep("time");
      } else {
        setEventAt(picked);
        setPickerStep(null);
      }
    } else {
      setEventAt(picked);
    }
  };

  const submit = async () => {
    if (!title.trim()) {
      setError("Give the event a title.");
      return;
    }
    if (eventAt.getTime() < Date.now() + 60000) {
      setError("Pick a time at least a minute from now.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onCreate({ title: title.trim(), description: description.trim() || undefined, eventAt: eventAt.toISOString() });
      reset();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create that event.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={styles.sheet} onPress={(e) => e.stopPropagation()}>
          <ScrollView keyboardShouldPersistTaps="handled">
            <View style={styles.header}>
              <Text style={styles.title}>📅 Create event</Text>
              <Pressable onPress={onClose} hitSlop={8}>
                <Text style={styles.close}>✕</Text>
              </Pressable>
            </View>

            {error ? <Text style={styles.error}>{error}</Text> : null}

            <TextInput
              value={title}
              onChangeText={setTitle}
              placeholder="Event title"
              placeholderTextColor={colors.textMuted}
              style={styles.input}
            />
            <TextInput
              value={description}
              onChangeText={setDescription}
              placeholder="Description (optional)"
              placeholderTextColor={colors.textMuted}
              style={[styles.input, styles.multiline]}
              multiline
            />

            <Pressable style={styles.dateRow} onPress={() => setPickerStep("date")}>
              <Text style={styles.dateLabel}>When</Text>
              <Text style={styles.dateValue}>
                {eventAt.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ·{" "}
                {eventAt.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
              </Text>
            </Pressable>

            {pickerStep && Platform.OS === "android" && (
              <DateTimePicker value={eventAt} mode={pickerStep} is24Hour={false} onChange={onPickerChange} />
            )}
            {pickerStep && Platform.OS === "ios" && (
              <Modal visible transparent animationType="fade" onRequestClose={() => setPickerStep(null)}>
                <Pressable style={styles.backdrop} onPress={() => setPickerStep(null)}>
                  <Pressable style={styles.pickerSheet} onPress={(e) => e.stopPropagation()}>
                    <DateTimePicker value={eventAt} mode="datetime" display="spinner" onChange={onPickerChange} />
                    <Pressable onPress={() => setPickerStep(null)} style={styles.submitButton}>
                      <Text style={styles.submitButtonText}>Done</Text>
                    </Pressable>
                  </Pressable>
                </Pressable>
              </Modal>
            )}

            <Pressable onPress={submit} disabled={busy} style={styles.submitButton}>
              <Text style={styles.submitButtonText}>{busy ? "Creating…" : "Create event"}</Text>
            </Pressable>
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const makeStyles = (colors: ReturnType<typeof useThemeColors>) => StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.5)",
    justifyContent: "center",
    padding: 20,
  },
  sheet: {
    backgroundColor: colors.background,
    borderRadius: 16,
    padding: 18,
    maxHeight: "85%",
  },
  pickerSheet: {
    backgroundColor: colors.background,
    borderRadius: 16,
    padding: 18,
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
  },
  title: {
    fontSize: 15,
    fontWeight: "700",
    color: colors.text,
  },
  close: {
    fontSize: 16,
    color: colors.textMuted,
  },
  error: {
    color: colors.danger,
    fontSize: 12,
    marginBottom: 6,
  },
  input: {
    backgroundColor: colors.surface,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
    color: colors.text,
    marginBottom: 8,
  },
  multiline: {
    minHeight: 60,
    textAlignVertical: "top",
  },
  dateRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    backgroundColor: colors.surface,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 14,
  },
  dateLabel: {
    fontSize: 13.5,
    fontWeight: "600",
    color: colors.text,
  },
  dateValue: {
    fontSize: 13.5,
    color: colors.primary,
    fontWeight: "600",
  },
  submitButton: {
    backgroundColor: colors.primary,
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
  },
  submitButtonText: {
    color: colors.primaryText,
    fontWeight: "700",
    fontSize: 14,
  },
});
