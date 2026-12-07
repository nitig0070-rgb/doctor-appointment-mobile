import { useRouter } from "expo-router";
import React, { useCallback, useEffect, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  ErrorBanner,
  LabeledInput,
  PrimaryButton,
  SectionCard,
  StatusPill,
} from "@/components/ui/MobilePrimitives";
import { useAppSession } from "@/context/AppSessionContext";
import type { DoctorProfileView } from "@/types/api";

export function AccountSyncScreen() {
  const router = useRouter();
  const {
    profile,
    portalApi,
    syncState,
    realtimeState,
    triggerManualSync,
    refreshProfile,
    logout,
  } = useAppSession();
  const [signingOut, setSigningOut] = useState(false);

  // Doctor profile editing state
  const [doctorProfile, setDoctorProfile] = useState<DoctorProfileView | null>(
    null
  );
  const [docName, setDocName] = useState(profile?.name ?? "");
  const [docSpecialty, setDocSpecialty] = useState("");
  const [docQualifications, setDocQualifications] = useState("");
  const [docExperience, setDocExperience] = useState("0");
  const [docFeeInr, setDocFeeInr] = useState("500");
  const [loadingDoctorProfile, setLoadingDoctorProfile] = useState(false);
  const [savingDoctorProfile, setSavingDoctorProfile] = useState(false);
  const [doctorProfileError, setDoctorProfileError] = useState<string | null>(
    null
  );
  const [doctorProfileSuccess, setDoctorProfileSuccess] = useState<string | null>(
    null
  );

  const loadDoctorProfile = useCallback(async () => {
    if (
      !profile ||
      profile.role !== "DOCTOR" ||
      !syncState.isOnline ||
      typeof portalApi?.getDoctorProfile !== "function"
    ) {
      return;
    }
    setLoadingDoctorProfile(true);
    setDoctorProfileError(null);
    try {
      const res = await portalApi.getDoctorProfile();
      if (res?.doctor) {
        setDoctorProfile(res.doctor);
        setDocName(res.doctor.name);
        setDocSpecialty(res.doctor.specialty);
        setDocQualifications(res.doctor.qualifications);
        setDocExperience(String(res.doctor.experienceYears));
        setDocFeeInr(String(res.doctor.consultationFeeInr));
      }
    } catch (err) {
      setDoctorProfileError(
        err instanceof Error ? err.message : "Failed to load doctor profile."
      );
    } finally {
      setLoadingDoctorProfile(false);
    }
  }, [portalApi, profile, syncState.isOnline]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) {
        void loadDoctorProfile();
      }
    });
    return () => {
      active = false;
    };
  }, [loadDoctorProfile]);

  const handleSaveDoctorProfile = async () => {
    setDoctorProfileError(null);
    setDoctorProfileSuccess(null);
    if (!syncState.isOnline) {
      setDoctorProfileError("Internet connection required to update profile.");
      return;
    }
    if (docName.trim().length < 2) {
      setDoctorProfileError("Doctor name must be at least 2 characters.");
      return;
    }
    if (docSpecialty.trim().length < 2 || docQualifications.trim().length < 2) {
      setDoctorProfileError(
        "Specialty and qualifications must each be at least 2 characters."
      );
      return;
    }
    const exp = Number(docExperience);
    const fee = Number(docFeeInr);
    if (!Number.isInteger(exp) || exp < 0 || exp > 70) {
      setDoctorProfileError("Experience must be a whole number from 0 to 70.");
      return;
    }
    if (!Number.isInteger(fee) || fee < 50 || fee > 50000) {
      setDoctorProfileError(
        "Consultation fee must be a whole number between INR 50 and 50000."
      );
      return;
    }

    setSavingDoctorProfile(true);
    try {
      const res = await portalApi.updateDoctorProfile({
        name: docName.trim(),
        specialty: docSpecialty.trim(),
        qualifications: docQualifications.trim(),
        experienceYears: exp,
        consultationFeeInr: fee,
      });
      setDoctorProfile(res.doctor);
      if (typeof refreshProfile === "function") {
        await refreshProfile();
      }
      setDoctorProfileSuccess("Doctor profile updated.");
    } catch (err) {
      setDoctorProfileError(
        err instanceof Error ? err.message : "Failed to update doctor profile."
      );
    } finally {
      setSavingDoctorProfile(false);
    }
  };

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

        {profile?.role === "DOCTOR" ? (
          <SectionCard>
            <View style={styles.rowBetween}>
              <Text style={styles.cardHeading}>Manage Doctor Profile</Text>
              {doctorProfile ? (
                <StatusPill label={`v${doctorProfile.version}`} tone="neutral" />
              ) : null}
            </View>
            {!syncState.isOnline ? (
              <Text style={styles.meta}>
                Connect to the internet to edit your clinic directory profile.
              </Text>
            ) : null}
            {doctorProfileError ? (
              <ErrorBanner
                message={doctorProfileError}
                onRetry={() => void loadDoctorProfile()}
              />
            ) : null}
            {doctorProfileSuccess ? (
              <Text style={styles.successText} testID="doctor-profile-success">
                {doctorProfileSuccess}
              </Text>
            ) : null}
            <LabeledInput
              label="Full Name"
              value={docName}
              onChangeText={setDocName}
              autoCapitalize="words"
              testID="doctor-profile-name-input"
            />
            <LabeledInput
              label="Specialty"
              value={docSpecialty}
              onChangeText={setDocSpecialty}
              autoCapitalize="words"
              placeholder="Cardiology"
              testID="doctor-profile-specialty-input"
            />
            <LabeledInput
              label="Qualifications"
              value={docQualifications}
              onChangeText={setDocQualifications}
              autoCapitalize="characters"
              placeholder="MBBS, MD"
              testID="doctor-profile-qualifications-input"
            />
            <LabeledInput
              label="Experience (Years)"
              value={docExperience}
              onChangeText={setDocExperience}
              keyboardType="numeric"
              testID="doctor-profile-experience-input"
            />
            <LabeledInput
              label="Consultation Fee (INR)"
              value={docFeeInr}
              onChangeText={setDocFeeInr}
              keyboardType="numeric"
              testID="doctor-profile-fee-input"
            />
            <PrimaryButton
              title="Save Doctor Profile"
              onPress={() => void handleSaveDoctorProfile()}
              loading={savingDoctorProfile || loadingDoctorProfile}
              disabled={!syncState.isOnline || savingDoctorProfile || loadingDoctorProfile}
              testID="save-doctor-profile-button"
            />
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
  successText: {
    fontSize: 13,
    color: "#047857",
    fontWeight: "700",
  },
  securityNote: {
    fontSize: 13,
    color: "#64748B",
  },
});
