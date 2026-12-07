import { useRouter } from "expo-router";
import React from "react";
import { StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  PrimaryButton,
  SectionCard,
  StatusPill,
} from "@/components/ui/MobilePrimitives";
import { useAppSession } from "@/context/AppSessionContext";

export function AdminWebOnlyScreen() {
  const router = useRouter();
  const { restriction, clearRestriction } = useAppSession();

  const handleBack = () => {
    clearRestriction();
    router.replace("/login");
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.container}>
        <SectionCard>
          <StatusPill label="Web Portal Required" tone="warning" />
          <Text style={styles.title}>Administrator Access Is Web-Only</Text>
          <Text style={styles.body}>
            {restriction?.message ||
              "Administrator workflows (doctor onboarding, approvals, audit logs, refunds, and platform analytics) are available exclusively on the Web Admin Portal."}
          </Text>
          <Text style={styles.securityNote}>
            For privacy and RBAC compliance, no clinical cache or mobile admin
            session is stored on this device.
          </Text>
          <PrimaryButton
            title="Return to Sign In"
            onPress={handleBack}
            testID="admin-return-login-button"
          />
        </SectionCard>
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
    padding: 16,
    justifyContent: "center",
  },
  title: {
    fontSize: 20,
    fontWeight: "800",
    color: "#0F172A",
  },
  body: {
    fontSize: 15,
    color: "#334155",
    lineHeight: 22,
  },
  securityNote: {
    fontSize: 13,
    color: "#64748B",
  },
});
