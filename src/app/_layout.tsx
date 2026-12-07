import {
  DarkTheme,
  DefaultTheme,
  ThemeProvider,
  Stack,
  usePathname,
  useRouter,
} from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import React, { useEffect } from "react";
import { useColorScheme } from "@/hooks/use-color-scheme";
import { AppSessionProvider, useAppSession } from "@/context/AppSessionContext";
import { computeRequiredAuthRedirect } from "@/features/auth/routeGuard";

void SplashScreen.preventAutoHideAsync();

function RootGateNavigator() {
  const router = useRouter();
  const pathname = usePathname();
  const { status, profile } = useAppSession();

  useEffect(() => {
    if (status !== "booting") {
      void SplashScreen.hideAsync().catch(() => undefined);
    }
    const target = computeRequiredAuthRedirect({
      status,
      role: profile?.role,
      pathname,
    });
    if (target) {
      router.replace(target as never);
    }
  }, [pathname, profile?.role, router, status]);

  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="login" />
      <Stack.Screen name="register" />
      <Stack.Screen name="doctor-login" />
      <Stack.Screen name="doctor-register" />
      <Stack.Screen name="admin-web-only" />
      <Stack.Screen name="(tabs)" />
      <Stack.Screen
        name="doctor/[doctorId]"
        options={{ headerShown: true, title: "Doctor Slots & Booking" }}
      />
      <Stack.Screen
        name="appointment/[appointmentId]"
        options={{ headerShown: true, title: "Appointment Details" }}
      />
    </Stack>
  );
}

export default function RootLayout() {
  const colorScheme = useColorScheme();
  return (
    <ThemeProvider value={colorScheme === "dark" ? DarkTheme : DefaultTheme}>
      <AppSessionProvider>
        <RootGateNavigator />
      </AppSessionProvider>
    </ThemeProvider>
  );
}
