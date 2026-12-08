import { useRouter } from "expo-router";
import React, { useEffect, useState } from "react";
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
import { parseAccountRestriction } from "@/services/auth/authApi";

export function LoginScreen({
  portal = "default",
}: {
  portal?: "default" | "doctor";
}) {
  const isDoctorPortal = portal === "doctor";
  const router = useRouter();
  const {
    authApi,
    completeOtpLogin,
    restriction,
    wipePending,
    retryPendingWipe,
    syncState,
  } = useAppSession();

  const [email, setEmail] = useState("");
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [otp, setOtp] = useState("");
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const id = setTimeout(() => {
      setCooldownSeconds((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearTimeout(id);
  }, [cooldownSeconds]);

  const handleRequestOtp = async () => {
    setError(null);
    setInfoMessage(null);
    if (!syncState.isOnline) {
      setError("Internet connectivity is required to request a login OTP.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await authApi.requestLoginOtp({ email });
      setChallengeId(res.challengeId);
      setCooldownSeconds(res.cooldownSeconds || 60);
      setInfoMessage(res.message || "A 6-digit OTP has been sent to your email.");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to request login OTP."
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyOtp = async () => {
    setError(null);
    if (!challengeId) {
      setError("Please request an OTP first.");
      return;
    }
    if (!syncState.isOnline) {
      setError("Internet connectivity is required to verify login OTP.");
      return;
    }
    setSubmitting(true);
    try {
      const verified = await completeOtpLogin({ challengeId, email, otp });
      if (verified.role !== "ADMIN") {
        router.replace("/(tabs)");
      }
    } catch (err) {
      const acctRestriction = parseAccountRestriction(err);
      if (acctRestriction?.reason === "ADMIN_WEB_ONLY") {
        router.replace("/admin-web-only");
        return;
      }
      setError(
        err instanceof Error ? err.message : "OTP verification failed."
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.header}>
          <StatusPill
            label={
              isDoctorPortal
                ? "Doctor Portal Sign In"
                : "Patient & Doctor Mobile Portal"
            }
            tone="info"
          />
          <Text style={styles.title}>
            {isDoctorPortal ? "Clinician Sign In" : "Doctor Appointment System"}
          </Text>
          <Text style={styles.subtitle}>
            {isDoctorPortal
              ? "Approved Doctors sign in with one-time email OTP. New clinicians must wait for Administrator approval after confirming their email."
              : "Sign in with your verified email and one-time passcode."}
          </Text>
        </View>

        {wipePending ? (
          <SectionCard>
            <StatusPill label="Security Lock Active" tone="danger" />
            <Text style={styles.lockText}>
              Previous secure logout database cleanup did not complete. Retry
              cleanup before signing in.
            </Text>
            <PrimaryButton
              title="Retry Secure Cleanup"
              onPress={() => void retryPendingWipe()}
              variant="danger"
            />
          </SectionCard>
        ) : null}

        {restriction && restriction.reason !== "ADMIN_WEB_ONLY" ? (
          <ErrorBanner message={restriction.message} />
        ) : null}

        {error ? <ErrorBanner message={error} /> : null}

        {infoMessage ? (
          <SectionCard style={styles.infoBox}>
            <Text style={styles.infoText}>{infoMessage}</Text>
          </SectionCard>
        ) : null}

        <SectionCard>
          <LabeledInput
            label="Email Address"
            value={email}
            onChangeText={setEmail}
            placeholder="patient@example.com"
            keyboardType="email-address"
            testID="login-email-input"
          />

          <PrimaryButton
            title={
              cooldownSeconds > 0
                ? `Resend OTP (${cooldownSeconds}s)`
                : challengeId
                  ? "Resend Login OTP"
                  : "Send Login OTP"
            }
            onPress={() => void handleRequestOtp()}
            loading={submitting && !challengeId}
            disabled={submitting || cooldownSeconds > 0 || wipePending}
            variant={challengeId ? "secondary" : "primary"}
            testID="request-otp-button"
          />

          {challengeId ? (
            <View style={styles.otpSection}>
              <View style={styles.helpBanner}>
                <Text style={styles.helpTitle}>Didn&apos;t receive the OTP?</Text>
                <Text style={styles.helpText}>
                  Check your Spam or Junk folder. Login OTPs are only sent for
                  confirmed emails{isDoctorPortal ? " after Admin approval" : ""}.
                </Text>
                <PrimaryButton
                  title={
                    isDoctorPortal
                      ? "Confirm Doctor Registration"
                      : "Confirm Existing Registration"
                  }
                  onPress={() =>
                    router.push(isDoctorPortal ? "/doctor-register" : "/register")
                  }
                  variant="ghost"
                  testID="otp-help-confirm-button"
                />
              </View>
              <LabeledInput
                label="6-Digit Email OTP"
                value={otp}
                onChangeText={setOtp}
                placeholder="123456"
                keyboardType="number-pad"
                testID="login-otp-input"
              />
              <PrimaryButton
                title="Verify & Sign In"
                onPress={() => void handleVerifyOtp()}
                loading={submitting}
                disabled={submitting || wipePending}
                testID="verify-otp-button"
              />
            </View>
          ) : null}
        </SectionCard>

        {isDoctorPortal ? (
          <>
            <SectionCard>
              <Text style={styles.footerLabel}>New clinician?</Text>
              <PrimaryButton
                title="Create Doctor Account"
                onPress={() => router.push("/doctor-register")}
                variant="secondary"
                testID="go-doctor-register-button"
              />
            </SectionCard>
            <PrimaryButton
              title="Patient & General Sign In"
              onPress={() => router.replace("/login")}
              variant="ghost"
              testID="go-general-login-button"
            />
          </>
        ) : (
          <>
            <SectionCard>
              <Text style={styles.footerLabel}>New patient?</Text>
              <PrimaryButton
                title="Create Patient Account"
                onPress={() => router.push("/register")}
                variant="secondary"
                testID="go-register-button"
              />
            </SectionCard>
            <SectionCard>
              <Text style={styles.footerLabel}>Practicing clinician?</Text>
              <View style={styles.clinicianButtons}>
                <PrimaryButton
                  title="Doctor Sign In"
                  onPress={() => router.push("/doctor-login")}
                  variant="secondary"
                  testID="go-doctor-login-button"
                />
                <PrimaryButton
                  title="Doctor Signup"
                  onPress={() => router.push("/doctor-register")}
                  variant="ghost"
                  testID="go-doctor-register-button"
                />
              </View>
            </SectionCard>
          </>
        )}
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
  header: {
    gap: 8,
    marginBottom: 8,
  },
  title: {
    fontSize: 24,
    fontWeight: "800",
    color: "#0F172A",
  },
  subtitle: {
    fontSize: 14,
    color: "#475569",
  },
  otpSection: {
    marginTop: 12,
    gap: 6,
  },
  helpBanner: {
    backgroundColor: "#FFFBEB",
    borderColor: "#FDE68A",
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 4,
  },
  helpTitle: {
    fontSize: 13,
    fontWeight: "700",
    color: "#92400E",
  },
  helpText: {
    fontSize: 12,
    color: "#78350F",
  },
  infoBox: {
    backgroundColor: "#EFF6FF",
    borderColor: "#93C5FD",
  },
  infoText: {
    color: "#1E3A8A",
    fontSize: 14,
    fontWeight: "500",
  },
  lockText: {
    fontSize: 14,
    color: "#7F1D1D",
  },
  footerLabel: {
    fontSize: 14,
    color: "#475569",
    fontWeight: "600",
  },
  clinicianButtons: {
    marginTop: 4,
    gap: 8,
  },
});
