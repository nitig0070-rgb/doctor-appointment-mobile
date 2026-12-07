import type { SessionStatus } from "@/context/AppSessionContext";
import type { UserRole } from "@/types/api";

export function computeRequiredAuthRedirect(params: {
  status: SessionStatus;
  role?: UserRole | null;
  pathname: string;
}): string | null {
  const { status, role, pathname } = params;

  if (status === "booting") {
    return null;
  }

  if (status === "admin_web_only" || role === "ADMIN") {
    return pathname === "/admin-web-only" ? null : "/admin-web-only";
  }

  if (status === "unauthenticated" || status === "restricted") {
    if (
      pathname === "/login" ||
      pathname === "/register" ||
      pathname === "/doctor-login" ||
      pathname === "/doctor-register"
    ) {
      return null;
    }
    return "/login";
  }

  // Authenticated Patient or Approved Doctor
  if (role === "DOCTOR" && pathname.startsWith("/doctor/")) {
    return "/(tabs)";
  }

  if (
    pathname === "/" ||
    pathname === "/login" ||
    pathname === "/register" ||
    pathname === "/doctor-login" ||
    pathname === "/doctor-register" ||
    pathname === "/admin-web-only"
  ) {
    return "/(tabs)";
  }

  return null;
}
