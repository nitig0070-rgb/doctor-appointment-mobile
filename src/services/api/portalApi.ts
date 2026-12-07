import {
  getDefaultMobileApiClient,
  type MobileApiClient,
} from "@/services/api/apiClient";
import type {
  AppointmentPaymentsResponse,
  AppointmentsListResponse,
  AppointmentStatus,
  AppointmentView,
  BookAppointmentInput,
  BookAppointmentResponse,
  ConfirmReportUploadResponse,
  CreatePaymentOrderResponse,
  CursorPaginatedResponse,
  DoctorAuthorizedPatientsResponse,
  DoctorProfileView,
  DoctorSlotsResponse,
  DoctorsListResponse,
  UpdateDoctorProfileInput,
  MarkAllNotificationsReadResponse,
  MedicineItem,
  NotificationCategory,
  NotificationMutationResponse,
  NotificationsListResponse,
  PrescriptionMutationResponse,
  PrescriptionVersionView,
  PrescriptionView,
  RecordPaymentFailureResponse,
  ReportDownloadUrlResponse,
  ReportStatus,
  RequestReportUploadUrlInput,
  RequestReportUploadUrlResponse,
  SanitizedReportView,
  VerifyPaymentResponse,
  WsTicketResponse,
} from "@/types/api";

export function createMobilePortalApi(deps?: { apiClient?: MobileApiClient }) {
  const api = deps?.apiClient ?? getDefaultMobileApiClient();

  return {
    // ── Doctors & Slots ──────────────────────────────────────────────────────
    listApprovedDoctors(query?: {
      q?: string;
      specialty?: string;
      limit?: number;
      cursor?: string;
    }): Promise<DoctorsListResponse> {
      return api.get<DoctorsListResponse>("/doctors", query);
    },

    getDoctorSlots(
      doctorId: string,
      date: string
    ): Promise<DoctorSlotsResponse> {
      return api.get<DoctorSlotsResponse>(
        `/doctors/${encodeURIComponent(doctorId)}/slots`,
        { date }
      );
    },

    getDoctorProfile(): Promise<{ doctor: DoctorProfileView }> {
      return api.get<{ doctor: DoctorProfileView }>("/doctor/profile");
    },

    updateDoctorProfile(
      input: UpdateDoctorProfileInput
    ): Promise<{ doctor: DoctorProfileView }> {
      return api.patch<{ doctor: DoctorProfileView }>("/doctor/profile", {
        name: input.name.trim(),
        specialty: input.specialty.trim(),
        qualifications: input.qualifications.trim(),
        experienceYears: Number(input.experienceYears),
        consultationFeeInr: Number(input.consultationFeeInr),
      });
    },

    listDoctorPatients(query?: {
      q?: string;
      limit?: number;
      cursor?: string;
    }): Promise<DoctorAuthorizedPatientsResponse> {
      return api.get<DoctorAuthorizedPatientsResponse>("/doctor/patients", {
        ...(query?.q?.trim() ? { q: query.q.trim() } : {}),
        ...(query?.limit !== undefined ? { limit: query.limit } : {}),
        ...(query?.cursor ? { cursor: query.cursor } : {}),
      });
    },

    // ── Appointments ─────────────────────────────────────────────────────────
    bookAppointment(
      input: BookAppointmentInput,
      idempotencyKey: string
    ): Promise<BookAppointmentResponse> {
      return api.post<BookAppointmentResponse>("/appointments", input, {
        idempotencyKey,
      });
    },

    listAppointments(query?: {
      status?: AppointmentStatus;
      q?: string;
      from?: string;
      to?: string;
      limit?: number;
      cursor?: string;
    }): Promise<AppointmentsListResponse> {
      return api.get<AppointmentsListResponse>("/appointments", query);
    },

    getAppointmentById(appointmentId: string): Promise<AppointmentView> {
      return api.get<AppointmentView>(
        `/appointments/${encodeURIComponent(appointmentId)}`
      );
    },

    transitionAppointmentStatus(
      appointmentId: string,
      input: {
        status: "CONFIRMED" | "REJECTED" | "CANCELLED" | "COMPLETED";
        reason?: string;
      }
    ): Promise<AppointmentView> {
      return api.patch<AppointmentView>(
        `/appointments/${encodeURIComponent(appointmentId)}/status`,
        input
      );
    },

    // ── Reports (Online-Only) ────────────────────────────────────────────────
    requestReportUploadUrl(
      appointmentId: string,
      input: RequestReportUploadUrlInput,
      options?: { signal?: AbortSignal }
    ): Promise<RequestReportUploadUrlResponse> {
      return api.post<RequestReportUploadUrlResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/reports/upload-url`,
        input,
        options?.signal ? { signal: options.signal } : undefined
      );
    },

    confirmReportUpload(
      appointmentId: string,
      reportId: string,
      options?: { signal?: AbortSignal }
    ): Promise<ConfirmReportUploadResponse> {
      return api.post<ConfirmReportUploadResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/reports/${encodeURIComponent(reportId)}/confirm`,
        {},
        options?.signal ? { signal: options.signal } : undefined
      );
    },

    listAppointmentReports(
      appointmentId: string,
      query?: { status?: ReportStatus; limit?: number; cursor?: string }
    ): Promise<CursorPaginatedResponse<SanitizedReportView>> {
      return api.get<CursorPaginatedResponse<SanitizedReportView>>(
        `/appointments/${encodeURIComponent(appointmentId)}/reports`,
        query
      );
    },

    getReportDownloadUrl(
      appointmentId: string,
      reportId: string
    ): Promise<ReportDownloadUrlResponse> {
      return api.get<ReportDownloadUrlResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/reports/${encodeURIComponent(reportId)}/download-url`
      );
    },

    // ── Prescriptions ────────────────────────────────────────────────────────
    listCallerPrescriptions(query?: {
      from?: string;
      to?: string;
      q?: string;
      limit?: number;
      cursor?: string;
    }): Promise<CursorPaginatedResponse<PrescriptionView>> {
      return api.get<CursorPaginatedResponse<PrescriptionView>>(
        "/prescriptions",
        query
      );
    },

    listAppointmentPrescriptions(
      appointmentId: string,
      query?: { limit?: number; cursor?: string }
    ): Promise<CursorPaginatedResponse<PrescriptionView>> {
      return api.get<CursorPaginatedResponse<PrescriptionView>>(
        `/appointments/${encodeURIComponent(appointmentId)}/prescriptions`,
        query
      );
    },

    listPrescriptionVersions(
      appointmentId: string,
      prescriptionId: string,
      query?: { limit?: number; cursor?: string }
    ): Promise<CursorPaginatedResponse<PrescriptionVersionView>> {
      return api.get<CursorPaginatedResponse<PrescriptionVersionView>>(
        `/appointments/${encodeURIComponent(appointmentId)}/prescriptions/${encodeURIComponent(prescriptionId)}/versions`,
        query
      );
    },

    createPrescription(
      appointmentId: string,
      input: {
        medicines: MedicineItem[];
        prescribedDate?: string;
        diagnosisSummary?: string;
        clinicalNotes?: string;
        followUpDate?: string;
        referencedReportIds?: string[];
      },
      idempotencyKey: string
    ): Promise<PrescriptionMutationResponse> {
      return api.post<PrescriptionMutationResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/prescriptions`,
        input,
        { idempotencyKey }
      );
    },

    amendPrescription(
      appointmentId: string,
      prescriptionId: string,
      input: {
        expectedVersion: number;
        amendmentReason: string;
        medicines: MedicineItem[];
        prescribedDate?: string;
        diagnosisSummary?: string;
        clinicalNotes?: string;
        followUpDate?: string;
        referencedReportIds?: string[];
      },
      idempotencyKey: string
    ): Promise<PrescriptionMutationResponse> {
      return api.post<PrescriptionMutationResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/prescriptions/${encodeURIComponent(prescriptionId)}/amend`,
        input,
        { idempotencyKey }
      );
    },

    // ── Payments (Online-Only) ───────────────────────────────────────────────
    createPaymentOrder(
      appointmentId: string,
      idempotencyKey?: string
    ): Promise<CreatePaymentOrderResponse> {
      return api.post<CreatePaymentOrderResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/payments/order`,
        {},
        idempotencyKey ? { idempotencyKey } : undefined
      );
    },

    verifyPayment(
      appointmentId: string,
      input: {
        razorpay_order_id: string;
        razorpay_payment_id: string;
        razorpay_signature: string;
      }
    ): Promise<VerifyPaymentResponse> {
      return api.post<VerifyPaymentResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/payments/verify`,
        input
      );
    },

    recordPaymentFailure(
      appointmentId: string,
      input: {
        razorpay_order_id: string;
        razorpay_payment_id?: string;
        errorCode?: string;
        errorDescription?: string;
        errorSource?: string;
      },
      idempotencyKey?: string
    ): Promise<RecordPaymentFailureResponse> {
      return api.post<RecordPaymentFailureResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/payments/fail`,
        input,
        idempotencyKey ? { idempotencyKey } : undefined
      );
    },

    listAppointmentPayments(
      appointmentId: string,
      query?: { limit?: number; cursor?: string }
    ): Promise<AppointmentPaymentsResponse> {
      return api.get<AppointmentPaymentsResponse>(
        `/appointments/${encodeURIComponent(appointmentId)}/payments`,
        query
      );
    },

    // ── Notifications & Realtime Ticket ──────────────────────────────────────
    issueWebSocketTicket(): Promise<WsTicketResponse> {
      return api.post<WsTicketResponse>("/realtime/ws-ticket", {});
    },

    listNotifications(query?: {
      unreadOnly?: boolean;
      category?: NotificationCategory;
      since?: string;
      limit?: number;
      cursor?: string;
    }): Promise<NotificationsListResponse> {
      return api.get<NotificationsListResponse>("/notifications", query);
    },

    getUnreadNotificationsCount(): Promise<{
      unreadCount: number;
      lastNotificationAt?: string;
      serverTime: string;
    }> {
      return api.get("/notifications/unread-count");
    },

    markNotificationRead(
      notificationId: string,
      idempotencyKey?: string
    ): Promise<NotificationMutationResponse> {
      return api.patch<NotificationMutationResponse>(
        `/notifications/${encodeURIComponent(notificationId)}/read`,
        {},
        idempotencyKey ? { idempotencyKey } : undefined
      );
    },

    markNotificationUnread(
      notificationId: string,
      idempotencyKey?: string
    ): Promise<NotificationMutationResponse> {
      return api.patch<NotificationMutationResponse>(
        `/notifications/${encodeURIComponent(notificationId)}/unread`,
        {},
        idempotencyKey ? { idempotencyKey } : undefined
      );
    },

    markAllNotificationsRead(): Promise<MarkAllNotificationsReadResponse> {
      return api.post<MarkAllNotificationsReadResponse>(
        "/notifications/read-all",
        {}
      );
    },
  };
}

export type MobilePortalApi = ReturnType<typeof createMobilePortalApi>;
