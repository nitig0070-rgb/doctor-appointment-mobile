/// <reference types="jest" />

import React from "react";
import type { ColorValue } from "react-native";
import { cleanup, render } from "@testing-library/react-native";

const mockRegisterScreen = jest.fn();

const mockCaptureTabsProps = jest.fn();

jest.mock("expo-router", () => {
  const mockReact = jest.requireActual("react") as typeof React;
  const Screen = (props: unknown) => {
    mockRegisterScreen(props);
    return mockReact.createElement("TabScreen", null);
  };
  const Tabs = Object.assign(
    (props: { children?: React.ReactNode; screenOptions?: unknown }) => {
      mockCaptureTabsProps(props);
      return mockReact.createElement("TabNavigator", null, props.children);
    },
    { Screen }
  );
  return { Tabs };
});

jest.mock("expo-sqlite", () => ({
  openDatabaseAsync: jest.fn(),
  deleteDatabaseAsync: jest.fn(async () => undefined),
}));

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined),
}));

jest.mock("expo-crypto", () => ({
  getRandomBytesAsync: jest.fn(async (length: number) =>
    new Uint8Array(length).fill(0x22)
  ),
}));

jest.mock("@react-native-community/netinfo", () => ({
  fetch: jest.fn(async () => ({ isConnected: true, isInternetReachable: true })),
  addEventListener: jest.fn(() => () => undefined),
}));

jest.mock("@expo/vector-icons", () => {
  const mockReact = jest.requireActual("react") as typeof React;
  const actual = jest.requireActual("@expo/vector-icons");
  return {
    ...actual,
    Ionicons: Object.assign(
      (props: { name: string; color: string; size: number }) =>
        mockReact.createElement("Ionicons", props),
      { glyphMap: actual.Ionicons.glyphMap }
    ),
  };
});

import { Ionicons } from "@expo/vector-icons";
import * as AppSessionModule from "@/context/AppSessionContext";
import ProtectedTabsLayout from "@/app/(tabs)/_layout";

interface CapturedScreenProps {
  name: string;
  options: {
    title?: string;
    tabBarBadge?: number;
    tabBarIcon?: (props: {
      focused: boolean;
      color: ColorValue;
      size: number;
    }) => React.ReactNode;
  };
}

afterEach(async () => {
  await cleanup();
  jest.restoreAllMocks();
});

describe("ProtectedTabsLayout navigation icons", () => {
  it("configures valid Ionicons tabBarIcon renderers for all 5 patient tabs", async () => {
    jest.spyOn(AppSessionModule, "useAppSession").mockReturnValue({
      status: "authenticated",
      profile: {
        userId: "u1",
        email: "naman@example.com",
        name: "Naman",
        role: "PATIENT",
        emailVerified: true,
        approvalStatus: "ACTIVE",
      },
      unreadCount: 3,
    } as unknown as ReturnType<typeof AppSessionModule.useAppSession>);

    await render(<ProtectedTabsLayout />);
    expect(mockCaptureTabsProps).toHaveBeenCalledTimes(1);
    const tabsProps = mockCaptureTabsProps.mock.calls[0]?.[0] as {
      screenOptions?: {
        tabBarAllowFontScaling?: boolean;
        tabBarLabelStyle?: { fontSize?: number };
      };
    };
    expect(tabsProps.screenOptions?.tabBarAllowFontScaling).toBe(false);
    expect(tabsProps.screenOptions?.tabBarLabelStyle?.fontSize).toBe(10);

    const screens = mockRegisterScreen.mock.calls.map(
      (call) => call[0] as CapturedScreenProps
    );
    expect(screens.map((s) => s.name)).toEqual([
      "index",
      "appointments",
      "prescriptions",
      "notifications",
      "profile",
    ]);
    expect(screens[0]?.options.title).toBe("Doctors");
    expect(screens[3]?.options.tabBarBadge).toBe(3);

    for (const screen of screens) {
      expect(typeof screen.options.tabBarIcon).toBe("function");
      const activeEl = screen.options.tabBarIcon?.({
        focused: true,
        color: "#0F4C81",
        size: 24,
      }) as React.ReactElement<{ name: string; color: string; size: number }>;
      const inactiveEl = screen.options.tabBarIcon?.({
        focused: false,
        color: "#64748B",
        size: 24,
      }) as React.ReactElement<{ name: string; color: string; size: number }>;
      const fallbackColorEl = screen.options.tabBarIcon?.({
        focused: true,
        color: { semantic: "label" } as unknown as ColorValue,
        size: 20,
      }) as React.ReactElement<{ name: string; color: string; size: number }>;

      expect(activeEl.props.name in Ionicons.glyphMap).toBe(true);
      expect(inactiveEl.props.name in Ionicons.glyphMap).toBe(true);
      expect(fallbackColorEl.props.color).toBe("#0F4C81");
    }
  });

  it("renders Dashboard icon for DOCTOR and returns null for ADMIN", async () => {
    const spy = jest.spyOn(AppSessionModule, "useAppSession");
    spy.mockReturnValue({
      status: "authenticated",
      profile: {
        userId: "d1",
        email: "doc@example.com",
        name: "Dr. Rao",
        role: "DOCTOR",
        emailVerified: true,
        approvalStatus: "APPROVED",
        doctorId: "doc-1",
      },
      unreadCount: 0,
    } as unknown as ReturnType<typeof AppSessionModule.useAppSession>);

    await render(<ProtectedTabsLayout />);
    const docScreens = mockRegisterScreen.mock.calls.map(
      (call) => call[0] as CapturedScreenProps
    );
    expect(docScreens[0]?.options.title).toBe("Dashboard");
    const docHomeIcon = docScreens[0]?.options.tabBarIcon?.({
      focused: true,
      color: "#0F4C81",
      size: 24,
    }) as React.ReactElement<{ name: string }>;
    expect(docHomeIcon.props.name).toBe("grid");

    mockRegisterScreen.mockClear();
    mockCaptureTabsProps.mockClear();
    spy.mockReturnValue({
      status: "authenticated",
      profile: {
        userId: "a1",
        email: "admin@example.com",
        name: "Admin",
        role: "ADMIN",
        emailVerified: true,
        approvalStatus: "ACTIVE",
      },
      unreadCount: 0,
    } as unknown as ReturnType<typeof AppSessionModule.useAppSession>);

    const adminView = await render(<ProtectedTabsLayout />);
    expect(mockCaptureTabsProps).not.toHaveBeenCalled();
    expect(mockRegisterScreen).not.toHaveBeenCalled();
    expect(adminView.toJSON()).toBeNull();
  });
});
