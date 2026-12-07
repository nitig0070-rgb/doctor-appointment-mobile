import { useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  ConnectivityBanner,
  EmptyState,
  ErrorBanner,
  PrimaryButton,
  SectionCard,
  StatusPill,
} from "@/components/ui/MobilePrimitives";
import { useAppSession } from "@/context/AppSessionContext";
import type { CachedAppointmentRecord } from "@/database";
import type { AppointmentStatus, LocalAppointmentStatus } from "@/types/api";

const FILTER_OPTIONS: readonly {
  label: string;
  value: "ALL" | LocalAppointmentStatus;
}[] = [
  { label: "All", value: "ALL" },
  { label: "Pending", value: "PENDING" },
  { label: "Confirmed", value: "CONFIRMED" },
  { label: "Offline Draft", value: "PENDING_LOCAL" },
  { label: "Completed", value: "COMPLETED" },
  { label: "Cancelled", value: "CANCELLED" },
];

function toneForStatus(
  status: LocalAppointmentStatus
): "neutral" | "success" | "warning" | "danger" | "info" {
  if (status === "CONFIRMED" || status === "COMPLETED") return "success";
  if (status === "PENDING_LOCAL" || status === "PENDING") return "warning";
  if (status === "REJECTED" || status === "CANCELLED") return "danger";
  return "neutral";
}

