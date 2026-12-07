export type UserRole = "PATIENT" | "DOCTOR" | "ADMIN";

export type ApprovalStatus =
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "SUSPENDED"
  | "REJECTED"
  | "ACTIVE";

export type DoctorApprovalStatus =
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "SUSPENDED"
  | "REJECTED";

export type AppointmentStatus =
  | "PENDING"
  | "CONFIRMED"
  | "REJECTED"
  | "CANCELLED"
  | "COMPLETED";

export type LocalAppointmentStatus = AppointmentStatus | "PENDING_LOCAL";

export type SyncStatus = "synced" | "pending_sync" | "failed";

export type PaymentStatus =
  | "UNPAID"
  | "ORDER_CREATED"
  | "AUTHORIZED"
  | "PAID"
  | "FAILED"
  | "REFUND_PENDING"
  | "PARTIALLY_REFUNDED"
  | "REFUNDED";

export type SlotStatus = "AVAILABLE" | "BOOKED" | "BLOCKED";

export type ApiErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "TOO_MANY_REQUESTS"
  | "INTERNAL_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT";

export interface ApiErrorEnvelope {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: Record<string, unknown>;
    requestId?: string;
  };
}

export interface AccountRestrictionInfo {
  reason:
    | "ACCOUNT_SUSPENDED"
    | "DOCTOR_PENDING_APPROVAL"
    | "DOCTOR_REJECTED"
    | "ADMIN_WEB_ONLY";
  approvalStatus?: "SUSPENDED" | "PENDING_APPROVAL" | "REJECTED";
  message: string;
}

export interface CursorPaginatedResponse<T> {
  items: T[];
  nextCursor?: string;
}

export interface RegisterRequest {
  name: string;
  email: string;
}

export interface DoctorRegisterRequest {
  name: string;
  email: string;
  specialty: string;
  qualifications: string;
  experienceYears: number;
  consultationFeeInr: number;
}

export interface RegisterResponse {
  status: "CONFIRMATION_REQUIRED";
  email: string;
  message: string;
}

export interface ConfirmRegistrationRequest {
  email: string;
  code: string;
}

export type ConfirmRegistrationResponse =
  | {
      confirmed: true;
      role: "PATIENT";
      nextStep: "LOGIN_WITH_OTP";
    }
  | {
      confirmed: true;
      role: "DOCTOR";
      approvalStatus: "PENDING_APPROVAL";
      nextStep: "ADMIN_APPROVAL_REQUIRED";
    };

export interface ResendRegistrationRequest {
  email: string;
}

export interface ResendRegistrationResponse {
  cooldownSeconds: number;
  message: string;
}

export interface OtpRequestPayload {
  email: string;
}

export interface OtpRequestResponse {
  challengeId: string;
  expiresInSeconds: number;
  cooldownSeconds: number;
  message: string;
}

export interface OtpVerifyPayload {
  challengeId: string;
  email: string;
  otp: string;
}

export interface LoginUserSnapshot {
  userId: string;
  email: string;
  name: string;
  role: UserRole;
  doctorId?: string;
}

export interface OtpVerifyResponse {
  accessToken: string;
  idToken: string;
  refreshToken: string;
  expiresIn: number;
  user: LoginUserSnapshot;
}

export interface RefreshSessionRequest {
  refreshToken: string;
}

export interface RefreshSessionResponse {
  accessToken: string;
  idToken: string;
  expiresIn: number;
}

export interface AuthoritativeUserProfile {
  userId: string;
  email: string;
  name: string;
  role: UserRole;
  emailVerified: boolean;
  approvalStatus: ApprovalStatus;
  doctorId?: string;
}

