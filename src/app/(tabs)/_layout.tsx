import { Ionicons } from "@expo/vector-icons";
import { Tabs } from "expo-router";
import React from "react";
import type { ColorValue } from "react-native";
import { useAppSession } from "@/context/AppSessionContext";

type IoniconName = React.ComponentProps<typeof Ionicons>["name"];

function renderTabIcon(activeName: IoniconName, inactiveName: IoniconName) {
  return function TabBarIconRenderer({
    focused,
    color,
    size,
  }: {
    focused: boolean;
    color: ColorValue;
    size: number;
  }) {
    const iconColor =
      typeof color === "string" ? color : focused ? "#0F4C81" : "#64748B";
    return (
      <Ionicons
        name={focused ? activeName : inactiveName}
        size={size}
        color={iconColor}
      />
    );
  };
}

export default function ProtectedTabsLayout() {
  const { status, profile, unreadCount } = useAppSession();

  if (status !== "authenticated" || !profile || profile.role === "ADMIN") {
    return null;
  }

  const isDoctor = profile.role === "DOCTOR";

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: "#0F4C81",
        tabBarInactiveTintColor: "#64748B",
        tabBarAllowFontScaling: false,
        tabBarLabelStyle: {
          fontSize: 10,
          fontWeight: "600",
        },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: isDoctor ? "Dashboard" : "Doctors",
          tabBarIcon: isDoctor
            ? renderTabIcon("grid", "grid-outline")
            : renderTabIcon("medkit", "medkit-outline"),
        }}
      />
      <Tabs.Screen
        name="appointments"
        options={{
          title: "Appointments",
          tabBarIcon: renderTabIcon("calendar", "calendar-outline"),
        }}
      />
      <Tabs.Screen
        name="prescriptions"
        options={{
          title: "Prescriptions",
          tabBarIcon: renderTabIcon("document-text", "document-text-outline"),
        }}
      />
      <Tabs.Screen
        name="notifications"
        options={{
          title: "Inbox",
          tabBarBadge: unreadCount > 0 ? unreadCount : undefined,
          tabBarIcon: renderTabIcon("notifications", "notifications-outline"),
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: "Account",
          tabBarIcon: renderTabIcon("person", "person-outline"),
        }}
      />
    </Tabs>
  );
}
