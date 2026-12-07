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
  PrimaryButton,
  SectionCard,
  StatusPill,
} from "@/components/ui/MobilePrimitives";
import { useAppSession } from "@/context/AppSessionContext";
import type { CachedNotificationRecord } from "@/database";

export function NotificationsScreen() {
  const {
    profile,
    portalApi,
    repos,
    syncEngine,
    syncState,
    realtimeState,
    unreadCount,
    refreshUnreadCount,
    triggerManualSync,
    eventRevision,
  } = useAppSession();

  const [items, setItems] = useState<CachedNotificationRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadNotifications = useCallback(
    async (cursor?: string) => {
      if (!profile || profile.role === "ADMIN") return;
      const append = Boolean(cursor);
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);

      try {
        if (syncState.isOnline) {
          const res = await portalApi.listNotifications({
            limit: 25,
            cursor,
          });
          await repos.notifications.upsertNotifications(res.items, {
            preservePendingSync: true,
          });
          setNextCursor(res.hasMore ? res.nextCursor : undefined);
        } else {
          setNextCursor(undefined);
        }

        const cached = await repos.notifications.listCachedNotifications({
          limit: 50,
        });
        setItems(cached);
        await refreshUnreadCount();
      } catch (err) {
        try {
          const cached = await repos.notifications.listCachedNotifications({
            limit: 50,
          });
          setItems(cached);
        } catch {
          // Ignore fallback errors
        }
        setError(
          err instanceof Error ? err.message : "Failed loading notifications."
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [
      portalApi,
      profile,
      refreshUnreadCount,
      repos.notifications,
      syncState.isOnline,
    ]
  );

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) {
        void loadNotifications();
      }
    });
    return () => {
      active = false;
    };
  }, [eventRevision, loadNotifications]);

  const handleToggleRead = async (item: CachedNotificationRecord) => {
    await repos.syncQueue.queueNotificationReadToggle({
      notificationId: item.notificationId,
      isRead: !item.isRead,
    });
    if (syncState.isOnline) {
      await syncEngine.flushNow();
    } else {
      await syncEngine.refreshCounts();
    }
    const cached = await repos.notifications.listCachedNotifications({
      limit: 50,
    });
    setItems(cached);
    await refreshUnreadCount();
  };

  const handleMarkAllRead = async () => {
    await repos.syncQueue.queueMarkAllNotificationsRead();
    if (syncState.isOnline) {
      await syncEngine.flushNow();
    } else {
      await syncEngine.refreshCounts();
    }
    const cached = await repos.notifications.listCachedNotifications({
      limit: 50,
    });
    setItems(cached);
    await refreshUnreadCount();
  };

  if (!profile || profile.role === "ADMIN") {
    return null;
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.container}>
        <View style={styles.headerRow}>
          <Text style={styles.title}>Inbox ({unreadCount} Unread)</Text>
          <StatusPill
            label={
              realtimeState.connected ? "Live WebSocket" : "Polling / Cache"
            }
            tone={realtimeState.connected ? "success" : "info"}
          />
        </View>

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
            onRetry={() => void loadNotifications()}
          />
        ) : null}

        <FlatList
          data={items}
          keyExtractor={(item) => item.notificationId}
          ListHeaderComponent={
            unreadCount > 0 ? (
              <View style={styles.markAllWrap}>
                <PrimaryButton
                  title="Mark All Read"
                  onPress={() => void handleMarkAllRead()}
                  variant="secondary"
                  testID="mark-all-read-button"
                />
              </View>
            ) : undefined
          }
          ListEmptyComponent={
            loading ? (
              <ActivityIndicator size="large" color="#0F4C81" />
            ) : (
              <EmptyState
                title="No notifications yet"
                subtitle="Appointment, report, prescription, and payment alerts appear here."
              />
            )
          }
          ListFooterComponent={
            nextCursor ? (
              <PrimaryButton
                title="Load More"
                onPress={() => void loadNotifications(nextCursor)}
                loading={loadingMore}
                variant="secondary"
              />
            ) : undefined
          }
          renderItem={({ item }) => (
            <SectionCard
              style={!item.isRead ? styles.unreadCard : undefined}
            >
              <View style={styles.headerRow}>
                <Text style={styles.cardTitle}>{item.title}</Text>
                <View style={styles.pillsRow}>
                  <StatusPill label={item.category} tone="info" />
                  {item.syncStatus === "pending_sync" ? (
                    <StatusPill label="Pending Sync" tone="warning" />
                  ) : null}
                </View>
              </View>
              <Text style={styles.message}>{item.message}</Text>
              <Text style={styles.meta}>{item.createdAt}</Text>
              <PrimaryButton
                title={item.isRead ? "Mark Unread" : "Mark Read"}
                onPress={() => void handleToggleRead(item)}
                variant="secondary"
                testID={`toggle-notif-${item.notificationId}`}
              />
            </SectionCard>
          )}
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
  headerRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
    marginBottom: 8,
  },
  title: {
    fontSize: 22,
    fontWeight: "800",
    color: "#0F172A",
  },
  markAllWrap: {
    marginBottom: 12,
  },
  unreadCard: {
    borderColor: "#3B82F6",
    backgroundColor: "#EFF6FF",
  },
  pillsRow: {
    flexDirection: "row",
    gap: 6,
  },
  cardTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: "#0F172A",
    flex: 1,
  },
  message: {
    fontSize: 14,
    color: "#1E293B",
  },
  meta: {
    fontSize: 12,
    color: "#64748B",
  },
});
