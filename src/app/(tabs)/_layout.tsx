import { Tabs } from "expo-router";
import React from "react";
import { useAppSession } from "@/context/AppSessionContext";

export default function ProtectedTabsLayout() {
  const { status, profile, unreadCount } = useAppSession();

  if (status !== "authenticated" || !profile || profile.role === "ADMIN") {
    return null;
  }

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: "#0F4C81",
        tabBarInactiveTintColor: "#64748B",
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: profile.role === "DOCTOR" ? "Dashboard" : "Doctors",
        }}
      />
      <Tabs.Screen
        name="appointments"
        options={{
          title: "Appointments",
        }}
      />
      <Tabs.Screen
        name="prescriptions"
        options={{
          title: "Prescriptions",
        }}
      />
      <Tabs.Screen
        name="notifications"
        options={{
          title: "Inbox",
          tabBarBadge: unreadCount > 0 ? unreadCount : undefined,
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: "Account",
        }}
      />
    </Tabs>
  );
}
