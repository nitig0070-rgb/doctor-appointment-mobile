import React, { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { LabeledInput, PrimaryButton } from "@/components/ui/MobilePrimitives";
import { useAppSession } from "@/context/AppSessionContext";
import type { ConfirmRegistrationResponse } from "@/types/api";

/**
 * Shared 6-digit email confirmation & resend flow for patient and doctor signup screens.
 */
export function EmailConfirmationSection({
  email,
  initialCooldown = 60,
  codeInputTestID = "register-code-input",
  confirmButtonTestID = "confirm-register-button",
  onConfirmed,
  onInfoMessage,
  onErrorMessage,
}: {
  email: string;
  initialCooldown?: number;
  codeInputTestID?: string;
  confirmButtonTestID?: string;
  onConfirmed: (res: ConfirmRegistrationResponse) => void;
  onInfoMessage: (msg: string | null) => void;
  onErrorMessage: (msg: string | null) => void;
}) {
  const { authApi, syncState } = useAppSession();
  const [code, setCode] = useState("");
  const [cooldownSeconds, setCooldownSeconds] = useState(initialCooldown);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const id = setTimeout(() => {
      setCooldownSeconds((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearTimeout(id);
  }, [cooldownSeconds]);

  const handleConfirm = async () => {
    onErrorMessage(null);
    onInfoMessage(null);
    if (!syncState.isOnline) {
      onErrorMessage("Internet connectivity is required to verify your email.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await authApi.confirmRegistration({ email, code });
      onConfirmed(res);
    } catch (err) {
      onErrorMessage(
        err instanceof Error ? err.message : "Email confirmation failed."
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    onErrorMessage(null);
    setSubmitting(true);
    try {
      const res = await authApi.resendRegistrationCode({ email });
      setCooldownSeconds(res.cooldownSeconds || 60);
      onInfoMessage(res.message);
    } catch (err) {
      const apiErr = err as { status?: number; details?: { retryAfterSeconds?: unknown } };
      if (apiErr?.status === 429) {
        const wait = Number(apiErr.details?.retryAfterSeconds ?? 60);
        setCooldownSeconds(Number.isFinite(wait) && wait > 0 ? wait : 60);
      }
      onErrorMessage(
        err instanceof Error
          ? err.message
          : "Failed to resend verification code."
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <View style={styles.confirmBlock}>
      <Text style={styles.hintText}>
        Check your Inbox and Spam/Junk folder for the 6-digit verification email.
      </Text>
      <LabeledInput
        label="6-Digit Verification Code"
        value={code}
        onChangeText={setCode}
        placeholder="123456"
        keyboardType="number-pad"
        testID={codeInputTestID}
      />
      <PrimaryButton
        title="Confirm Email"
        onPress={() => void handleConfirm()}
        loading={submitting}
        disabled={submitting}
        testID={confirmButtonTestID}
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
  );
}

const styles = StyleSheet.create({
  confirmBlock: {
    marginTop: 8,
    gap: 8,
  },
  hintText: {
    fontSize: 13,
    color: "#475569",
  },
});
