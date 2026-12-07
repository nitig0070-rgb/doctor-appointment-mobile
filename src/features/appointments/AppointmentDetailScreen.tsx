import { useLocalSearchParams } from "expo-router";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  ConnectivityBanner,
  ErrorBanner,
  LabeledInput,
  PrimaryButton,
  SectionCard,
  StatusPill,
} from "@/components/ui/MobilePrimitives";
import { useAppSession } from "@/context/AppSessionContext";
import type { CachedAppointmentRecord } from "@/database";
import {
  ApiClientError,
  generateIdempotencyKey,
} from "@/services/api/apiClient";
import {
  defaultNativeRazorpayCheckoutRunner,
  executeNativeRazorpayCheckoutFlow,
  formatFileSizeLabel,
  openAuthorizedReportDownloadOnline,
  pickReportDocument,
  PaymentSessionAbortedError,
  ReportSessionAbortedError,
  requireOnlineConnectivity,
  uploadReportOnline,
  validateSelectedReport,
  type NativeRazorpayCheckoutRunner,
  type SelectedUploadFile,
} from "@/services/api/mediaAndPayments";
import type {
  AppointmentPaymentsResponse,
  PrescriptionView,
  SanitizedReportView,
} from "@/types/api";

type PaymentUiPhase =
  | "idle"
  | "creating_order"
  | "checkout_open"
  | "verifying"
  | "pending_reconcile"
  | "verified"
  | "cancelled"
  | "failed";

interface ActiveUploadAttempt {
  token: symbol;
  controller: AbortController;
  userId: string;
  appointmentId: string;
  file: SelectedUploadFile;
}

