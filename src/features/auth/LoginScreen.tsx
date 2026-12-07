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

export function LoginScreen() {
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
          <StatusPill label="Patient & Doctor Mobile Portal" tone="info" />
          <Text style={styles.title}>Doctor Appointment System</Text>
          <Text style={styles.subtitle}>
            Sign in with your verified email and one-time passcode.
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

        <SectionCard>
          <Text style={styles.footerLabel}>New patient?</Text>
          <PrimaryButton
            title="Create Patient Account"
            onPress={() => router.push("/register")}
            variant="secondary"
            testID="go-register-button"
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
});
