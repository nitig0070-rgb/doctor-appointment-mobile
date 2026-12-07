import React from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { useAppSession } from "@/context/AppSessionContext";
import { AdminWebOnlyScreen } from "@/features/auth/AdminWebOnlyScreen";
import { LoginScreen } from "@/features/auth/LoginScreen";

export default function IndexGateScreen() {
  const { status } = useAppSession();

  if (status === "admin_web_only") {
    return <AdminWebOnlyScreen />;
  }

  if (status === "unauthenticated" || status === "restricted") {
    return <LoginScreen />;
  }

  return (
    <View style={styles.center}>
      <ActivityIndicator size="large" color="#0F4C81" />
      <Text style={styles.text}>Verifying encrypted session...</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "#F8FAFC",
    gap: 12,
  },
  text: {
    fontSize: 15,
    fontWeight: "600",
    color: "#334155",
  },
});