export function AppointmentDetailScreen({
  appointmentIdOverride,
  pickFileOverride,
  openUrlOverride,
  openNativeCheckoutOverride,
}: {
  appointmentIdOverride?: string;
  pickFileOverride?: () => Promise<SelectedUploadFile | null>;
  openUrlOverride?: (url: string) => Promise<unknown>;
  openNativeCheckoutOverride?: NativeRazorpayCheckoutRunner;
}) {
  const params = useLocalSearchParams<{ appointmentId?: string }>();
  const appointmentId =
    appointmentIdOverride ?? String(params.appointmentId ?? "");

  const {
    profile,
    portalApi,
    repos,
    sessionManager,
    syncState,
    triggerManualSync,
    eventRevision,
  } = useAppSession();

  const isDoctor = profile?.role === "DOCTOR";
  const isPatient = profile?.role === "PATIENT";

  const [appointment, setAppointment] =
    useState<CachedAppointmentRecord | null>(null);
  const [reports, setReports] = useState<SanitizedReportView[]>([]);
  const [prescriptions, setPrescriptions] = useState<PrescriptionView[]>([]);
  const [payments, setPayments] = useState<AppointmentPaymentsResponse | null>(
    null
  );
  const [paymentPhase, setPaymentPhase] = useState<PaymentUiPhase>("idle");
  const [paymentNotice, setPaymentNotice] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [actionBusy, setActionBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [selectedReport, setSelectedReport] = useState<SelectedUploadFile | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [isSelectingReport, setIsSelectingReport] = useState(false);
  const [isUploadingReport, setIsUploadingReport] = useState(false);
  const [reportUploadStage, setReportUploadStage] = useState<"idle" | "uploading" | "retry_upload" | "confirming">("idle");

  // Event-only single-flight locks, lifecycle & cross-user isolation guards
  const isMountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const scopeRef = useRef<{ userId: string | null; appointmentId: string }>({
    userId: null,
    appointmentId: "",
  });
  const appointmentRef = useRef<CachedAppointmentRecord | null>(null);
  const paymentLockRef = useRef(false);
  const reconcileLockRef = useRef(false);
  const checkoutOpenRef = useRef(false);
  const paymentPhaseRef = useRef<PaymentUiPhase>("idle");
  const prevIsOnlineRef = useRef<boolean | null>(null);
  const processedPaymentKeysRef = useRef<Set<string>>(new Set());
  const orderIdempotencyKeyRef = useRef<string | null>(null);
  const failIdempotencyKeyRef = useRef<string | null>(null);
  const activeSelectTokenRef = useRef<symbol | null>(null);
  const activeUploadRef = useRef<ActiveUploadAttempt | null>(null);
  const cleanupPromisesRef = useRef<WeakMap<SelectedUploadFile, Promise<void>>>(
    new WeakMap()
  );
  const selectedReportRef = useRef<SelectedUploadFile | null>(null);
  const pendingConfirmReportIdRef = useRef<string | null>(null);
  const reportScopeRef = useRef<{ userId: string | null; appointmentId: string }>({ userId: null, appointmentId: "" });

  const cleanupFileOnce = useCallback(
    (file: SelectedUploadFile | null): Promise<void> => {
      if (!file) return Promise.resolve();
      const existing = cleanupPromisesRef.current.get(file);
      if (existing) return existing;
      const promise = Promise.resolve()
        .then(() => file.cleanup?.())
        .catch(() => undefined);
      cleanupPromisesRef.current.set(file, promise);
      return promise;
    },
    []
  );

  const clearSelectedReport = useCallback(() => {
    const current = selectedReportRef.current;
    selectedReportRef.current = null;
    pendingConfirmReportIdRef.current = null;
    if (isMountedRef.current) setSelectedReport(null);
    if (current) void cleanupFileOnce(current);
  }, [cleanupFileOnce]);

  const clearOwnedSelectedReport = useCallback(
    async (
      expectedFile: SelectedUploadFile,
      expectedScope?: { userId: string; appointmentId: string }
    ): Promise<void> => {
      if (selectedReportRef.current === expectedFile) {
        selectedReportRef.current = null;
        pendingConfirmReportIdRef.current = null;
        if (
          isMountedRef.current &&
          (!expectedScope ||
            (scopeRef.current.userId === expectedScope.userId &&
              scopeRef.current.appointmentId === expectedScope.appointmentId))
        ) {
          setSelectedReport(null);
        }
      }
      await cleanupFileOnce(expectedFile);
    },
    [cleanupFileOnce]
  );

  // Doctor status / prescription form fields
  const [rejectReason, setRejectReason] = useState("");
  const [medName, setMedName] = useState("");
  const [medDosage, setMedDosage] = useState("");
  const [medFrequency, setMedFrequency] = useState("");
  const [medDuration, setMedDuration] = useState("");
  const [diagnosisSummary, setDiagnosisSummary] = useState("");
  const [clinicalNotes, setClinicalNotes] = useState("");
  const [amendmentReason, setAmendmentReason] = useState("");

  const updatePaymentPhase = useCallback((next: PaymentUiPhase) => {
    paymentPhaseRef.current = next;
    setPaymentPhase(next);
  }, []);

  const isActiveCallerScope = useCallback(
    (expectedUserId: string, expectedAppointmentId: string): boolean => {
      if (!isMountedRef.current) return false;
      if (
        scopeRef.current.userId !== expectedUserId ||
        scopeRef.current.appointmentId !== expectedAppointmentId
      ) {
        return false;
      }
      const liveProfile = sessionManager.getAuthoritativeProfile();
      return (
        sessionManager.hasTokens() &&
        !sessionManager.isWipePending() &&
        Boolean(liveProfile) &&
        liveProfile?.userId === expectedUserId &&
        liveProfile?.role !== "ADMIN"
      );
    },
    [sessionManager]
  );

  const canMutateScopeUi = useCallback(
    (expectedUserId: string, expectedAppointmentId: string): boolean => {
      if (
        !isMountedRef.current ||
        scopeRef.current.userId !== expectedUserId ||
        scopeRef.current.appointmentId !== expectedAppointmentId
      ) {
        return false;
      }
      const liveProfile = sessionManager.getAuthoritativeProfile();
      return !liveProfile || liveProfile.userId === expectedUserId;
    },
    [sessionManager]
  );

  const isOwnedUploadAttempt = useCallback(
    (attempt: ActiveUploadAttempt): boolean => {
      const current = activeUploadRef.current;
      const liveAppt = appointmentRef.current;
      const liveProfile = sessionManager.getAuthoritativeProfile();
      return (
        current !== null &&
        current === attempt &&
        current.token === attempt.token &&
        current.controller === attempt.controller &&
        !attempt.controller.signal.aborted &&
        isActiveCallerScope(attempt.userId, attempt.appointmentId) &&
        liveProfile?.role === "PATIENT" &&
        liveAppt?.appointmentId === attempt.appointmentId &&
        liveAppt?.patientId === attempt.userId
      );
    },
    [isActiveCallerScope, sessionManager]
  );

  useEffect(() => {
    appointmentRef.current = appointment;
  }, [appointment]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      activeSelectTokenRef.current = null;
      const currentUpload = activeUploadRef.current;
      activeUploadRef.current = null;
      currentUpload?.controller.abort();
      clearSelectedReport();
    };
  }, [clearSelectedReport]);

  // Reset UI & payment tracking whenever active user or appointment changes from a prior scope
  useEffect(() => {
    const nextUserId = profile?.userId ?? null;
    const prevScope = scopeRef.current;
    const isInitialScope =
      prevScope.userId === null && prevScope.appointmentId === "";
    loadSeqRef.current += 1;
    scopeRef.current = {
      userId: nextUserId,
      appointmentId,
    };
    const reportScopeChanged = reportScopeRef.current.userId !== nextUserId || reportScopeRef.current.appointmentId !== appointmentId;
    reportScopeRef.current = { userId: nextUserId, appointmentId };
    if (reportScopeChanged && !isInitialScope) {
      activeSelectTokenRef.current = null;
      const currentUpload = activeUploadRef.current;
      activeUploadRef.current = null;
      currentUpload?.controller.abort();
      clearSelectedReport();
      setUploadProgress(0);
      setIsSelectingReport(false);
      setIsUploadingReport(false);
      setReportUploadStage("idle");
    }
    if (isInitialScope) {
      return;
    }
    appointmentRef.current = null;
    paymentLockRef.current = false;
    reconcileLockRef.current = false;
    checkoutOpenRef.current = false;
    paymentPhaseRef.current = "idle";
    processedPaymentKeysRef.current.clear();
    orderIdempotencyKeyRef.current = null;
    failIdempotencyKeyRef.current = null;
    setAppointment(null);
    setReports([]);
    setPrescriptions([]);
    setPayments(null);
    setPaymentPhase("idle");
    setPaymentNotice(null);
    setError(null);
    setStatusMessage(null);
    setActionBusy(false);
  }, [appointmentId, clearSelectedReport, profile?.userId]);

  // Immediately clear sensitive UI state on fail-closed logout or account switch
  useEffect(() => {
    const expectedUserId = profile?.userId ?? null;
    const unsub = sessionManager.subscribe((evt) => {
      const liveUserId =
        sessionManager.getAuthoritativeProfile()?.userId ?? null;
      if (!evt.authenticated || liveUserId !== expectedUserId) {
        activeSelectTokenRef.current = null;
        const currentUpload = activeUploadRef.current;
        activeUploadRef.current = null;
        currentUpload?.controller.abort();
        clearSelectedReport();
        appointmentRef.current = null;
        loadSeqRef.current += 1;
        scopeRef.current = {
          userId: liveUserId,
          appointmentId,
        };
        orderIdempotencyKeyRef.current = null;
        failIdempotencyKeyRef.current = null;
        processedPaymentKeysRef.current.clear();
        if (isMountedRef.current) {
          paymentPhaseRef.current = "idle";
          setAppointment(null);
          setPayments(null);
          setPaymentPhase("idle");
          setPaymentNotice(null);
          setIsSelectingReport(false);
          setIsUploadingReport(false);
          setReportUploadStage("idle");
          setUploadProgress(0);
          setError(null);
          setStatusMessage(null);
          setActionBusy(false);
        }
      }
    });
    return unsub;
  }, [appointmentId, clearSelectedReport, profile?.userId, sessionManager]);

  const loadAllDetails = useCallback(
    async (options?: { preserveError?: boolean }) => {
      if (!appointmentId || !profile || profile.role === "ADMIN") return;
      const expectedUserId = profile.userId;
      const expectedAppointmentId = appointmentId;
      const seq = ++loadSeqRef.current;

      const canCommit = () =>
        loadSeqRef.current === seq &&
        isActiveCallerScope(expectedUserId, expectedAppointmentId);

      setLoading(true);
      if (!options?.preserveError) {
        setError(null);
      }

      try {
        const cachedAppt = await repos.appointments.getAppointmentById(
          expectedAppointmentId
        );
        if (!canCommit()) return;
        if (cachedAppt) {
          setAppointment((prev) =>
            prev &&
            prev.appointmentId === cachedAppt.appointmentId &&
            prev.paymentStatus === "PAID" &&
            cachedAppt.paymentStatus !== "PAID"
              ? prev
              : cachedAppt
          );
        }

        if (syncState.isOnline) {
          const liveAppt = await portalApi.getAppointmentById(
            expectedAppointmentId
          );
          if (!canCommit()) return;
          await repos.appointments.upsertAppointments([liveAppt]);
          if (!canCommit()) return;
          const updatedCached = await repos.appointments.getAppointmentById(
            expectedAppointmentId
          );
          if (!canCommit()) return;
          setAppointment(
            updatedCached ?? {
              ...liveAppt,
              syncStatus: "synced",
              cachedAt: new Date().toISOString(),
            }
          );

          const [repRes, rxRes] = await Promise.all([
            portalApi.listAppointmentReports(expectedAppointmentId, {
              limit: 20,
            }),
            portalApi.listAppointmentPrescriptions(expectedAppointmentId, {
              limit: 20,
            }),
          ]);
          if (!canCommit()) return;
          setReports(repRes.items);
          setPrescriptions(rxRes.items);
          if (rxRes.items.length > 0) {
            await repos.prescriptions.upsertPrescriptions(rxRes.items);
            if (!canCommit()) return;
          }

          if (isPatient || isDoctor) {
            const payRes = await portalApi.listAppointmentPayments(
              expectedAppointmentId,
              { limit: 20 }
            );
            if (!canCommit()) return;
            setPayments(payRes);

            if (paymentPhaseRef.current === "pending_reconcile") {
              if (
                liveAppt.paymentStatus === "PAID" ||
                payRes.order?.orderStatus === "PAID"
              ) {
                updatePaymentPhase("verified");
                setPaymentNotice("Payment verified and confirmed by backend.");
                orderIdempotencyKeyRef.current = null;
                failIdempotencyKeyRef.current = null;
                if (!options?.preserveError) {
                  setError(null);
                }
              } else if (
                liveAppt.paymentStatus === "FAILED" ||
                payRes.order?.appointmentPaymentStatus === "FAILED"
              ) {
                updatePaymentPhase("failed");
                setPaymentNotice(
                  "Backend confirmed payment attempt failed. You may retry payment."
                );
              }
            }
          }
        } else {
          const cachedRx =
            await repos.prescriptions.listPrescriptionsForAppointment(
              expectedAppointmentId
            );
          if (!canCommit()) return;
          setPrescriptions(cachedRx);
        }
      } catch (err) {
        try {
          const cachedRx =
            await repos.prescriptions.listPrescriptionsForAppointment(
              expectedAppointmentId
            );
          if (canCommit()) {
            setPrescriptions(cachedRx);
          }
        } catch {
          // Ignore fallback errors
        }
        if (canCommit()) {
          setError(
            err instanceof Error
              ? err.message
              : "Failed loading appointment details."
          );
        }
      } finally {
        if (isMountedRef.current && loadSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [
      appointmentId,
      isActiveCallerScope,
      isDoctor,
      isPatient,
      portalApi,
      profile,
      repos.appointments,
      repos.prescriptions,
      syncState.isOnline,
      updatePaymentPhase,
    ]
  );

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) {
        void loadAllDetails();
      }
    });
    return () => {
      active = false;
    };
  }, [eventRevision, loadAllDetails]);

  const handleTransitionStatus = async (
    nextStatus: "CONFIRMED" | "REJECTED" | "CANCELLED" | "COMPLETED"
  ) => {
    setError(null);
    setStatusMessage(null);
    setActionBusy(true);
    try {
      requireOnlineConnectivity(syncState.isOnline, "Appointment status change");
      const updated = await portalApi.transitionAppointmentStatus(
        appointmentId,
        {
          status: nextStatus,
          ...(nextStatus === "REJECTED" && rejectReason.trim()
            ? { reason: rejectReason.trim() }
            : {}),
        }
      );
      await repos.appointments.upsertAppointments([updated]);
      setStatusMessage(`Appointment marked ${updated.status}.`);
      await loadAllDetails();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed updating appointment."
      );
    } finally {
      setActionBusy(false);
    }
  };

  const assertActiveReportSession = (userId: string, expectedAppointmentId: string) => {
    const live = sessionManager.getAuthoritativeProfile();
    const liveAppt = appointmentRef.current;
    if (
      !isMountedRef.current ||
      scopeRef.current.userId !== userId ||
      scopeRef.current.appointmentId !== expectedAppointmentId ||
      !sessionManager.hasTokens() ||
      sessionManager.isWipePending() ||
      !live ||
      live.userId !== userId ||
      live.role !== "PATIENT" ||
      !liveAppt ||
      liveAppt.appointmentId !== expectedAppointmentId ||
      liveAppt.patientId !== userId
    ) {
      throw new ReportSessionAbortedError();
    }
  };

  const handleSelectReport = async () => {
    if (
      activeSelectTokenRef.current ||
      activeUploadRef.current ||
      selectedReportRef.current ||
      !profile ||
      !isPatient ||
      !appointmentRef.current
    ) {
      return;
    }
    const selectToken = Symbol("select-report");
    activeSelectTokenRef.current = selectToken;
    setIsSelectingReport(true);
    const userId = profile.userId;
    const expectedAppointmentId = appointmentId;
    const isOwnedSelection = () => {
      if (activeSelectTokenRef.current !== selectToken) return false;
      try {
        assertActiveReportSession(userId, expectedAppointmentId);
        return true;
      } catch {
        return false;
      }
    };
    let pickedFile: SelectedUploadFile | null = null;
    try {
      requireOnlineConnectivity(syncState.isOnline, "Medical report upload");
      if (!isOwnedSelection()) throw new ReportSessionAbortedError();
      clearSelectedReport();
      if (pickFileOverride) pickedFile = await pickFileOverride();
      else if (Platform.OS === "web" && typeof document !== "undefined") {
        pickedFile = await new Promise<SelectedUploadFile | null>((resolve) => {
          const input = document.createElement("input");
          input.type = "file";
          input.accept = ".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png";
          let settled = false;
          const finish = (val: SelectedUploadFile | null) => {
            if (settled) return;
            settled = true;
            resolve(val);
          };
          input.onchange = () => {
            const chosen = input.files?.[0];
            finish(chosen ? { fileName: chosen.name, contentType: chosen.type, sizeBytes: chosen.size, body: chosen } : null);
          };
          input.addEventListener("cancel", () => finish(null), { once: true });
          input.click();
        });
      } else pickedFile = await pickReportDocument();
      if (!isOwnedSelection()) {
        if (pickedFile) await cleanupFileOnce(pickedFile);
        throw new ReportSessionAbortedError();
      }
      if (!pickedFile) return;
      try {
        const validated = await validateSelectedReport(pickedFile);
        if (!isOwnedSelection()) {
          await cleanupFileOnce(pickedFile);
          throw new ReportSessionAbortedError();
        }
        selectedReportRef.current = validated;
        setSelectedReport(validated);
        setUploadProgress(0);
        setReportUploadStage("idle");
        setError(null);
      } catch (validationError) {
        await cleanupFileOnce(pickedFile);
        throw validationError;
      }
    } catch (err) {
      if (pickedFile && selectedReportRef.current !== pickedFile) {
        await cleanupFileOnce(pickedFile);
      }
      if (
        !(err instanceof ReportSessionAbortedError) &&
        isOwnedSelection() &&
        canMutateScopeUi(userId, expectedAppointmentId)
      ) {
        setError(err instanceof Error ? err.message : "Could not select report file.");
      }
    } finally {
      if (activeSelectTokenRef.current === selectToken) {
        activeSelectTokenRef.current = null;
        if (canMutateScopeUi(userId, expectedAppointmentId)) {
          setIsSelectingReport(false);
        }
      }
    }
  };

  const handleCancelReportSelection = () => {
    activeSelectTokenRef.current = null;
    const currentUpload = activeUploadRef.current;
    activeUploadRef.current = null;
    currentUpload?.controller.abort();
    const currentFile = selectedReportRef.current;
    selectedReportRef.current = null;
    pendingConfirmReportIdRef.current = null;
    setSelectedReport(null);
    setUploadProgress(0);
    setIsSelectingReport(false);
    setIsUploadingReport(false);
    setReportUploadStage("idle");
    setError(null);
    if (currentFile) {
      void cleanupFileOnce(currentFile);
    }
  };

  const handleUploadReport = async () => {
    if (
      activeUploadRef.current ||
      activeSelectTokenRef.current ||
      !selectedReportRef.current ||
      !profile ||
      !appointmentRef.current
    ) {
      return;
    }
    const startingFile = selectedReportRef.current;
    const userId = profile.userId;
    const expectedAppointmentId = appointmentId;
    const controller = new AbortController();
    const attempt: ActiveUploadAttempt = {
      token: Symbol("upload-report"),
      controller,
      userId,
      appointmentId: expectedAppointmentId,
      file: startingFile,
    };
    activeUploadRef.current = attempt;
    setError(null);
    setStatusMessage(null);
    setIsUploadingReport(true);
    setReportUploadStage(
      pendingConfirmReportIdRef.current && selectedReportRef.current === startingFile
        ? "confirming"
        : "uploading"
    );
    try {
      requireOnlineConnectivity(syncState.isOnline, "Medical report upload");
      if (!isOwnedUploadAttempt(attempt)) throw new ReportSessionAbortedError();
      const confirmed = await uploadReportOnline({
        portalApi,
        appointmentId: expectedAppointmentId,
        file: {
          ...startingFile,
          cleanup: () => cleanupFileOnce(startingFile),
        },
        isOnline: syncState.isOnline,
        signal: controller.signal,
        assertActiveSession: () => {
          if (!isOwnedUploadAttempt(attempt)) throw new ReportSessionAbortedError();
        },
        pendingConfirmReportId: pendingConfirmReportIdRef.current,
        onPendingConfirmReportId: (reportId) => {
          if (!isOwnedUploadAttempt(attempt)) return;
          pendingConfirmReportIdRef.current = reportId;
          setReportUploadStage("confirming");
        },
        onProgress: (progress) => {
          if (isOwnedUploadAttempt(attempt)) setUploadProgress(progress);
        },
      });
      if (!isOwnedUploadAttempt(attempt)) return;
      await clearOwnedSelectedReport(startingFile, {
        userId,
        appointmentId: expectedAppointmentId,
      });
      if (!isOwnedUploadAttempt(attempt)) return;
      if (activeUploadRef.current === attempt) {
        activeUploadRef.current = null;
      }
      setIsUploadingReport(false);
      setReportUploadStage("idle");
      setUploadProgress(0);
      setStatusMessage(`Uploaded and verified report: ${confirmed.report.fileName}`);
      await loadAllDetails();
    } catch (err) {
      const pendingConfirmation =
        pendingConfirmReportIdRef.current !== null &&
        selectedReportRef.current === startingFile;
      const isAborted =
        attempt.controller.signal.aborted ||
        err instanceof ReportSessionAbortedError ||
        !isOwnedUploadAttempt(attempt);

      if (isAborted) {
        await clearOwnedSelectedReport(startingFile, {
          userId,
          appointmentId: expectedAppointmentId,
        });
        if (
          activeUploadRef.current === attempt &&
          canMutateScopeUi(userId, expectedAppointmentId)
        ) {
          setIsUploadingReport(false);
          setReportUploadStage("idle");
          setUploadProgress(0);
        }
        return;
      }

      if (pendingConfirmation) {
        await cleanupFileOnce(startingFile);
        if (
          !isOwnedUploadAttempt(attempt) ||
          selectedReportRef.current !== startingFile
        ) {
          return;
        }
        const metadataOnly: SelectedUploadFile = {
          fileName: startingFile.fileName,
          contentType: startingFile.contentType,
          sizeBytes: startingFile.sizeBytes,
        };
        selectedReportRef.current = metadataOnly;
        setSelectedReport(metadataOnly);
        setReportUploadStage("confirming");
      } else {
        const isRecoverable =
          !(err instanceof ApiClientError) ||
          err.isNetworkError ||
          err.isTimeout ||
          err.status >= 500 ||
          err.status === 429;
        if (isRecoverable && selectedReportRef.current === startingFile) {
          if (!isOwnedUploadAttempt(attempt)) return;
          setReportUploadStage("retry_upload");
          setUploadProgress(0);
        } else {
          await clearOwnedSelectedReport(startingFile, {
            userId,
            appointmentId: expectedAppointmentId,
          });
          if (!isOwnedUploadAttempt(attempt)) return;
          setReportUploadStage("idle");
          setUploadProgress(0);
        }
      }
      if (isOwnedUploadAttempt(attempt)) {
        setError(
          err instanceof Error
            ? err.message
            : "Report upload failed. Select the file again to retry."
        );
      }
    } finally {
      if (activeUploadRef.current === attempt) {
        activeUploadRef.current = null;
        if (canMutateScopeUi(userId, expectedAppointmentId)) {
          setIsUploadingReport(false);
        }
      }
    }
  };

  const handleDownloadReport = async (reportId: string) => {
    if (!profile || (!isPatient && !isDoctor) || !appointment || appointment.appointmentId !== appointmentId) return;
    const expectedUserId = profile.userId;
    const expectedAppointmentId = appointmentId;
    if (isPatient && appointment.patientId !== expectedUserId) return;
    if (isDoctor && (!profile.doctorId || appointment.doctorId !== profile.doctorId)) return;
    const expectedRole = profile.role;
    const assertDownloadSession = () => {
      const live = sessionManager.getAuthoritativeProfile();
      if (!isMountedRef.current || !live || live.userId !== expectedUserId || live.role !== expectedRole || live.role === "ADMIN" || scopeRef.current.userId !== expectedUserId || scopeRef.current.appointmentId !== expectedAppointmentId) throw new ReportSessionAbortedError();
    };
    setError(null);
    setActionBusy(true);
    try {
      await openAuthorizedReportDownloadOnline({
        portalApi,
        appointmentId: expectedAppointmentId,
        reportId,
        isOnline: syncState.isOnline,
        openUrlImpl: openUrlOverride,
        assertActiveSession: assertDownloadSession,
      });
    } catch (err) {
      if (!(err instanceof ReportSessionAbortedError) && isActiveCallerScope(expectedUserId, expectedAppointmentId)) {
        setError(err instanceof Error ? err.message : "Report download failed.");
      }
    } finally {
      if (isActiveCallerScope(expectedUserId, expectedAppointmentId)) {
        setActionBusy(false);
      }
    }
  };

  const handleSavePrescription = async (existingRx?: PrescriptionView) => {
    setError(null);
    setStatusMessage(null);
    setActionBusy(true);
    try {
      requireOnlineConnectivity(syncState.isOnline, "Prescription submission");
      const medicines = [
        {
          name: medName.trim(),
          dosage: medDosage.trim(),
          frequency: medFrequency.trim(),
          duration: medDuration.trim(),
        },
      ];
      if (!medicines[0].name || !medicines[0].dosage) {
        throw new Error("Medicine name and dosage are required.");
      }

      if (existingRx) {
        if (amendmentReason.trim().length < 3) {
          throw new Error(
            "Amendment reason (at least 3 characters) is required."
          );
        }
        const saved = await portalApi.amendPrescription(
          appointmentId,
          existingRx.prescriptionId,
          {
            expectedVersion: existingRx.currentVersion,
            amendmentReason: amendmentReason.trim(),
            medicines,
            ...(diagnosisSummary.trim()
              ? { diagnosisSummary: diagnosisSummary.trim() }
              : {}),
            ...(clinicalNotes.trim()
              ? { clinicalNotes: clinicalNotes.trim() }
              : {}),
          },
          generateIdempotencyKey("mob-rx-amend")
        );
        const amendedRx = saved.prescription;
        await repos.prescriptions.upsertPrescriptions([amendedRx]);
        setPrescriptions((prev) =>
          prev.map((rx) =>
            rx.prescriptionId === amendedRx.prescriptionId ? amendedRx : rx
          )
        );
        setStatusMessage(
          `Prescription amended cleanly (v${amendedRx.currentVersion}).`
        );
      } else {
        const saved = await portalApi.createPrescription(
          appointmentId,
          {
            medicines,
            ...(diagnosisSummary.trim()
              ? { diagnosisSummary: diagnosisSummary.trim() }
              : {}),
            ...(clinicalNotes.trim()
              ? { clinicalNotes: clinicalNotes.trim() }
              : {}),
          },
          generateIdempotencyKey("mob-rx-create")
        );
        const createdRx = saved.prescription;
        await repos.prescriptions.upsertPrescriptions([createdRx]);
        setPrescriptions((prev) => [createdRx, ...prev]);
        setStatusMessage(
          `Prescription issued cleanly (v${createdRx.currentVersion}).`
        );
      }
      await loadAllDetails();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed saving prescription."
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleReconcilePaymentStatus = useCallback(async () => {
    if (
      !profile ||
      profile.role === "ADMIN" ||
      paymentLockRef.current ||
      reconcileLockRef.current
    ) {
      return;
    }
    const expectedUserId = profile.userId;
    const expectedAppointmentId = appointmentId;
    reconcileLockRef.current = true;
    setError(null);
    setActionBusy(true);
    try {
      requireOnlineConnectivity(syncState.isOnline, "Payment reconciliation");
      await loadAllDetails();
    } catch (err) {
      if (isActiveCallerScope(expectedUserId, expectedAppointmentId)) {
        setError(
          err instanceof Error
            ? err.message
            : "Failed reconciling payment status."
        );
      }
    } finally {
      reconcileLockRef.current = false;
      if (isActiveCallerScope(expectedUserId, expectedAppointmentId)) {
        setActionBusy(false);
      }
    }
  }, [
    appointmentId,
    isActiveCallerScope,
    loadAllDetails,
    profile,
    syncState.isOnline,
  ]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextState) => {
      if (
        nextState === "active" &&
        !checkoutOpenRef.current &&
        paymentPhase === "pending_reconcile" &&
        syncState.isOnline
      ) {
        void handleReconcilePaymentStatus();
      }
    });
    return () => {
      sub?.remove?.();
    };
  }, [handleReconcilePaymentStatus, paymentPhase, syncState.isOnline]);

  // Automatically reconcile pending verification once network connectivity restores
  useEffect(() => {
    const wasOnline = prevIsOnlineRef.current;
    prevIsOnlineRef.current = syncState.isOnline;
    if (
      wasOnline === false &&
      syncState.isOnline &&
      !checkoutOpenRef.current &&
      paymentPhase === "pending_reconcile"
    ) {
      void handleReconcilePaymentStatus();
    }
  }, [handleReconcilePaymentStatus, paymentPhase, syncState.isOnline]);

  const handlePayNow = async () => {
    if (
      paymentLockRef.current ||
      reconcileLockRef.current ||
      !appointment ||
      !profile
    ) {
      return;
    }
    paymentLockRef.current = true;
    checkoutOpenRef.current = false;
    setError(null);
    setStatusMessage(null);
    setPaymentNotice(null);
    setActionBusy(true);
    updatePaymentPhase("creating_order");

    const startingUserId = profile.userId;
    const startingAppointmentId = appointmentId;
    const isSameCaller = () =>
      isActiveCallerScope(startingUserId, startingAppointmentId);

    const assertActiveSession = () => {
      const liveProfile = sessionManager.getAuthoritativeProfile();
      if (
        !isMountedRef.current ||
        scopeRef.current.userId !== startingUserId ||
        scopeRef.current.appointmentId !== startingAppointmentId ||
        !sessionManager.hasTokens() ||
        sessionManager.isWipePending() ||
        !liveProfile ||
        liveProfile.userId !== startingUserId ||
        liveProfile.role !== "PATIENT"
      ) {
        throw new PaymentSessionAbortedError();
      }
    };

    if (!orderIdempotencyKeyRef.current) {
      orderIdempotencyKeyRef.current = generateIdempotencyKey("mob-pay");
    }
    if (!failIdempotencyKeyRef.current) {
      failIdempotencyKeyRef.current = generateIdempotencyKey("mob-pay-fail");
    }

    try {
      const result = await executeNativeRazorpayCheckoutFlow({
        portalApi,
        appointmentId: startingAppointmentId,
        isOnline: syncState.isOnline,
        assertActiveSession,
        checkoutMeta: {
          doctorName: appointment.doctorName,
          specialty: appointment.specialty,
          patientName: profile.name,
          patientEmail: profile.email,
        },
        createOrderIdempotencyKey: orderIdempotencyKeyRef.current,
        failIdempotencyKey: failIdempotencyKeyRef.current,
        openNativeCheckout: async (options) => {
          if (isSameCaller()) {
            updatePaymentPhase("checkout_open");
          }
          checkoutOpenRef.current = true;
          try {
            const runner =
              openNativeCheckoutOverride ?? defaultNativeRazorpayCheckoutRunner;
            return await runner(options);
          } finally {
            checkoutOpenRef.current = false;
            if (isSameCaller()) {
              updatePaymentPhase("verifying");
            }
          }
        },
        processedPaymentKeys: processedPaymentKeysRef.current,
      });

      if (!isSameCaller()) {
        return;
      }

      if (result.outcome === "verified") {
        orderIdempotencyKeyRef.current = null;
        failIdempotencyKeyRef.current = null;
        updatePaymentPhase("verified");
        setPaymentNotice("Payment verified and confirmed by backend.");
        setStatusMessage("Consultation fee payment verified cleanly.");
      } else if (result.outcome === "verification_pending") {
        updatePaymentPhase("pending_reconcile");
        setPaymentNotice(result.message);
        if (result.errorMessage) {
          setError(result.errorMessage);
        }
      } else if (result.outcome === "duplicate_ignored") {
        updatePaymentPhase("pending_reconcile");
        setPaymentNotice(result.message);
      } else if (result.outcome === "cancelled") {
        orderIdempotencyKeyRef.current = null;
        updatePaymentPhase("cancelled");
        setPaymentNotice(result.message);
      } else {
        orderIdempotencyKeyRef.current = null;
        failIdempotencyKeyRef.current = null;
        updatePaymentPhase("failed");
        setError(result.message);
      }

      await loadAllDetails({
        preserveError:
          result.outcome === "failed" ||
          Boolean(
            result.outcome === "verification_pending" && result.errorMessage
          ),
      });
    } catch (err) {
      if (err instanceof PaymentSessionAbortedError || !isSameCaller()) {
        return;
      }

      if (
        err instanceof ApiClientError &&
        (err.isNetworkError || err.isTimeout)
      ) {
        updatePaymentPhase(
          paymentPhaseRef.current === "pending_reconcile"
            ? "pending_reconcile"
            : "idle"
        );
        setError(err.message);
        return;
      }

      orderIdempotencyKeyRef.current = null;
      failIdempotencyKeyRef.current = null;
      if (err instanceof ApiClientError && err.status === 401) {
        updatePaymentPhase("idle");
      } else {
        updatePaymentPhase("failed");
      }
      setError(
        err instanceof Error ? err.message : "Unable to complete payment flow."
      );
    } finally {
      checkoutOpenRef.current = false;
      paymentLockRef.current = false;
      if (isSameCaller()) {
        setActionBusy(false);
      }
    }
  };

  if (!profile || profile.role === "ADMIN") {
    return null;
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <ConnectivityBanner
          isOnline={syncState.isOnline}
          isSyncing={syncState.isSyncing}
          pendingCount={syncState.pendingCount}
          failedCount={syncState.failedCount}
          authPaused={syncState.authPaused}
          onSyncPress={() => void triggerManualSync()}
        />

        {error ? (
          <ErrorBanner message={error} onRetry={() => void loadAllDetails()} />
        ) : null}

        {statusMessage ? (
          <SectionCard style={styles.okBox}>
            <Text style={styles.okText}>{statusMessage}</Text>
          </SectionCard>
        ) : null}

        {loading && !appointment ? (
          <ActivityIndicator size="large" color="#0F4C81" />
        ) : appointment ? (
          <>
            <SectionCard>
              <View style={styles.rowBetween}>
                <Text style={styles.title}>
                  {isDoctor
                    ? appointment.patientName
                    : `${appointment.doctorName} (${appointment.specialty})`}
                </Text>
                <StatusPill
                  label={appointment.status}
                  tone={
                    appointment.status === "CONFIRMED" ||
                    appointment.status === "COMPLETED"
                      ? "success"
                      : "warning"
                  }
                />
              </View>
              <Text style={styles.meta}>
                {appointment.date} • {appointment.startTime} -{" "}
                {appointment.endTime}
              </Text>
              <Text style={styles.meta}>
                Payment Status: {appointment.paymentStatus}
              </Text>
              {appointment.reason ? (
                <Text style={styles.body}>Reason: {appointment.reason}</Text>
              ) : null}

              {isDoctor && appointment.status === "PENDING" ? (
                <View style={styles.actionsBlock}>
                  <LabeledInput
                    label="Rejection Reason (optional)"
                    value={rejectReason}
                    onChangeText={setRejectReason}
                    placeholder="Reason if declining..."
                  />
                  <PrimaryButton
                    title="Confirm Appointment"
                    onPress={() => void handleTransitionStatus("CONFIRMED")}
                    loading={actionBusy}
                    disabled={!syncState.isOnline || actionBusy}
                    testID="doctor-confirm-button"
                  />
                  <PrimaryButton
                    title="Reject Appointment"
                    onPress={() => void handleTransitionStatus("REJECTED")}
                    loading={actionBusy}
                    disabled={!syncState.isOnline || actionBusy}
                    variant="danger"
                    testID="doctor-reject-button"
                  />
                </View>
              ) : null}

              {isDoctor && appointment.status === "CONFIRMED" ? (
                <PrimaryButton
                  title="Mark Completed"
                  onPress={() => void handleTransitionStatus("COMPLETED")}
                  loading={actionBusy}
                  disabled={!syncState.isOnline || actionBusy}
                  testID="doctor-complete-button"
                />
              ) : null}

              {isPatient &&
              (appointment.status === "PENDING" ||
                appointment.status === "CONFIRMED") ? (
                <PrimaryButton
                  title="Cancel Appointment"
                  onPress={() => void handleTransitionStatus("CANCELLED")}
                  loading={actionBusy}
                  disabled={!syncState.isOnline || actionBusy}
                  variant="danger"
                  testID="patient-cancel-button"
                />
              ) : null}
            </SectionCard>

            {/* Medical Reports (Online-Only) */}
            <SectionCard>
              <View style={styles.rowBetween}>
                <Text style={styles.sectionTitle}>Medical Reports</Text>
                <StatusPill label="Online-Only" tone="info" />
              </View>
              {isPatient ? (
                selectedReport ? (
                  <View style={styles.subCard} testID="selected-report-preview">
                    <Text accessibilityRole="header" style={styles.subTitle}>Selected report</Text>
                    <Text accessibilityRole="text" style={styles.meta}>{selectedReport.fileName}</Text>
                    <Text style={styles.meta}>
                      {formatFileSizeLabel(selectedReport.sizeBytes)} • {selectedReport.contentType}
                    </Text>
                    {isUploadingReport ? (
                      <View
                        accessibilityRole="progressbar"
                        accessibilityLabel={
                          reportUploadStage === "confirming"
                            ? "Confirming report upload"
                            : `Uploading report ${uploadProgress}%`
                        }
                        accessibilityValue={{ min: 0, max: 100, now: uploadProgress }}
                      >
                        <Text accessibilityLiveRegion="polite" style={styles.meta}>
                          {reportUploadStage === "confirming"
                            ? "Confirming report with server..."
                            : `Uploading report: ${uploadProgress}%`}
                        </Text>
                      </View>
                    ) : null}
                    <PrimaryButton
                      title={
                        reportUploadStage === "confirming"
                          ? "Retry Confirmation"
                          : reportUploadStage === "retry_upload"
                            ? "Retry Upload"
                            : "Upload Report"
                      }
                      onPress={() => void handleUploadReport()}
                      disabled={!syncState.isOnline || isUploadingReport || isSelectingReport}
                      loading={isUploadingReport}
                      variant="secondary"
                      testID="upload-report-button"
                    />
                    {!isUploadingReport ? (
                      <PrimaryButton
                        title="Cancel Selection"
                        onPress={handleCancelReportSelection}
                        disabled={isSelectingReport}
                        variant="danger"
                        testID="cancel-report-selection-button"
                      />
                    ) : null}
                    {isUploadingReport ? (
                      <PrimaryButton
                        title="Cancel Upload"
                        onPress={handleCancelReportSelection}
                        variant="danger"
                        testID="cancel-report-upload-button"
                      />
                    ) : null}
                  </View>
                ) : (
                  <PrimaryButton
                    title="Select Report (PDF/JPG/PNG, max 5MB)"
                    onPress={() => void handleSelectReport()}
                    disabled={!syncState.isOnline || isUploadingReport || isSelectingReport}
                    loading={isSelectingReport}
                    variant="secondary"
                    testID="select-report-button"
                  />
                )
              ) : null}

              {reports.length === 0 ? (
                <Text style={styles.meta}>
                  {syncState.isOnline
                    ? "No uploaded reports for this appointment."
                    : "Connect to internet to view or transfer medical reports."}
                </Text>
              ) : (
                reports.map((rep) => (
                  <View key={rep.reportId} style={styles.subCard}>
                    <Text style={styles.subTitle}>{rep.fileName}</Text>
                    <Text style={styles.meta}>
                      {rep.contentType} • {rep.status}
                    </Text>
                    {rep.status === "CONFIRMED" ? (
                      <PrimaryButton
                        title="Open Authorized Report"
                        onPress={() => void handleDownloadReport(rep.reportId)}
                        disabled={!syncState.isOnline || actionBusy}
                        variant="secondary"
                        testID={`download-report-${rep.reportId}`}
                      />
                    ) : null}
                  </View>
                ))
              )}
            </SectionCard>

            {/* Prescriptions */}
            <SectionCard>
              <Text style={styles.sectionTitle}>Prescriptions</Text>
              {prescriptions.length === 0 ? (
                <Text style={styles.meta}>No prescriptions issued yet.</Text>
              ) : (
                prescriptions.map((rx) => (
                  <View key={rx.prescriptionId} style={styles.subCard}>
                    <View style={styles.rowBetween}>
                      <Text style={styles.subTitle}>
                        Prescription v{rx.currentVersion}
                      </Text>
                      <StatusPill label={rx.status} tone="success" />
                    </View>
                    {rx.diagnosisSummary ? (
                      <Text style={styles.meta}>
                        Diagnosis: {rx.diagnosisSummary}
                      </Text>
                    ) : null}
                    {rx.medicines.map((m, idx) => (
                      <Text key={`${rx.prescriptionId}-${idx}`} style={styles.body}>
                        • {m.name} ({m.dosage}, {m.frequency}, {m.duration})
                      </Text>
                    ))}
                    {isDoctor &&
                    (appointment.status === "CONFIRMED" ||
                      appointment.status === "COMPLETED") ? (
                      <PrimaryButton
                        title={`Amend Prescription (v${rx.currentVersion} -> v${rx.currentVersion + 1})`}
                        onPress={() => void handleSavePrescription(rx)}
                        disabled={!syncState.isOnline || actionBusy}
                        variant="secondary"
                        testID="amend-prescription-button"
                      />
                    ) : null}
                  </View>
                ))
              )}

              {isDoctor &&
              (appointment.status === "CONFIRMED" ||
                appointment.status === "COMPLETED") ? (
                <View style={styles.actionsBlock}>
                  <Text style={styles.subTitle}>
                    {prescriptions.length > 0
                      ? "Prescription Amendment Inputs"
                      : "Issue New Prescription"}
                  </Text>
                  <LabeledInput
                    label="Medicine Name"
                    value={medName}
                    onChangeText={setMedName}
                    placeholder="Paracetamol"
                    testID="rx-med-name-input"
                  />
                  <LabeledInput
                    label="Dosage"
                    value={medDosage}
                    onChangeText={setMedDosage}
                    placeholder="500mg"
                    testID="rx-med-dosage-input"
                  />
                  <LabeledInput
                    label="Frequency"
                    value={medFrequency}
                    onChangeText={setMedFrequency}
                    placeholder="Twice daily"
                    testID="rx-med-frequency-input"
                  />
                  <LabeledInput
                    label="Duration"
                    value={medDuration}
                    onChangeText={setMedDuration}
                    placeholder="5 days"
                    testID="rx-med-duration-input"
                  />
                  <LabeledInput
                    label="Diagnosis Summary (optional)"
                    value={diagnosisSummary}
                    onChangeText={setDiagnosisSummary}
                    placeholder="Viral fever"
                  />
                  <LabeledInput
                    label="Clinical Notes (optional)"
                    value={clinicalNotes}
                    onChangeText={setClinicalNotes}
                    placeholder="Hydration and rest"
                  />
                  {prescriptions.length > 0 ? (
                    <LabeledInput
                      label="Amendment Reason"
                      value={amendmentReason}
                      onChangeText={setAmendmentReason}
                      placeholder="Updated dosage after report review"
                      testID="rx-amend-reason-input"
                    />
                  ) : (
                    <PrimaryButton
                      title="Issue Prescription"
                      onPress={() => void handleSavePrescription()}
                      loading={actionBusy}
                      disabled={!syncState.isOnline || actionBusy}
                      testID="create-prescription-button"
                    />
                  )}
                </View>
              ) : null}
            </SectionCard>

            {/* Payments (Patient Online-Only Razorpay Native Checkout) */}
            {isPatient ? (
              <SectionCard>
                <View style={styles.rowBetween}>
                  <Text style={styles.sectionTitle}>
                    Payments (Razorpay Test Mode)
                  </Text>
                  <StatusPill
                    label={
                      appointment.paymentStatus === "PAID"
                        ? "PAID"
                        : "Online-Only"
                    }
                    tone={
                      appointment.paymentStatus === "PAID" ? "success" : "info"
                    }
                  />
                </View>

                {paymentNotice ? (
                  <View style={styles.subCard} testID="payment-status-notice">
                    <Text style={styles.meta}>{paymentNotice}</Text>
                  </View>
                ) : null}

                {appointment.paymentStatus !== "PAID" &&
                (appointment.status === "PENDING" ||
                  appointment.status === "CONFIRMED") ? (
                  <PrimaryButton
                    title={
                      paymentPhase === "creating_order"
                        ? "Creating Order..."
                        : paymentPhase === "checkout_open"
                          ? "Checkout Open..."
                          : paymentPhase === "verifying"
                            ? "Verifying Payment..."
                            : appointment.paymentStatus === "FAILED" ||
                                paymentPhase === "cancelled" ||
                                paymentPhase === "failed"
                              ? "Retry Pay Now"
                              : "Pay Now"
                    }
                    onPress={() => void handlePayNow()}
                    loading={actionBusy}
                    disabled={!syncState.isOnline || actionBusy}
                    testID="create-payment-order-button"
                  />
                ) : null}

                {paymentPhase === "pending_reconcile" &&
                appointment.paymentStatus !== "PAID" ? (
                  <PrimaryButton
                    title="Reconcile Payment Status"
                    onPress={() => void handleReconcilePaymentStatus()}
                    loading={actionBusy}
                    disabled={!syncState.isOnline || actionBusy}
                    variant="secondary"
                    testID="reconcile-payment-button"
                  />
                ) : null}

                {payments?.order ? (
                  <Text style={styles.meta}>
                    Order {payments.order.razorpayOrderId ?? payments.order.receipt}:{" "}
                    {payments.order.orderStatus} (INR{" "}
                    {payments.order.amountPaise / 100})
                  </Text>
                ) : null}

                {payments?.attempts.map((att) => (
                  <Text key={att.attemptId} style={styles.meta}>
                    Attempt {att.razorpayOrderId}: {att.status} (INR{" "}
                    {att.amountPaise / 100})
                  </Text>
                ))}

                {payments?.refunds.map((ref) => (
                  <Text key={ref.refundId} style={styles.meta}>
                    Refund {ref.refundId}: {ref.status} (INR{" "}
                    {ref.amountPaise / 100})
                  </Text>
                ))}
              </SectionCard>
            ) : null}
          </>
        ) : (
          <ErrorBanner message="Appointment not found." />
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: "#F8FAFC",
  },
  scrollContent: {
    padding: 16,
    gap: 12,
  },
  rowBetween: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  title: {
    fontSize: 18,
    fontWeight: "800",
    color: "#0F172A",
    flex: 1,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: "#0F172A",
  },
  subCard: {
    padding: 10,
    borderRadius: 8,
    backgroundColor: "#F1F5F9",
    gap: 6,
  },
  subTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: "#0F172A",
  },
  meta: {
    fontSize: 13,
    color: "#475569",
  },
  body: {
    fontSize: 14,
    color: "#1E293B",
  },
  actionsBlock: {
    marginTop: 8,
    gap: 8,
  },
  okBox: {
    backgroundColor: "#DCFCE7",
    borderColor: "#86EFAC",
  },
  okText: {
    color: "#166534",
    fontSize: 14,
    fontWeight: "600",
  },
});