export interface DoctorProfileView {
  doctorId: string;
  userId: string;
  name: string;
  email: string;
  specialty: string;
  qualifications: string;
  experienceYears: number;
  consultationFeeInr: number;
  approvalStatus: DoctorApprovalStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type DoctorsListResponse = CursorPaginatedResponse<DoctorProfileView>;

export interface UpdateDoctorProfileInput {
  name: string;
  specialty: string;
  qualifications: string;
  experienceYears: number;
  consultationFeeInr: number;
}

export interface DoctorAuthorizedPatientView {
  patientId: string;
  patientName: string;
  appointmentCount: number;
  latestAppointmentId: string;
  latestAppointmentDate: string;
  latestStartTime: string;
  latestStatus: AppointmentStatus;
}

export interface DoctorAuthorizedPatientsResponse {
  items: DoctorAuthorizedPatientView[];
  nextCursor?: string;
  hasMore: boolean;
}

export interface DoctorSlotView {
  slotId: string;
  doctorId: string;
  date: string;
  startTime: string;
  endTime: string;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
  timezone: string;
  status: SlotStatus;
  appointmentId?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DoctorSlotsResponse {
  doctorId: string;
  date: string;
  timezone: string;
  slots: DoctorSlotView[];
}

export interface AppointmentView {
  appointmentId: string;
  patientId: string;
  patientName: string;
  doctorId: string;
  doctorName: string;
  specialty: string;
  date: string;
  startTime: string;
  endTime: string;
  reason?: string;
  status: AppointmentStatus;
  paymentStatus: PaymentStatus;
  consultationFeeInr?: number;
  version?: number;
  statusReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AppointmentsListResponse {
  items: AppointmentView[];
  nextCursor?: string;
  hasMore: boolean;
  pageBudgetExhausted: boolean;
}

export interface BookAppointmentInput {
  doctorId: string;
  date: string;
  startTime: string;
  reason: string;
}

export interface BookAppointmentResponse {
  appointment: AppointmentView;
  replayed: boolean;
}

export type NotificationCategory =
  | "APPOINTMENT"
  | "REPORT"
  | "PRESCRIPTION"
  | "PAYMENT"
  | "SYSTEM";

export interface SanitizedNotificationView {
  notificationId: string;
  category: NotificationCategory;
  eventType: string;
  title: string;
  message: string;
  entityType: "APPOINTMENT" | "REPORT" | "PRESCRIPTION" | "PAYMENT" | "DOCTOR";
  entityId: string;
  appointmentId?: string;
  isRead: boolean;
  readAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationsListResponse {
  items: SanitizedNotificationView[];
  unreadCount: number;
  nextCursor?: string;
  hasMore: boolean;
  pageBudgetExhausted: boolean;
  serverTime: string;
}

export interface WsTicketResponse {
  ticket: string;
  expiresInSeconds: number;
  wsEndpoint: string;
}

export interface MedicineItem {
  name: string;
  dosage: string;
  frequency: string;
  duration: string;
  instructions?: string;
}

export type PrescriptionStatus = "ACTIVE" | "AMENDED";

export interface PrescriptionView {
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  currentVersion: number;
  status: PrescriptionStatus;
  prescribedDate: string;
  medicines: MedicineItem[];
  diagnosisSummary?: string;
  clinicalNotes?: string;
  followUpDate?: string;
  referencedReportIds?: string[];
  createdByDoctorId: string;
  lastAmendedByDoctorId?: string;
  amendmentReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PrescriptionVersionView {
  version: number;
  prescriptionId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  prescribedDate: string;
  medicines: MedicineItem[];
  diagnosisSummary?: string;
  clinicalNotes?: string;
  followUpDate?: string;
  referencedReportIds?: string[];
  authorDoctorId: string;
  amendmentReason?: string;
  createdAt: string;
}

export interface PrescriptionMutationResponse {
  prescription: PrescriptionView;
  replayed: boolean;
}

export type AllowedReportMimeType =
  | "application/pdf"
  | "image/jpeg"
  | "image/png";

export type ReportStatus =
  | "PENDING_UPLOAD"
  | "CONFIRMING"
  | "CONFIRMED"
  | "EXPIRED"
  | "REJECTED_CONTENT";

export interface SanitizedReportView {
  reportId: string;
  appointmentId: string;
  patientId: string;
  doctorId: string;
  fileName: string;
  contentType: AllowedReportMimeType;
  declaredSizeBytes: number;
  actualSizeBytes?: number;
  status: ReportStatus;
  expiresAt: number;
  confirmedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RequestReportUploadUrlInput {
  fileName: string;
  contentType: AllowedReportMimeType;
  sizeBytes: number;
}

export interface RequestReportUploadUrlResponse {
  report: SanitizedReportView;
  uploadUrl: string;
  expiresInSeconds: number;
  requiredHeaders: Record<string, string>;
}

export interface ConfirmReportUploadResponse {
  report: SanitizedReportView;
  idempotent: boolean;
}

export interface ReportDownloadUrlResponse {
  report: SanitizedReportView;
  downloadUrl: string;
  expiresInSeconds: number;
}

export interface SanitizedPaymentOrderView {
  appointmentId: string;
  orderGeneration: number;
  razorpayOrderId?: string;
  receipt: string;
  amountPaise: number;
  currency: "INR";
  orderStatus: "CREATING" | "CREATED" | "PAID" | "FAILED" | "EXPIRED";
  appointmentPaymentStatus: PaymentStatus;
  capturedAmountPaise: number;
  refundedAmountPaise: number;
  pendingRefundAmountPaise: number;
  refundRecommended?: boolean;
  attemptCount: number;
  orderExpiresAt?: number;
  createdAt: string;
  updatedAt: string;
}

export interface SanitizedPaymentAttemptView {
  attemptId: string;
  appointmentId: string;
  razorpayOrderId: string;
  razorpayPaymentId?: string;
  amountPaise: number;
  currency: "INR";
  status: "CREATED" | "AUTHORIZED" | "CAPTURED" | "FAILED";
  source: "CLIENT_VERIFY" | "CLIENT_FAIL" | "WEBHOOK" | "RECOVERY";
  failureCode?: string;
  failureDescription?: string;
  failureSource?: string;
  duplicateCaptureNeedsRefund?: boolean;
  createdAt: string;
  capturedAt?: string;
  failedAt?: string;
}

export interface SanitizedRefundView {
  refundId: string;
  appointmentId: string;
  razorpayPaymentId: string;
  razorpayRefundId?: string;
  amountPaise: number;
  currency: "INR";
  reason: string;
  status: "INITIATED" | "PROCESSED" | "FAILED";
  exhausted?: boolean;
  failureReason?: string;
  createdAt: string;
  processedAt?: string;
}

export interface CreatePaymentOrderResponse {
  paymentOrder: SanitizedPaymentOrderView;
  checkout: {
    keyId: string;
    orderId: string;
    amountPaise: number;
    currency: "INR";
    receipt: string;
    appointmentId: string;
  };
  reusedOrder: boolean;
  replayed: boolean;
}

export interface VerifyPaymentResponse {
  paymentOrder: SanitizedPaymentOrderView;
  appointmentPaymentStatus: PaymentStatus;
  alreadyPaid: boolean;
}

export interface RecordPaymentFailureResponse {
  attempt: SanitizedPaymentAttemptView;
  appointmentPaymentStatus: PaymentStatus;
  replayed: boolean;
}

export interface AppointmentPaymentsResponse {
  order: SanitizedPaymentOrderView | null;
  attempts: SanitizedPaymentAttemptView[];
  refunds: SanitizedRefundView[];
  nextCursor?: string;
  hasMore: boolean;
}

export interface NotificationMutationResponse {
  notification: SanitizedNotificationView;
  unreadCount: number;
  alreadyInState: boolean;
  replayed: boolean;
}

export interface MarkAllNotificationsReadResponse {
  updatedCount: number;
  unreadCount: number;
  hasMore: boolean;
}
