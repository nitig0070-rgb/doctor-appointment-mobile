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

export function RegisterScreen() {
  const router = useRouter();
  const { authApi, syncState } = useAppSession();

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [awaitingConfirmation, setAwaitingConfirmation] = useState(false);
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

  const handleRegister = async () => {
    setError(null);
    setInfoMessage(null);
    if (!syncState.isOnline) {
      setError("Internet connectivity is required to register.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await authApi.register({ name, email });
      setAwaitingConfirmation(true);
      setCooldownSeconds(60);
      setInfoMessage(res.message);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Patient registration failed."
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirm = async () => {
    setError(null);
    setInfoMessage(null);
    if (!syncState.isOnline) {
      setError("Internet connectivity is required to verify your email.");
      return;
    }
    setSubmitting(true);
    try {
      await authApi.confirmRegistration({ email, code });
      setInfoMessage("Email confirmed! You can now sign in with email OTP.");
      router.replace("/login");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Email confirmation failed."
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    setError(null);
    setSubmitting(true);
    try {
      const res = await authApi.resendRegistrationCode({ email });
      setCooldownSeconds(res.cooldownSeconds || 60);
      setInfoMessage(res.message);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to resend verification code."
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.header}>
          <StatusPill label="Patient Registration" tone="info" />
          <Text style={styles.title}>Create Your Account</Text>
          <Text style={styles.subtitle}>
            Mobile registration creates a Patient account only. Doctor accounts
            are provisioned by an administrator on the Web Admin Portal.
          </Text>
        </View>

        {error ? <ErrorBanner message={error} /> : null}

        {infoMessage ? (
          <SectionCard style={styles.infoBox}>
            <Text style={styles.infoText}>{infoMessage}</Text>
          </SectionCard>
        ) : null}

        <SectionCard>
          <LabeledInput
            label="Full Name"
            value={name}
            onChangeText={setName}
            placeholder="Aarav Sharma"
            autoCapitalize="words"
            testID="register-name-input"
          />

          <LabeledInput
            label="Email Address"
            value={email}
            onChangeText={setEmail}
            placeholder="patient@example.com"
            keyboardType="email-address"
            testID="register-email-input"
          />

          {!awaitingConfirmation ? (
            <PrimaryButton
              title="Register & Send Verification Code"
              onPress={() => void handleRegister()}
              loading={submitting}
              disabled={submitting}
              testID="register-submit-button"
            />
          ) : (
            <View style={styles.confirmBlock}>
              <LabeledInput
                label="6-Digit Verification Code"
                value={code}
                onChangeText={setCode}
                placeholder="123456"
                keyboardType="number-pad"
                testID="register-code-input"
              />
              <PrimaryButton
                title="Confirm Email"
                onPress={() => void handleConfirm()}
                loading={submitting}
                disabled={submitting}
                testID="confirm-register-button"
              />
              <PrimaryButton
                title={
                  cooldownSeconds > 0
                    ? `Resend Code (${cooldownSeconds}s)`
                    : "Resend Verification Code"
                }
                onPress={() => void handleResend()}
                disabled={submitting || cooldownSeconds > 0}
                variant="secondary"
              />
            </View>
          )}
        </SectionCard>

        <PrimaryButton
          title="Back to Sign In"
          onPress={() => router.replace("/login")}
          variant="ghost"
        />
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
  confirmBlock: {
    marginTop: 8,
    gap: 8,
  },
  infoBox: {
    backgroundColor: "#EFF6FF",
    borderColor: "#93C5FD",
  },
  infoText: {
    color: "#1E3A8A",
    fontSize: 14,
  },
});
