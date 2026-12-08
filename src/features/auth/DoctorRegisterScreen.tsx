import { useRouter } from "expo-router";
import React, { useState } from "react";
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
import { EmailConfirmationSection } from "@/features/auth/EmailConfirmationSection";

export function DoctorRegisterScreen() {
  const router = useRouter();
  const { authApi, syncState } = useAppSession();

  const [step, setStep] = useState<"register" | "confirm" | "done">("register");
  const [confirmCooldown, setConfirmCooldown] = useState(60);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [specialty, setSpecialty] = useState("");
  const [qualifications, setQualifications] = useState("");
  const [experienceYears, setExperienceYears] = useState("5");
  const [consultationFeeInr, setConsultationFeeInr] = useState("500");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  const handleRegisterDoctor = async () => {
    setError(null);
    setInfoMessage(null);
    if (!syncState.isOnline) {
      setError("Internet connectivity is required to register.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await authApi.registerDoctor({
        name,
        email,
        specialty,
        qualifications,
        experienceYears: Number(experienceYears),
        consultationFeeInr: Number(consultationFeeInr),
      });
      setConfirmCooldown(60);
      setStep("confirm");
      setInfoMessage(res.message);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Doctor registration failed."
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.header}>
          <StatusPill label="Clinician Onboarding" tone="info" />
          <Text style={styles.title}>Doctor Registration</Text>
          <Text style={styles.subtitle}>
            Create your clinician account and verify your email. Once approved by
            an Administrator, sign in with Email OTP to manage slots and
            appointments.
          </Text>
        </View>

        {error ? <ErrorBanner message={error} /> : null}

        {infoMessage ? (
          <SectionCard style={styles.infoBox}>
            <Text style={styles.infoText}>{infoMessage}</Text>
          </SectionCard>
        ) : null}

        {step === "done" ? (
          <SectionCard style={styles.successBox}>
            <StatusPill label="PENDING_APPROVAL" tone="warning" />
            <Text style={styles.successTitle} testID="doc-pending-approval-title">
              Email Verified — Pending Admin Approval
            </Text>
            <Text style={styles.successText}>
              Your clinician profile is saved and waiting for Administrator
              approval. Once approved, you can sign in via Doctor Sign In using
              Email OTP.
            </Text>
            <PrimaryButton
              title="Go to Doctor Sign In"
              onPress={() => router.replace("/doctor-login")}
              testID="doc-go-login-button"
            />
          </SectionCard>
        ) : (
          <SectionCard>
            <LabeledInput
              label="Full Name"
              value={name}
              onChangeText={setName}
              placeholder="Dr. Asha Mehta"
              autoCapitalize="words"
              testID="doc-register-name-input"
            />
            <LabeledInput
              label="Email Address"
              value={email}
              onChangeText={setEmail}
              placeholder="doctor@clinic.com"
              keyboardType="email-address"
              testID="doc-register-email-input"
            />
            <LabeledInput
              label="Specialty"
              value={specialty}
              onChangeText={setSpecialty}
              placeholder="Cardiology"
              autoCapitalize="words"
              testID="doc-register-specialty-input"
            />
            <LabeledInput
              label="Qualifications"
              value={qualifications}
              onChangeText={setQualifications}
              placeholder="MBBS, MD"
              autoCapitalize="characters"
              testID="doc-register-qual-input"
            />
            <LabeledInput
              label="Experience (Years)"
              value={experienceYears}
              onChangeText={setExperienceYears}
              placeholder="5"
              keyboardType="number-pad"
              testID="doc-register-exp-input"
            />
            <LabeledInput
              label="Consultation Fee (INR)"
              value={consultationFeeInr}
              onChangeText={setConsultationFeeInr}
              placeholder="500"
              keyboardType="number-pad"
              testID="doc-register-fee-input"
            />

            {step === "register" ? (
              <>
                <PrimaryButton
                  title="Register & Send Verification Code"
                  onPress={() => void handleRegisterDoctor()}
                  loading={submitting}
                  disabled={submitting}
                  testID="doc-register-submit-button"
                />
                <PrimaryButton
                  title="Already registered? Enter confirmation code"
                  onPress={() => {
                    if (!email.trim()) {
                      setError("Enter your registered email address above first.");
                      return;
                    }
                    setError(null);
                    setConfirmCooldown(0);
                    setStep("confirm");
                    setInfoMessage(
                      "Enter the 6-digit verification code from your Inbox or Spam/Junk folder, or tap Resend Code."
                    );
                  }}
                  variant="ghost"
                  testID="doc-register-existing-confirm-button"
                />
              </>
            ) : (
              <EmailConfirmationSection
                email={email}
                initialCooldown={confirmCooldown}
                codeInputTestID="doc-register-code-input"
                confirmButtonTestID="doc-confirm-register-button"
                onConfirmed={() => {
                  setInfoMessage(null);
                  setStep("done");
                }}
                onInfoMessage={setInfoMessage}
                onErrorMessage={setError}
              />
            )}
          </SectionCard>
        )}

        <PrimaryButton
          title="Already approved? Doctor Sign In"
          onPress={() => router.replace("/doctor-login")}
          variant="ghost"
        />
        <PrimaryButton
          title="Patient Registration"
          onPress={() => router.replace("/register")}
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
  infoBox: {
    backgroundColor: "#EFF6FF",
    borderColor: "#93C5FD",
  },
  infoText: {
    color: "#1E3A8A",
    fontSize: 14,
  },
  successBox: {
    backgroundColor: "#ECFDF5",
    borderColor: "#6EE7B7",
    gap: 10,
  },
  successTitle: {
    fontSize: 18,
    fontWeight: "700",
    color: "#065F46",
  },
  successText: {
    fontSize: 14,
    color: "#064E3B",
  },
});
