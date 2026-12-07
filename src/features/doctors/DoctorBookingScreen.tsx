import { useLocalSearchParams, useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  ConnectivityBanner,
  ErrorBanner,
  LabeledInput,
  PrimaryButton,
  SectionCard,
  StatusPill,
} from "@/components/ui/MobilePrimitives";
import { useAppSession } from "@/context/AppSessionContext";
import { generateIdempotencyKey } from "@/services/api/apiClient";
import type { DoctorProfileView, DoctorSlotView } from "@/types/api";

function getTodayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export function DoctorBookingScreen({
  doctorIdOverride,
  resolveDraftIdOverride,
}: {
  doctorIdOverride?: string;
  resolveDraftIdOverride?: string;
}) {
  const router = useRouter();
  const params = useLocalSearchParams<{
    doctorId?: string;
    resolveDraftId?: string;
  }>();
  const doctorId = doctorIdOverride ?? String(params.doctorId ?? "");
  const resolveDraftId =
    resolveDraftIdOverride ??
    (params.resolveDraftId ? String(params.resolveDraftId) : undefined);

  const { profile, portalApi, repos, syncEngine, syncState, triggerManualSync } =
    useAppSession();

  const [doctor, setDoctor] = useState<DoctorProfileView | null>(null);
  const [date, setDate] = useState(getTodayIsoDate);
  const [slots, setSlots] = useState<DoctorSlotView[]>([]);
  const [selectedSlot, setSelectedSlot] = useState<DoctorSlotView | null>(null);
  const [reason, setReason] = useState("");
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmationBanner, setConfirmationBanner] = useState<string | null>(
    null
  );

  const loadDoctorAndSlots = useCallback(async () => {
    if (!doctorId) return;
    setLoading(true);
    setError(null);
    setSelectedSlot(null);

    try {
      let doc = await repos.doctors.getDoctorById(doctorId);
      if (!doc && syncState.isOnline) {
        const listRes = await portalApi.listApprovedDoctors({ limit: 50 });
        await repos.doctors.upsertDoctors(listRes.items);
        doc = listRes.items.find((d) => d.doctorId === doctorId) ?? null;
      }
      setDoctor(doc);

      if (syncState.isOnline) {
        const slotsRes = await portalApi.getDoctorSlots(doctorId, date);
        await repos.doctors.replaceDoctorSlotsForDate({
          doctorId,
          date,
          slots: slotsRes.slots,
        });
        setSlots(slotsRes.slots);
      } else {
        const cachedSlots = await repos.doctors.listDoctorSlots({
          doctorId,
          date,
        });
        setSlots(cachedSlots);
      }
    } catch (err) {
      try {
        const cachedSlots = await repos.doctors.listDoctorSlots({
          doctorId,
          date,
        });
        setSlots(cachedSlots);
      } catch {
        // Ignore fallback failure
      }
      setError(
        err instanceof Error ? err.message : "Failed to load doctor slots."
      );
    } finally {
      setLoading(false);
    }
  }, [date, doctorId, portalApi, repos.doctors, syncState.isOnline]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) {
        void loadDoctorAndSlots();
      }
    });
    return () => {
      active = false;
    };
  }, [loadDoctorAndSlots]);

  const handleBook = async () => {
    setError(null);
    setConfirmationBanner(null);

    if (profile?.role !== "PATIENT") {
      setError("Only Patient accounts can book appointments.");
      return;
    }
    if (!doctor || !selectedSlot) {
      setError("Please select an available time slot.");
      return;
    }
    const cleanReason = reason.trim();
    if (cleanReason.length < 3 || cleanReason.length > 300) {
      setError("Please enter a consultation reason (3 to 300 characters).");
      return;
    }

    setSubmitting(true);
    try {
      if (resolveDraftId) {
        await repos.syncQueue.resolveConflictedAppointmentSlot({
          clientTempId: resolveDraftId,
          newSlot: selectedSlot,
          reason: cleanReason,
        });
        await syncEngine.refreshCounts();
        if (syncState.isOnline) {
          await syncEngine.flushNow();
        }
        setConfirmationBanner(
          syncState.isOnline
            ? "Updated slot submitted for synchronization."
            : "Pending Sync (Offline Draft) updated for retry when online."
        );
        router.replace("/(tabs)/appointments");
        return;
      }

      if (syncState.isOnline) {
        const res = await portalApi.bookAppointment(
          {
            doctorId: doctor.doctorId,
            date: selectedSlot.date,
            startTime: selectedSlot.startTime,
            reason: cleanReason,
          },
          generateIdempotencyKey("mob-book")
        );
        await repos.appointments.upsertAppointments([res.appointment]);
        router.replace(`/appointment/${res.appointment.appointmentId}`);
      } else {
        await repos.syncQueue.createOfflineAppointmentDraft({
          doctor,
          slot: selectedSlot,
          reason: cleanReason,
        });
        await syncEngine.refreshCounts();
        setConfirmationBanner(
          "Saved as Pending Sync (Offline Draft). It will be submitted automatically when connectivity returns."
        );
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to book appointment."
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (profile?.role !== "PATIENT") {
    return (
      <SafeAreaView style={styles.safeArea}>
        <View style={styles.padded}>
          <ErrorBanner message="Only Patient accounts can access doctor booking." />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <ConnectivityBanner
          isOnline={syncState.isOnline}
          isSyncing={syncState.isSyncing}
          pendingCount={syncState.pendingCount}
          failedCount={syncState.failedCount}
          authPaused={syncState.authPaused}
          onSyncPress={() => void triggerManualSync()}
        />

        {error ? (
          <ErrorBanner message={error} onRetry={() => void loadDoctorAndSlots()} />
        ) : null}

        {confirmationBanner ? (
          <SectionCard style={styles.draftBanner}>
            <StatusPill label="Pending Sync (Offline Draft)" tone="warning" />
            <Text style={styles.draftText}>{confirmationBanner}</Text>
            <PrimaryButton
              title="Go to Appointments"
              onPress={() => router.replace("/(tabs)/appointments")}
              variant="secondary"
            />
          </SectionCard>
        ) : null}

        {doctor ? (
          <SectionCard>
            <View style={styles.rowBetween}>
              <Text style={styles.doctorName}>{doctor.name}</Text>
              <StatusPill label={doctor.specialty} tone="info" />
            </View>
            <Text style={styles.meta}>
              {doctor.qualifications} • {doctor.experienceYears} yrs experience
            </Text>
            <Text style={styles.fee}>
              Consultation Fee: INR {doctor.consultationFeeInr}
            </Text>
          </SectionCard>
        ) : null}

        <SectionCard>
          <LabeledInput
            label="Appointment Date (YYYY-MM-DD)"
            value={date}
            onChangeText={setDate}
            placeholder="2026-12-15"
            testID="slot-date-input"
          />
          <PrimaryButton
            title="Check Available Slots"
            onPress={() => void loadDoctorAndSlots()}
            variant="secondary"
          />
        </SectionCard>

        <SectionCard>
          <Text style={styles.sectionTitle}>Available Time Slots</Text>
          {loading ? (
            <ActivityIndicator size="small" color="#0F4C81" />
          ) : slots.length === 0 ? (
            <Text style={styles.meta}>
              No slots cached or available for {date}.
            </Text>
          ) : (
            <View style={styles.slotsGrid}>
              {slots.map((slot) => {
                const available = slot.status === "AVAILABLE";
                const chosen = selectedSlot?.slotId === slot.slotId;
                return (
                  <Pressable
                    key={slot.slotId}
                    disabled={!available}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: !available, selected: chosen }}
                    onPress={() => setSelectedSlot(slot)}
                    style={[
                      styles.slotChip,
                      !available && styles.slotDisabled,
                      chosen && styles.slotSelected,
                    ]}
                    testID={`slot-option-${slot.startTime}`}
                  >
                    <Text
                      style={[
                        styles.slotText,
                        chosen && styles.slotTextSelected,
                      ]}
                    >
                      {slot.startTime} - {slot.endTime}
                    </Text>
                    <Text style={styles.slotStatus}>{slot.status}</Text>
                  </Pressable>
                );
              })}
            </View>
          )}
        </SectionCard>

        <SectionCard>
          <LabeledInput
            label="Reason for Visit"
            value={reason}
            onChangeText={setReason}
            placeholder="Describe your symptoms or follow-up reason..."
            multiline
            autoCapitalize="sentences"
            testID="booking-reason-input"
          />
          <PrimaryButton
            title={
              syncState.isOnline
                ? resolveDraftId
                  ? "Update & Sync Appointment"
                  : "Confirm Booking Request"
                : "Queue Offline Request (Pending Sync)"
            }
            onPress={() => void handleBook()}
            loading={submitting}
            disabled={!selectedSlot || submitting}
            testID="submit-booking-button"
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
  padded: {
    padding: 16,
  },
  scrollContent: {
    padding: 16,
    gap: 12,
  },
  rowBetween: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  doctorName: {
    fontSize: 20,
    fontWeight: "800",
    color: "#0F172A",
    flex: 1,
  },
  meta: {
    fontSize: 14,
    color: "#475569",
  },
  fee: {
    fontSize: 15,
    fontWeight: "700",
    color: "#0F4C81",
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: "#0F172A",
  },
  slotsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  slotChip: {
    borderWidth: 1,
    borderColor: "#CBD5E1",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: "#FFFFFF",
    minWidth: "46%",
  },
  slotDisabled: {
    opacity: 0.45,
    backgroundColor: "#F1F5F9",
  },
  slotSelected: {
    borderColor: "#0F4C81",
    backgroundColor: "#0F4C81",
  },
  slotText: {
    fontSize: 14,
    fontWeight: "700",
    color: "#0F172A",
  },
  slotTextSelected: {
    color: "#FFFFFF",
  },
  slotStatus: {
    fontSize: 11,
    color: "#64748B",
  },
  draftBanner: {
    backgroundColor: "#FEF3C7",
    borderColor: "#F59E0B",
  },
  draftText: {
    fontSize: 14,
    color: "#78350F",
    fontWeight: "500",
  },
});