export function AppointmentsScreen() {
  const router = useRouter();
  const {
    profile,
    portalApi,
    repos,
    syncEngine,
    syncState,
    triggerManualSync,
    eventRevision,
  } = useAppSession();

  const [filter, setFilter] = useState<"ALL" | LocalAppointmentStatus>("ALL");
  const [items, setItems] = useState<CachedAppointmentRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAppointments = useCallback(
    async (cursor?: string) => {
      if (!profile || profile.role === "ADMIN") return;
      const append = Boolean(cursor);
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);

      try {
        if (syncState.isOnline && filter !== "PENDING_LOCAL") {
          const res = await portalApi.listAppointments({
            status:
              filter === "ALL" ? undefined : (filter as AppointmentStatus),
            limit: 20,
            cursor,
          });
          await repos.appointments.upsertAppointments(res.items);
          setNextCursor(res.hasMore ? res.nextCursor : undefined);
        } else {
          setNextCursor(undefined);
        }

        const cached = await repos.appointments.listCachedAppointments({
          status: filter === "ALL" ? undefined : filter,
          limit: 50,
        });
        setItems(cached);
      } catch (err) {
        try {
          const cached = await repos.appointments.listCachedAppointments({
            status: filter === "ALL" ? undefined : filter,
            limit: 50,
          });
          setItems(cached);
        } catch {
          // Ignore fallback errors
        }
        setError(
          err instanceof Error ? err.message : "Failed loading appointments."
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [filter, portalApi, profile, repos.appointments, syncState.isOnline]
  );

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) {
        void loadAppointments();
      }
    });
    return () => {
      active = false;
    };
  }, [eventRevision, loadAppointments]);

  const handleRetryDraft = async (clientTempId: string) => {
    const queue = await repos.syncQueue.listQueueItems();
    const match = queue.find(
      (q) => q.entityType === "APPOINTMENT" && q.entityId === clientTempId
    );
    if (match) {
      await repos.syncQueue.retryFailedQueueItem(match.queueId);
      await syncEngine.flushNow();
      await loadAppointments();
    }
  };

  const handleDiscardDraft = async (clientTempId: string) => {
    await repos.syncQueue.discardFailedAppointmentDraft(clientTempId);
    await syncEngine.refreshCounts();
    await loadAppointments();
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.container}>
        <Text style={styles.title}>
          {profile?.role === "DOCTOR"
            ? "Assigned Appointments"
            : "My Appointments"}
        </Text>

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
            onRetry={() => void loadAppointments()}
          />
        ) : null}

        <FlatList
          data={items}
          keyExtractor={(item) => item.appointmentId}
          ListHeaderComponent={
            <View style={styles.chipsRow}>
              {FILTER_OPTIONS.map((opt) => {
                const active = opt.value === filter;
                return (
                  <Pressable
                    key={opt.value}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setFilter(opt.value)}
                    style={[styles.chip, active && styles.chipActive]}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        active && styles.chipTextActive,
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          }
          ListEmptyComponent={
            loading ? (
              <ActivityIndicator size="large" color="#0F4C81" />
            ) : (
              <EmptyState
                title="No appointments found"
                subtitle="Book a doctor visit or adjust filters."
              />
            )
          }
          ListFooterComponent={
            nextCursor ? (
              <PrimaryButton
                title="Load More"
                onPress={() => void loadAppointments(nextCursor)}
                loading={loadingMore}
                variant="secondary"
              />
            ) : undefined
          }
          renderItem={({ item }) => {
            const isLocalDraft = item.status === "PENDING_LOCAL";
            return (
              <SectionCard>
                <View style={styles.rowBetween}>
                  <Text style={styles.cardTitle}>
                    {profile?.role === "DOCTOR"
                      ? item.patientName
                      : `${item.doctorName} (${item.specialty})`}
                  </Text>
                  <StatusPill
                    label={
                      isLocalDraft ? "Pending Sync (Offline Draft)" : item.status
                    }
                    tone={toneForStatus(item.status)}
                  />
                </View>

                <Text style={styles.metaText}>
                  {item.date} • {item.startTime} - {item.endTime}
                </Text>
                <Text style={styles.metaText}>
                  Payment: {item.paymentStatus}
                </Text>
                {item.reason ? (
                  <Text style={styles.reasonText}>{item.reason}</Text>
                ) : null}

                {item.syncStatus === "failed" ? (
                  <View style={styles.failedBox}>
                    <Text style={styles.failedText}>
                      Sync Failed ({item.localErrorCode ?? "ERROR"}):{" "}
                      {item.localErrorMessage || "Tap below to resolve."}
                    </Text>
                    <View style={styles.actionsRow}>
                      {item.localErrorCode === "CONFLICT" ? (
                        <PrimaryButton
                          title="Choose Another Slot"
                          onPress={() =>
                            router.push(
                              `/doctor/${item.doctorId}?resolveDraftId=${item.appointmentId}`
                            )
                          }
                          variant="primary"
                        />
                      ) : (
                        <PrimaryButton
                          title="Retry Now"
                          onPress={() =>
                            void handleRetryDraft(item.appointmentId)
                          }
                          variant="secondary"
                        />
                      )}
                      <PrimaryButton
                        title="Discard Draft"
                        onPress={() =>
                          void handleDiscardDraft(item.appointmentId)
                        }
                        variant="danger"
                      />
                    </View>
                  </View>
                ) : null}

                {!isLocalDraft ? (
                  <PrimaryButton
                    title="View Details, Reports & Rx"
                    onPress={() =>
                      router.push(`/appointment/${item.appointmentId}`)
                    }
                    variant="secondary"
                    testID={`open-appt-${item.appointmentId}`}
                  />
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
  chipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginBottom: 12,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: "#E2E8F0",
  },
  chipActive: {
    backgroundColor: "#0F4C81",
  },
  chipText: {
    fontSize: 12,
    fontWeight: "600",
    color: "#334155",
  },
  chipTextActive: {
    color: "#FFFFFF",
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
    flex: 1,
  },
  metaText: {
    fontSize: 14,
    color: "#475569",
  },
  reasonText: {
    fontSize: 14,
    color: "#1E293B",
  },
  failedBox: {
    backgroundColor: "#FEE2E2",
    padding: 10,
    borderRadius: 8,
    gap: 8,
  },
  failedText: {
    fontSize: 13,
    color: "#991B1B",
    fontWeight: "600",
  },
  actionsRow: {
    flexDirection: "row",
    gap: 8,
    flexWrap: "wrap",
  },
});
