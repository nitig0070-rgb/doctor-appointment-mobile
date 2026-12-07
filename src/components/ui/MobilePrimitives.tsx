import React from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type KeyboardTypeOptions,
  type StyleProp,
  type ViewStyle,
} from "react-native";

export function SectionCard({
  children,
  style,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  return <View style={[styles.card, style]}>{children}</View>;
}

export function PrimaryButton({
  title,
  onPress,
  disabled,
  loading,
  variant = "primary",
  accessibilityLabel,
  testID,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  loading?: boolean;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  accessibilityLabel?: string;
  testID?: string;
}) {
  const isDisabled = Boolean(disabled || loading);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityState={{ disabled: isDisabled, busy: Boolean(loading) }}
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.buttonBase,
        variant === "primary" && styles.btnPrimary,
        variant === "secondary" && styles.btnSecondary,
        variant === "danger" && styles.btnDanger,
        variant === "ghost" && styles.btnGhost,
        isDisabled && styles.btnDisabled,
        pressed && !isDisabled && styles.btnPressed,
      ]}
    >
      {loading ? (
        <ActivityIndicator
          size="small"
          color={variant === "secondary" || variant === "ghost" ? "#0F4C81" : "#FFFFFF"}
        />
      ) : (
        <Text
          style={[
            styles.btnText,
            (variant === "secondary" || variant === "ghost") && styles.btnTextDark,
          ]}
        >
          {title}
        </Text>
      )}
    </Pressable>
  );
}

export function LabeledInput({
  label,
  value,
  onChangeText,
  placeholder,
  keyboardType,
  autoCapitalize = "none",
  multiline = false,
  testID,
}: {
  label: string;
  value: string;
  onChangeText: (val: string) => void;
  placeholder?: string;
  keyboardType?: KeyboardTypeOptions;
  autoCapitalize?: "none" | "sentences" | "words" | "characters";
  multiline?: boolean;
  testID?: string;
}) {
  return (
    <View style={styles.fieldGroup}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        testID={testID}
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor="#7A8699"
        keyboardType={keyboardType}
        autoCapitalize={autoCapitalize}
        multiline={multiline}
        style={[styles.input, multiline && styles.inputMultiline]}
      />
    </View>
  );
}

