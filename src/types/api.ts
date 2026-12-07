export type UserRole = "PATIENT" | "DOCTOR" | "ADMIN";

export type ApprovalStatus =
  | "PENDING_APPROVAL"
  | "APPROVED"
  | "SUSPENDED"
  | "ACTIVE";

export type DoctorApprovalStatus = "PENDING_APPROVAL" | "APPROVED" | "SUSPENDED";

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
  reason: "ACCOUNT_SUSPENDED" | "DOCTOR_PENDING_APPROVAL" | "ADMIN_WEB_ONLY";
  approvalStatus?: "SUSPENDED" | "PENDING_APPROVAL";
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

export interface RegisterResponse {
  status: "CONFIRMATION_REQUIRED";
  email: string;
  message: string;
}

export interface ConfirmRegistrationRequest {
  email: string;
  code: string;
}

export interface ConfirmRegistrationResponse {
  confirmed: true;
  role: "PATIENT";
  nextStep: "LOGIN_WITH_OTP";
}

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
