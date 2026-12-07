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
  LabeledInput,
  PrimaryButton,
  SectionCard,
  StatusPill,
} from "@/components/ui/MobilePrimitives";
import { useAppSession } from "@/context/AppSessionContext";
import type { CachedAppointmentRecord } from "@/database";
import type { DoctorProfileView } from "@/types/api";

const SPECIALTIES = [
  "All",
  "Cardiology",
  "Dermatology",
  "General Medicine",
  "Pediatrics",
] as const;

export function DashboardScreen() {
  const router = useRouter();
  const { profile, portalApi, repos, syncState, triggerManualSync, eventRevision } =
    useAppSession();

  const isDoctor = profile?.role === "DOCTOR";

  // Patient directory state
  const [search, setSearch] = useState("");
  const [specialty, setSpecialty] = useState<string>("All");
  const [doctors, setDoctors] = useState<DoctorProfileView[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);

  // Doctor dashboard state
  const [doctorAppts, setDoctorAppts] = useState<CachedAppointmentRecord[]>([]);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPatientDoctors = useCallback(
    async (cursor?: string) => {
      const append = Boolean(cursor);
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);

      const trimmedQ = search.trim() || undefined;
      const chosenSpecialty = specialty === "All" ? undefined : specialty;

      try {
        if (syncState.isOnline) {
          const res = await portalApi.listApprovedDoctors({
            q: trimmedQ,
            specialty: chosenSpecialty,
            limit: 20,
            cursor,
          });
          await repos.doctors.upsertDoctors(res.items);
          setDoctors((prev) => (append ? [...prev, ...res.items] : res.items));
          setNextCursor(res.nextCursor);
        } else {
          const cached = await repos.doctors.listCachedDoctors({
            search: trimmedQ,
            specialty: chosenSpecialty,
            limit: 50,
          });
          setDoctors(cached);
          setNextCursor(undefined);
        }
      } catch (err) {
        try {
          const cached = await repos.doctors.listCachedDoctors({
            search: trimmedQ,
            specialty: chosenSpecialty,
            limit: 50,
          });
          setDoctors(cached);
          setNextCursor(undefined);
        } catch {
          // Ignore fallback errors
        }
        setError(
          err instanceof Error ? err.message : "Failed to load doctors."
        );
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [portalApi, repos.doctors, search, specialty, syncState.isOnline]
  );

  const loadDoctorDashboard = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (syncState.isOnline) {
        const res = await portalApi.listAppointments({ limit: 25 });
        await repos.appointments.upsertAppointments(res.items);
      }
      const cached = await repos.appointments.listCachedAppointments({
        limit: 25,
      });
      setDoctorAppts(cached);
    } catch (err) {
      try {
        const cached = await repos.appointments.listCachedAppointments({
          limit: 25,
        });
        setDoctorAppts(cached);
      } catch {
        // Ignore fallback errors
      }
      setError(
        err instanceof Error
          ? err.message
          : "Failed to load assigned appointments."
      );
    } finally {
      setLoading(false);
    }
  }, [portalApi, repos.appointments, syncState.isOnline]);

  useEffect(() => {
    if (!profile || profile.role === "ADMIN") return;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      if (isDoctor) {
        void loadDoctorDashboard();
      } else {
        void loadPatientDoctors();
      }
    });
    return () => {
      active = false;
    };
  }, [
    eventRevision,
    isDoctor,
    loadDoctorDashboard,
    loadPatientDoctors,
    profile,
  ]);

  if (!profile || profile.role === "ADMIN") {
    return null;
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.container}>
        <View style={styles.topRow}>
          <View>
            <StatusPill
              label={isDoctor ? "Doctor Portal" : "Patient Portal"}
              tone="info"
            />
            <Text style={styles.greeting}>Welcome, {profile.name}</Text>
          </View>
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
            onRetry={() =>
              void (isDoctor ? loadDoctorDashboard() : loadPatientDoctors())
            }
          />
        ) : null}

        {isDoctor ? (
          <FlatList
            data={doctorAppts}
            keyExtractor={(item) => item.appointmentId}
            ListHeaderComponent={
              <SectionCard>
                <Text style={styles.sectionTitle}>Assigned Appointments</Text>
                <Text style={styles.metaText}>
                  Pending approval:{" "}
                  {doctorAppts.filter((a) => a.status === "PENDING").length} |
                  Confirmed:{" "}
                  {doctorAppts.filter((a) => a.status === "CONFIRMED").length}
                </Text>
              </SectionCard>
            }
            ListEmptyComponent={
              loading ? (
                <ActivityIndicator size="large" color="#0F4C81" />
              ) : (
                <EmptyState
                  title="No assigned appointments"
                  subtitle="Patient bookings assigned to you will appear here."
                />
              )
            }
            renderItem={({ item }) => (
              <SectionCard>
                <View style={styles.cardHeader}>
                  <Text style={styles.cardTitle}>{item.patientName}</Text>
                  <StatusPill
                    label={item.status}
                    tone={
                      item.status === "CONFIRMED"
                        ? "success"
                        : item.status === "PENDING"
                          ? "warning"
                          : "neutral"
                    }
                  />
                </View>
                <Text style={styles.metaText}>
                  {item.date} at {item.startTime} - {item.endTime}
                </Text>
                {item.reason ? (
                  <Text style={styles.reasonText}>{item.reason}</Text>
                ) : null}
                <PrimaryButton
                  title="Open Appointment"
                  variant="secondary"
                  onPress={() =>
                    router.push(`/appointment/${item.appointmentId}`)
                  }
                />
              </SectionCard>
            )}
          />
        ) : (
          <FlatList
            data={doctors}
            keyExtractor={(item) => item.doctorId}
            ListHeaderComponent={
              <View style={styles.filterBlock}>
                <LabeledInput
                  label="Find Approved Doctors"
                  value={search}
                  onChangeText={setSearch}
                  placeholder="Search by doctor name or specialty..."
                  testID="doctor-search-input"
                />
                <View style={styles.chipsRow}>
                  {SPECIALTIES.map((sp) => {
                    const active = sp === specialty;
                    return (
                      <Pressable
                        key={sp}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        onPress={() => setSpecialty(sp)}
                        style={[styles.chip, active && styles.chipActive]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            active && styles.chipTextActive,
                          ]}
                        >
                          {sp}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            }
            ListEmptyComponent={
              loading ? (
                <ActivityIndicator size="large" color="#0F4C81" />
              ) : (
                <EmptyState
                  title="No approved doctors found"
                  subtitle="Try clearing your search or checking connectivity."
                  actionLabel="Refresh"
                  onAction={() => void loadPatientDoctors()}
                />
              )
            }
            ListFooterComponent={
              nextCursor ? (
                <PrimaryButton
                  title="Load More Doctors"
                  onPress={() => void loadPatientDoctors(nextCursor)}
                  loading={loadingMore}
                  variant="secondary"
                />
              ) : undefined
            }
            renderItem={({ item }) => (
              <SectionCard>
                <View style={styles.cardHeader}>
                  <Text style={styles.cardTitle}>{item.name}</Text>
                  <StatusPill label={item.specialty} tone="info" />
                </View>
                <Text style={styles.metaText}>
                  {item.qualifications} • {item.experienceYears} yrs experience
                </Text>
                <Text style={styles.feeText}>
                  Fee: INR {item.consultationFeeInr}
                </Text>
                <PrimaryButton
                  title="View Slots & Book"
                  onPress={() => router.push(`/doctor/${item.doctorId}`)}
                  testID={`book-doctor-${item.doctorId}`}
                />
              </SectionCard>
            )}
          />
        )}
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
  topRow: {
    marginBottom: 10,
  },
  greeting: {
    fontSize: 22,
    fontWeight: "800",
    color: "#0F172A",
    marginTop: 4,
  },
  filterBlock: {
    marginBottom: 8,
  },
  chipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginBottom: 8,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: "#E2E8F0",
  },
  chipActive: {
    backgroundColor: "#0F4C81",
  },
  chipText: {
    fontSize: 13,
    fontWeight: "600",
    color: "#334155",
  },
  chipTextActive: {
    color: "#FFFFFF",
  },
  sectionTitle: {
    fontSize: 17,
    fontWeight: "700",
    color: "#0F172A",
  },
  cardHeader: {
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
  feeText: {
    fontSize: 14,
    fontWeight: "700",
    color: "#0F4C81",
  },
});
