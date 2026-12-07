import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  ConnectivityBanner,
  EmptyState,
  ErrorBanner,
  LabeledInput,
  PrimaryButton,
  SectionCard,
  StatusPill,
} from "@/components/ui/MobilePrimitives";
import { useAppSession } from "@/context/AppSessionContext";
import type { PrescriptionVersionView, PrescriptionView } from "@/types/api";

export function PrescriptionsScreen() {
  const { profile, portalApi, repos, syncState, triggerManualSync, eventRevision } =
    useAppSession();

  const [search, setSearch] = useState("");
  const [items, setItems] = useState<PrescriptionView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [versionsById, setVersionsById] = useState<
    Record<string, PrescriptionVersionView[]>
  >({});
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPrescriptions = useCallback(
    async (cursor?: string) => {
      if (!profile || profile.role === "ADMIN") return;
      const append = Boolean(cursor);
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);

      try {
        if (syncState.isOnline) {
          const res = await portalApi.listCallerPrescriptions({
            q: search.trim() || undefined,
            limit: 20,
            cursor,
          });
          await repos.prescriptions.upsertPrescriptions(res.items);
          setItems((prev) => (append ? [...prev, ...res.items] : res.items));
          setNextCursor(res.nextCursor);
        } else {
          const cached = await repos.prescriptions.listCachedPrescriptions({
            limit: 50,
          });
          const qLower = search.trim().toLowerCase();
          setItems(
            qLower
              ? cached.filter(
                  (rx) =>
                    rx.diagnosisSummary?.toLowerCase().includes(qLower) ||
                    rx.medicines.some((m) =>
                      m.name.toLowerCase().includes(qLower)
                    )
                )
              : cached
          );
          setNextCursor(undefined);
        }
      } catch (err) {
        try {
          const cached = await repos.prescriptions.listCachedPrescriptions({
            limit: 50,
          });
          setItems(cached);
        } catch {
          // Ignore fallback errors
        }
        setError(
          err instanceof Error ? err.message : "Failed loading prescriptions."
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [portalApi, profile, repos.prescriptions, search, syncState.isOnline]
  );

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) {
        void loadPrescriptions();
      }
    });
    return () => {
      active = false;
    };
  }, [eventRevision, loadPrescriptions]);

  const handleLoadVersions = async (rx: PrescriptionView) => {
    if (!syncState.isOnline) {
      setError("Viewing historical amendment versions requires internet access.");
      return;
    }
    try {
      const res = await portalApi.listPrescriptionVersions(
        rx.appointmentId,
        rx.prescriptionId,
        { limit: 20 }
      );
      setVersionsById((prev) => ({
        ...prev,
        [rx.prescriptionId]: res.items,
      }));
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Failed loading prescription versions."
      );
    }
  };

  if (!profile || profile.role === "ADMIN") {
    return null;
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.container}>
        <Text style={styles.title}>Prescriptions</Text>

        <ConnectivityBanner
          isOnline={syncState.isOnline}
          isSyncing={syncState.isSyncing}
          pendingCount={syncState.pendingCount}
          failedCount={syncState.failedCount}
          authPaused={syncState.authPaused}
          onSyncPress={() => void triggerManualSync()}
        />

        {error ? (
          <ErrorBanner
            message={error}
            onRetry={() => void loadPrescriptions()}
          />
        ) : null}

        <FlatList
          data={items}
          keyExtractor={(item) => item.prescriptionId}
          ListHeaderComponent={
            <LabeledInput
              label="Search Prescriptions"
              value={search}
              onChangeText={setSearch}
              placeholder="Medicine or diagnosis..."
            />
          }
          ListEmptyComponent={
            loading ? (
              <ActivityIndicator size="large" color="#0F4C81" />
            ) : (
              <EmptyState
                title="No prescriptions available"
                subtitle="Issued prescriptions for your appointments will appear here."
              />
            )
          }
          ListFooterComponent={
            nextCursor ? (
              <PrimaryButton
                title="Load More"
                onPress={() => void loadPrescriptions(nextCursor)}
                loading={loadingMore}
                variant="secondary"
              />
            ) : undefined
          }
          renderItem={({ item }) => {
            const history = versionsById[item.prescriptionId];
            return (
              <SectionCard>
                <View style={styles.rowBetween}>
                  <Text style={styles.cardTitle}>
                    Prescribed {item.prescribedDate}
                  </Text>
                  <StatusPill
                    label={`v${item.currentVersion} • ${item.status}`}
                    tone={item.status === "AMENDED" ? "info" : "success"}
                  />
                </View>

                {item.diagnosisSummary ? (
                  <Text style={styles.diagnosis}>
                    Diagnosis: {item.diagnosisSummary}
                  </Text>
                ) : null}

                {item.medicines.map((med, idx) => (
                  <Text key={`${item.prescriptionId}-m-${idx}`} style={styles.med}>
                    • {med.name} — {med.dosage}, {med.frequency} ({med.duration})
                  </Text>
                ))}

                {item.clinicalNotes ? (
                  <Text style={styles.meta}>Notes: {item.clinicalNotes}</Text>
                ) : null}

                {item.amendmentReason ? (
                  <Text style={styles.meta}>
                    Amendment Reason: {item.amendmentReason}
                  </Text>
                ) : null}

                {item.currentVersion > 1 ? (
                  <PrimaryButton
                    title="View Version History"
                    onPress={() => void handleLoadVersions(item)}
                    variant="secondary"
                  />
                ) : null}

                {history ? (
                  <View style={styles.historyBox}>
                    <Text style={styles.historyHeader}>Revision History</Text>
                    {history.map((ver) => (
                      <Text key={ver.version} style={styles.meta}>
                        v{ver.version} ({ver.prescribedDate}):{" "}
                        {ver.medicines.map((m) => m.name).join(", ")}
                        {ver.amendmentReason
                          ? ` — ${ver.amendmentReason}`
                          : ""}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </SectionCard>
            );
          }}
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: "#F8FAFC",
  },
  container: {
    flex: 1,
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  title: {
    fontSize: 22,
    fontWeight: "800",
    color: "#0F172A",
    marginBottom: 10,
  },
  rowBetween: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: "#0F172A",
  },
  diagnosis: {
    fontSize: 14,
    fontWeight: "700",
    color: "#1E293B",
  },
  med: {
    fontSize: 14,
    color: "#0F172A",
  },
  meta: {
    fontSize: 13,
    color: "#475569",
  },
  historyBox: {
    marginTop: 6,
    padding: 10,
    borderRadius: 8,
    backgroundColor: "#F1F5F9",
    gap: 4,
  },
  historyHeader: {
    fontSize: 13,
    fontWeight: "700",
    color: "#0F172A",
  },
});
