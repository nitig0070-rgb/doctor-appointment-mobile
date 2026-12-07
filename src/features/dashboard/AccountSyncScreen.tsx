import { useRouter } from "expo-router";
import React, { useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  PrimaryButton,
  SectionCard,
  StatusPill,
} from "@/components/ui/MobilePrimitives";
import { useAppSession } from "@/context/AppSessionContext";

export function AccountSyncScreen() {
  const router = useRouter();
  const { profile, syncState, realtimeState, triggerManualSync, logout } =
    useAppSession();
  const [signingOut, setSigningOut] = useState(false);

  const handleLogout = async () => {
    setSigningOut(true);
    try {
      await logout();
      router.replace("/login");
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <Text style={styles.title}>Account & Sync Status</Text>

        {profile ? (
          <SectionCard>
            <View style={styles.rowBetween}>
              <Text style={styles.cardHeading}>{profile.name}</Text>
              <StatusPill label={profile.role} tone="info" />
            </View>
            <Text style={styles.meta}>{profile.email}</Text>
            <Text style={styles.meta}>
              Approval Status: {profile.approvalStatus}
            </Text>
            {profile.doctorId ? (
              <Text style={styles.meta}>Doctor ID: {profile.doctorId}</Text>
            ) : null}
          </SectionCard>
        ) : null}

        <SectionCard>
          <View style={styles.rowBetween}>
            <Text style={styles.cardHeading}>Offline Cache & Queue</Text>
            <StatusPill
              label={syncState.isOnline ? "Online" : "Offline"}
              tone={syncState.isOnline ? "success" : "warning"}
            />
          </View>
          <Text style={styles.meta}>
            Pending Sync Items: {syncState.pendingCount}
          </Text>
          <Text style={styles.meta}>
            Failed / Conflict Items: {syncState.failedCount}
          </Text>
          <Text style={styles.meta}>
            Realtime Channel:{" "}
            {realtimeState.connected
              ? "WebSocket Connected"
              : realtimeState.reconnecting
                ? "Reconnecting (Polling Fallback)"
                : "Polling Fallback"}
          </Text>
          {syncState.lastSyncedAt ? (
            <Text style={styles.meta}>
              Last Synced: {syncState.lastSyncedAt}
            </Text>
          ) : null}
          {syncState.lastError ? (
            <Text style={styles.errText}>Last Error: {syncState.lastError}</Text>
          ) : null}

          <PrimaryButton
            title="Sync Now"
            onPress={() => void triggerManualSync()}
            loading={syncState.isSyncing}
            disabled={!syncState.isOnline || syncState.isSyncing}
            variant="secondary"
            testID="manual-sync-button"
          />
        </SectionCard>

        <SectionCard>
          <Text style={styles.securityNote}>
            Signing out pauses realtime sync, closes and deletes the encrypted
            SQLCipher database, and wipes SecureStore credentials.
          </Text>
          <PrimaryButton
            title="Sign Out"
            onPress={() => void handleLogout()}
            loading={signingOut}
            variant="danger"
            testID="logout-button"
          />
        </SectionCard>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: "#F8FAFC",
  },
  scrollContent: {
    padding: 16,
    gap: 12,
  },
  title: {
    fontSize: 22,
    fontWeight: "800",
    color: "#0F172A",
  },
  rowBetween: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  cardHeading: {
    fontSize: 16,
    fontWeight: "700",
    color: "#0F172A",
  },
  meta: {
    fontSize: 14,
    color: "#475569",
  },
  errText: {
    fontSize: 13,
    color: "#B91C1C",
    fontWeight: "600",
  },
  securityNote: {
    fontSize: 13,
    color: "#64748B",
  },
});