export function StatusPill({
  label,
  tone = "neutral",
}: {
  label: string;
  tone?: "neutral" | "success" | "warning" | "danger" | "info";
}) {
  return (
    <View
      style={[
        styles.pill,
        tone === "success" && styles.pillSuccess,
        tone === "warning" && styles.pillWarning,
        tone === "danger" && styles.pillDanger,
        tone === "info" && styles.pillInfo,
      ]}
    >
      <Text
        style={[
          styles.pillText,
          tone === "success" && styles.pillTextSuccess,
          tone === "warning" && styles.pillTextWarning,
          tone === "danger" && styles.pillTextDanger,
          tone === "info" && styles.pillTextInfo,
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

export function ConnectivityBanner({
  isOnline,
  isSyncing,
  pendingCount,
  failedCount,
  authPaused,
  onSyncPress,
}: {
  isOnline: boolean;
  isSyncing: boolean;
  pendingCount: number;
  failedCount: number;
  authPaused: boolean;
  onSyncPress?: () => void;
}) {
  if (isOnline && !isSyncing && pendingCount === 0 && failedCount === 0 && !authPaused) {
    return null;
  }

  let message = isOnline ? "Online" : "Offline Mode — viewing encrypted local cache";
  if (authPaused) {
    message = "Sync paused — sign in again to resume queued changes.";
  } else if (isSyncing) {
    message = `Syncing ${pendingCount} queued operation(s)...`;
  } else if (failedCount > 0) {
    message = `${failedCount} queued operation(s) need attention.`;
  } else if (pendingCount > 0) {
    message = `${pendingCount} pending sync item(s) waiting for connection.`;
  }

  return (
    <View
      style={[
        styles.banner,
        !isOnline || authPaused || failedCount > 0 ? styles.bannerWarn : styles.bannerInfo,
      ]}
    >
      <Text style={styles.bannerText}>{message}</Text>
      {isOnline && !isSyncing && (pendingCount > 0 || failedCount > 0) && onSyncPress ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Sync now"
          onPress={onSyncPress}
          style={styles.bannerAction}
        >
          <Text style={styles.bannerActionText}>Sync Now</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function EmptyState({
  title,
  subtitle,
  actionLabel,
  onAction,
}: {
  title: string;
  subtitle?: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <SectionCard style={styles.emptyCard}>
      <Text style={styles.emptyTitle}>{title}</Text>
      {subtitle ? <Text style={styles.emptySubtitle}>{subtitle}</Text> : null}
      {actionLabel && onAction ? (
        <View style={styles.emptyActionWrap}>
          <PrimaryButton title={actionLabel} onPress={onAction} variant="secondary" />
        </View>
      ) : null}
    </SectionCard>
  );
}

export function ErrorBanner({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <View style={styles.errorBox}>
      <Text style={styles.errorText}>{message}</Text>
      {onRetry ? (
        <PrimaryButton title="Retry" onPress={onRetry} variant="secondary" />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: "#FFFFFF",
    borderRadius: 12,
    padding: 14,
    borderWidth: 1,
    borderColor: "#E2E8F0",
    marginBottom: 12,
    gap: 8,
  },
  buttonBase: {
    minHeight: 44,
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  btnPrimary: {
    backgroundColor: "#0F4C81",
  },
  btnSecondary: {
    backgroundColor: "#E6F0FA",
    borderWidth: 1,
    borderColor: "#BBD6F2",
  },
  btnDanger: {
    backgroundColor: "#B91C1C",
  },
  btnGhost: {
    backgroundColor: "transparent",
  },
  btnDisabled: {
    opacity: 0.55,
  },
  btnPressed: {
    opacity: 0.85,
  },
  btnText: {
    color: "#FFFFFF",
    fontSize: 15,
    fontWeight: "600",
  },
  btnTextDark: {
    color: "#0F4C81",
  },
  fieldGroup: {
    gap: 6,
    marginBottom: 10,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: "600",
    color: "#334155",
  },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: "#CBD5E1",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    color: "#0F172A",
    backgroundColor: "#FFFFFF",
  },
  inputMultiline: {
    minHeight: 88,
    textAlignVertical: "top",
  },
  pill: {
    alignSelf: "flex-start",
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: "#E2E8F0",
  },
  pillSuccess: {
    backgroundColor: "#DCFCE7",
  },
  pillWarning: {
    backgroundColor: "#FEF3C7",
  },
  pillDanger: {
    backgroundColor: "#FEE2E2",
  },
  pillInfo: {
    backgroundColor: "#DBEAFE",
  },
  pillText: {
    fontSize: 12,
    fontWeight: "700",
    color: "#334155",
  },
  pillTextSuccess: {
    color: "#166534",
  },
  pillTextWarning: {
    color: "#92400E",
  },
  pillTextDanger: {
    color: "#991B1B",
  },
  pillTextInfo: {
    color: "#1E40AF",
  },
  banner: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    marginBottom: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  bannerWarn: {
    backgroundColor: "#FEF3C7",
    borderWidth: 1,
    borderColor: "#F59E0B",
  },
  bannerInfo: {
    backgroundColor: "#DBEAFE",
    borderWidth: 1,
    borderColor: "#60A5FA",
  },
  bannerText: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
    color: "#1E293B",
  },
  bannerAction: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: "#0F4C81",
  },
  bannerActionText: {
    color: "#FFFFFF",
    fontSize: 12,
    fontWeight: "700",
  },
  emptyCard: {
    alignItems: "center",
    paddingVertical: 24,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: "#1E293B",
    textAlign: "center",
  },
  emptySubtitle: {
    fontSize: 14,
    color: "#64748B",
    textAlign: "center",
  },
  emptyActionWrap: {
    marginTop: 8,
  },
  errorBox: {
    backgroundColor: "#FEE2E2",
    borderWidth: 1,
    borderColor: "#F87171",
    borderRadius: 10,
    padding: 12,
    marginBottom: 12,
    gap: 8,
  },
  errorText: {
    color: "#991B1B",
    fontSize: 14,
    fontWeight: "500",
  },
});
