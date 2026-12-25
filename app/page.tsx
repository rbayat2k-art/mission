"use client";

import { FormEvent, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import {
  claimQuarantinedItem,
  flushOutbox,
  getOutboxCount,
  getOutboxState,
  outboxOperationLabel,
  rebaseQueuedTaskResult,
  removeQuarantinedItem,
  removeQueuedItem,
  sendFileOrQueue,
  sendJsonOrQueue,
  type OutboxConflict,
  type OutboxQuarantine,
} from "../lib/offline-client";
import { ACTIONABLE_EXECUTION_RANK_STATUSES, executionRankSortValue } from "../lib/mission-execution-rank";
import OperationsMap, { type MapGpsGap, type MapRouteSegment, type MapRouteStop, type MapTracePoint } from "./components/OperationsMap";
import AccountSettings from "./components/AccountSettings";
import NotificationCenter from "./components/NotificationCenter";
import NotificationSettings from "./components/NotificationSettings";
import AppVersionGuard from "./components/AppVersionGuard";
import PushNotificationBootstrap from "./components/PushNotificationBootstrap";
import { EmployeeFollowUpPanel, FollowUpActionCenter } from "./components/FollowUpCenter";
import MissionAttachmentPicker from "./components/MissionAttachmentPicker";
import MissionBriefAttachments from "./components/MissionBriefAttachments";
import { missionWorkEntryStep } from "../lib/employee-mission-flow";
import { browserFixTime, isVisitFix } from "../lib/browser-fix-time";
import { MAX_CONCURRENT_MISSIONS, missionStartCancellationState } from "../lib/mission-start-policy";
import { detachPushDevice } from "../lib/push-client";
import type { MissionAssigneesResponse } from "../lib/mission-assignee-order";
import { createMissionRefresh } from "../lib/mission-refresh";

type EmployeeScreen = "home" | "missions" | "new" | "work" | "report" | "mission-detail" | "end-review" | "profile" | "notifications" | "notification-settings" | "account-settings";
type AdminScreen = "dashboard" | "live" | "missions" | "actions" | "access" | "approvals" | "integrity" | "reports" | "notifications" | "account";
type PanelMode = "employee" | "admin";

const employeeScreens: EmployeeScreen[] = ["home", "missions", "new", "report", "profile", "notifications", "notification-settings", "account-settings"];
const adminScreens: AdminScreen[] = ["dashboard", "live", "missions", "actions", "access", "approvals", "integrity", "reports", "notifications", "account"];
const PANEL_STORAGE_KEY = "tapra:last-panel";
const EMPLOYEE_SCREEN_STORAGE_KEY = "tapra:employee-screen";
const ADMIN_SCREEN_STORAGE_KEY = "tapra:admin-screen";
const OFFLINE_START_STORAGE_KEY = "tapra:employee-offline-start";
const ADMIN_CANCELLABLE_MISSION_STATUSES = ["open","in_progress","stage_waiting","follow_up","follow_up_pending","revision","pending","pending_approval"];

type TapraAndroidBridge = {
  setTrackingActive: (active: boolean, workSessionId?: string) => void;
  setAuthenticatedUser?: (userId: string) => void;
  clearAuthenticatedUser?: () => void;
  isNativeApp: () => boolean;
  isLocationPermissionGranted: () => boolean;
  isBatteryOptimizationExempt?: () => boolean;
  requestBatteryOptimizationExemption?: () => void;
  openLocationSettings: () => void;
};

function androidBridge() {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { TapraAndroid?: TapraAndroidBridge }).TapraAndroid;
}

function isNativeAndroidApp() {
  try { return androidBridge()?.isNativeApp() === true; }
  catch { return false; }
}

function syncNativeTracking(active: boolean, workSessionId = "") {
  const bridge = androidBridge();
  if (!bridge) return;
  try { bridge.setTrackingActive(active, workSessionId); }
  catch {
    // Installed APKs before session-aware tracking expose the one-argument bridge.
    try { bridge.setTrackingActive(active); } catch { /* The browser version intentionally has no native bridge. */ }
  }
}

function setNativeAuthenticatedUser(userId: string) {
  try { androidBridge()?.setAuthenticatedUser?.(userId); }
  catch { /* The browser version intentionally has no native bridge. */ }
}

function clearNativeAuthenticatedUser() {
  try { androidBridge()?.clearAuthenticatedUser?.(); }
  catch { /* The browser version intentionally has no native bridge. */ }
}

function ensureNativeBackgroundTrackingReady() {
  const bridge = androidBridge();
  if (!bridge || !isNativeAndroidApp() || typeof bridge.isBatteryOptimizationExempt !== "function") return true;
  try {
    if (bridge.isBatteryOptimizationExempt()) return true;
    bridge.requestBatteryOptimizationExemption?.();
    return false;
  } catch {
    return false;
  }
}

function isEmployeeScreen(value: string | null): value is EmployeeScreen { return Boolean(value && employeeScreens.includes(value as EmployeeScreen)); }
function isAdminScreen(value: string | null): value is AdminScreen { return Boolean(value && adminScreens.includes(value as AdminScreen)); }
function isPanelMode(value: string | null): value is PanelMode { return value === "employee" || value === "admin"; }

function restoreEmployeeScreen(): EmployeeScreen {
  if (typeof window === "undefined") return "home";
  const url = new URL(window.location.href);
  const requested = url.searchParams.get("panel") === "employee" ? url.searchParams.get("screen") : null;
  const stored = sessionStorage.getItem(EMPLOYEE_SCREEN_STORAGE_KEY);
  return isEmployeeScreen(requested) ? requested : isEmployeeScreen(stored) ? stored : "home";
}

function restoreAdminScreen(): AdminScreen {
  if (typeof window === "undefined") return "dashboard";
  const url = new URL(window.location.href);
  const requested = url.searchParams.get("panel") === "admin" ? url.searchParams.get("screen") : null;
  const stored = sessionStorage.getItem(ADMIN_SCREEN_STORAGE_KEY);
  return isAdminScreen(requested) ? requested : isAdminScreen(stored) ? stored : "dashboard";
}

function persistNavigation(panel: PanelMode, screen?: EmployeeScreen | AdminScreen) {
  sessionStorage.setItem(PANEL_STORAGE_KEY, panel);
  if (screen) sessionStorage.setItem(panel === "admin" ? ADMIN_SCREEN_STORAGE_KEY : EMPLOYEE_SCREEN_STORAGE_KEY, screen);
  const url = new URL(window.location.href);
  url.searchParams.set("panel", panel);
  if (screen) url.searchParams.set("screen", screen);
  window.history.replaceState(window.history.state, "", url.toString());
}

type ApiMissionStep = { id:string;missionId?:string;stepNo:number;title:string;actionType:string;description:string;requiresLocation:boolean|number;destinationName:string|null;evidenceRequirement:string;deadline:string|null;deadlineAt:string|null;status:string;result?:string|null;report?:string|null;expenseAmount?:number;startedAt?:string|null;arrivedAt?:string|null;completedAt?:string|null;destinationRecordedAt?:string|null };
type ApiMissionTask = {id:string;missionId?:string;taskNo:number;title:string;description:string;status:string;result?:string|null;report?:string|null;version:number;completedAt?:string|null;updatedAt?:string;createdAt?:string};
type ApiMission = { id: string; title: string; description: string; source: "manager" | "employee"; status: string; priority: string; executionRank?:number|null;executionRankVersion?:number; assignedTo?: string; workflowType?:"single"|"multi_stage"|"task_list";currentStepNo?:number;steps?:ApiMissionStep[];tasks?:ApiMissionTask[]; referrerName?: string | null; destinationName?: string | null; result?: string | null; report?: string | null; expenseAmount?: number; deadline?: string | null; deadlineAt?: string | null; scorePending: number; scoreConfirmed: number; scorePenalty?: number; scoreNote?: string | null; startedAt?: string | null; destinationRegisteredAt?:string|null; employeeName?: string; completedAt?: string | null; cancelledAt?:string|null;cancelledBy?:string|null;cancellationReason?:string|null;cancelledByName?:string|null; createdAt?: string; attemptCount?: number; followUpRequestStatus?:string|null; startCancellationCount?:number; lastStartCancellationReason?:string|null; lastStartCancelledAt?:string|null; latestStatusEventType?:string|null; latestStatusResult?:string|null; latestStatusChangedAt?:string|null; latestStatusLocationLabel?:string|null; latestStatusAccuracyCm?:number|null };
type ApiMissionEvent = { id:string;attemptNo:number|null;actorId:string;actorName:string;actorRole:string;eventType:string;fromStatus:string|null;toStatus:string|null;result:string|null;serverRecordedAt:string;deviceRecordedAt:string|null;latitude:number|null;longitude:number|null;accuracy:number|null;locationLabel:string|null;street:string|null;neighborhood:string|null;district:string|null;city:string|null;province:string|null;geocodeProvider:string|null;geocodeStatus:string;metadata:Record<string,unknown>|null };
type ApiUser = { id: string; fullName: string; mobile: string; username: string; role: string; status: string; supervisorId?: string | null; supervisorName?: string | null; lastLoginAt?: string | null };
type ApiApproval = { id: string; missionId: string; title: string; employeeName: string; referrerName?: string | null; result: string; report: string; destinationName: string; expenseAmount: number; scorePending: number };
type UiMission = Omit<Partial<ApiMission>, "id"> & { id: string | number; title: string; meta: string; type: string; priority: string; status: string; backendStatus?: string };
type ApiLocation = { id: string; userId: string; fullName: string; latitude: number; longitude: number; accuracy: number; speed: number | null; recordedAt: string; receivedAt?: string; isLive: boolean; workSessionStatus?: string; source?: "gps"|"work_point" };
type ApiDestination = { id: string; missionId: string; missionTitle: string; userId: string; fullName: string; destinationName: string; latitude: number; longitude: number; accuracy: number; recordedAt: string; dateKey: string; sequence: number;stepNo?:number|null;stepTitle?:string|null };
type ApiHistoricalRoute = {
  date:string;
  selectedUserId:string|null;
  segments:MapRouteSegment[];
  stops:MapRouteStop[];
  gpsGaps:MapGpsGap[];
  coverage:{status:"complete"|"partial"|"missing";sampledPointCount:number;returnedPointCount:number;gapCount:number;gapMinutes:number;stopCount:number;truncated:boolean};
};
type ApiMissionTrace = {
  mission:{id:string;title:string;description:string;employeeName:string;status:string;result:string|null;report:string|null;startedAt:string|null;completedAt:string;scorePending:number;scoreConfirmed:number;scorePenalty:number;scoreNote:string|null};
  points:{start:(Omit<MapTracePoint,"kind"|"title">)|null;destination:(Omit<MapTracePoint,"kind"|"title">&{destinationName:string})|null;end:(Omit<MapTracePoint,"kind"|"title">)|null};
  metrics:{startToDestinationMeters:number|null;destinationToEndMeters:number|null;totalElapsedMinutes:number|null;totalValidDistanceMeters?:number};
  steps?:Array<ApiMissionStep&{start:(Omit<MapTracePoint,"kind"|"title">)|null;destination:(Omit<MapTracePoint,"kind"|"title">)|null;end:(Omit<MapTracePoint,"kind"|"title">)|null;validDistanceMeters:number;onSiteMinutes:number|null;gapToNextMinutes:number|null;segments:Array<{id:string;startedAt:string;endedAt:string;endReason:string}>}>;
  tasks?:ApiMissionTask[];
  evaluation:{confidence:"high"|"medium"|"low";flags:Record<string,boolean>;scoreHints:string[]};
};
type ApiIntegrityEvent = { id: string; type: string; severity: string; status: string; employeeName: string; occurredAt: string; details: Record<string, unknown>; reviewNote?: string | null };
type ApiReportRow = {
  id:string; fullName:string; username:string; supervisorName:string|null;
  attendance:{activeMinutes:number;attendanceDays:number;targetMinutes:number;overtimeMinutes:number;shortfallMinutes:number;lateMinutes:number;unverifiedGpsMinutes:number;pendingCorrectionMinutes:number;selfReportedStartCount:number;firstStartAt:string|null;lastEndAt:string|null;endNotes:{at:string;note:string}[]};
  missions:{assignedCount:number;completedCount:number;successfulCount:number;firstVisitSuccessfulCount:number;followUpCount:number;openCount:number;pendingCount:number;approvedCount:number;rejectedCount:number;overdueCount:number;selfCreatedCount:number;completionRate:number;successRate:number;firstVisitSuccessRate:number;followUpRate:number;onTimeRate:number;timedMissionCount:number;averageMissionMinutes:number;missionDetails:{id:string;title:string;source:string;status:string;result:string|null;destinationName:string|null;createdAt:string;startedAt:string|null;destinationRecordedAt:string|null;completedAt:string|null;deadlineAt:string|null;attemptCount:number;totalMinutes:number;serviceMinutes:number;travelMinutes:number;distanceKm:number;coverageStatus:"complete"|"partial"|"missing";expenseAmount:number;confirmedScore:number;pendingScore:number;taskTotal:number;taskCompleted:number;taskFollowUp:number}[]};
  movement:{distanceKm:number;missionDistanceKm:number;travelMinutes:number;movingMinutes:number;stoppedMinutes:number;onSiteMinutes:number;unclassifiedMinutes:number;destinationCount:number;firstDestinationAt:string|null;lastDestinationAt:string|null;destinations:string[];locationPointCount:number;averageTravelMinutes:number;averageOnSiteMinutes:number;averageMissionDistanceKm:number;missionTrips:{missionId:string;title:string;status:string;destinationName:string|null;startedAt:string|null;destinationRecordedAt:string|null;travelMinutes:number;movingMinutes:number;stoppedMinutes:number;distanceKm:number;averageMovingSpeedKmh:number;maxSpeedKmh:number;pointCount:number;coverageStatus:"complete"|"partial"|"missing"}[]};
  integrity:{eventCount:number;openCount:number;gpsGapMinutes:number;internetGapMinutes:number;gpsCoverageRate:number};
  quality:{attachmentCount:number;approvalCount:number;rejectedOrRevisionCount:number;firstPassApprovalRate:number;confirmedScore:number;pendingScore:number;deductedScore:number;missedMissionStarts:number};
  finance:{total:number;approved:number;pending:number;rejected:number;averagePerMission:number};
  dailySeries:ApiReportDailyPoint[];
};
type ApiReportDailyPoint = {date:string;activeMinutes:number;completedCount:number;successfulCount:number;travelMinutes:number;onSiteMinutes:number;missionDistanceKm:number;distanceKm:number;measuredMissionCount:number;firstStartAt:string|null;lastEndAt:string|null;hasActiveSession:boolean;firstDestinationAt:string|null;lastDestinationAt:string|null;gpsGapMinutes:number;internetGapMinutes:number};
type ApiReportComparisonMetric = {current:number;previous:number;delta:number;percentChange:number|null};
type ApiReportComparison = {previousRange:{start:string;end:string;days:number};previousTotals:Record<string,number>;metrics:Record<string,ApiReportComparisonMetric>};
type ApiReportTotals = {userCount:number;activeMinutes:number;assignedCount:number;completedCount:number;successfulCount:number;firstVisitSuccessfulCount:number;followUpCount:number;approvedCount:number;overdueCount:number;confirmedScore:number;pendingScore:number;distanceKm:number;missionDistanceKm:number;travelMinutes:number;movingMinutes:number;onSiteMinutes:number;totalExpenses:number;gpsGapMinutes:number;internetGapMinutes:number;completionRate:number;successRate:number;firstVisitSuccessRate:number;followUpRate:number;averageMissionMinutes:number;averageTravelMinutes:number;averageOnSiteMinutes:number;averageMissionDistanceKm:number;gpsCoverageRate:number};
type ApiAdvisoryFact = {id:string;label:string;value:number;unit:"minutes"|"count"|"percent"|"kilometers";evidencePath:string};
type ApiAdvisoryNotice = {id:string;title:string;detail:string;level:"info"|"review";evidencePath:string};
type ApiAdvisoryInsights = {engine:"tapra-deterministic-v1";advisory:true;disclaimer:string;facts:ApiAdvisoryFact[];alerts:ApiAdvisoryNotice[];recommendations:ApiAdvisoryNotice[]};
type ApiAdvisoryResponse = {period:"daily"|"weekly"|"monthly";user:{id:string;fullName:string};insights:ApiAdvisoryInsights};
type UiAttachment = { localId: string; name: string; state: "uploading" | "uploaded" | "queued" | "error"; serverId?: string; queueId?: number };
type ApiAttachment = { id:string;missionId:string;messageId:string|null;fileName:string;contentType:string;sizeBytes:number;createdAt:string;uploadedByName?:string;uploadedByRole?:string };
type MissionStepDraft = { localId:string;title:string;actionType:string;description:string;requiresLocation:boolean;destinationName:string;evidenceRequirement:string;deadlineDate:string;deadlineTime:string };
type MissionTaskDraft = {localId:string;title:string;description:string};

function emptyMissionStepDraft(index = 0): MissionStepDraft {
  return { localId:`step-${Date.now()}-${index}-${Math.random().toString(36).slice(2)}`, title:"", actionType:"visit", description:"", requiresLocation:true, destinationName:"", evidenceRequirement:"none", deadlineDate:"", deadlineTime:"" };
}

function emptyMissionTaskDraft(index = 0): MissionTaskDraft {
  return {localId:`task-${Date.now()}-${index}-${Math.random().toString(36).slice(2)}`,title:"",description:""};
}

function MissionProgress({ mission }: { mission: Pick<ApiMission, "workflowType" | "steps" | "currentStepNo" | "tasks"> }) {
  if (mission.workflowType === "multi_stage" && mission.steps?.length) {
    const step = currentMissionStep(mission);
    return <small className="mission-progress-hint">مرحله {Number(mission.currentStepNo ?? 1).toLocaleString("fa-IR")} از {mission.steps.length.toLocaleString("fa-IR")} · {step?.title}</small>;
  }
  if (mission.workflowType === "task_list" && mission.tasks?.length) {
    const decided = mission.tasks.filter(task => task.status !== "open").length;
    return <small className="mission-progress-hint">{decided.toLocaleString("fa-IR")} از {mission.tasks.length.toLocaleString("fa-IR")} کار تعیین‌تکلیف شده</small>;
  }
  return null;
}

function currentMissionStep(mission: Pick<ApiMission,"steps"|"currentStepNo">) {
  return mission.steps?.find(step => Number(step.stepNo) === Number(mission.currentStepNo ?? 1)) ?? mission.steps?.[0] ?? null;
}
type EmployeeDailySummary = { period: "daily" | "weekly" | "monthly"; date: string; completed: ApiMission[]; incomplete: ApiMission[]; destinations: string[]; locationSummary: { pointCount: number; firstAt: string | null; lastAt: string | null }; sessions: { id: string; status: string; startedAt: string; endedAt: string | null; endNote?: string | null; startSource?:string;endSource?:string|null;workType?:string;approvalStatus?:string;scorePenalty?:number;durationMinutes: number }[]; firstStartAt: string | null; lastEndAt: string | null; activeMinutes: number; rawSessionMinutes:number;unverifiedGpsMinutes:number;pendingCorrectionMinutes:number;requiredMinutes:number;overtimeStartsAtMinutes:number;overtimeMinutes:number;confirmedScore: number; pendingScore: number; confirmationMissionIds: string[]; performance?:ApiReportRow|null; policy?:{standardStart:string;standardDailyMinutes:number;overtimeStartMinutes?:number;note:string}; advisoryInsights?:ApiAdvisoryInsights|null };
type ApiWorkState = { current:{id:string;startedAt:string;endedAt:string|null;workType?:string}|null;autoEnded?:boolean;today:{activeSeconds:number;activeMinutes:number;firstStartAt:string|null;lastEndAt:string|null;requiredMinutes:number;overtimeStartsAtMinutes:number;overtimeMinutes:number;unverifiedGpsMinutes:number;pendingCorrectionMinutes:number} };

async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...options, headers: { "Content-Type": "application/json", ...(options?.headers ?? {}) } });
  const responseText = await response.text();
  let body: (T & { error?: string }) | null = null;
  if (responseText) {
    try { body = JSON.parse(responseText) as T & { error?: string }; }
    catch { /* An upstream or framework error may return HTML or an empty response. */ }
  }
  if (!response.ok) {
    const fallback = response.status >= 500
      ? "سرویس اطلاعات در دسترس نیست؛ اتصال Backend و پایگاه داده را بررسی کنید."
      : "خطا در ارتباط با سرور";
    throw new Error(body?.error ?? fallback);
  }
  if (!body) throw new Error("پاسخ معتبر از سرور دریافت نشد؛ دوباره تلاش کنید.");
  return body;
}

async function uploadMissionAttachment(missionId: string, file: File) {
  const form = new FormData();
  form.append("missionId", missionId);
  form.append("file", file);
  const response = await fetch("/api/attachments", { method:"POST", body:form });
  const responseText = await response.text();
  let body: { attachment?: ApiAttachment; error?: string } | null = null;
  if (responseText) {
    try { body = JSON.parse(responseText) as { attachment?: ApiAttachment; error?: string }; }
    catch { /* The generic server error below is clearer than a JSON parsing exception. */ }
  }
  if (!response.ok || !body?.attachment) throw new Error(body?.error ?? "بارگذاری ضمیمه مأموریت ناموفق بود.");
  return body.attachment;
}

function formatPersianDateTime(value?: string) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("fa-IR-u-ca-persian", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
    timeZone: "Asia/Tehran",
  }).format(date);
}

function formatPersianTime(value?: string | null) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("fa-IR", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Tehran" }).format(date);
}

function locationAgeLabel(value?: string | null) {
  if (!value) return "بدون داده";
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60_000));
  if (!Number.isFinite(minutes)) return "زمان نامعتبر";
  if (minutes < 1) return "کمتر از یک دقیقه قبل";
  if (minutes < 60) return `${minutes.toLocaleString("fa-IR")} دقیقه قبل`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours.toLocaleString("fa-IR")} ساعت قبل`;
  return `${Math.floor(hours / 24).toLocaleString("fa-IR")} روز قبل`;
}

function locationFreshness(location?: ApiLocation) {
  if (!location) return "missing";
  if (location.isLive) return "live";
  return Date.now() - Date.parse(location.recordedAt) <= 30 * 60_000 ? "recent" : "stale";
}

function currentPersianDate() {
  return new Intl.DateTimeFormat("fa-IR-u-ca-persian", { weekday:"long", year:"numeric", month:"long", day:"numeric" }).format(new Date());
}

function missionEventTitle(event: Pick<ApiMissionEvent,"eventType"|"result"|"metadata">) {
  if (event.eventType === "created") return "مأموریت ثبت شد";
  if (event.eventType === "started") return "شروع کار ثبت شد";
  if (event.eventType === "destination_registered") return "مقصد ثبت شد";
  if (event.eventType === "start_cancelled") return "شروع مأموریت لغو شد";
  if (event.eventType === "manager_cancelled") return "مأموریت توسط مدیریت لغو شد";
  if (event.eventType === "approval_decision") return "تصمیم سرپرست ثبت شد";
  if (event.eventType === "follow_up_decision") return "اقدام پیگیری ثبت شد";
  return event.result ? `تعیین وضعیت: ${event.result}` : "وضعیت مأموریت تغییر کرد";
}

function MissionStatusTimeline({ events, loading, compact = false }: { events:ApiMissionEvent[];loading?:boolean;compact?:boolean }) {
  return <section className={`mission-status-timeline ${compact ? "compact" : ""}`}>
    <div className="timeline-heading"><div><h3>تاریخچه وضعیت مأموریت</h3><p>زمان دقیق سرور و موقعیت ثبت‌شده هنگام هر اقدام</p></div><span>{events.length.toLocaleString("fa-IR")} رویداد</span></div>
    {loading ? <div className="timeline-loading">در حال دریافت سابقه وضعیت و محدوده مکانی...</div> : events.length ? <div className="timeline-items">{events.map((event)=><article key={event.id}>
      <i className={event.eventType === "manager_cancelled" ? "cancelled" : event.eventType === "status_set" ? "result" : event.eventType === "destination_registered" ? "destination" : ""}>{event.eventType === "created" ? "＋" : event.eventType === "started" ? "▶" : event.eventType === "destination_registered" ? "⌖" : ["start_cancelled","manager_cancelled"].includes(event.eventType) ? "×" : "✓"}</i>
      <div><header><b>{missionEventTitle(event)}</b><time>{formatPersianDateTime(event.serverRecordedAt)}</time></header>
        <p>{event.locationLabel ?? (event.latitude != null ? event.geocodeStatus === "pending" ? "نام محدوده در حال تکمیل است؛ مختصات GPS ذخیره شده" : "موقعیت GPS ذخیره شده؛ نام محدوده در دسترس نیست" : "این رویداد نیاز به موقعیت مکانی نداشته است")}</p>
        <small>{event.actorName}{event.accuracy != null ? ` · دقت GPS ${Math.round(event.accuracy).toLocaleString("fa-IR")} متر` : ""}{event.metadata?.backfilled ? " · بازسازی‌شده از سابقه قبلی" : ""}</small>
      </div>
    </article>)}</div> : <div className="timeline-loading">هنوز رویدادی برای این مأموریت ثبت نشده است.</div>}
    {events.some(event=>event.geocodeProvider === "nominatim")&&<footer>توضیح محدوده بر پایه داده‌های © OpenStreetMap contributors</footer>}
  </section>;
}

function currentTehranDayKey(value = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tehran", year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
}

function createClientId() {
  const browserCrypto = globalThis.crypto;
  if (typeof browserCrypto?.randomUUID === "function") return browserCrypto.randomUUID();
  if (typeof browserCrypto?.getRandomValues === "function") {
    const bytes = browserCrypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, value => value.toString(16).padStart(2, "0"));
    return `${hex.slice(0,4).join("")}-${hex.slice(4,6).join("")}-${hex.slice(6,8).join("")}-${hex.slice(8,10).join("")}-${hex.slice(10).join("")}`;
  }
  return `legacy-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function formatDurationSeconds(totalSeconds: number) {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  return [hours, minutes, seconds].map(value => value.toLocaleString("fa-IR", { minimumIntegerDigits: 2, useGrouping: false })).join(":");
}

function formatMinutes(totalMinutes: number) {
  const safe = Math.max(0, Math.round(Number(totalMinutes) || 0));
  return `${Math.floor(safe / 60).toLocaleString("fa-IR")} ساعت و ${(safe % 60).toLocaleString("fa-IR")} دقیقه`;
}

function latestLocationsWithWorkFallback(locations: ApiLocation[], destinations: ApiDestination[]) {
  const latest = new Map<string, ApiLocation>(locations.map(location => [location.userId, { ...location, source: "gps" }]));
  for (const destination of destinations) {
    const current = latest.get(destination.userId);
    if (current && Date.parse(current.recordedAt) >= Date.parse(destination.recordedAt)) continue;
    latest.set(destination.userId, {
      id:`work-${destination.id}`, userId:destination.userId, fullName:destination.fullName,
      latitude:destination.latitude, longitude:destination.longitude, accuracy:destination.accuracy, speed:null,
      recordedAt:destination.recordedAt, receivedAt:destination.recordedAt, isLive:false,
      workSessionStatus:"work_point", source:"work_point",
    });
  }
  return [...latest.values()].sort((a,b)=>Date.parse(b.recordedAt)-Date.parse(a.recordedAt));
}

function comparisonLabel(metric?: ApiReportComparisonMetric, inverse = false) {
  if (!metric) return { text: "بدون مقایسه", className: "neutral" };
  if (metric.percentChange == null) return { text: metric.current ? "دوره قبل بدون داده" : "بدون تغییر", className: "neutral" };
  const improved = inverse ? metric.delta < 0 : metric.delta > 0;
  const worsened = inverse ? metric.delta > 0 : metric.delta < 0;
  const sign = metric.percentChange > 0 ? "+" : "";
  return { text: `${sign}${metric.percentChange.toLocaleString("fa-IR")}٪ نسبت به دوره قبل`, className: improved ? "positive" : worsened ? "negative" : "neutral" };
}

function splitStoredDeadline(value?: string | null) {
  const date = value?.match(/[۰-۹0-9]{4}\/[۰-۹0-9]{1,2}\/[۰-۹0-9]{1,2}/)?.[0] ?? "";
  const time = value?.match(/[۰-۹0-9]{1,2}:[۰-۹0-9]{2}/)?.[0] ?? "";
  return { date, time };
}

function parseExpenseAmount(value: string) {
  const latinDigits = value.replace(/[۰-۹]/g, digit => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit))).replace(/[٠-٩]/g, digit => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)));
  const amount = Number(latinDigits.replace(/[^0-9]/g, ""));
  return Number.isFinite(amount) ? amount : 0;
}

const Icon = ({ children, className = "" }: { children: React.ReactNode; className?: string }) => (
  <span aria-hidden="true" className={`icon ${className}`}>{children}</span>
);

const emptyMission: UiMission = { id:"", title:"", meta:"", type:"", priority:"normal", status:"open" };

const workResultOptions = [
  { label: "انجام شد", icon: "✓" },
  { label: "نیاز به پیگیری", icon: "↻" },
  { label: "مسئول نبود", icon: "♙" },
  { label: "تعطیل بود", icon: "▰" },
  { label: "موکول شد", icon: "••" },
  { label: "سایر", icon: "••" },
] as const;

function TopSwitcher({ mode, setMode }: { mode: "employee" | "admin"; setMode: (m: "employee" | "admin") => void }) {
  return (
    <div className="prototype-bar" dir="rtl">
      <div className="brand-mini"><span className="brand-mark">ر</span><span><b>راهکار</b><small>مدیریت عملیات میدانی</small></span></div>
      <div className="mode-switch" role="tablist" aria-label="انتخاب پنل سامانه">
        <button role="tab" aria-selected={mode === "employee"} className={mode === "employee" ? "active" : ""} onClick={() => setMode("employee")}><Icon>▣</Icon> اپ کارمند</button>
        <button role="tab" aria-selected={mode === "admin"} className={mode === "admin" ? "active" : ""} onClick={() => setMode("admin")}><Icon>▥</Icon> پنل مدیر</button>
      </div>
      <span className="demo-pill"><i /> سامانه عملیاتی</span>
    </div>
  );
}

function advisoryFactValue(fact: ApiAdvisoryFact) {
  if (fact.unit === "minutes") return formatMinutes(fact.value);
  if (fact.unit === "percent") return `${fact.value.toLocaleString("fa-IR")}٪`;
  if (fact.unit === "kilometers") return `${fact.value.toLocaleString("fa-IR")} کیلومتر`;
  return fact.value.toLocaleString("fa-IR");
}

function AdvisoryInsightsCard({ insights, loading = false }: { insights: ApiAdvisoryInsights | null; loading?: boolean }) {
  return <section className="advisory-insights-card panel" aria-label="دستیار تحلیل مشورتی">
    <div className="advisory-insights-head"><span>✦</span><div><h3>دستیار تحلیل</h3><p>جمع‌بندی قطعی‌نبوده از داده‌های ساختاریافته همین گزارش</p></div><em>مشورتی</em></div>
    {loading ? <p className="advisory-insights-loading">در حال آماده‌سازی تحلیل...</p> : insights ? <>
      <div className="advisory-facts">{insights.facts.map(fact=><span key={fact.id}><small>{fact.label}</small><b>{advisoryFactValue(fact)}</b><code>{fact.evidencePath}</code></span>)}</div>
      {insights.alerts.length>0&&<div className="advisory-notices"><h4>موارد نیازمند بررسی</h4>{insights.alerts.map(item=><article key={item.id} className={item.level}><b>{item.title}</b><p>{item.detail}</p><small>شاهد: {item.evidencePath}</small></article>)}</div>}
      <div className="advisory-notices recommendations"><h4>پیشنهادهای بررسی</h4>{insights.recommendations.map(item=><article key={item.id} className={item.level}><b>{item.title}</b><p>{item.detail}</p><small>شاهد: {item.evidencePath}</small></article>)}</div>
      <p className="advisory-disclaimer">{insights.disclaimer}</p>
    </> : <p className="advisory-insights-loading">تحلیل مشورتی در دسترس نیست.</p>}
  </section>;
}

function EmployeeDailySummaryView({ summary, onOpenMission, showAdvisory = false }: { summary: EmployeeDailySummary; onOpenMission?: (mission: ApiMission) => void; showAdvisory?: boolean }) {
  const hours = Math.floor(summary.activeMinutes / 60);
  const minutes = summary.activeMinutes % 60;
  const performance = summary.performance;
  const targetMinutes = summary.period === "daily" ? summary.requiredMinutes : (performance?.attendance.targetMinutes ?? 0);
  const remainingMinutes = Math.max(0, targetMinutes - summary.activeMinutes);
  const chartMax = Math.max(1, ...(performance?.dailySeries ?? []).flatMap(point => [point.activeMinutes, point.travelMinutes, point.successfulCount * 60]));
  const periodLabel = summary.period === "daily" ? "امروز" : summary.period === "weekly" ? "۷ روز اخیر" : "۳۰ روز اخیر";
  return <div className="daily-summary-view">
    {showAdvisory&&<AdvisoryInsightsCard insights={summary.advisoryInsights ?? null} />}
    <div className="daily-summary-metrics"><span><small>کارکرد واقعی قابل‌تأیید</small><b>{hours.toLocaleString("fa-IR")} ساعت و {minutes.toLocaleString("fa-IR")} دقیقه</b></span><span><small>انجام‌شده واقعی</small><b>{summary.completed.filter(mission=>mission.result==="انجام شد").length.toLocaleString("fa-IR")}</b></span><span><small>باز / پیگیری مجدد</small><b>{summary.incomplete.length.toLocaleString("fa-IR")}</b></span></div>
    <section className="work-session-summary"><div className="summary-section-title"><span>◷</span><div><h3>ساعت ورود، خروج و کارکرد</h3><p>{summary.period === "daily" ? "کارکرد امروز" : summary.period === "weekly" ? "کارکرد ۷ روز اخیر" : "کارکرد ۳۰ روز اخیر"}</p></div></div><div className="shift-times"><span><small>اولین ورود</small><b>{formatPersianTime(summary.firstStartAt)}</b></span><span><small>آخرین خروج</small><b>{summary.lastEndAt ? formatPersianTime(summary.lastEndAt) : summary.sessions.some(session=>session.status==="active") ? "در حال فعالیت" : "—"}</b></span><span><small>کارکرد واقعی</small><b>{hours.toLocaleString("fa-IR")}:{minutes.toLocaleString("fa-IR",{minimumIntegerDigits:2,useGrouping:false})}</b></span></div><div className="work-policy-breakdown"><span><small>حداقل روزانه</small><b>۸ ساعت و ۳۰ دقیقه</b></span><span><small>اضافه‌کاری</small><b>{formatMinutes(summary.overtimeMinutes)}</b></span><span className={summary.unverifiedGpsMinutes?"danger":""}><small>بیش از مهلت ۳۰ دقیقه بدون GPS</small><b>{formatMinutes(summary.unverifiedGpsMinutes)}</b></span><span className={summary.pendingCorrectionMinutes?"pending":""}><small>خوداظهاری در انتظار</small><b>{formatMinutes(summary.pendingCorrectionMinutes)}</b></span></div>{summary.sessions.length > 0 && <div className="session-history">{summary.sessions.map(session=><div key={session.id}><span>{formatPersianDateTime(session.startedAt)}</span><b>{formatPersianTime(session.startedAt)} تا {session.endedAt ? formatPersianTime(session.endedAt) : "اکنون"}</b><small>{session.durationMinutes.toLocaleString("fa-IR")} دقیقه {session.workType==="overtime"?"· اضافه‌کاری":session.startSource==="self_reported"?`· خوداظهاری ${session.approvalStatus==="pending"?"در انتظار":""}`:""}</small>{session.endNote && <p><strong>{session.startSource==="self_reported"?"دلیل خوداظهاری":"توضیحات پایان فعالیت"}:</strong> {session.endNote}</p>}</div>)}</div>}</section>
    {summary.performance && <section className="employee-performance-card"><div className="summary-section-title"><span>▤</span><div><h3>تحلیل عملکرد من</h3><p>بر پایه اطلاعات واقعی ثبت‌شده</p></div></div><div className="employee-performance-grid"><span><small>زمان مأموریت</small><b>{formatMinutes(summary.performance.movement.onSiteMinutes)}</b></span><span><small>کل زمان مسیر (شروع تا مقصد)</small><b>{formatMinutes(summary.performance.movement.travelMinutes)}</b></span><span><small>حرکت واقعی با GPS</small><b>{formatMinutes(summary.performance.movement.movingMinutes)}</b></span><span><small>مسافت مأموریت‌ها</small><b>{summary.performance.movement.missionDistanceKm.toLocaleString("fa-IR")} کیلومتر</b></span><span><small>زمان دسته‌بندی‌نشده</small><b>{formatMinutes(summary.performance.movement.unclassifiedMinutes)}</b></span><span><small>نرخ تکمیل</small><b>{summary.performance.missions.completionRate.toLocaleString("fa-IR")}٪</b></span><span><small>انجام به‌موقع</small><b>{summary.performance.missions.onTimeRate.toLocaleString("fa-IR")}٪</b></span><span><small>کارهای نیازمند پیگیری</small><b>{summary.performance.missions.followUpCount.toLocaleString("fa-IR")}</b></span><span><small>وقفه GPS داخل فعالیت</small><b>{summary.performance.integrity.gpsGapMinutes.toLocaleString("fa-IR")} دقیقه</b></span><span><small>هزینه ثبت‌شده</small><b>{summary.performance.finance.total.toLocaleString("fa-IR")} تومان</b></span></div><p className="performance-policy">{summary.policy?.note}</p></section>}
    {performance && <section className="employee-transparency-card"><div className="summary-section-title"><span>◎</span><div><h3>شفافیت کارکرد و ارتباط</h3><p>وقفه‌ها فقط در فاصله شروع تا پایان فعالیت محاسبه می‌شوند</p></div></div><div className="employee-transparency-grid"><span><small>هدف کارکرد این بازه</small><b>{formatMinutes(targetMinutes)}</b></span><span className={remainingMinutes > 0 ? "pending" : "success"}><small>باقی‌مانده تا هدف</small><b>{remainingMinutes > 0 ? formatMinutes(remainingMinutes) : "هدف تکمیل شده"}</b></span><span className={performance.integrity.gpsGapMinutes ? "danger" : "success"}><small>کل وقفه GPS داخل فعالیت</small><b>{formatMinutes(performance.integrity.gpsGapMinutes)}</b></span><span className={performance.integrity.internetGapMinutes ? "warning" : "success"}><small>وقفه اینترنت داخل فعالیت</small><b>{formatMinutes(performance.integrity.internetGapMinutes)}</b></span><span className={summary.unverifiedGpsMinutes ? "danger" : "success"}><small>زمان غیرقابل‌تأیید پس از مهلت GPS</small><b>{formatMinutes(summary.unverifiedGpsMinutes)}</b></span><span><small>پوشش معتبر GPS</small><b>{performance.integrity.gpsCoverageRate.toLocaleString("fa-IR")}٪</b></span></div><p className="employee-transparency-note">وقفه GPS با کارکرد کسرشده یکسان نیست؛ فقط بخش خارج از مهلت مجاز، غیرقابل‌تأیید ثبت می‌شود.</p></section>}
    {performance && <section className="employee-score-finance-card"><div className="summary-section-title"><span>◆</span><div><h3>امتیاز و هزینه‌های من</h3><p>وضعیت قطعی، در انتظار بررسی و کسرشده در {periodLabel}</p></div></div><div className="employee-score-finance-grid"><span className="success"><small>امتیاز قطعی</small><b>{performance.quality.confirmedScore.toLocaleString("fa-IR")}</b></span><span className="pending"><small>امتیاز در انتظار تأیید</small><b>{performance.quality.pendingScore.toLocaleString("fa-IR")}</b></span><span className={performance.quality.deductedScore ? "danger" : ""}><small>امتیاز کسرشده</small><b>{performance.quality.deductedScore.toLocaleString("fa-IR")}</b></span><span><small>هزینه تأییدشده</small><b>{performance.finance.approved.toLocaleString("fa-IR")} تومان</b></span><span className="pending"><small>هزینه در انتظار</small><b>{performance.finance.pending.toLocaleString("fa-IR")} تومان</b></span><span className={performance.finance.rejected ? "danger" : ""}><small>هزینه ردشده</small><b>{performance.finance.rejected.toLocaleString("fa-IR")} تومان</b></span></div></section>}
    {performance && performance.dailySeries.length > 0 && <section className="employee-personal-chart"><div className="summary-section-title"><span>▥</span><div><h3>روند عملکرد شخصی من</h3><p>کارکرد، زمان مسیر و مأموریت موفق؛ بدون نمایش نقشه</p></div></div><div className="employee-chart-legend"><span className="work">کارکرد</span><span className="travel">زمان مسیر</span><span className="success">مأموریت موفق</span></div><div className="employee-chart-scroll"><div className="employee-chart-bars">{performance.dailySeries.map(point=><div key={point.date} className="employee-chart-day"><div><i className="work" style={{height:`${Math.max(3,point.activeMinutes/chartMax*100)}%`}} title={`${point.activeMinutes} دقیقه کارکرد`}/><i className="travel" style={{height:`${Math.max(3,point.travelMinutes/chartMax*100)}%`}} title={`${point.travelMinutes} دقیقه مسیر`}/><i className="success" style={{height:`${Math.max(3,point.successfulCount*60/chartMax*100)}%`}} title={`${point.successfulCount} مأموریت موفق`}/></div><b>{point.successfulCount.toLocaleString("fa-IR")}</b><small>{new Date(point.date).toLocaleDateString("fa-IR-u-ca-persian",{weekday:"short",day:"numeric"})}</small></div>)}</div></div></section>}
    <section className="today-places"><div className="summary-section-title"><span>⌖</span><div><h3>مقصدها و حضور امروز</h3><p>بدون نمایش نقشه مسیر</p></div></div><div className="location-window"><span><small>اولین ثبت موقعیت</small><b>{formatPersianTime(summary.locationSummary.firstAt)}</b></span><span><small>آخرین ثبت موقعیت</small><b>{formatPersianTime(summary.locationSummary.lastAt)}</b></span><span><small>نقاط ثبت‌شده</small><b>{summary.locationSummary.pointCount.toLocaleString("fa-IR")}</b></span></div>{summary.destinations.length ? <div className="destination-chips">{summary.destinations.map(destination=><span key={destination}>⌖ {destination}</span>)}</div> : <p className="summary-empty">امروز هنوز مقصدی در گزارش مأموریت ثبت نشده است.</p>}</section>
    <section className="daily-mission-section"><div className="summary-section-title"><span>✓</span><div><h3>مراجعات و نتایج ثبت‌شده امروز</h3><p>هر نتیجه ثبت‌شده؛ چه انجام‌شده و چه نیازمند پیگیری</p></div></div>{summary.completed.length ? <div className="daily-mission-items">{summary.completed.map(mission=>{const content=<><span className={mission.result === "انجام شد" ? "summary-result success" : "summary-result warning"}>{mission.result === "انجام شد" ? "✓" : "◷"} {mission.result ?? "گزارش ثبت‌شده"}</span><b>{mission.title}</b><small>{mission.destinationName ?? "بدون مقصد"} · {formatPersianTime(mission.completedAt)}</small><p>{mission.report ?? "بدون توضیح"}</p></>;return onOpenMission?<button key={mission.id} onClick={()=>onOpenMission(mission)}>{content}<i>مشاهده کامل ←</i></button>:<div key={mission.id}>{content}</div>})}</div>:<p className="summary-empty">امروز هنوز نتیجه مأموریتی ثبت نشده است.</p>}</section>
    <section className="daily-mission-section incomplete"><div className="summary-section-title"><span>◷</span><div><h3>کارهای باز یا نیازمند پیگیری</h3><p>این موارد با پایان فعالیت حذف نمی‌شوند</p></div></div>{summary.incomplete.length ? <div className="daily-mission-items">{summary.incomplete.map(mission=><div key={mission.id}><span className="summary-result open">{mission.status === "in_progress" ? "در حال انجام" : mission.status === "stage_waiting" ? "در انتظار مرحله بعد" : mission.status === "revision" ? "نیازمند اصلاح" : ["follow_up","follow_up_pending"].includes(mission.status) ? "پیگیری مجدد" : "باز"}</span><b>{mission.title}</b><small>{mission.destinationName ?? "مقصد ثبت نشده"} · {mission.deadline ?? "بدون مهلت"}</small></div>)}</div>:<p className="summary-empty success-text">همه مأموریت‌های امروز تعیین‌تکلیف شده‌اند.</p>}</section>
  </div>;
}

function MissionTaskChecklist({accountId,mission,location,onUpdate,onContinue,onMessage,onQueued}:{accountId:string;mission:UiMission;location:{latitude:number;longitude:number;accuracy:number;recordedAt:string}|null;onUpdate:(task:ApiMissionTask)=>void;onContinue:(result:string,report:string)=>void;onMessage:(message:string)=>void;onQueued:()=>void|Promise<void>}) {
  const tasks=[...(mission.tasks??[])].sort((a,b)=>a.taskNo-b.taskNo);
  const [activeId,setActiveId]=useState<string|null>(tasks.find(task=>task.status==="open")?.id??tasks[0]?.id??null);
  const activeTask=tasks.find(task=>task.id===activeId)??null;
  const [result,setResult]=useState(activeTask?.result??"");
  const [report,setReport]=useState(activeTask?.report??"");
  const [saving,setSaving]=useState(false);
  const savingRequest=useRef(false);
  const determined=tasks.filter(task=>task.status!=="open").length;
  const selectTask=(task:ApiMissionTask)=>{setActiveId(task.id);setResult(task.result??"");setReport(task.report??"")};
  const save=async()=>{
    if(savingRequest.current)return;
    if(!activeTask)return;
    if(!result)return onMessage("ابتدا نتیجه این کار را انتخاب کنید");
    if(!location)return onMessage("برای ثبت نتیجه این کار، منتظر GPS تازه بمانید");
    savingRequest.current=true;setSaving(true);
    try{
      const response=await sendJsonOrQueue<{task:ApiMissionTask}>(accountId,`/api/missions/${mission.id}/tasks/${activeTask.id}`,"PATCH",{result,report,location,expectedVersion:activeTask.version,clientEventId:createClientId()});
      if(response.queued)await onQueued();
      const optimisticTask:ApiMissionTask=response.data?.task??{...activeTask,status:result==="انجام شد"?"completed":"follow_up",result,report:report.trim(),version:activeTask.version+1,completedAt:result==="انجام شد"?new Date().toISOString():null,updatedAt:new Date().toISOString()};
      onUpdate(optimisticTask);
      const nextTasks=tasks.map(task=>task.id===optimisticTask.id?optimisticTask:task);
      const nextOpen=nextTasks.find(task=>task.status==="open");
      if(nextOpen)selectTask(nextOpen);else setActiveId(null);
      onMessage(response.queued?"نتیجه این کار روی گوشی ذخیره شد و پس از اتصال همگام می‌شود":activeTask.result?"نتیجه این کار با حفظ سابقه اصلاح شد":"نتیجه این کار ثبت شد");
    }catch(error){onMessage(error instanceof Error?error.message:"ثبت نتیجه کار ناموفق بود")}finally{savingRequest.current=false;setSaving(false)}
  };
  const finishList=()=>{
    const remaining=tasks.filter(task=>task.status==="open").length;
    if(remaining)return onMessage(`وضعیت ${remaining.toLocaleString("fa-IR")} کار هنوز مشخص نشده است`);
    const overall=tasks.every(task=>task.status==="completed")?"انجام شد":tasks.some(task=>task.result==="نیاز به پیگیری")?"نیاز به پیگیری":"انجام نشد";
    const summary=tasks.map(task=>`${task.taskNo.toLocaleString("fa-IR")}. ${task.title}: ${task.result}${task.report?` — ${task.report}`:""}`).join("\n");
    onContinue(overall,summary);
  };
  return <section className="flow-panel mission-task-checklist">
    <span className="flow-icon">☑</span><h2>کارهای این مقصد</h2><p>{determined.toLocaleString("fa-IR")} از {tasks.length.toLocaleString("fa-IR")} کار تعیین وضعیت شده است.</p>
    <div className="task-progress" aria-label={`پیشرفت ${determined} از ${tasks.length}`}><i style={{width:`${tasks.length?determined/tasks.length*100:0}%`}}/></div>
    <div className="task-checklist-items">{tasks.map(task=><article key={task.id} className={`${task.status!=="open"?"determined":""} ${task.id===activeId?"active":""}`}>
      <button type="button" disabled={saving} onClick={()=>selectTask(task)}><i>{task.status==="completed"?"✓":task.status==="follow_up"?"↻":task.taskNo.toLocaleString("fa-IR")}</i><span><b>{task.title}</b><small>{task.result??(task.description||"هنوز تعیین وضعیت نشده")}</small></span><em>{task.id===activeId?"−":"＋"}</em></button>
      {task.id===activeId&&<div className="task-result-editor"><div>{["انجام شد","انجام نشد","نیاز به پیگیری"].map(option=><button type="button" disabled={saving} key={option} aria-pressed={result===option} className={result===option?"selected":""} onClick={()=>setResult(option)}>{option}</button>)}</div><label>توضیح <small>اختیاری</small><textarea disabled={saving} value={report} onChange={event=>setReport(event.target.value)} placeholder="توضیح اختیاری"/></label><button type="button" className="save-task-result" disabled={saving||!result} onClick={save}>{saving?"در حال ثبت...":activeTask?.result?"ذخیره اصلاح نتیجه":"ثبت نتیجه این کار"}</button></div>}
    </article>)}</div>
    <button className="primary-wide" type="button" disabled={tasks.some(task=>task.status==="open")} onClick={finishList}>ادامه و مرور نهایی مأموریت</button>
    {tasks.some(task=>task.status==="open")&&<small className="task-list-help">برای ادامه، وضعیت همه کارها را مشخص کنید. تا ثبت نهایی مأموریت می‌توانید نتیجه هر کار را اصلاح کنید.</small>}
  </section>;
}

function EmployeeApp() {
  const [signedIn, setSignedIn] = useState(false);
  const [employeeUserId, setEmployeeUserId] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [needsPasswordChange, setNeedsPasswordChange] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [employeeDisplayName, setEmployeeDisplayName] = useState("کاربر");
  const [employeeNotificationEnabled,setEmployeeNotificationEnabled]=useState(true);
  const [notificationCounts,setNotificationCounts]=useState({unread:0,open:0});
  const [screen, setScreen] = useState<EmployeeScreen>(restoreEmployeeScreen);
  const [working, setWorking] = useState(false);
  const [workToggleBusy, setWorkToggleBusy] = useState(false);
  const [workSessionStartAt, setWorkSessionStartAt] = useState<string | null>(null);
  const [workSessionId, setWorkSessionId] = useState<string | null>(null);
  const [todayWorkSeconds, setTodayWorkSeconds] = useState(0);
  const [workMinutesSyncedAt, setWorkMinutesSyncedAt] = useState(() => Date.now());
  const [todayFirstStartAt, setTodayFirstStartAt] = useState<string | null>(null);
  const [todayLastEndAt, setTodayLastEndAt] = useState<string | null>(null);
  const [todayUnverifiedGpsMinutes, setTodayUnverifiedGpsMinutes] = useState(0);
  const [todayPendingCorrectionMinutes, setTodayPendingCorrectionMinutes] = useState(0);
  const [missedStartOpen, setMissedStartOpen] = useState(false);
  const [missedStartTime, setMissedStartTime] = useState("");
  const [missedStartReason, setMissedStartReason] = useState("");
  const [missedStartSaving, setMissedStartSaving] = useState(false);
  const [clockTick, setClockTick] = useState(() => Date.now());
  const [displayDayKey, setDisplayDayKey] = useState(() => currentTehranDayKey());
  const [missionTab, setMissionTab] = useState("open");
  const [employeeMissionSort,setEmployeeMissionSort]=useState<"rank"|"newest"|"deadline">("rank");
  const [employeeMissionSearch,setEmployeeMissionSearch]=useState("");
  const [gpsRetrying,setGpsRetrying]=useState(false);
  const [employeeHelpOpen,setEmployeeHelpOpen]=useState(false);
  const [workStep, setWorkStep] = useState(0);
  const [toast, setToast] = useState("");
  const [offline, setOffline] = useState(false);
  const [pendingSync, setPendingSync] = useState(0);
  const [syncConflicts, setSyncConflicts] = useState<OutboxConflict[]>([]);
  const [syncQuarantined, setSyncQuarantined] = useState<OutboxQuarantine[]>([]);
  const [gpsStatus, setGpsStatus] = useState<"idle" | "requesting" | "active" | "denied" | "error">("idle");
  const [gpsAccuracy, setGpsAccuracy] = useState<number | null>(null);
  const [latestGps, setLatestGps] = useState<{ latitude:number; longitude:number; accuracy:number; recordedAt:string } | null>(null);
  const [destinationName, setDestinationName] = useState("");
  const [destinationSaving, setDestinationSaving] = useState(false);
  const destinationRequest=useRef(false);
  const missionStartRequest=useRef(false);
  const missionFinishRequest=useRef(false);
  const [missionStarting,setMissionStarting]=useState(false);
  const [missionFinishing,setMissionFinishing]=useState(false);
  const [attachments, setAttachments] = useState<UiAttachment[]>([]);
  const [expenseEnabled, setExpenseEnabled] = useState(false);
  const [expenseAmount, setExpenseAmount] = useState("");
  const [workResult, setWorkResult] = useState("");
  const [workReport, setWorkReport] = useState("");
  const [followUpCategory, setFollowUpCategory] = useState("missing_documents");
  const [requestSupervisorAction, setRequestSupervisorAction] = useState(false);
  const [cancelStartOpen, setCancelStartOpen] = useState(false);
  const [cancelStartReason, setCancelStartReason] = useState("");
  const [cancelStartSaving, setCancelStartSaving] = useState(false);
  const [completionScore, setCompletionScore] = useState(12);
  const [completionPenalty, setCompletionPenalty] = useState(0);
  const [completionScoreNote, setCompletionScoreNote] = useState<string | null>(null);
  const [completionHasNextStep, setCompletionHasNextStep] = useState(false);
  const [dailySummary, setDailySummary] = useState<EmployeeDailySummary | null>(null);
  const [summaryConfirmed, setSummaryConfirmed] = useState(false);
  const [endWorkNote, setEndWorkNote] = useState("");
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [reportPeriod, setReportPeriod] = useState<"daily" | "weekly" | "monthly">("daily");
  const [detailReturnScreen, setDetailReturnScreen] = useState<"missions" | "report">("missions");
  const lastGpsSentAt = useRef(0);
  const gpsProblemReported = useRef(false);
  const [missionSnapshot, setMissionSnapshot] = useState<{accountId:string;items:UiMission[]}>({accountId:"",items:[]});
  const missions = missionSnapshot.accountId === employeeUserId ? missionSnapshot.items : [];
  const missionRevision = useRef(0);
  const missionRefresh = useRef<ReturnType<typeof createMissionRefresh<ApiMission[]>> | null>(null);
  const setMissions = useCallback((update:SetStateAction<UiMission[]>) => {
    missionRevision.current++;
    setMissionSnapshot(current => ({accountId:employeeUserId,items:typeof update === "function" ? update(current.accountId===employeeUserId?current.items:[]) : update}));
  }, [employeeUserId]);
  const refreshEmployeeMissions = useCallback(() => missionRefresh.current?.refresh() ?? Promise.resolve(), []);
  const [selectedMission, setSelectedMission] = useState<UiMission>(emptyMission);
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (contentRef.current) contentRef.current.scrollTop = 0; }, [screen, workStep]);
  const [missionEvents, setMissionEvents] = useState<ApiMissionEvent[]>([]);
  const [missionEventsLoading, setMissionEventsLoading] = useState(false);
  const [newReferrerName, setNewReferrerName] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newPriority, setNewPriority] = useState("normal");
  const [newDeadlineDate, setNewDeadlineDate] = useState("");
  const [newDeadlineTime, setNewDeadlineTime] = useState("");
  const [newMissionSaving, setNewMissionSaving] = useState(false);
  const newMissionSubmit = useRef(false);

  const notify = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(""), 2600);
  }, []);

  useEffect(() => {
    persistNavigation("employee", screen);
  }, [screen]);

  const syncQueued = useCallback(async () => {
    if (!employeeUserId) return { sent:0, remaining:0, conflicts:[], quarantined:[] };
    const result = await flushOutbox(employeeUserId);
    setPendingSync(result.remaining);
    setSyncConflicts(result.conflicts);
    setSyncQuarantined(result.quarantined);
    if (result.conflicts.length > 0) {
      setToast(result.conflicts[0].status === 409
        ? "یک تغییر آفلاین با اطلاعات جدید سرور تداخل دارد؛ اطلاعات حذف نشده و تا تصمیم شما دوباره ارسال نمی‌شود."
        : "سرور یک تغییر آفلاین را نپذیرفت؛ اطلاعات حذف نشده و برای بررسی شما محفوظ است.");
      return result;
    }
    if (result.sent > 0) {
      setToast(`${result.sent.toLocaleString("fa-IR")} مورد با سرور همگام شد`);
      window.setTimeout(() => setToast(""), 2600);
    }
    return result;
  }, [employeeUserId]);

  const loadEmployeeStatus = useCallback(async () => {
    const [workData, notificationData] = await Promise.all([
      api<ApiWorkState>("/api/work-sessions"),
      api<{unreadCount:number;openRequestCount:number}>("/api/notifications"),
    ]);
    setNotificationCounts({unread:notificationData.unreadCount,open:notificationData.openRequestCount});
    setWorking(Boolean(workData.current));
    syncNativeTracking(Boolean(workData.current), workData.current?.id ?? "");
    setWorkSessionId(workData.current?.id ?? null);
    setWorkSessionStartAt(workData.current?.startedAt ?? null);
    setTodayWorkSeconds(workData.today.activeSeconds ?? workData.today.activeMinutes * 60);
    setWorkMinutesSyncedAt(Date.now());
    setTodayFirstStartAt(workData.today.firstStartAt);
    setTodayLastEndAt(workData.today.lastEndAt);
    setTodayUnverifiedGpsMinutes(workData.today.unverifiedGpsMinutes);
    setTodayPendingCorrectionMinutes(workData.today.pendingCorrectionMinutes);
    if (workData.autoEnded) notify("۹ ساعت کار دارای GPS تکمیل شد و فعالیت به‌صورت سیستمی پایان یافت؛ برای اضافه‌کاری دوباره شروع فعالیت را بزنید");
  }, [notify]);

  const loadEmployeeData = useCallback(async () => {
    // Each result updates independently: an unrelated status error cannot hide
    // a successfully fetched mission, but explicit refresh still reports errors.
    await Promise.all([refreshEmployeeMissions(), loadEmployeeStatus()]);
  }, [refreshEmployeeMissions, loadEmployeeStatus]);

  const applyEmployeeMissions = useCallback((items:ApiMission[]) => {
    setMissions(items.map((mission) => ({
      ...mission,
      meta: `${mission.workflowType==="task_list"?`${Number(mission.tasks?.filter(task=>task.status!=="open").length??0).toLocaleString("fa-IR")} از ${Number(mission.tasks?.length??0).toLocaleString("fa-IR")} کار · ${mission.destinationName??"مقصد هنگام انجام ثبت می‌شود"}`:currentMissionStep(mission)?.destinationName ?? mission.destinationName ?? "مقصد هنگام انجام ثبت می‌شود"} · ${mission.deadline ?? "بدون مهلت"} · ثبت ${formatPersianDateTime(mission.createdAt)}`,
      type: mission.source === "employee" ? "خودم" : "مدیر",
      priority: mission.priority === "urgent" ? "فوری" : "عادی",
      backendStatus: mission.status,
      status: ["follow_up", "follow_up_pending"].includes(mission.status) ? "follow_up" : ["approved", "completed", "rejected", "cancelled"].includes(mission.status) ? "done" : ["revision","stage_waiting"].includes(mission.status) ? "open" : mission.status,
    })));
  }, [setMissions]);

  useEffect(() => {
    if (!signedIn || !employeeUserId) return;
    const refresh = createMissionRefresh<ApiMission[]>({
      revision: () => missionRevision.current,
      read: async signal => {
        const result = await api<{userId?:string;missions:ApiMission[]}>("/api/missions", {
          signal, cache:"no-store", headers:{"X-Tapra-User-Id":employeeUserId},
        });
        if (!Array.isArray(result.missions) || (result.userId !== undefined && result.userId !== employeeUserId)) throw new Error("پاسخ مأموریت‌ها معتبر نیست");
        return result.missions;
      },
      apply: applyEmployeeMissions,
    });
    missionRefresh.current = refresh;
    const update = () => { if (document.visibilityState !== "hidden" && navigator.onLine) void refresh.refresh().catch(() => undefined); };
    const onSignal = () => { if (document.visibilityState !== "hidden" && navigator.onLine) void refresh.signal().catch(() => undefined); };
    const notified = (event:Event) => { if ((event as CustomEvent<{userId?:string}>).detail?.userId === employeeUserId) onSignal(); };
    const initial = window.setTimeout(update, 0);
    const interval = window.setInterval(update, 10_000);
    window.addEventListener("focus", onSignal);
    window.addEventListener("online", onSignal);
    document.addEventListener("visibilitychange", onSignal);
    window.addEventListener("tapra-missions-changed", notified);
    return () => {
      refresh.dispose();
      if (missionRefresh.current === refresh) missionRefresh.current = null;
      window.clearTimeout(initial); window.clearInterval(interval);
      window.removeEventListener("focus", onSignal);
      window.removeEventListener("online", onSignal);
      document.removeEventListener("visibilitychange", onSignal);
      window.removeEventListener("tapra-missions-changed", notified);
    };
  }, [signedIn, employeeUserId, applyEmployeeMissions]);

  useEffect(() => {
    if (!signedIn || screen !== "missions") return;
    const timer = window.setTimeout(() => { void refreshEmployeeMissions().catch(() => undefined); }, 0);
    return () => window.clearTimeout(timer);
  }, [signedIn, screen, refreshEmployeeMissions]);

  const discardSyncConflict = useCallback(async () => {
    const conflict = syncConflicts[0];
    if (!conflict || !employeeUserId) return;
    const confirmed = window.confirm("این تغییر محلی با اطلاعات جدید سرور تداخل دارد. فقط همین تغییر محلی حذف شود و اطلاعات تازه سرور دریافت شود؟");
    if (!confirmed) return;
    try {
      await removeQueuedItem(conflict.queueId, employeeUserId);
      setSyncConflicts(current => current.filter(item => item.queueId !== conflict.queueId));
      await loadEmployeeData();
      const continued = await syncQueued();
      if (continued.conflicts.length === 0) notify("تغییر محلی ناسازگار حذف شد و همگام‌سازی ادامه یافت");
    } catch (error) {
      notify(error instanceof Error ? error.message : "حذف تغییر محلی یا ادامه همگام‌سازی ناموفق بود");
    }
  }, [employeeUserId, loadEmployeeData, notify, syncConflicts, syncQueued]);

  const refreshConflictServerData = useCallback(async () => {
    try {
      await loadEmployeeData();
      notify("اطلاعات جدید سرور دریافت شد؛ تغییر محلی تا تصمیم شما محفوظ و متوقف مانده است");
    } catch (error) {
      notify(error instanceof Error ? error.message : "دریافت اطلاعات جدید سرور ناموفق بود");
    }
  }, [loadEmployeeData, notify]);

  const reapplySyncConflict = useCallback(async () => {
    const conflict = syncConflicts[0];
    if (!conflict || !employeeUserId || !conflict.reapplyable) return;
    if (!window.confirm("نتیجه همین تسک روی آخرین نسخه سرور دوباره ثبت شود؟ نسخه قبلی حذف نمی‌شود و یک شناسه ثبت جدید ساخته خواهد شد.")) return;
    try {
      const match = conflict.url.match(/^\/api\/missions\/([^/]+)\/tasks\/([^/]+)$/);
      if (!match) throw new Error("مسیر تسک برای اعمال مجدد معتبر نیست");
      const missionData = await api<{missions:ApiMission[]}>("/api/missions");
      const mission = missionData.missions.find(item => item.id === decodeURIComponent(match[1]));
      const task = mission?.tasks?.find(item => item.id === decodeURIComponent(match[2]));
      if (!task) throw new Error("نسخه جدید این تسک در اطلاعات سرور پیدا نشد");
      await rebaseQueuedTaskResult(conflict.queueId, employeeUserId, task.version, createClientId());
      const continued = await syncQueued();
      await loadEmployeeData();
      if (continued.conflicts.length === 0) notify("نتیجه تسک روی نسخه جدید اعمال و همگام‌سازی ادامه یافت");
    } catch (error) {
      notify(error instanceof Error ? error.message : "اعمال مجدد نتیجه تسک ناموفق بود");
    }
  }, [employeeUserId, loadEmployeeData, notify, syncConflicts, syncQueued]);

  const claimLegacyOutboxItem = useCallback(async () => {
    const item = syncQuarantined[0];
    if (!item || !employeeUserId) return;
    if (!window.confirm("این تغییر از نسخه قدیمی برنامه شناسه حساب ندارد. فقط اگر مطمئن هستید متعلق به همین حساب است، آن را به حساب جاری نسبت دهید.")) return;
    try {
      await claimQuarantinedItem(item.queueId, employeeUserId);
      const result = await syncQueued();
      if (result.conflicts.length === 0) notify("تغییر قدیمی به حساب جاری نسبت داده شد و برای همگام‌سازی بررسی شد");
    } catch (error) {
      notify(error instanceof Error ? error.message : "تعیین تکلیف تغییر قدیمی ناموفق بود");
    }
  }, [employeeUserId, notify, syncQuarantined, syncQueued]);

  const discardLegacyOutboxItem = useCallback(async () => {
    const item = syncQuarantined[0];
    if (!item) return;
    if (!window.confirm("فقط همین تغییر قدیمی از روی این دستگاه حذف شود؟ اطلاعات موجود سرور تغییر نخواهد کرد.")) return;
    try {
      await removeQuarantinedItem(item.queueId);
      if (employeeUserId) {
        const state = await getOutboxState(employeeUserId);
        setPendingSync(state.ownedCount);
        setSyncQuarantined(state.quarantined);
      }
      notify("فقط همان تغییر قدیمی از قرنطینه حذف شد");
    } catch (error) {
      notify(error instanceof Error ? error.message : "حذف تغییر قدیمی ناموفق بود");
    }
  }, [employeeUserId, notify, syncQuarantined]);

  const loadDailySummary = async (period: "daily" | "weekly" | "monthly" = reportPeriod) => {
    setSummaryLoading(true);
    try {
      const [result, advisory] = await Promise.all([
        api<{summary:EmployeeDailySummary}>(`/api/employee/daily-summary?period=${period}`),
        api<ApiAdvisoryResponse>(`/api/insights/performance?period=${period}`).catch(()=>null),
      ]);
      const summary = { ...result.summary, advisoryInsights: advisory?.insights ?? null };
      setDailySummary(summary);
      setReportPeriod(period);
      return summary;
    } finally { setSummaryLoading(false); }
  };

  useEffect(() => {
    if (!signedIn) return;
    const timer = window.setTimeout(() => loadEmployeeData().catch((error) => notify(error.message)), 0);
    return () => window.clearTimeout(timer);
  }, [signedIn, loadEmployeeData, notify]);

  useEffect(() => {
    if (!working && selectedMission.backendStatus !== "in_progress") return;
    const timer = window.setInterval(() => setClockTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [working, selectedMission.backendStatus]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const nextDayKey = currentTehranDayKey();
      if (nextDayKey === displayDayKey) return;
      setDisplayDayKey(nextDayKey);
      setTodayWorkSeconds(0);
      setTodayUnverifiedGpsMinutes(0);
      setTodayPendingCorrectionMinutes(0);
      setTodayFirstStartAt(working ? new Date().toISOString() : null);
      setTodayLastEndAt(null);
      setWorkMinutesSyncedAt(Date.now());
      if (signedIn) loadEmployeeData().catch(() => undefined);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [displayDayKey, loadEmployeeData, signedIn, working]);

  useEffect(() => {
    if (!signedIn || !working) return;
    const timer = window.setInterval(() => loadEmployeeData().catch(() => undefined), 60_000);
    return () => window.clearInterval(timer);
  }, [signedIn, working, loadEmployeeData]);

  useEffect(() => {
    if (!signedIn || !working || !workSessionId) return;
    let active = true;
    const heartbeat = () => {
      if (!active || !navigator.onLine) return;
      api("/api/tracking/heartbeat", { method:"POST", body:JSON.stringify({ workSessionId }) }).catch(() => undefined);
    };
    const initial = window.setTimeout(heartbeat, 0);
    const timer = window.setInterval(heartbeat, 60_000);
    window.addEventListener("online", heartbeat);
    return () => {
      active = false;
      window.clearTimeout(initial);
      window.clearInterval(timer);
      window.removeEventListener("online", heartbeat);
    };
  }, [signedIn, working, workSessionId]);

  useEffect(() => {
    api<{user:{id:string;role:string;mustChangePassword:boolean;fullName:string;username:string;notificationEnabled:boolean}}>("/api/auth/me").then(({user})=>{
      if (user.role === "employee") {
        setNativeAuthenticatedUser(user.id); setEmployeeUserId(user.id); setSignedIn(true); setNeedsPasswordChange(user.mustChangePassword); setEmployeeDisplayName(user.fullName); setUsername(user.username); setEmployeeNotificationEnabled(user.notificationEnabled);
        getOutboxState(user.id).then(state=>{setPendingSync(state.ownedCount);setSyncQuarantined(state.quarantined)}).catch(()=>undefined);
      }
    }).catch(()=>undefined);
  }, []);

  useEffect(() => {
    if (!signedIn || !employeeUserId) return;
    const updateConnection = () => {
      const isOffline = !navigator.onLine;
      setOffline(isOffline);
      getOutboxState(employeeUserId).then(state=>{setPendingSync(state.ownedCount);setSyncQuarantined(state.quarantined)}).catch(() => undefined);
      if (!isOffline) syncQueued().catch(() => undefined);
    };
    const timer = window.setTimeout(updateConnection, 0);
    window.addEventListener("online", updateConnection);
    window.addEventListener("offline", updateConnection);
    return () => { window.clearTimeout(timer); window.removeEventListener("online", updateConnection); window.removeEventListener("offline", updateConnection); };
  }, [employeeUserId, signedIn, syncQueued]);

  useEffect(() => {
    if (!signedIn) return;
    let active = true;
    const recordConnectionState = async () => {
      const offlineAt = localStorage.getItem(OFFLINE_START_STORAGE_KEY);
      if (!navigator.onLine) {
        if (working && !offlineAt) localStorage.setItem(OFFLINE_START_STORAGE_KEY, new Date().toISOString());
        return;
      }
      if (!offlineAt || Number.isNaN(Date.parse(offlineAt))) return;
      const resumedAt = new Date().toISOString();
      const gapMinutes = Math.max(1, Math.round((Date.parse(resumedAt) - Date.parse(offlineAt)) / 60_000));
      try {
        const result = await sendJsonOrQueue(employeeUserId, "/api/integrity", "POST", { type:"device_offline", details:{ offlineAt, resumedAt, gapMinutes }, occurredAt:offlineAt });
        if (!active) return;
        localStorage.removeItem(OFFLINE_START_STORAGE_KEY);
        if (result.queued) setPendingSync(await getOutboxCount(employeeUserId).catch(()=>1));
      } catch { /* The timestamp remains stored and will be retried on the next online event. */ }
    };
    const timer = window.setTimeout(()=>recordConnectionState(),0);
    window.addEventListener("online", recordConnectionState);
    window.addEventListener("offline", recordConnectionState);
    return () => { active=false; window.clearTimeout(timer); window.removeEventListener("online",recordConnectionState); window.removeEventListener("offline",recordConnectionState); };
  }, [employeeUserId, signedIn, working]);

  useEffect(() => {
    if (!signedIn || !working) { const idleTimer = window.setTimeout(() => setGpsStatus("idle"), 0); return () => window.clearTimeout(idleTimer); }
    if (!navigator.geolocation) { const errorTimer = window.setTimeout(() => setGpsStatus("error"), 0); return () => window.clearTimeout(errorTimer); }
    let disposed = false;
    const timer = window.setTimeout(() => setGpsStatus("requesting"), 0);
    const watchId = navigator.geolocation.watchPosition(async (position) => {
      if (disposed) return;
      window.clearTimeout(timer);
      const recordedAt = browserFixTime(position.timestamp);
      if (!recordedAt) { setGpsStatus("error"); setLatestGps(null); return; }
      setGpsStatus("active");
      setGpsAccuracy(Math.round(position.coords.accuracy));

      setLatestGps({ latitude:position.coords.latitude, longitude:position.coords.longitude, accuracy:position.coords.accuracy, recordedAt });
      gpsProblemReported.current = false;
      if (isNativeAndroidApp()) return;
      if (Date.now() - lastGpsSentAt.current < 15_000) return;
      lastGpsSentAt.current = Date.now();
      const point = {
        clientEventId: createClientId(), workSessionId:workSessionId ?? undefined, latitude: position.coords.latitude, longitude: position.coords.longitude,
        accuracy: position.coords.accuracy, altitude: position.coords.altitude, speed: position.coords.speed,
        heading: position.coords.heading, recordedAt,
      };
      const result = await sendJsonOrQueue<{autoEnded:boolean;endedAt:string|null}>(employeeUserId, "/api/locations", "POST", { points: [point] }).catch(() => ({ queued: true as const, data: undefined }));
      if (result.queued) setPendingSync(await getOutboxCount(employeeUserId).catch(() => 1));
      if (result.data?.autoEnded) {
        setWorking(false); setWorkSessionStartAt(null); setWorkSessionId(null); setTodayLastEndAt(result.data.endedAt ?? new Date().toISOString());
        syncNativeTracking(false);
        notify("۹ ساعت کار دارای GPS تکمیل شد؛ پایان فعالیت به‌صورت خودکار ثبت شد. برای اضافه‌کاری دوباره شروع کنید");
        await loadEmployeeData().catch(() => undefined);
      }
    }, async (error) => {
      if (disposed) return;
      window.clearTimeout(timer);
      const denied = error.code === error.PERMISSION_DENIED;
      setGpsStatus(denied ? "denied" : "error");
      if (!gpsProblemReported.current) {
        gpsProblemReported.current = true;
        await sendJsonOrQueue(employeeUserId, "/api/integrity", "POST", { type: denied ? "gps_permission_denied" : "gps_unavailable", details: { code: error.code, message: error.message }, occurredAt: new Date().toISOString() }).catch(() => undefined);
        setPendingSync(await getOutboxCount(employeeUserId).catch(() => 0));
      }
    }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20_000 });
    return () => { disposed = true; window.clearTimeout(timer); navigator.geolocation.clearWatch(watchId); };
  }, [employeeUserId, signedIn, working, workSessionId, loadEmployeeData, notify]);

  const addMission = async (e: FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || newMissionSubmit.current) return;
    newMissionSubmit.current = true;
    setNewMissionSaving(true);
    try {
      await api("/api/missions", { method: "POST", headers: { "X-Tapra-User-Id": employeeUserId }, body: JSON.stringify({ title: newTitle, description:newDescription, referrerName: newReferrerName.trim() || null, priority:newPriority, deadlineDate:newDeadlineDate||null, deadlineTime:newDeadlineTime||null }) });
      setNewReferrerName("");
      setNewTitle("");
      setNewDescription("");setNewPriority("normal");setNewDeadlineDate("");setNewDeadlineTime("");
      setScreen("missions");
      try { await loadEmployeeData(); notify("مأموریت جدید در سرور ثبت شد"); }
      catch { notify("مأموریت ثبت شد، ولی تازه‌سازی فهرست ناموفق بود؛ دوباره مأموریت نسازید."); }
    } catch (error) { notify(error instanceof Error ? error.message : "ثبت مأموریت ناموفق بود"); }
    finally { newMissionSubmit.current=false;setNewMissionSaving(false); }
  };

  const prepareMissionWork = (mission: UiMission) => {
    const step = currentMissionStep(mission);
    setSelectedMission(mission);
    setWorkResult("");
    setWorkReport("");
    setFollowUpCategory("missing_documents");
    setRequestSupervisorAction(false);
    setAttachments([]);
    setExpenseEnabled(false);
    setExpenseAmount("");
    setCompletionScore(12);
    setCompletionPenalty(0);
    setCompletionScoreNote(null);
    setCompletionHasNextStep(false);
    setDestinationName(step?.destinationName?.trim() || mission.destinationName?.trim() || step?.title || mission.title);
    setScreen("work");
    setWorkStep(missionWorkEntryStep(mission));
  };

  const updateMissionTask = (updatedTask:ApiMissionTask) => {
    const update=(mission:UiMission):UiMission=>({...mission,tasks:mission.tasks?.map(task=>task.id===updatedTask.id?updatedTask:task)});
    setSelectedMission(current=>update(current));
    setMissions(current=>current.map(mission=>mission.id===selectedMission.id?update(mission):mission));
  };

  const visitGps = isVisitFix(latestGps, workSessionStartAt, clockTick) ? latestGps : null;
  const registerDestination = async () => {
    if(destinationRequest.current)return;
    if (!working) return notify("برای ثبت مقصد، ابتدا فعالیت روزانه را شروع کنید");
    if (!isVisitFix(latestGps, workSessionStartAt)) return notify("برای ثبت مقصد منتظر دریافت موقعیت تازه در همین نوبت بمانید");
    if (destinationName.trim().length < 2) return notify("نام یا آدرس مقصد را وارد کنید");
    destinationRequest.current=true;setDestinationSaving(true);
    try {
      const result = await sendJsonOrQueue<{destination:{registeredAt?:string}}>(employeeUserId, "/api/destinations", "POST", { missionId:String(selectedMission.id), destinationName:destinationName.trim(), ...latestGps });
      const registeredAt=result.data?.destination.registeredAt??new Date().toISOString();
      const updatedMission = { ...selectedMission, destinationName:destinationName.trim(), destinationRegisteredAt:registeredAt,
        steps:selectedMission.steps?.map(step=>step.stepNo===Number(selectedMission.currentStepNo??1)?{...step,status:"arrived",arrivedAt:registeredAt}:step) };
      setSelectedMission(updatedMission);
      setMissions(current=>current.map(mission=>mission.id===selectedMission.id ? updatedMission : mission));
      setWorkStep(1);
      if (result.queued) {
        setPendingSync(await getOutboxCount(employeeUserId));
        notify("مقصد روی گوشی ذخیره شد و پس از اتصال روی نقشه مدیر پین می‌شود");
      } else notify("مقصد ثبت شد و با شماره روزانه روی نقشه مدیر قرار گرفت");
    } catch (error) { notify(error instanceof Error ? error.message : "ثبت مقصد ناموفق بود"); }
    finally { destinationRequest.current=false;setDestinationSaving(false); }
  };

  const startMission = async (mission: UiMission) => {
    if(missionStartRequest.current)return;
    if (!working) return notify("برای شروع کار روی مأموریت، ابتدا فعالیت روزانه را شروع کنید");
    const step = currentMissionStep(mission);
    if (mission.backendStatus !== "in_progress" && (!step || Boolean(step.requiresLocation)) && (!latestGps || Date.now() - Date.parse(latestGps.recordedAt) > 2 * 60_000)) return notify("برای ثبت نقطه شروع، منتظر موقعیت تازه GPS بمانید و دوباره بزنید");
    missionStartRequest.current=true;setMissionStarting(true);
    try {
      const result = mission.backendStatus !== "in_progress"
        ? await api<{mission:{id:string;status:string;startedAt:string;tasks?:ApiMissionTask[]}}> (`/api/missions/${mission.id}/start`, { method:"POST", headers:{"X-Tapra-User-Id":employeeUserId}, body:JSON.stringify({location:latestGps}) })
        : null;
      const startedMission = { ...mission, backendStatus:"in_progress", status:"in_progress", startedAt: result?.mission.startedAt ?? mission.startedAt ?? new Date().toISOString(), completedAt:null,
        destinationRegisteredAt:mission.backendStatus==="in_progress"?mission.destinationRegisteredAt:null,
        steps:mission.steps?.map(item=>item.stepNo===Number(mission.currentStepNo??1)&&mission.backendStatus!=="in_progress"?{...item,status:"in_progress",startedAt:item.startedAt??result?.mission.startedAt??new Date().toISOString()}:item),
        tasks:result?.mission.tasks ?? mission.tasks?.map(task=>mission.backendStatus==="follow_up"&&task.status==="follow_up"?{...task,status:"open",result:null,report:null,completedAt:null}:task) };
      setMissions(current => current.map(item => item.id === mission.id ? startedMission : item));
      prepareMissionWork(startedMission);
      notify(mission.backendStatus === "in_progress" ? "ادامه مأموریت" : "مأموریت شروع شد و ویرایش آن قفل شد");
    } catch (error) { notify(error instanceof Error ? error.message : "شروع مأموریت ناموفق بود"); }
    finally { missionStartRequest.current=false;setMissionStarting(false); }
  };

  const cancelMissionStart = async () => {
    if (!selectedMission.id || selectedMission.backendStatus !== "in_progress") return;
    if (cancelStartReason.trim().length < 3) return notify("علت انصراف از شروع را بنویسید");
    const cancellation = missionStartCancellationState(selectedMission.startedAt);
    if (!cancellation.allowed) return notify("مهلت ۵ دقیقه‌ای انصراف از شروع تمام شده است");
    setCancelStartSaving(true);
    try {
      const result = await api<{ mission: { status: string; startedAt: null } }>(`/api/missions/${selectedMission.id}/start`, {
        method: "DELETE",
        body: JSON.stringify({ reason: cancelStartReason.trim(), location: latestGps }),
      });
      const restoredTab = result.mission.status === "follow_up" ? "follow_up" : "open";
      setCancelStartOpen(false);
      setCancelStartReason("");
      setMissionTab(restoredTab);
      setScreen("missions");
      await loadEmployeeData();
      notify("شروع مأموریت لغو شد؛ دلیل آن در سابقه مدیریتی ثبت گردید");
    } catch (error) { notify(error instanceof Error ? error.message : "انصراف از شروع مأموریت ناموفق بود"); }
    finally { setCancelStartSaving(false); }
  };

  const reportMissionWithoutStart = (mission: UiMission) => {
    if (!working) return notify("برای ثبت مقصد و نتیجه، ابتدا فعالیت روزانه را شروع کنید");
    if (!mission.startedAt && mission.backendStatus !== "in_progress" && !window.confirm("شروع این مأموریت ثبت نشده است. اگر از این مسیر آن را پایان دهید، طبق قانون فعلی ۳ امتیاز کسر می‌شود. با آگاهی از این موضوع ادامه می‌دهید؟")) return;
    prepareMissionWork(mission);
    if (!mission.startedAt && mission.backendStatus !== "in_progress") {
      notify("هشدار: اگر این مأموریت را بدون ثبت «شروع کار» پایان دهید، ۳ امتیاز کسر می‌شود");
    }
  };

  const finishWork = async () => {
    if(missionFinishRequest.current)return;
    if (!workResult) return notify("انتخاب نتیجه الزامی است");
    if (!latestGps || Date.now() - Date.parse(latestGps.recordedAt) > 2 * 60_000) return notify("برای ثبت نقطه پایان، منتظر موقعیت تازه GPS بمانید و دوباره بزنید");
    missionFinishRequest.current=true;setMissionFinishing(true);
    try {
      const predictedPenalty = selectedMission.startedAt || selectedMission.backendStatus === "in_progress" ? 0 : 3;
      const result = await sendJsonOrQueue<{mission:{status:string;needsFollowUp:boolean;requestSupervisorAction:boolean;followUpRequestId?:string|null;scorePending:number;scoreConfirmed:number;scorePenalty:number;scoreNote:string|null;completedWithoutStart:boolean;hasNextStep?:boolean;currentStepNo?:number}}>(employeeUserId, `/api/missions/${selectedMission.id}/complete`, "POST", { destinationName: destinationName.trim() || selectedMission.destinationName || "مقصد ثبت‌شده", result: workResult, report: workReport.trim(), expenseAmount: expenseEnabled ? parseExpenseAmount(expenseAmount) : 0, endLocation:latestGps, requestSupervisorAction:workResult !== "انجام شد" && requestSupervisorAction, followUpCategory });
      const penalty = Number(result.data?.mission.scorePenalty ?? predictedPenalty);
      const hasNextStep = Boolean(result.data?.mission.hasNextStep);
      const score = hasNextStep ? 0 : Number(result.data?.mission.scorePending || result.data?.mission.scoreConfirmed || Math.max(0, 12 - penalty));
      const scoreNote = result.data?.mission.scoreNote ?? (penalty ? "۳ امتیاز کسر شد؛ شروع کار روی مأموریت ثبت نشده بود." : null);
      setCompletionPenalty(penalty);
      setCompletionScore(score);
      setCompletionScoreNote(scoreNote);
      setCompletionHasNextStep(hasNextStep);
      setWorkStep(4);
      if (result.queued) {
        setPendingSync(await getOutboxCount(employeeUserId));
        notify(penalty ? "گزارش ذخیره شد؛ به علت نزدن شروع کار، ۳ امتیاز کسر خواهد شد" : "گزارش روی گوشی ذخیره شد و پس از اتصال ارسال می‌شود");
      } else {
        await loadEmployeeData();
        notify(penalty ? "۳ امتیاز کسر شد؛ چون شروع کار روی این مأموریت ثبت نشده بود" : workResult !== "انجام شد" ? "نتیجه ثبت شد و مأموریت وارد پیگیری مجدد شد" : selectedMission.source === "employee" || selectedMission.type === "خودم" ? "گزارش برای تأیید سرپرست ارسال شد" : "مأموریت با موفقیت انجام شد");
      }
    } catch (error) { notify(error instanceof Error ? error.message : "ارسال گزارش ناموفق بود"); }
    finally { missionFinishRequest.current=false;setMissionFinishing(false); }
  };

  const startNextMissionStep = async () => {
    if(missionStartRequest.current)return;
    const nextStepNo = Number(selectedMission.currentStepNo ?? 1) + 1;
    const nextStep = selectedMission.steps?.find(step=>Number(step.stepNo)===nextStepNo);
    if (!working) return notify("برای شروع مرحله بعدی، فعالیت روزانه باید روشن باشد");
    if ((!nextStep || Boolean(nextStep.requiresLocation)) && (!latestGps || Date.now()-Date.parse(latestGps.recordedAt)>2*60_000)) return notify("برای شروع مرحله بعدی منتظر GPS تازه بمانید");
    missionStartRequest.current=true;setMissionStarting(true);
    try {
      const result = await api<{mission:{startedAt:string}}>(`/api/missions/${selectedMission.id}/start`,{method:"POST",headers:{"X-Tapra-User-Id":employeeUserId},body:JSON.stringify({location:latestGps})});
      const updated:UiMission={...selectedMission,currentStepNo:nextStepNo,backendStatus:"in_progress",status:"in_progress",steps:selectedMission.steps?.map(step=>step.stepNo===nextStepNo?{...step,status:"in_progress",startedAt:step.startedAt??result.mission.startedAt}:step)};
      setMissions(current=>current.map(item=>item.id===updated.id?updated:item));
      prepareMissionWork(updated);
      notify(`مرحله ${nextStepNo.toLocaleString("fa-IR")} شروع شد`);
    } catch(error){notify(error instanceof Error?error.message:"شروع مرحله بعدی ناموفق بود")}
    finally { missionStartRequest.current=false;setMissionStarting(false); }
  };

  const uploadAttachments = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (!selectedFiles.length) return;
    const validFiles = selectedFiles.filter(file => ["image/jpeg", "image/png", "application/pdf"].includes(file.type) && file.size > 0 && file.size <= 10 * 1024 * 1024);
    if (validFiles.length !== selectedFiles.length) notify("فایل‌های نامعتبر حذف شدند؛ فقط JPG، PNG یا PDF تا ۱۰ مگابایت مجاز است");
    const pendingFiles = validFiles.map(file => ({ file, item: { localId: createClientId(), name: file.name, state: "uploading" as const } }));
    setAttachments(current => [...current, ...pendingFiles.map(entry => entry.item)]);
    for (const entry of pendingFiles) {
      try {
        const result = await sendFileOrQueue<{attachment:{id:string}}>(employeeUserId, "/api/attachments", { missionId: String(selectedMission.id) }, entry.file);
        setAttachments(current => current.map(item => item.localId === entry.item.localId ? { ...item, state: result.queued ? "queued" : "uploaded", serverId: result.data?.attachment.id, queueId: result.queueId } : item));
      } catch {
        setAttachments(current => current.map(item => item.localId === entry.item.localId ? { ...item, state: "error" } : item));
      }
    }
    setPendingSync(await getOutboxCount(employeeUserId).catch(() => 0));
    notify(validFiles.length > 1 ? `${validFiles.length.toLocaleString("fa-IR")} مدرک اضافه شد` : validFiles.length === 1 ? "مدرک اضافه شد" : "مدرک معتبری انتخاب نشد");
  };

  const removeAttachment = async (attachment: UiAttachment) => {
    if (attachment.state === "uploading") return notify("تا پایان بارگذاری این فایل صبر کنید");
    try {
      if (attachment.state === "queued" && attachment.queueId) await removeQueuedItem(attachment.queueId, employeeUserId);
      if (attachment.state === "uploaded" && attachment.serverId) await api(`/api/attachments/${attachment.serverId}`, { method:"DELETE" });
      setAttachments(current => current.filter(item => item.localId !== attachment.localId));
      setPendingSync(await getOutboxCount(employeeUserId).catch(() => 0));
      notify("مدرک حذف شد");
    } catch (error) { notify(error instanceof Error ? error.message : "حذف مدرک ناموفق بود"); }
  };

  const signIn = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const result = await api<{ user: { id:string;role: string; mustChangePassword: boolean; fullName: string; username:string;notificationEnabled:boolean } }>("/api/auth/login", { method: "POST", body: JSON.stringify({ username, password }) });
      if (result.user.role !== "employee") { await detachPushDevice(); await api("/api/auth/logout",{method:"POST"}); clearNativeAuthenticatedUser(); throw new Error("این حساب برای پنل کارمند نیست."); }
      setNativeAuthenticatedUser(result.user.id);
      setEmployeeUserId(result.user.id);
      setSignedIn(true);
      setNeedsPasswordChange(result.user.mustChangePassword);
      setEmployeeDisplayName(result.user.fullName);
      setUsername(result.user.username);
      setEmployeeNotificationEnabled(result.user.notificationEnabled);
      const outboxState = await getOutboxState(result.user.id).catch(()=>({ownedCount:0,quarantined:[]}));
      setPendingSync(outboxState.ownedCount);
      setSyncQuarantined(outboxState.quarantined);
      setSyncConflicts([]);
      setPassword("");
      setScreen("home");
      setLoginError("");
    } catch (error) { setLoginError(error instanceof Error ? error.message : "ورود ناموفق بود"); }
  };

  const openMissionDetail = (mission: UiMission | ApiMission, returnScreen: "missions" | "report" = "missions") => {
    setSelectedMission(mission as UiMission);
    setMissionEvents([]);
    setMissionEventsLoading(true);
    setCancelStartOpen(false);
    setCancelStartReason("");
    setDetailReturnScreen(returnScreen);
    setScreen("mission-detail");
    api<{events:ApiMissionEvent[]}>(`/api/missions/${mission.id}/events`).then(result=>setMissionEvents(result.events)).catch(error=>notify(error instanceof Error ? error.message : "دریافت سابقه مأموریت ناموفق بود")).finally(()=>setMissionEventsLoading(false));
  };

  const openMyReport = async () => {
    setScreen("report");
    await loadDailySummary().catch(error => notify(error instanceof Error ? error.message : "دریافت گزارش امروز ناموفق بود"));
  };

  const openEndReview = async () => {
    setSummaryConfirmed(false);
    setEndWorkNote("");
    setScreen("end-review");
    await loadDailySummary("daily").catch(error => { setScreen("home"); notify(error instanceof Error ? error.message : "دریافت گزارش پایان کار ناموفق بود"); });
  };

  const captureFreshGps = async (forVisit = false) => {
    if (!forVisit && latestGps && Date.now() - Date.parse(latestGps.recordedAt) <= 60_000 && latestGps.accuracy <= 100) return latestGps;
    if (!navigator.geolocation) throw new Error("GPS در این دستگاه در دسترس نیست");
    if (!window.isSecureContext) throw new Error("برای دریافت GPS باید سامانه با اتصال امن HTTPS باز شود");
    setGpsStatus("requesting");
    return await new Promise<{latitude:number;longitude:number;accuracy:number;recordedAt:string}>((resolve, reject) => {
      let settled = false;
      let bestAccuracy: number | null = null;
      const finish = (action: () => void) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(waitTimer);
        navigator.geolocation.clearWatch(watchId);
        action();
      };
      const watchId = navigator.geolocation.watchPosition(position => {
        const recordedAt = browserFixTime(position.timestamp);
        if (!recordedAt || (forVisit && !isVisitFix({recordedAt, accuracy:position.coords.accuracy}, workSessionStartAt))) return;
        const location = { latitude:position.coords.latitude, longitude:position.coords.longitude, accuracy:position.coords.accuracy, recordedAt };
        bestAccuracy = bestAccuracy === null ? location.accuracy : Math.min(bestAccuracy, location.accuracy);
        setGpsAccuracy(Math.round(bestAccuracy));
        if (location.accuracy > 100) return;
        setLatestGps(location); setGpsStatus("active");
        finish(() => resolve(location));
      }, error => {
        if (error.code !== error.PERMISSION_DENIED) return;
        setGpsStatus("denied");
        finish(() => reject(new Error("مجوز GPS مسدود است؛ دسترسی Location را روی Allow و Precise قرار دهید")));
      }, { enableHighAccuracy:true, maximumAge:forVisit ? 0 : 30_000, timeout:45_000 });
      const waitTimer = window.setTimeout(() => {
        setGpsStatus("error");
        finish(() => reject(new Error(bestAccuracy !== null
          ? `بهترین دقت GPS ${Math.round(bestAccuracy).toLocaleString("fa-IR")} متر بود؛ برای شروع باید دقت به ۱۰۰ متر یا کمتر برسد`
          : "تا ۴۵ ثانیه موقعیت GPS دریافت نشد؛ Location و حالت دقت بالا را بررسی کنید")));
      }, 46_000);
    });
  };

  const toggleWork = async () => {
    if (working) return openEndReview();
    if (workToggleBusy) return;
    if (!ensureNativeBackgroundTrackingReady()) {
      notify("برای شروع فعالیت، مصرف باتری برنامه راهکار را روی «بدون محدودیت» یا «Allow» قرار دهید و دوباره شروع فعالیت را بزنید");
      return;
    }
    setWorkToggleBusy(true);
    try {
      const location = await captureFreshGps();
      const clientSessionId = createClientId();
      const result = await sendJsonOrQueue<{session:{id:string;startedAt:string;workType?:string}}>(employeeUserId, "/api/work-sessions", "POST", { action: "start", clientSessionId, location });
      const startedAt = result.data?.session.startedAt ?? new Date().toISOString();
      const sessionId = result.data?.session.id ?? clientSessionId;
      setWorking(true); setWorkSessionStartAt(startedAt); setWorkSessionId(sessionId); setTodayFirstStartAt(current=>current ?? startedAt); setTodayLastEndAt(null); setClockTick(Date.now()); setWorkMinutesSyncedAt(Date.now());
      syncNativeTracking(true, sessionId);
      setPendingSync(await getOutboxCount(employeeUserId).catch(() => 0));
      notify(result.queued ? "شروع فعالیت همراه GPS روی گوشی ذخیره شد" : result.data?.session.workType === "overtime" ? "اضافه‌کاری و ثبت GPS آغاز شد" : "فعالیت و ثبت GPS آغاز شد");
    } catch (error) { notify(error instanceof Error ? error.message : "عملیات ناموفق بود"); }
    finally { setWorkToggleBusy(false); }
  };

  const submitMissedStart = async (event: FormEvent) => {
    event.preventDefault();
    if (!missedStartTime) return notify("ساعت شروع فراموش‌شده را انتخاب کنید");
    if (missedStartReason.trim().length < 10) return notify("دلیل خوداظهاری را کامل‌تر بنویسید");
    if (!ensureNativeBackgroundTrackingReady()) {
      notify("برای شروع فعالیت، مصرف باتری برنامه راهکار را روی «بدون محدودیت» یا «Allow» قرار دهید و دوباره تلاش کنید");
      return;
    }
    setMissedStartSaving(true);
    try {
      const location = await captureFreshGps();
      const result = await api<{correction:{claimedMinutes:number;scorePenalty:number};session:{id:string;startedAt:string;workType:string}}>("/api/work-sessions", { method:"POST", body:JSON.stringify({ action:"self_report_start", startTime:missedStartTime, reason:missedStartReason.trim(), location }) });
      setWorking(true); setWorkSessionStartAt(result.session.startedAt); setWorkSessionId(result.session.id); setWorkMinutesSyncedAt(Date.now()); setTodayFirstStartAt(current=>current ?? result.session.startedAt); setTodayLastEndAt(null);
      syncNativeTracking(true, result.session.id);
      setMissedStartOpen(false); setMissedStartTime(""); setMissedStartReason("");
      await loadEmployeeData();
      notify(`${result.correction.claimedMinutes.toLocaleString("fa-IR")} دقیقه خوداظهاری با کسر ${result.correction.scorePenalty.toLocaleString("fa-IR")} امتیاز، در انتظار تأیید سرپرست ثبت شد`);
    } catch (error) { notify(error instanceof Error ? error.message : "ثبت خوداظهاری ناموفق بود"); }
    finally { setMissedStartSaving(false); }
  };

  const confirmEndWork = async () => {
    if (!dailySummary || !summaryConfirmed) return notify("ابتدا تأیید کنید که فهرست فعالیت‌های امروز را بررسی کرده‌اید");
    if (endWorkNote.trim().length < 3) return notify("ثبت توضیحات پایان فعالیت الزامی است");
    try {
      const endTime = new Date().toISOString();
      const location = latestGps && Date.now() - Date.parse(latestGps.recordedAt) <= 2 * 60_000 && latestGps.accuracy <= 100 ? latestGps : null;
      const result = await sendJsonOrQueue<{session:{endedAt:string};today?:{activeSeconds:number;activeMinutes:number;unverifiedGpsMinutes:number};gpsWarning?:boolean;deductedMinutes?:number}>(employeeUserId, "/api/work-sessions", "POST", { action:"end", endTime, confirmDailySummary:true, confirmedMissionIds:dailySummary.confirmationMissionIds, endNote:endWorkNote.trim(), location });
      setWorking(false); setWorkSessionStartAt(null); setWorkSessionId(null); setTodayLastEndAt(result.data?.session.endedAt ?? endTime); setTodayWorkSeconds(result.data?.today?.activeSeconds ?? (result.data?.today?.activeMinutes ?? dailySummary.activeMinutes) * 60); setTodayUnverifiedGpsMinutes(result.data?.today?.unverifiedGpsMinutes ?? dailySummary.unverifiedGpsMinutes); setWorkMinutesSyncedAt(Date.now()); setSummaryConfirmed(false); setEndWorkNote(""); setScreen("home");
      syncNativeTracking(false);
      setPendingSync(await getOutboxCount(employeeUserId));
      if (!result.queued) await loadEmployeeData();
      notify(result.queued ? "زمان پایان فعالیت روی گوشی ذخیره شد و پس از اتصال همگام می‌شود" : result.data?.gpsWarning ? "فعالیت پایان یافت؛ موقعیت پایان در دسترس نبود و برای بررسی ثبت شد" : "گزارش امروز تأیید و فعالیت پایان یافت");
    } catch (error) {
      if (error instanceof Error && error.message.includes("تغییر کرده")) await loadDailySummary().catch(() => undefined);
      notify(error instanceof Error ? error.message : "پایان فعالیت ناموفق بود");
    }
  };

  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (newPassword !== confirmNewPassword) { setLoginError("تکرار رمز جدید یکسان نیست."); return; }
    try {
      await api("/api/auth/change-password", {method:"POST",body:JSON.stringify({newPassword,confirmPassword:confirmNewPassword})});
      setNeedsPasswordChange(false);setNewPassword("");setConfirmNewPassword("");setLoginError("");notify("رمز شما با موفقیت تغییر کرد و ورود شما حفظ شد");
    } catch (error) { setLoginError(error instanceof Error ? error.message : "تغییر رمز ناموفق بود"); }
  };

  const retryGpsNow = async () => {
    if (gpsRetrying) return;
    setGpsRetrying(true);
    try {
      await captureFreshGps(screen === "work" && workStep === 0);
      notify("موقعیت GPS با موفقیت دریافت شد");
    } catch (error) {
      notify(error instanceof Error ? error.message : "دریافت GPS ناموفق بود؛ دسترسی موقعیت مرورگر را بررسی کنید");
    } finally {
      setGpsRetrying(false);
    }
  };

  const activeMissionCount = missions.filter(mission => mission.backendStatus === "in_progress").length;
  const employeeSortedMissions=[...missions].sort((a,b)=>{
    if(employeeMissionSort==="newest")return Date.parse(b.createdAt??"")-Date.parse(a.createdAt??"");
    if(employeeMissionSort==="deadline"){
      const aDeadline=a.deadlineAt?Date.parse(a.deadlineAt):Number.POSITIVE_INFINITY;
      const bDeadline=b.deadlineAt?Date.parse(b.deadlineAt):Number.POSITIVE_INFINITY;
      return aDeadline-bDeadline||Date.parse(b.createdAt??"")-Date.parse(a.createdAt??"");
    }
    return executionRankSortValue(a.executionRank)-executionRankSortValue(b.executionRank)||Date.parse(b.createdAt??"")-Date.parse(a.createdAt??"");
  });
  const homePriorityQueue = employeeSortedMissions
    .filter(m => ["in_progress", "open", "follow_up"].includes(m.status) && m.backendStatus !== "follow_up_pending")
    .sort((a, b) => (a.backendStatus === "in_progress" ? 0 : 1) - (b.backendStatus === "in_progress" ? 0 : 1) || executionRankSortValue(a.executionRank) - executionRankSortValue(b.executionRank))
    .slice(0, 3);
  const requiresArrival = Boolean(currentMissionStep(selectedMission)?.requiresLocation ?? true);
  const employeeSearchNormalized = employeeMissionSearch.trim().toLowerCase();
  const visibleEmployeeMissions = employeeSortedMissions.filter(m => {
    if (m.status !== missionTab) return false;
    if (!employeeSearchNormalized) return true;
    return [m.title, m.description, m.destinationName, m.referrerName].some(v => String(v ?? "").toLowerCase().includes(employeeSearchNormalized));
  });
  const selectedStartCancellation = missionStartCancellationState(selectedMission.startedAt, clockTick);
  const cancellationRemainingSeconds = Math.ceil(selectedStartCancellation.remainingMs / 1000);

  if (!signedIn) {
    return (
      <main className="employee-stage login-stage" dir="rtl">
        <div className="employee-context context-right login-context">
          <span className="eyebrow">ورود امن کارمند</span>
          <h2>دسترسی را مدیر می‌سازد؛ کارمند فقط وارد می‌شود</h2>
          <p>نام کاربری و رمز موقت توسط مدیر تحویل می‌شود. در نسخه نهایی، کارمند هنگام اولین ورود رمز خود را تغییر می‌دهد.</p>
        </div>
        <section className="phone-shell login-shell" aria-label="ورود کارمند">
          <div className="phone-status"><span>۹:۴۱</span><span className="phone-island" /><span>▂ ▅ ◉</span></div>
          <div className="login-screen">
            <div className="login-brand"><span className="brand-mark">ر</span><b>راهکار</b><small>مدیریت عملیات میدانی</small></div>
            <div className="login-copy"><h1>ورود به پنل کارمند</h1><p>اطلاعاتی که مدیر برای شما ساخته است وارد کنید.</p></div>
            <form onSubmit={signIn}>
              <label>نام کاربری<input aria-label="نام کاربری" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" /></label>
              <label>رمز عبور<input aria-label="رمز عبور" value={password} onChange={(e) => setPassword(e.target.value)} type="password" autoComplete="current-password" /></label>
              <div className="login-options"><label><input type="checkbox" defaultChecked /> مرا به خاطر بسپار</label><button type="button" onClick={() => setLoginError("برای بازنشانی رمز عبور، با مدیر یا سرپرست خود تماس بگیرید تا رمز موقت جدید بسازد.")}>رمز را فراموش کرده‌ام</button></div>
              {loginError && <div className="login-error" role="alert">! {loginError}</div>}
              <button className="primary-wide" type="submit">ورود به پنل</button>
            </form>
            <p className="login-help">برای دریافت دسترسی با سرپرست خود تماس بگیرید.</p>
          </div>
        </section>
        <div className="employee-context context-left login-context"><span className="eyebrow">قاعده دسترسی</span><div className="access-rules"><span><i>۱</i>ساخت حساب توسط مدیر</span><span><i>۲</i>تحویل رمز موقت</span><span><i>۳</i>ورود و تغییر رمز</span></div></div>
      </main>
    );
  }

  if (needsPasswordChange) return <main className="employee-stage login-stage" dir="rtl"><section className="phone-shell login-shell"><div className="phone-status"><span>۹:۴۱</span><span className="phone-island" /><span>▂ ▅ ◉</span></div><div className="login-screen"><div className="login-brand"><span className="brand-mark">ر</span><b>راهکار</b><small>امنیت حساب</small></div><div className="login-copy"><h1>رمز موقت را تغییر دهید</h1><p>برای ادامه، یک رمز شخصی و جدید انتخاب کنید.</p></div><form onSubmit={changePassword}><label>رمز جدید<input type="password" value={newPassword} onChange={e=>setNewPassword(e.target.value)} autoComplete="new-password" placeholder="حداقل ۴ کاراکتر؛ حرف یا عدد یا ترکیب آن‌ها" /></label><label>تکرار رمز جدید<input type="password" value={confirmNewPassword} onChange={e=>setConfirmNewPassword(e.target.value)} autoComplete="new-password" placeholder="رمز جدید را دوباره وارد کنید" /></label>{loginError&&<div className="login-error">! {loginError}</div>}<button className="primary-wide" type="submit">ثبت رمز جدید و ادامه</button></form><div className="security-note"><Icon>◇</Icon><p><b>رمز در پایگاه داده به‌صورت هش‌شده ذخیره می‌شود</b><small>مدیر بعداً رمز شخصی شما را نمی‌بیند.</small></p></div></div></section></main>;

  return (
    <main className="employee-stage" dir="rtl">
      <PushNotificationBootstrap active={signedIn && Boolean(employeeUserId)} userId={employeeUserId} onMessage={notify} nativeOnly={false} />
      <div className="employee-context context-right">
        <span className="eyebrow">اپ میدانی</span>
        <h2>سریع، روشن و بدون حواس‌پرتی</h2>
        <p>کارمند فقط عملیات روزمره را می‌بیند. مسیر و سابقه مکان روی نقشه فقط برای مدیر قابل مشاهده است.</p>
        <div className="context-note"><Icon>⌖</Icon><span><b>حریم تجربه کارمند</b><small>نقشه مسیر در اپ نمایش داده نمی‌شود</small></span></div>
      </div>

      <section className="phone-shell" aria-label="نمونه اپلیکیشن کارمند">
        <div className="phone-status"><span>۹:۴۱</span><span className="phone-island" /><span>▂ ▅ ◉</span></div>
        <header className="app-header">
          <button className="avatar small" onClick={() => setScreen("profile")} aria-label="پروفایل">{employeeDisplayName.slice(0,2)}</button>
          <div><small>{currentPersianDate()}</small><h1>{screen === "home" ? `سلام ${employeeDisplayName.split(" ")[0]}، روز بخیر` : screen === "missions" ? "مأموریت‌های من" : screen === "new" ? "مأموریت جدید" : screen === "work" ? "ثبت کار میدانی" : screen === "report" ? "گزارش امروز من" : screen === "mission-detail" ? "جزئیات مأموریت" : screen === "end-review" ? "تأیید پایان کار" : screen === "notifications" ? "اعلان‌ها و درخواست‌های باز" : screen === "notification-settings" ? "تنظیمات اعلان‌ها" : screen === "account-settings" ? "حساب و امنیت" : "حساب کاربری"}</h1></div>
          <button className="notification" onClick={() => setScreen("notifications")} aria-label={`اعلان‌ها؛ ${notificationCounts.unread.toLocaleString("fa-IR")} خوانده‌نشده`}>♧{notificationCounts.unread>0&&<i/>}{notificationCounts.open>0&&<b>{notificationCounts.open.toLocaleString("fa-IR")}</b>}</button>
        </header>

        <div ref={contentRef} className="app-content">
          {screen === "home" && (
            <>
              {(offline || pendingSync > 0 || syncConflicts.length > 0) && <div className="offline-banner"><Icon>⌁</Icon><span><b>{syncConflicts.length > 0 ? `تعارض ${syncConflicts[0].position.toLocaleString("fa-IR")} از ${syncConflicts[0].total.toLocaleString("fa-IR")}` : offline ? "اتصال اینترنت قطع است" : "در حال همگام‌سازی"}</b><small>{syncConflicts.length > 0 ? `${outboxOperationLabel(syncConflicts[0].operation)} · ${syncConflicts[0].serverError} · تغییر محلی محفوظ است و دوباره ارسال نمی‌شود.` : `${pendingSync.toLocaleString("fa-IR")} تغییر متعلق به همین حساب در انتظار ارسال است`}</small></span>{syncConflicts.length > 0 ? <><button onClick={() => void refreshConflictServerData()}>دریافت اطلاعات جدید سرور</button>{syncConflicts[0].reapplyable&&<button onClick={() => void reapplySyncConflict()}>اعمال مجدد تغییر</button>}<button onClick={() => void discardSyncConflict()}>حذف همین تغییر محلی</button></> : <button onClick={() => syncQueued().catch(() => notify("همگام‌سازی هنوز ممکن نیست"))}>تلاش مجدد</button>}</div>}
              {syncQuarantined.length > 0 && <div className="offline-banner"><Icon>!</Icon><span><b>اطلاعات نسخه قدیمی قرنطینه شده · مورد ۱ از {syncQuarantined.length.toLocaleString("fa-IR")}</b><small>{outboxOperationLabel(syncQuarantined[0].operation)} · این تغییر شناسه حساب ندارد و بدون تصمیم شما ارسال یا حذف نمی‌شود.</small></span><button onClick={() => void claimLegacyOutboxItem()}>این تغییر متعلق به من است</button><button onClick={() => void discardLegacyOutboxItem()}>حذف همین تغییر قدیمی</button></div>}
              <div className="connection-row">
                <span className={gpsStatus === "active" ? "good" : gpsStatus === "denied" || gpsStatus === "error" ? "bad" : "soft"}><Icon>⌖</Icon>{gpsStatus === "active" ? `GPS · دقت ${gpsAccuracy ?? "—"} متر` : gpsStatus === "requesting" ? "در حال دریافت GPS" : gpsStatus === "denied" ? "GPS مسدود" : gpsStatus === "error" ? "خطای GPS" : "GPS آماده"}</span>
                <span className={offline ? "bad" : "good"}><Icon>{offline ? "○" : "●"}</Icon>{offline ? "آفلاین" : "آنلاین"}</span>
                <span className={pendingSync ? "bad" : "soft"}><Icon>↻</Icon>{pendingSync ? `${pendingSync.toLocaleString("fa-IR")} در انتظار` : "همگام"}</span>
                {working && gpsStatus !== "active" && <button type="button" className="gps-retry-pill" disabled={gpsRetrying} onClick={() => void retryGpsNow()}>{gpsRetrying ? "در حال بررسی GPS…" : "↻ تلاش مجدد GPS"}</button>}
              </div>
              <section className={`work-card ${working ? "active" : ""}`}>
                <div className="work-card-top"><span className="live-dot"><i />{working ? gpsStatus === "active" ? "فعالیت و GPS در حال ثبت" : "فعالیت در حال ثبت" : "آماده شروع"}</span><button aria-label="همگام‌سازی اطلاعات" onClick={() => syncQueued().catch(() => undefined)}>↻</button></div>
                <div className="timer">{formatDurationSeconds(todayWorkSeconds+(working?Math.max(0,(clockTick-workMinutesSyncedAt)/1000):0))}</div>
                <p>{working ? `شروع این نوبت، ${formatPersianTime(workSessionStartAt)} · کارکرد واقعی امروز` : todayLastEndAt ? `ورود ${formatPersianTime(todayFirstStartAt)} · خروج ${formatPersianTime(todayLastEndAt)} · کارکرد واقعی امروز` : "حداقل روزانه ۸:۳۰ · اضافه‌کاری فقط پس از ۹:۰۰"}</p>
                <button className={`work-toggle ${working ? "stop" : "start"}`} onClick={toggleWork} disabled={workToggleBusy}><span>{working ? "■" : workToggleBusy ? "⌖" : "▶"}</span>{working ? "پایان فعالیت" : workToggleBusy ? "در حال دریافت موقعیت دقیق..." : "شروع فعالیت"}</button>
              </section>
              {!working&&<button className="missed-start-trigger" onClick={()=>setMissedStartOpen(current=>!current)}>◷ شروع فعالیت را فراموش کرده‌ام</button>}
              {!working&&missedStartOpen&&<form className="missed-start-form" onSubmit={submitMissedStart}><div><b>خوداظهاری شروع ثبت‌نشده</b><small>ساعت فقط برای امروز ثبت می‌شود، ۳ امتیاز کسر می‌گردد و تأیید سرپرست لازم است.</small></div><label>ساعت شروع واقعی<input type="time" value={missedStartTime} onChange={event=>setMissedStartTime(event.target.value)} required /></label><label>علت فراموشی<textarea value={missedStartReason} onChange={event=>setMissedStartReason(event.target.value)} maxLength={500} rows={3} placeholder="علت ثبت‌نشدن شروع فعالیت را کامل بنویسید..." required /></label><button className="primary-wide" type="submit" disabled={missedStartSaving}>{missedStartSaving?"در حال ثبت...":"ثبت خوداظهاری و شروع فعالیت فعلی"}</button></form>}
              {(todayUnverifiedGpsMinutes>0||todayPendingCorrectionMinutes>0)&&<div className="work-integrity-summary">{todayUnverifiedGpsMinutes>0&&<span>⌖ {todayUnverifiedGpsMinutes.toLocaleString("fa-IR")} دقیقه اضافه بر مهلت ۳۰ دقیقه بدون GPS و خارج از کارکرد واقعی</span>}{todayPendingCorrectionMinutes>0&&<span>◷ {todayPendingCorrectionMinutes.toLocaleString("fa-IR")} دقیقه خوداظهاری در انتظار تأیید</span>}</div>}

              <div className="section-title"><div><h3>نمای امروز</h3><p>خلاصه عملکرد تا این لحظه</p></div></div>
              <div className="metric-grid">
                <div><span className="metric-icon blue">✓</span><b>{missions.filter(m=>m.status==="done").length.toLocaleString("fa-IR")}</b><small>انجام‌شده</small></div>
                <div><span className="metric-icon amber">◷</span><b>{missions.filter(m=>m.status==="pending").length.toLocaleString("fa-IR")}</b><small>منتظر تأیید</small></div>
                <div><span className="metric-icon violet">◆</span><b>{missions.reduce((sum,m)=>sum+Number(m.scoreConfirmed??0),0).toLocaleString("fa-IR")}</b><small>امتیاز قطعی</small></div>
              </div>
              <div className="pending-score"><Icon>◈</Icon><div><b>{missions.reduce((sum,m)=>sum+Number(m.scorePending??0),0).toLocaleString("fa-IR")} امتیاز در انتظار تأیید</b><small>پس از تأیید سرپرست به امتیاز قطعی افزوده می‌شود</small></div><span>Pending</span></div>

              <div className="section-title spaced"><div><h3>صف اولویت امروز شما</h3><p>{homePriorityQueue.length ? `${homePriorityQueue.length.toLocaleString("fa-IR")} کار اول فهرست` : "اولویت امروز"}</p></div><button onClick={() => {setScreen("missions"); setMissionTab("open");setEmployeeMissionSearch("");}}>همه مأموریت‌ها ←</button></div>
              {homePriorityQueue.length > 0 ? <div className="home-priority-queue">{homePriorityQueue.map((mission, idx) => (
                <div key={mission.id} className={`next-mission ${mission.backendStatus === "in_progress" ? "in-progress-card" : ""}`} role="button" onClick={() => openMissionDetail(mission)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openMissionDetail(mission); } }} tabIndex={0}>
                  <div className={`mission-accent ${mission.backendStatus === "in_progress" ? "teal" : mission.priority === "فوری" ? "urgent" : ""}`} />
                  <div className="mission-head">
                    <div className="mission-head-badges">
                      {mission.executionRank != null ? <span className={`execution-rank-tag rank-${mission.executionRank <= 2 ? "high" : mission.executionRank <= 4 ? "med" : "std"}`}>اولویت انجام {mission.executionRank.toLocaleString("fa-IR")}</span> : <span className="execution-rank-tag">ردیف {(idx + 1).toLocaleString("fa-IR")}</span>}
                      <span className={mission.priority === "فوری" ? "priority" : "normal"}>{mission.priority}</span>
                    </div>
                    <span className="source">{mission.backendStatus === "in_progress" ? "در حال انجام" : mission.type === "خودم" ? "خودم" : "مدیر"}</span>
                  </div>
                  <h3>{mission.title}</h3>
                  <MissionProgress mission={mission} />
                  <p><Icon>⌖</Icon> {currentMissionStep(mission)?.destinationName ?? mission.destinationName ?? "مقصد هنگام انجام ثبت می‌شود"}</p>
                  <div className="mission-foot"><span><Icon>◷</Icon> {mission.deadline ?? "بدون مهلت"}</span><span className="mission-view-hint">{mission.backendStatus === "in_progress" ? (missionWorkEntryStep(mission) === 1 ? "ثبت نتیجه ←" : "ثبت مقصد ←") : "مشاهده و شروع ←"}</span></div>
                </div>
              ))}</div> : <div className="next-mission">
                <div className="mission-accent" />

                <h3>مأموریت آمادهٔ شروع ندارید</h3>

                <div className="mission-foot"><button type="button" onClick={()=>{setScreen("missions");setEmployeeMissionSearch("")}}>مشاهده مأموریت‌ها</button></div>
              </div>}
            </>
          )}

          {screen === "missions" && (
            <>
              <p className="mission-safety-note">برای کار با برنامه، در جای امن توقف کنید.</p>
              <div className="mission-tabs">
                {[{id:"open",label:"باز"},{id:"in_progress",label:"در حال انجام"},{id:"follow_up",label:"پیگیری مجدد"},{id:"pending",label:"منتظر تأیید"},{id:"done",label:"انجام‌شده"}].map(t => <button key={t.id} className={missionTab === t.id ? "active" : ""} onClick={() => setMissionTab(t.id)}>{t.label}<span>{missions.filter(m=>m.status===t.id).length}</span></button>)}
              </div>
              <div className="employee-mission-controls">
                <label className="employee-mission-sort"><span>مرتب‌سازی مأموریت‌ها</span><select aria-label="مرتب‌سازی مأموریت‌ها" value={employeeMissionSort} onChange={event=>setEmployeeMissionSort(event.target.value as typeof employeeMissionSort)}><option value="rank">اولویت انجام</option><option value="newest">جدیدترین ثبت</option><option value="deadline">مهلت نزدیک‌تر</option></select></label>
                <div className="employee-mission-search"><Icon>⌕</Icon><input aria-label="جستجوی مأموریت" value={employeeMissionSearch} onChange={event=>setEmployeeMissionSearch(event.target.value)} placeholder="جستجو در عنوان یا مقصد…" />{employeeMissionSearch&&<button type="button" aria-label="پاک کردن جستجو" onClick={()=>setEmployeeMissionSearch("")}>×</button>}</div>
              </div>
              <div className={`active-mission-capacity ${activeMissionCount >= MAX_CONCURRENT_MISSIONS ? "full" : ""}`}><Icon>▣</Icon><span><b>{activeMissionCount.toLocaleString("fa-IR")} از {MAX_CONCURRENT_MISSIONS.toLocaleString("fa-IR")} مأموریت هم‌زمان</b><small>{activeMissionCount >= MAX_CONCURRENT_MISSIONS ? "برای شروع مأموریت جدید، ابتدا یکی از کارهای در حال انجام را تعیین‌تکلیف کنید." : "می‌توانید مأموریت دیگری را نیز شروع کنید."}</small></span></div>
              <div className="mission-list">
                {visibleEmployeeMissions.map(m => (
                  <div className="mission-list-card" role="button" key={m.id} onClick={() => openMissionDetail(m)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openMissionDetail(m); } }} tabIndex={0}>
                    <div className="list-card-top"><span className={m.priority === "فوری" ? "priority" : "normal"}>{m.priority}</span>{m.executionRank!=null&&<span className="execution-rank-tag">اولویت انجام {m.executionRank.toLocaleString("fa-IR")}</span>}<span className="source">{m.type === "خودم" ? "ایجادشده توسط من" : "توسط مدیر"}</span></div>

                    <h3>{m.title}</h3>{m.workflowType==="multi_stage" && <MissionProgress mission={m} />}{m.referrerName && <p className="mission-referrer">ارجاع‌دهنده کار: <b>{m.referrerName}</b></p>}<p><Icon>◷</Icon>{m.meta}{Number(m.attemptCount ?? 0) > 0 ? ` · مراجعه ${Number(m.attemptCount).toLocaleString("fa-IR")}` : ""}</p>{m.latestStatusChangedAt&&<div className="mission-latest-status"><Icon>⌖</Icon><span><b>{m.latestStatusResult ? `آخرین وضعیت: ${m.latestStatusResult}` : m.latestStatusEventType === "started" ? "شروع کار ثبت شد" : m.latestStatusEventType === "destination_registered" ? "مقصد ثبت شد" : "آخرین تغییر وضعیت"}</b><small>{formatPersianDateTime(m.latestStatusChangedAt)}{m.latestStatusLocationLabel ? ` · ${m.latestStatusLocationLabel}` : ""}</small></span></div>}{["open","in_progress","follow_up"].includes(m.status) && <small className="mission-description-preview">{m.description?.trim() || "برای دیدن شرح کامل این مأموریت روی کارت بزنید."}</small>}
                    {m.status === "pending" ? <div className="approval-strip"><Icon>◌</Icon><span><b>{m.result ?? "در انتظار بررسی سرپرست"}</b><small>مشاهده گزارش ثبت‌شده ←</small></span></div> : m.status === "follow_up" ? <div className="follow-up-strip"><Icon>↻</Icon><span><b>{m.result ?? "نیازمند مراجعه و پیگیری دوباره"}</b><small>{m.backendStatus === "follow_up_pending" ? "گزارش قبلی در انتظار بررسی سرپرست است" : "مشاهده سابقه و شروع پیگیری بعدی ←"}</small></span></div> : m.status === "done" ? m.backendStatus === "cancelled" ? <div className="cancelled-strip"><Icon>×</Icon><span><b>لغو توسط مدیریت</b><small>این مأموریت دیگر نیاز به پیگیری ندارد · مشاهده دلیل ←</small></span></div> : <div className={`done-strip ${m.result && m.result !== "انجام شد" ? "not-completed" : ""}`}>{m.result === "انجام شد" ? "✓" : "◷"} {m.result ?? "گزارش ثبت‌شده"} <b>مشاهده جزئیات ←</b></div> : <span className="card-arrow" aria-hidden="true">{m.backendStatus === "in_progress" ? "مشاهده و ادامه" : "مشاهده شرح وظیفه"} ←</span>}
                  </div>
                ))}
                {!visibleEmployeeMissions.length && <div className="mission-tab-empty"><Icon>▣</Icon><b>{employeeSearchNormalized ? "مأموریتی با این جستجو پیدا نشد" : "مأموریتی در این بخش نیست"}</b><small>{employeeSearchNormalized ? "عبارت جستجو را پاک کنید یا تب دیگر را ببینید." : "با تغییر وضعیت هر مأموریت، خودکار به بخش درست منتقل می‌شود."}</small></div>}
              </div>
              <button className="fab" onClick={() => setScreen("new")}><Icon>＋</Icon> ثبت مأموریت جدید</button>
            </>
          )}

          {screen === "new" && (
            <form className="mobile-form" onSubmit={addMission}>
              <button type="button" className="back-link" onClick={() => setScreen("missions")}>→ بازگشت</button>
              <div className="form-intro"><span>＋</span><h2>چه کاری باید انجام شود؟</h2><p>می‌توانید بلافاصله مأموریت خودساخته را شروع کنید.</p></div>
              <label>ارجاع‌دهنده کار <small>اختیاری</small><input disabled={newMissionSaving} value={newReferrerName} onChange={e => setNewReferrerName(e.target.value)} maxLength={255} placeholder="مثلاً: آقای احمدی، واحد مالی یا مشتری" /><small className="field-help">اگر این کار را شخصی مستقیم به شما ارجاع داده، نام او را ثبت کنید.</small></label>
              <label>عنوان مأموریت <b>*</b><input disabled={newMissionSaving} maxLength={255} value={newTitle} onChange={e => setNewTitle(e.target.value)} placeholder="مثلاً: پیگیری بیمه خودرو" required /></label>
              <label>توضیحات <small>اختیاری</small><textarea disabled={newMissionSaving} maxLength={4000} value={newDescription} onChange={event=>setNewDescription(event.target.value)} placeholder="جزئیات لازم برای انجام کار..." /></label>
              <div className="two-fields"><label>اولویت<select disabled={newMissionSaving} value={newPriority} onChange={event=>setNewPriority(event.target.value)}><option value="normal">عادی</option><option value="urgent">فوری</option><option value="low">کم</option></select></label><label>تاریخ مهلت <small>اختیاری</small><input disabled={newMissionSaving} value={newDeadlineDate} onChange={event=>setNewDeadlineDate(event.target.value)} placeholder="۱۴۰۵/۰۷/۰۱" /></label><label>ساعت مهلت <small>همراه تاریخ</small><input disabled={newMissionSaving} value={newDeadlineTime} onChange={event=>setNewDeadlineTime(event.target.value)} placeholder="۱۴:۳۰" /></label></div>
              <div className="info-box"><Icon>i</Icon><p>این مأموریت نیاز به تأیید اولیه ندارد؛ پس از انجام برای سرپرست ارسال می‌شود.</p></div>
              <button className="primary-wide" disabled={newMissionSaving} type="submit">{newMissionSaving?"در حال ثبت...":"ثبت و ادامه"}</button>
            </form>
          )}

          {screen === "work" && (
            <div className="work-flow">
              <div className="work-mission-context"><small>در حال انجام همین مأموریت</small><strong>{selectedMission.title}</strong></div>
              <button className="back-link" onClick={() => workStep===2||workStep===3 ? setWorkStep(workStep-1) : setScreen(workStep===4?"missions":"mission-detail")}>{workStep===2||workStep===3?"→ ویرایش مرحله قبل":workStep===4?"→ مأموریت‌ها":"→ بازگشت به همین مأموریت"}</button>
              {selectedMission.workflowType === "multi_stage" && <div className="mission-current-step"><b>مرحله {Number(selectedMission.currentStepNo??1).toLocaleString("fa-IR")} از {Number(selectedMission.steps?.length??0).toLocaleString("fa-IR")}</b> · {currentMissionStep(selectedMission)?.title}</div>}
              <div className="stepper" aria-label="مراحل ثبت مأموریت">{["رسیدن","نتیجه","مدارک اختیاری","تأیید پایان"].map((label,s)=>!requiresArrival && s === 0 ? null : <span key={label} className={workStep>=s?"active":""} aria-current={workStep===s?"step":undefined}><i>{workStep>s?"✓":s+Number(requiresArrival)}</i><b>{label}</b></span>)}</div>
              {workStep === 0 && <section className="flow-panel">
                <span className="flow-icon">⌖</span><h2>ثبت مقصد</h2><p>فقط وقتی به مقصد رسیدید و در جای امن توقف کردید، «ثبت مقصد و ادامه» را بزنید.</p>
                {!working && <div className="mission-start-lock"><Icon>▣</Icon><span><b>فعالیت روزانه شروع نشده است</b><small>برای ثبت مقصد و شروع این مأموریت، ابتدا از صفحه خانه «شروع فعالیت» را بزنید.</small></span></div>}
                {!selectedMission.startedAt && selectedMission.backendStatus !== "in_progress" && <div className="mission-score-warning"><Icon>!</Icon><span><b>شروع کار این مأموریت ثبت نشده است</b><small>می‌توانید گزارش را ثبت کنید؛ اما هنگام پایان مأموریت ۳ امتیاز به‌صورت خودکار کسر می‌شود.</small></span></div>}
                <div className={`location-option selected ${visitGps ? "gps-ready" : "gps-waiting"}`}><Icon>◎</Icon><span><b>{visitGps ? "موقعیت فعلی آماده ثبت است" : "در انتظار موقعیت فعلی"}</b><small>{visitGps ? `دقت ${Math.round(visitGps.accuracy).toLocaleString("fa-IR")} متر · ${formatPersianTime(visitGps.recordedAt)}` : "موقعیت تازه مربوط به همین نوبت کاری لازم است"}</small></span><i>{visitGps ? "✓" : "…"}</i></div>
                {!visitGps && working && <button className="gps-retry-pill" type="button" disabled={gpsRetrying} onClick={() => void retryGpsNow()}>{gpsRetrying ? "در حال دریافت موقعیت…" : "دریافت موقعیت تازه"}</button>}
                <label>نام یا آدرس مقصد <b>*</b><input value={destinationName} onChange={event=>setDestinationName(event.target.value)} placeholder="مثلاً: بانک رفاه، خیابان مرکزی" required /></label>
                <div className="employee-map-privacy"><Icon>▣</Icon><span><b>نقشه فقط در پنل مدیر نمایش داده می‌شود</b><small>با ثبت این مقصد، یک پین شماره‌دار برای مأموریت امروز ساخته می‌شود.</small></span></div>
                <button className="primary-wide" disabled={!working || !visitGps || destinationSaving} onClick={registerDestination}>{destinationSaving ? "در حال ثبت مقصد..." : "ثبت مقصد و ادامه"}</button>
              </section>}
              {workStep === 1 && (selectedMission.workflowType==="task_list" ? <MissionTaskChecklist accountId={employeeUserId} mission={selectedMission} location={latestGps} onUpdate={updateMissionTask} onMessage={notify} onQueued={async()=>setPendingSync(await getOutboxCount(employeeUserId).catch(()=>1))} onContinue={(overall,summary)=>{setWorkResult(overall);setWorkReport(summary);setRequestSupervisorAction(false);setWorkStep(2)}}/> : <section className="flow-panel">
                <span className="flow-icon">✓</span><h2>نتیجه کار چه بود؟</h2><p>یکی از گزینه‌ها را برای ثبت گزارش انتخاب کنید.</p>
                <div className="result-grid">{workResultOptions.map((option) => <button type="button" aria-pressed={workResult === option.label} className={workResult === option.label ? "selected" : ""} key={option.label} onClick={()=>{setWorkResult(option.label);if(option.label === "انجام شد")setRequestSupervisorAction(false)}}><Icon>{option.icon}</Icon>{option.label}</button>)}</div>
                <label>توضیح نتیجه <small>اختیاری</small><textarea value={workReport} onChange={event=>setWorkReport(event.target.value)} placeholder="جزئیات نتیجه را در صورت نیاز بنویسید..." /></label>
                {workResult !== "انجام شد" && <><div className="toggle-label supervisor-action-toggle"><span><b>این پیگیری نیاز به اقدام سرپرست دارد</b><small>پیش‌فرض خاموش است؛ اگر خودتان باید دوباره مراجعه کنید، فعالش نکنید.</small></span><input aria-label="ارجاع پیگیری به سرپرست" type="checkbox" checked={requestSupervisorAction} onChange={event=>setRequestSupervisorAction(event.target.checked)} /></div>{requestSupervisorAction && <div className="compact-follow-up-field"><label htmlFor="follow-up-category"><b>نوع اقدام سرپرست</b><small>توضیحات نتیجه و مدارک این مأموریت برای سرپرست ارسال می‌شود.</small></label><select id="follow-up-category" value={followUpCategory} onChange={event=>setFollowUpCategory(event.target.value)}><option value="missing_documents">آماده‌کردن یا تکمیل مدارک</option><option value="coordination">تأیید یا هماهنگی</option><option value="payment">پرداخت</option><option value="administrative">اقدام اداری</option><option value="other">سایر</option></select></div>}</>}
                <button className="primary-wide" disabled={!workResult} onClick={() => workResult ? setWorkStep(2) : notify("نتیجه را مشخص کنید")}>ادامه</button>
              </section>)}
              {workStep === 2 && <section className="flow-panel">
                <span className="flow-icon">⊕</span><h2>مدارک و هزینه</h2><p>افزودن ضمیمه اختیاری است اما به اعتبار گزارش کمک می‌کند.</p>
                <label className="upload-box" htmlFor="mission-attachment"><Icon>＋</Icon><b>{attachments.some(item=>item.state==="uploading") ? "در حال بارگذاری مدارک..." : "افزودن چند عکس، رسید یا فایل"}</b><small>انتخاب هم‌زمان چند فایل · JPG، PNG یا PDF تا ۱۰ مگابایت برای هر فایل</small><input id="mission-attachment" className="file-input-hidden" type="file" multiple accept="image/jpeg,image/png,application/pdf" onChange={uploadAttachments} /></label>
                {attachments.length > 0 && <div className="receipt-list">{attachments.map(attachment=><div className={`receipt ${attachment.state}`} key={attachment.localId}><span>▧</span><div><b>{attachment.name}</b><small>{attachment.state === "queued" ? "ذخیره روی گوشی · در انتظار همگام‌سازی" : attachment.state === "uploaded" ? "بارگذاری‌شده و ثبت در سرور" : attachment.state === "error" ? "بارگذاری ناموفق · حذف و دوباره انتخاب کنید" : "در حال بارگذاری..."}</small></div><button type="button" aria-label={`حذف ${attachment.name}`} onClick={()=>removeAttachment(attachment)}>×</button></div>)}</div>}
                <div className="toggle-label"><span><b>ثبت هزینه انجام‌شده بابت این مأموریت</b><small>در صورت وجود هزینه، این گزینه را فعال کنید</small></span><input id="mission-expense" aria-label="ثبت هزینه انجام‌شده بابت این مأموریت" type="checkbox" checked={expenseEnabled} onChange={event=>{setExpenseEnabled(event.target.checked);if(!event.target.checked)setExpenseAmount("")}} /></div>
                {expenseEnabled && <div className="cost-field"><label>مبلغ هزینه <b>*</b><input value={expenseAmount} onChange={event=>setExpenseAmount(event.target.value)} inputMode="numeric" placeholder="مثلاً ۲۵۰٬۰۰۰" /></label><span>تومان</span></div>}
                <button className="primary-wide" onClick={() => expenseEnabled && parseExpenseAmount(expenseAmount) <= 0 ? notify("مبلغ هزینه را وارد کنید") : setWorkStep(3)}>مرور نهایی</button>
              </section>}
              {workStep === 3 && <section className="flow-panel review-panel">
                <span className="flow-icon">◈</span><h2>مرور و ارسال گزارش</h2><p>{requestSupervisorAction ? "این پیگیری برای اقدام سرپرست ارسال می‌شود." : workResult !== "انجام شد" ? "این مأموریت برای پیگیری بعدی خودتان ذخیره می‌شود." : "گزارش نهایی مأموریت ثبت می‌شود."}</p>
                <div className="review-card"><span>مأموریت</span><b>{selectedMission?.title}</b><span>مقصد</span><b>{selectedMission?.destinationName ?? "مقصد ثبت‌شده"}</b><span>نتیجه</span><b className={workResult === "انجام شد" ? "green" : "amber"}>{workResult === "انجام شد" ? "✓" : "◷"} {workResult}</b><span>توضیحات</span><b>{workReport.trim() || "بدون توضیح"}</b>{workResult !== "انجام شد" && <><span>مسئول اقدام بعدی</span><b>{requestSupervisorAction ? "سرپرست" : "خودم"}</b></>}<span>مدارک</span><b>{attachments.length ? `${attachments.length.toLocaleString("fa-IR")} فایل` : "بدون فایل"}</b>{expenseEnabled && <><span>هزینه انجام‌شده</span><b>{parseExpenseAmount(expenseAmount).toLocaleString("fa-IR")} تومان</b></>}</div>
                {requestSupervisorAction ? <div className="pending-callout"><Icon>◷</Icon><p><b>در انتظار اقدام سرپرست</b><small>بعد از اقدام و ارجاع مجدد سرپرست، مأموریت برای شما فعال می‌شود.</small></p></div> : workResult === "انجام شد" && (selectedMission.source === "employee" || selectedMission.type === "خودم") ? <div className="pending-callout"><Icon>◷</Icon><p><b>امتیاز در وضعیت Pending می‌ماند</b><small>پس از تأیید گزارش نهایی توسط سرپرست، امتیاز قطعی خواهد شد.</small></p></div> : null}
                <button className="primary-wide" disabled={missionFinishing} onClick={finishWork}>{missionFinishing ? "در حال ثبت گزارش..." : requestSupervisorAction ? "پایان مراجعه و ارجاع به سرپرست" : "پایان مأموریت و ثبت گزارش"}</button>
              </section>}
              {workStep === 4 && <section className="success-panel"><span>{completionPenalty ? "!" : workResult !== "انجام شد" ? "↻" : "✓"}</span><h2>{completionHasNextStep ? "این مرحله با موفقیت ثبت شد" : requestSupervisorAction ? "درخواست برای سرپرست ارسال شد" : workResult !== "انجام شد" ? "گزارش ثبت و پیگیری بعدی ساخته شد" : "گزارش با موفقیت ارسال شد"}</h2><p>{completionHasNextStep ? "مسیر و کیلومتر این مرحله بسته شد. فاصله تا شروع مرحله بعدی جزو مسافت مأموریت حساب نمی‌شود." : completionPenalty ? completionScoreNote : requestSupervisorAction ? "سرپرست اقدام لازم را انجام می‌دهد و سپس مأموریت را دوباره به شما ارجاع می‌دهد." : workResult !== "انجام شد" ? "این مأموریت در بخش پیگیری مجدد شما قرار گرفت و برای شروع مراجعه بعدی آماده است." : selectedMission.source === "employee" || selectedMission.type === "خودم" ? "سرپرست گزارش نهایی را بررسی می‌کند. تا آن زمان امتیاز این مأموریت در انتظار است." : "مأموریت انجام شد و امتیاز آن قطعی است."}</p>{!completionHasNextStep&&<div className={completionPenalty ? "score-with-penalty" : ""}><b>+{completionScore.toLocaleString("fa-IR")}</b><small>{completionPenalty ? `امتیاز نهایی · ${completionPenalty.toLocaleString("fa-IR")} امتیاز کسر شد` : workResult === "انجام شد" && (selectedMission.source === "employee" || selectedMission.type === "خودم") ? "امتیاز Pending" : "امتیاز ثبت‌شده"}</small></div>}{completionHasNextStep?<div className="multi-stage-next-actions"><button className="primary-wide" disabled={missionStarting} onClick={startNextMissionStep}>شروع مرحله بعدی</button><button onClick={()=>{setScreen("missions");setMissionTab("open");loadEmployeeData().catch(()=>undefined)}}>ادامه در زمان دیگر</button></div>:<button className="primary-wide" onClick={() => {setScreen("missions"); setMissionTab(workResult !== "انجام شد" ? "follow_up" : selectedMission.source === "employee" || selectedMission.type === "خودم" ? "pending" : "done");}}>مشاهده وضعیت مأموریت</button>}</section>}
            </div>
          )}

          {screen === "report" && <div className="employee-report-screen">
            <div className="report-screen-head"><button className="back-link" onClick={()=>setScreen("home")}>→ خانه</button><button type="button" onClick={()=>loadDailySummary().catch(error=>notify(error.message))}>↻ به‌روزرسانی</button></div>
            <div className="report-intro"><span>▤</span><div><h2>{reportPeriod === "daily" ? "گزارش کامل امروز من" : reportPeriod === "weekly" ? "گزارش ۷ روز اخیر من" : "گزارش ۳۰ روز اخیر من"}</h2><p>کارکرد، مأموریت‌ها و مقصدهای ثبت‌شده در بازه انتخابی</p></div></div>
            <div className="employee-report-periods">{[{id:"daily",label:"امروز"},{id:"weekly",label:"۷ روز اخیر"},{id:"monthly",label:"۳۰ روز اخیر"}].map(period=><button key={period.id} className={reportPeriod===period.id?"active":""} onClick={()=>loadDailySummary(period.id as "daily"|"weekly"|"monthly").catch(error=>notify(error.message))}>{period.label}</button>)}</div>
            {summaryLoading && !dailySummary ? <div className="summary-loading">در حال آماده‌سازی گزارش امروز...</div> : dailySummary ? <EmployeeDailySummaryView summary={dailySummary} showAdvisory onOpenMission={mission=>openMissionDetail(mission,"report")} /> : <div className="summary-loading">گزارش امروز در دسترس نیست.</div>}
          </div>}

          {screen === "mission-detail" && <div className="mission-detail-screen">
            <button className="back-link" onClick={()=>setScreen(detailReturnScreen)}>→ بازگشت</button>
            <div className="mission-detail-hero"><span className={selectedMission.result === "انجام شد" ? "success" : "warning"}>{selectedMission.result === "انجام شد" ? "✓" : selectedMission.result ? "◷" : "▣"}</span><div><small>{selectedMission.type === "خودم" || selectedMission.source === "employee" ? "مأموریت خودساخته" : "مأموریت مدیر"}</small><h2>{selectedMission.title}</h2><p>{selectedMission.status === "follow_up" ? `نتیجه مراجعه قبلی: ${selectedMission.result ?? "نیازمند پیگیری"}` : selectedMission.completedAt ? `ثبت نتیجه در ${formatPersianDateTime(selectedMission.completedAt)}` : selectedMission.backendStatus === "in_progress" ? "شروع کار ثبت شده و مأموریت در حال انجام است" : "شرح وظیفه را بخوانید و سپس روش ادامه را انتخاب کنید"}</p></div></div>
            {selectedMission.executionRank!=null&&<span className="execution-rank-tag detail-rank">اولویت انجام {selectedMission.executionRank.toLocaleString("fa-IR")}</span>}
            {selectedMission.backendStatus === "cancelled" && <section className="employee-cancelled-mission"><Icon>×</Icon><div><b>این مأموریت توسط مدیریت لغو شده است</b><p>{selectedMission.cancellationReason || "دلیل جداگانه‌ای ثبت نشده است."}</p><small>{selectedMission.cancelledByName || "مدیریت"} · {formatPersianDateTime(selectedMission.cancelledAt ?? undefined)} · دیگر نیاز به پیگیری ندارد</small></div></section>}
            {(!selectedMission.completedAt || selectedMission.status === "follow_up") && <section className="mission-task-description"><span>شرح وظیفه</span><p>{selectedMission.description?.trim() || "برای این مأموریت توضیح جداگانه‌ای ثبت نشده است؛ در صورت ابهام با مدیر یا سرپرست هماهنگ کنید."}</p><div><small>تاریخ ثبت</small><b>{formatPersianDateTime(selectedMission.createdAt)}</b><small>مهلت</small><b>{selectedMission.deadline ?? "بدون مهلت"}</b><small>اولویت</small><b>{selectedMission.priority ?? "عادی"}</b>{Number(selectedMission.attemptCount ?? 0) > 0 && <><small>تعداد مراجعات ثبت‌شده</small><b>{Number(selectedMission.attemptCount).toLocaleString("fa-IR")}</b></>}</div></section>}
            {selectedMission.workflowType === "multi_stage" && <section className="mission-stage-progress">{selectedMission.steps?.map(step=><article key={step.id} className={`${step.status==="completed"?"done":""} ${Number(step.stepNo)===Number(selectedMission.currentStepNo??1)?"current":""}`}><i>{step.status==="completed"?"✓":step.stepNo.toLocaleString("fa-IR")}</i><span><b>{step.title}</b><small>{step.description||step.destinationName||(!step.requiresLocation?"این مرحله بدون مسیر و مقصد انجام می‌شود":"مقصد هنگام مراجعه ثبت می‌شود")}</small><small>{step.status==="completed"?`انجام‌شده · ${formatPersianDateTime(step.completedAt??undefined)}`:Number(step.stepNo)===Number(selectedMission.currentStepNo??1)?"مرحله جاری":"در انتظار مرحله قبلی"}</small></span></article>)}</section>}
            {selectedMission.workflowType === "task_list" && <section className="mission-stage-progress mission-task-summary"><header><b>کارهای این مقصد</b><small>{(selectedMission.tasks?.filter(task=>task.status!=="open").length??0).toLocaleString("fa-IR")} از {(selectedMission.tasks?.length??0).toLocaleString("fa-IR")} تعیین وضعیت شده</small></header>{selectedMission.tasks?.map(task=><article key={task.id} className={task.status!=="open"?"done":""}><i>{task.status==="completed"?"✓":task.status==="follow_up"?"↻":task.taskNo.toLocaleString("fa-IR")}</i><span><b>{task.title}</b><small>{task.description||"بدون توضیح جداگانه"}</small><small>{task.result?`${task.result}${task.completedAt?` · ${formatPersianDateTime(task.completedAt)}`:""}`:"هنوز تعیین وضعیت نشده"}</small>{task.report&&<em>{task.report}</em>}</span></article>)}</section>}
            <MissionBriefAttachments key={`${employeeUserId}:${selectedMission.id}`} accountId={employeeUserId} missionId={String(selectedMission.id)} />
            {!["awaiting_supervisor","awaiting_employee","escalated"].includes(selectedMission.followUpRequestStatus??"") && <>
            {["open","in_progress","follow_up"].includes(selectedMission.status) && selectedMission.backendStatus !== "follow_up_pending" && <section className="mission-detail-actions mission-focus-actions" aria-label="قدم بعدی مأموریت">
              <div className="mission-next-copy"><small>قدم بعدی شما</small><h3>{selectedMission.backendStatus!=="in_progress"?"شروع این مأموریت":missionWorkEntryStep(selectedMission)===1?"ثبت نتیجه کار":"رسیدن به مقصد"}</h3><p>{selectedMission.backendStatus!=="in_progress"?"شرح کار و عکس‌های بالا را ببینید، سپس شروع را بزنید.":missionWorkEntryStep(selectedMission)===1?(currentMissionStep(selectedMission)&&!currentMissionStep(selectedMission)?.requiresLocation?"این مرحله نیاز به ثبت مقصد ندارد؛ نتیجه کار را مشخص کنید.":"رسیدن شما ثبت شده؛ نتیجه کار را مشخص کنید."):"وقتی در مقصد توقف کردید، رسیدن خود را ثبت کنید."}</p></div>
              <ol className="mission-journey" aria-label="مراحل مأموریت">{["شروع","رسیدن","نتیجه"].map((label,index)=>!requiresArrival && index === 1 ? null : <li key={label} aria-current={index===(selectedMission.backendStatus!=="in_progress"?0:missionWorkEntryStep(selectedMission)===1?2:1)?"step":undefined}><span>{index+1-Number(!requiresArrival && index > 1)}</span>{label}</li>)}</ol>
              {!working && <div className="mission-start-lock"><Icon>▣</Icon><span><b>فعالیت روزانه شروع نشده است</b><small>برای شروع یا پایان این مأموریت ابتدا از خانه «شروع فعالیت» را بزنید.</small></span></div>}
              {selectedMission.backendStatus !== "in_progress" && activeMissionCount >= MAX_CONCURRENT_MISSIONS && <div className="mission-start-lock capacity-lock"><Icon>۳</Icon><span><b>ظرفیت مأموریت‌های هم‌زمان تکمیل است</b><small>ابتدا یکی از سه مأموریت در حال انجام را تعیین‌تکلیف کنید.</small></span></div>}
              <button className="primary-wide mission-main-action" disabled={!working || missionStarting || (selectedMission.backendStatus !== "in_progress" && activeMissionCount >= MAX_CONCURRENT_MISSIONS)} onClick={()=>startMission(selectedMission)}>{missionStarting?"در حال آماده‌سازی...":selectedMission.backendStatus==="in_progress"?(missionWorkEntryStep(selectedMission)===1?"ثبت نتیجه این مأموریت":"رسیدم؛ ثبت مقصد"):selectedMission.backendStatus==="follow_up"?"شروع پیگیری مجدد":"شروع این مأموریت"}</button>
              {!working&&<button className="mission-go-home" onClick={()=>setScreen("home")}>رفتن به شروع فعالیت روزانه</button>}
              {working&&selectedMission.backendStatus==="in_progress"&&missionWorkEntryStep(selectedMission)===1&&<small className="mission-shift-note">پایان این مأموریت، فعالیت روزانه شما را متوقف نمی‌کند.</small>}
              <details className="mission-other-actions" key={`other:${employeeUserId}:${selectedMission.id}`}><summary>گزینه‌های دیگر</summary>
                {selectedMission.backendStatus!=="in_progress"&&<><p>شروع را فراموش کرده‌اید؟ ثبت از مسیر زیر ممکن است طبق قانون فعلی کسر امتیاز داشته باشد.</p><button className="mission-report-direct" disabled={!working||missionStarting} onClick={()=>reportMissionWithoutStart(selectedMission)}>ثبت نتیجه بدون شروع مأموریت</button><small className="direct-score-note">در صورت پایان مأموریت از این مسیر، ۳ امتیاز کسر و دلیل آن در گزارش شما ثبت می‌شود.</small></>}
              {selectedMission.backendStatus === "in_progress" && <div className="mission-cancel-start">{selectedStartCancellation.allowed ? cancelStartOpen ? <div className="mission-cancel-form"><label>علت انصراف از شروع <b>*</b><textarea value={cancelStartReason} onChange={event=>setCancelStartReason(event.target.value)} maxLength={500} placeholder="مثلاً: این مأموریت را اشتباهی انتخاب کردم..." /></label><small>این دلیل همراه زمان شروع و انصراف در سابقه مدیریتی ثبت می‌شود.</small><div><button type="button" onClick={()=>{setCancelStartOpen(false);setCancelStartReason("")}} disabled={cancelStartSaving}>بازگشت</button><button type="button" onClick={cancelMissionStart} disabled={cancelStartSaving || cancelStartReason.trim().length < 3}>{cancelStartSaving ? "در حال ثبت..." : "تأیید انصراف"}</button></div></div> : <button type="button" onClick={()=>setCancelStartOpen(true)}>انصراف از شروع · {Math.floor(cancellationRemainingSeconds / 60).toLocaleString("fa-IR")}:{(cancellationRemainingSeconds % 60).toLocaleString("fa-IR",{minimumIntegerDigits:2,useGrouping:false})} باقی‌مانده</button> : <small className="mission-cancel-expired">مهلت ۵ دقیقه‌ای انصراف از شروع پایان یافته است.</small>}</div>}
              </details>
            </section>}
            </>}
            <details className="mission-history" key={`history:${selectedMission.id}`}><summary>سوابق و جزئیات بیشتر</summary>
            <div className="mission-detail-card">{selectedMission.referrerName && <><span>ارجاع‌دهنده کار</span><b>{selectedMission.referrerName}</b></>}<span>نتیجه آخرین مراجعه</span><b className={selectedMission.result === "انجام شد" ? "green" : "amber"}>{selectedMission.result ?? "هنوز نتیجه‌ای ثبت نشده"}</b><span>گزارش من</span><b>{selectedMission.report ?? "هنوز گزارشی ثبت نشده است."}</b><span>مقصد</span><b>{selectedMission.destinationName ?? "مقصد ثبت نشده"}</b>{Number(selectedMission.expenseAmount ?? 0) > 0 && <><span>هزینه انجام‌شده</span><b>{Number(selectedMission.expenseAmount).toLocaleString("fa-IR")} تومان</b></>}{Number(selectedMission.scorePenalty ?? 0) > 0 && <><span>کسر امتیاز</span><b className="score-penalty">−{Number(selectedMission.scorePenalty).toLocaleString("fa-IR")} · {selectedMission.scoreNote}</b></>}<span>وضعیت</span><b>{selectedMission.backendStatus === "cancelled" ? "لغوشده توسط مدیریت" : selectedMission.backendStatus === "follow_up_pending" ? "پیگیری مجدد · منتظر بررسی گزارش قبلی" : selectedMission.backendStatus === "follow_up" ? "آماده پیگیری مجدد" : selectedMission.backendStatus === "pending" || selectedMission.status === "pending" ? "در انتظار تأیید سرپرست" : selectedMission.backendStatus === "rejected" ? "ردشده" : selectedMission.backendStatus === "revision" ? "نیازمند اصلاح" : selectedMission.backendStatus === "in_progress" ? "در حال انجام" : selectedMission.completedAt ? "ثبت و تکمیل‌شده" : "باز"}</b></div>
            <MissionStatusTimeline events={missionEvents} loading={missionEventsLoading}/>
            </details>
            {selectedMission.id && selectedMission.followUpRequestStatus && selectedMission.result && selectedMission.result !== "انجام شد" && <EmployeeFollowUpPanel key={`${employeeUserId}:${selectedMission.id}`} accountId={employeeUserId} missionId={String(selectedMission.id)} onMessage={notify}/>}
            {selectedMission.backendStatus === "follow_up_pending" && <div className="pending-callout"><Icon>◷</Icon><p><b>پیگیری بعدی بعد از بررسی سرپرست فعال می‌شود</b><small>سابقه این مراجعه حفظ شده و با تأیید گزارش، دکمه شروع پیگیری مجدد نمایش داده می‌شود.</small></p></div>}
            {["awaiting_supervisor","awaiting_employee","escalated"].includes(selectedMission.followUpRequestStatus??"") && <div className="pending-callout"><Icon>↻</Icon><p><b>این مأموریت هنوز در حال بررسی است</b><small>بعد از اقدام سرپرست، شروع پیگیری مجدد برای شما فعال می‌شود.</small></p></div>}
          </div>}

          {screen === "end-review" && <div className="end-review-screen">
            <button className="back-link" onClick={()=>{setSummaryConfirmed(false);setEndWorkNote("");setScreen("home")}}>→ بازگشت بدون پایان کار</button>
            <div className="end-review-intro"><span>✓</span><h2>مرور و تأیید فعالیت‌های امروز</h2><p>قبل از پایان فعالیت، انجام‌شده‌ها، انجام‌نشده‌ها و مقصدهای امروز را بررسی کنید.</p></div>
            {summaryLoading && !dailySummary ? <div className="summary-loading">در حال دریافت فهرست فعالیت‌ها...</div> : dailySummary ? <EmployeeDailySummaryView summary={dailySummary} /> : <div className="summary-loading">فهرست فعالیت‌ها در دسترس نیست.</div>}
            {dailySummary && <><div className="daily-confirm-check"><input id="confirm-daily-summary" aria-label="تأیید فعالیت‌های امروز" type="checkbox" checked={summaryConfirmed} onChange={event=>setSummaryConfirmed(event.target.checked)} /><span><b>فعالیت‌های امروز مورد تأیید من است</b><small>فهرست کارهای انجام‌شده و انجام‌نشده بالا را بررسی کردم.</small></span></div><label className="end-work-note"><span><b>ثبت توضیحات پایان فعالیت <i>*</i></b><small>خلاصه‌ای از وضعیت امروز، کارهای باقی‌مانده یا نکته لازم برای سرپرست بنویسید.</small></span><textarea value={endWorkNote} onChange={event=>setEndWorkNote(event.target.value)} maxLength={1000} rows={3} placeholder="مثلاً: مأموریت‌های امروز انجام شد؛ پیگیری مجوز برای فردا باقی ماند." required /><em>{endWorkNote.length.toLocaleString("fa-IR")} / ۱۰۰۰</em></label><button className="primary-wide end-work-confirm" disabled={!summaryConfirmed || endWorkNote.trim().length < 3} onClick={confirmEndWork}>تأیید و پایان فعالیت امروز</button></>}
          </div>}

          {screen === "notifications" && <NotificationCenter key={employeeUserId} accountId={employeeUserId} onOpenMissions={()=>{loadEmployeeData().catch(()=>undefined);setScreen("missions")}} onOpenFollowUps={()=>{loadEmployeeData().catch(()=>undefined);setMissionTab("follow_up");setScreen("missions")}} onCounts={setNotificationCounts}/>}
          {screen === "notification-settings" && <NotificationSettings onMessage={notify} onEnabledChange={setEmployeeNotificationEnabled}/>}
          {screen === "account-settings" && <AccountSettings initialFullName={employeeDisplayName} initialUsername={username} onSaved={user=>{setEmployeeDisplayName(user.fullName);setUsername(user.username)}} onMessage={notify}/>}
          {screen === "profile" && <div className="profile-screen"><div className="avatar large">{employeeDisplayName.slice(0,2)}</div><h2>{employeeDisplayName}</h2><p>کارشناس امور اداری</p><div className="profile-list"><button onClick={()=>setScreen("account-settings")}><span>نام کاربری، رمز و اطلاعات حساب</span>←</button><button onClick={()=>setScreen("notification-settings")}><span>تنظیمات اعلان‌ها</span><b>{employeeNotificationEnabled?"فعال":"غیرفعال"}</b></button><button onClick={()=>setScreen("notifications")}><span>درخواست‌های باز</span><b>{notificationCounts.open.toLocaleString("fa-IR")}</b></button><button onClick={() => syncQueued().catch(() => undefined)}><span>همگام‌سازی اطلاعات</span><b>{pendingSync ? `${pendingSync.toLocaleString("fa-IR")} مورد` : "همگام"}</b></button><button onClick={() => setEmployeeHelpOpen(current => !current)}><span>راهنمای استفاده</span><b>{employeeHelpOpen ? "بستن" : "مشاهده"}</b></button><button className="logout" onClick={async () => {syncNativeTracking(false);clearNativeAuthenticatedUser();await detachPushDevice();await api("/api/auth/logout",{method:"POST"});setEmployeeUserId("");setPendingSync(0);setSyncConflicts([]);setSyncQuarantined([]);setScreen("home");setPassword("");setSignedIn(false);}}><span>خروج از حساب</span>←</button></div>{employeeHelpOpen&&<section className="employee-help-card"><h3>راهنمای سریع کار روزانه</h3><ol><li>ابتدا از صفحه <b>خانه</b> دکمه <b>شروع فعالیت</b> را بزنید و اجازه GPS و اعلان را روی Allow بگذارید.</li><li>کارها به ترتیب <b>اولویت انجام (۱ بالاترین)</b> چیده شده‌اند؛ مأموریت اول را باز کنید و <b>شروع این مأموریت</b> را بزنید.</li><li>پس از رسیدن به مقصد، <b>ثبت مقصد</b> و در پایان <b>نتیجه کار</b> را ثبت کنید. در صورت قطع اینترنت، داده‌ها روی گوشی ذخیره و خودکار ارسال می‌شوند.</li><li>در پایان روز از صفحه <b>خانه</b> دکمه <b>پایان فعالیت</b> را بزنید.</li></ol></section>}</div>}
        </div>

        <nav className="bottom-nav" aria-label="ناوبری اپ">
          <button className={screen === "home" ? "active" : ""} onClick={() => setScreen("home")}><Icon>⌂</Icon><span>خانه</span></button>
          <button className={screen === "missions" || screen === "work" || screen === "new" || screen === "mission-detail" ? "active" : ""} onClick={() => {setScreen("missions");void refreshEmployeeMissions().catch(()=>undefined)}}><Icon>▣</Icon><span>مأموریت‌ها</span><i>{missions.filter(m=>["open","in_progress","follow_up"].includes(m.status)).length.toLocaleString("fa-IR")}</i></button>
          <button onClick={() => setScreen("new")} className="nav-add" aria-label="مأموریت جدید"><Icon>＋</Icon></button>
          <button className={screen === "report" || screen === "end-review" ? "active" : ""} onClick={openMyReport}><Icon>▤</Icon><span>گزارش من</span></button>
          <button className={["profile","notification-settings","account-settings"].includes(screen) ? "active" : ""} onClick={() => setScreen("profile")}><Icon>♙</Icon><span>حساب</span></button>
        </nav>
        {toast && <div className="toast" role="status">{toast}</div>}
      </section>

      <div className="employee-context context-left">
        <span className="eyebrow">سناریوی پیشنهادی</span>
        <div className="flow-list"><span className={workStep === 0 ? "active" : "done"}><i>۱</i>ثبت مقصد</span><span className={workStep === 1 ? "active" : workStep > 1 ? "done" : ""}><i>۲</i>ثبت نتیجه</span><span className={workStep === 2 ? "active" : workStep > 2 ? "done" : ""}><i>۳</i>مدرک و هزینه</span><span className={workStep === 3 ? "active" : workStep > 3 ? "done" : ""}><i>۴</i>تأیید سرپرست</span></div>
        <button onClick={() => {setScreen("work"); setWorkStep(0);}}>مشاهده جریان کامل ←</button>
      </div>
    </main>
  );
}

function LiveMap({ locations, destinations, routeSegments, focus }: { locations: ApiLocation[]; destinations: ApiDestination[]; routeSegments: MapRouteSegment[]; focus?: boolean }) {
  const visibleUsers = new Set(locations.map(location=>location.userId));
  const visibleRoutes = routeSegments.filter(segment=>visibleUsers.has(segment.userId));
  if (!locations.length && !destinations.length && !visibleRoutes.length) return <div className={`live-map-empty live-map-blank ${focus ? "large" : ""}`}><div><Icon>⌖</Icon><b>هنوز موقعیتی ثبت نشده است</b><span>مکان فعلی پس از شروع فعالیت و پین‌های شماره‌دار پس از «ثبت مقصد» کارمند اینجا نمایش داده می‌شوند.</span></div></div>;
  return <OperationsMap currentLocations={locations} destinations={destinations} routeSegments={visibleRoutes} large={focus} />;
}

function AdminPerformanceReports({ rows, totals, dailySeries, comparison, destinations, routeUsers, period, onPeriodChange, policy }: { rows:ApiReportRow[]; totals:ApiReportTotals|null; dailySeries:ApiReportDailyPoint[]; comparison:ApiReportComparison|null; destinations:ApiDestination[]; routeUsers:ApiUser[]; period:"daily"|"weekly"|"monthly"; onPeriodChange:(value:"daily"|"weekly"|"monthly")=>void; policy?:{standardStart:string;standardDailyMinutes:number;note:string} }) {
  const [selectedId, setSelectedId] = useState("");
  const selected = rows.find(row=>row.id===selectedId) ?? rows[0];
  const selectedDestinations = selected ? destinations.filter(destination=>destination.userId===selected.id) : [];
  const [routeToday] = useState(()=>currentTehranDayKey());
  const [routeOldestDate] = useState(()=>currentTehranDayKey(new Date(Date.now() - 89 * 86_400_000)));
  const [routeDate,setRouteDate] = useState(routeToday);
  const [routeUserId,setRouteUserId] = useState("");
  const activeRouteUserId = routeUserId || selected?.id || routeUsers[0]?.id || "";
  const routeUser = routeUsers.find(user=>user.id===activeRouteUserId) ?? (selected ? {id:selected.id,fullName:selected.fullName} : null);
  const historicalRouteKey = period==="daily"&&activeRouteUserId ? `${routeDate}:${activeRouteUserId}` : "";
  const [historicalRouteState,setHistoricalRouteState] = useState<{key:string;data:ApiHistoricalRoute|null;error:string}>({key:"",data:null,error:""});
  const historicalRoute = historicalRouteState.key===historicalRouteKey ? historicalRouteState.data : null;
  const historicalRouteError = historicalRouteState.key===historicalRouteKey ? historicalRouteState.error : "";
  const historicalRouteLoading = Boolean(historicalRouteKey&&historicalRouteState.key!==historicalRouteKey);
  useEffect(()=>{
    if(!historicalRouteKey)return;
    const controller=new AbortController();
    const query=new URLSearchParams({date:routeDate,userId:activeRouteUserId});
    api<ApiHistoricalRoute>(`/api/locations/routes?${query.toString()}`,{signal:controller.signal})
      .then(data=>setHistoricalRouteState({key:historicalRouteKey,data,error:""}))
      .catch(error=>{if(!controller.signal.aborted)setHistoricalRouteState({key:historicalRouteKey,data:null,error:error instanceof Error?error.message:"دریافت مسیر ناموفق بود"})});
    return()=>controller.abort();
  },[activeRouteUserId,historicalRouteKey,routeDate]);
  const advisoryInsightsKey = selected?.id ? `${period}:${selected.id}` : "";
  const [advisoryInsightsState,setAdvisoryInsightsState] = useState<{key:string;data:ApiAdvisoryInsights|null}>({key:"",data:null});
  const advisoryInsights = advisoryInsightsState.key===advisoryInsightsKey ? advisoryInsightsState.data : null;
  const advisoryInsightsLoading = Boolean(advisoryInsightsKey&&advisoryInsightsState.key!==advisoryInsightsKey);
  useEffect(()=>{
    if(!selected?.id||!advisoryInsightsKey)return;
    const controller=new AbortController();
    const query=new URLSearchParams({period,userId:selected.id});
    api<ApiAdvisoryResponse>(`/api/insights/performance?${query.toString()}`,{signal:controller.signal})
      .then(result=>setAdvisoryInsightsState({key:advisoryInsightsKey,data:result.insights}))
      .catch(()=>{if(!controller.signal.aborted)setAdvisoryInsightsState({key:advisoryInsightsKey,data:null})});
    return()=>controller.abort();
  },[advisoryInsightsKey,period,selected?.id]);
  const routeDestinations = routeDate===routeToday ? destinations.filter(destination=>destination.userId===activeRouteUserId) : [];
  const exportUrl = `/api/reports/export?period=${period}`;
  const chartSeries = selected?.dailySeries?.length ? selected.dailySeries : dailySeries;
  const chartMax = Math.max(1,...chartSeries.flatMap(point=>[point.activeMinutes,point.travelMinutes,point.successfulCount*60]));
  const activeChange = comparisonLabel(comparison?.metrics.activeMinutes);
  const completedChange = comparisonLabel(comparison?.metrics.completedCount);
  const successChange = comparisonLabel(comparison?.metrics.successRate);
  const missionTimeChange = comparisonLabel(comparison?.metrics.averageMissionMinutes, true);
  const distanceChange = comparisonLabel(comparison?.metrics.averageMissionDistanceKm, true);
  const gpsChange = comparisonLabel(comparison?.metrics.gpsGapMinutes, true);
  return <div className="reports-layout reports-v2">
    {period==="daily"&&routeUser&&<section className="panel report-destination-map historical-route-panel"><div className="panel-head"><div><h2>مسیر روزانه {routeUser.fullName}</h2><p>خط‌های واقعی GPS، توقف‌های حداقل ۵ دقیقه و وقفه‌های بیش از ۲ دقیقه</p></div><span>{historicalRoute?.coverage.returnedPointCount.toLocaleString("fa-IR")??"۰"} نقطه نمایش‌داده‌شده</span></div><div className="historical-route-controls"><label><span>روز مسیر</span><input type="date" min={routeOldestDate} max={routeToday} value={routeDate} onChange={event=>setRouteDate(event.target.value)}/></label><label><span>کارمند</span><select value={activeRouteUserId} onChange={event=>setRouteUserId(event.target.value)}>{routeUsers.map(user=><option key={user.id} value={user.id}>{user.fullName}{user.status!=="active"?" · غیرفعال":""}</option>)}</select></label></div>{historicalRouteLoading?<div className="report-map-empty"><Icon>⌖</Icon><b>در حال دریافت مسیر روز انتخابی...</b></div>:historicalRouteError?<div className="report-map-empty error"><Icon>!</Icon><b>{historicalRouteError}</b></div>:historicalRoute&&historicalRoute.coverage.sampledPointCount>0?<><OperationsMap currentLocations={[]} destinations={routeDestinations} routeSegments={historicalRoute.segments} routeStops={historicalRoute.stops} gpsGaps={historicalRoute.gpsGaps}/><div className="historical-route-coverage"><span><small>وضعیت پوشش</small><b>{historicalRoute.coverage.status==="complete"?"کامل":historicalRoute.coverage.status==="partial"?"دارای وقفه":"بدون داده"}</b></span><span><small>توقف‌ها</small><b>{historicalRoute.coverage.stopCount.toLocaleString("fa-IR")}</b></span><span><small>وقفه GPS</small><b>{historicalRoute.coverage.gapCount.toLocaleString("fa-IR")} مورد · {historicalRoute.coverage.gapMinutes.toLocaleString("fa-IR")} دقیقه</b></span>{historicalRoute.coverage.truncated&&<em>برای سرعت نمایش، نقاط مسیر خلاصه شده‌اند.</em>}</div>{routeDestinations.length>0&&<div className="report-pin-list">{routeDestinations.map(destination=><span key={destination.id}><i>{destination.sequence.toLocaleString("fa-IR")}</i><b>{destination.missionTitle}</b><small>{destination.destinationName} · {formatPersianDateTime(destination.recordedAt)}</small></span>)}</div>}</>:<div className="report-map-empty"><Icon>⌖</Icon><b>در این روز مسیر معتبری ثبت نشده است</b><small>فقط نقاط GPS با دقت حداکثر ۱۰۰ متر نمایش داده می‌شوند.</small></div>}</section>}
    {period!=="daily"&&selected&&<section className="panel report-destination-map"><div className="panel-head"><div><h2>نقشه مقصدهای {selected.fullName}</h2><p>{period==="weekly"?"پین‌های ۷ روز اخیر؛ شماره‌گذاری هر روز جداست":"پین‌های ۳۰ روز اخیر؛ شماره‌گذاری هر روز جداست"}</p></div><span>{selectedDestinations.length.toLocaleString("fa-IR")} مقصد ثبت‌شده</span></div>{selectedDestinations.length?<><OperationsMap currentLocations={[]} destinations={selectedDestinations}/><div className="report-pin-list">{selectedDestinations.map(destination=><span key={destination.id}><i>{destination.sequence.toLocaleString("fa-IR")}</i><b>{destination.missionTitle}</b><small>{destination.destinationName} · {formatPersianDateTime(destination.recordedAt)}</small></span>)}</div></>:<div className="report-map-empty"><Icon>⌖</Icon><b>در این بازه مقصدی ثبت نشده است</b><small>هر بار کارمند «ثبت مقصد» را بزند، پین همان مأموریت اینجا ذخیره می‌شود.</small></div>}</section>}
    <div className="report-commandbar"><div className="period-selector"><button className={period==="daily"?"active":""} onClick={()=>onPeriodChange("daily")}>روزانه</button><button className={period==="weekly"?"active":""} onClick={()=>onPeriodChange("weekly")}>هفتگی</button><button className={period==="monthly"?"active":""} onClick={()=>onPeriodChange("monthly")}>ماهانه</button></div><div className="report-export-actions"><a href={`${exportUrl}&format=xlsx`}>⇩ Excel واقعی</a><a href={exportUrl}>CSV</a><button onClick={()=>window.open(`${exportUrl}&format=print`,"_blank","noopener,noreferrer")}>▤ چاپ / ذخیره PDF</button></div></div>
    <div className="report-policy"><Icon>◷</Icon><span><b>معیار محاسبه حضور</b><small>{policy?.note ?? "معیار فعلی سامانه شروع ۰۸:۳۰ و ۸ ساعت کار در هر روز حضور است."}</small></span></div>
    {totals&&<><div className="report-kpis report-kpis-comparative"><div><small>کل کارکرد</small><b>{formatMinutes(totals.activeMinutes)}</b><em className={activeChange.className}>{activeChange.text}</em></div><div><small>مأموریت تکمیل‌شده</small><b>{totals.completedCount.toLocaleString("fa-IR")}</b><em className={completedChange.className}>{completedChange.text}</em></div><div><small>درصد انجام موفق</small><b>{totals.successRate.toLocaleString("fa-IR")}٪</b><em className={successChange.className}>{successChange.text}</em></div><div><small>موفقیت اولین مراجعه</small><b>{totals.firstVisitSuccessRate.toLocaleString("fa-IR")}٪</b><em>{totals.firstVisitSuccessfulCount.toLocaleString("fa-IR")} مأموریت</em></div><div><small>میانگین زمان مأموریت</small><b>{formatMinutes(totals.averageMissionMinutes)}</b><em className={missionTimeChange.className}>{missionTimeChange.text}</em></div><div><small>میانگین کل زمان مسیر</small><b>{formatMinutes(totals.averageTravelMinutes)}</b><em>{formatMinutes(totals.travelMinutes)} مجموع از شروع تا مقصد</em></div><div><small>میانگین حضور مقصد</small><b>{formatMinutes(totals.averageOnSiteMinutes)}</b><em>{formatMinutes(totals.onSiteMinutes)} مجموع</em></div><div><small>میانگین مسافت مأموریت</small><b>{totals.averageMissionDistanceKm.toLocaleString("fa-IR")} km</b><em className={distanceChange.className}>{distanceChange.text}</em></div><div><small>پوشش معتبر GPS</small><b>{totals.gpsCoverageRate.toLocaleString("fa-IR")}٪</b><em>{totals.gpsGapMinutes.toLocaleString("fa-IR")} دقیقه وقفه داخل فعالیت</em></div><div className={totals.gpsGapMinutes?"danger":""}><small>وقفه داخل فعالیت: GPS / اینترنت</small><b>{totals.gpsGapMinutes.toLocaleString("fa-IR")} / {totals.internetGapMinutes.toLocaleString("fa-IR")}</b><em className={gpsChange.className}>{gpsChange.text}</em></div><div><small>هزینه ثبت‌شده</small><b>{totals.totalExpenses.toLocaleString("fa-IR")}</b><em>تومان</em></div><div className="pending"><small>امتیاز قطعی / در انتظار</small><b>{totals.confirmedScore.toLocaleString("fa-IR")} / {totals.pendingScore.toLocaleString("fa-IR")}</b></div></div>
    <section className="panel performance-week-chart"><div className="panel-head"><div><h2>عملکرد کاری در طول بازه</h2><p>{selected?`نمایش ${selected.fullName}`:"مجموع تیم"} · کارکرد، زمان مسیر و تعداد مأموریت موفق</p></div><span>مقایسه روزبه‌روز</span></div>{chartSeries.length?<><div className="performance-chart-legend"><span className="work">کارکرد</span><span className="travel">زمان مسیر</span><span className="success">مأموریت موفق</span></div><div className="performance-multi-chart">{chartSeries.map(point=><div key={point.date} className="performance-chart-day"><div className="performance-chart-bars"><i className="work" style={{height:`${Math.max(3,point.activeMinutes/chartMax*100)}%`}} title={`${point.activeMinutes} دقیقه کارکرد`}/><i className="travel" style={{height:`${Math.max(3,point.travelMinutes/chartMax*100)}%`}} title={`${point.travelMinutes} دقیقه مسیر`}/><i className="success" style={{height:`${Math.max(3,point.successfulCount*60/chartMax*100)}%`}} title={`${point.successfulCount} مأموریت موفق`}/></div><b>{point.successfulCount.toLocaleString("fa-IR")}</b><small>{new Date(point.date).toLocaleDateString("fa-IR-u-ca-persian",{weekday:"short",day:"numeric"})}</small></div>)}</div></>:<div className="empty-state compact"><span>▥</span><h3>داده‌ای برای نمودار وجود ندارد</h3></div>}</section></>}
    {selected&&<section className="panel mission-travel-panel"><div className="panel-head"><div><h2>مسیر هر مأموریتِ {selected.fullName}</h2><p>زمان مسیر از شروع تا مقصد است؛ سرعت و حرکت، تخمین GPS هستند. وقفه بیش از ۲ دقیقه یا جهش نامعتبر، حرکت یا توقف قطعی محسوب نمی‌شود.</p></div><span>{selected.movement.missionTrips.length.toLocaleString("fa-IR")} مسیر</span></div>{selected.movement.missionTrips.length?<div className="report-table-scroll"><table className="report-table mission-travel-table"><thead><tr><th>مأموریت</th><th>شروع مسیر</th><th>ثبت مقصد</th><th>کل زمان مسیر</th><th>حرکت واقعی</th><th>توقف ثبت‌شده</th><th>مسافت</th><th>پوشش GPS</th></tr></thead><tbody>{selected.movement.missionTrips.map(trip=><tr key={trip.missionId}><td><b>{trip.title}</b><small>{trip.destinationName ?? "مقصد ثبت نشده"}</small></td><td>{formatPersianDateTime(trip.startedAt ?? undefined)}</td><td>{formatPersianDateTime(trip.destinationRecordedAt ?? undefined)}</td><td><b>{formatMinutes(trip.travelMinutes)}</b></td><td>{formatMinutes(trip.movingMinutes)}</td><td>{formatMinutes(trip.stoppedMinutes)}</td><td><b>{trip.distanceKm.toLocaleString("fa-IR")} km</b><small>{trip.averageMovingSpeedKmh>0?`میانگین تخمینی ${trip.averageMovingSpeedKmh.toLocaleString("fa-IR")} km/h`:"بدون حرکت معتبر"}</small></td><td><span className={`coverage-badge ${trip.coverageStatus}`}>{trip.coverageStatus==="complete"?"کامل":trip.coverageStatus==="partial"?"ناقص":"بدون داده"}</span><small>{trip.pointCount.toLocaleString("fa-IR")} نقطه</small></td></tr>)}</tbody></table></div>:<div className="empty-state compact-empty"><span>⌖</span><h3>هنوز مسیر مأموریتی ثبت نشده است</h3><p>برای محاسبه، مأموریت باید شروع شود و سپس مقصد آن ثبت شود.</p></div>}</section>}
    <section className="panel report-table-panel"><div className="panel-head"><div><h2>گزارش عملکرد اعضای تیم</h2><p>روی نام هر کاربر بزنید تا ریز گزارش نمایش داده شود</p></div><span>{rows.length.toLocaleString("fa-IR")} کارمند فعال</span></div>{rows.length?<div className="report-table-scroll"><table className="report-table"><thead><tr><th>کارمند</th><th>کارکرد</th><th>تکمیل</th><th>موفقیت</th><th>اولین مراجعه</th><th>باز / معوق</th><th>زمان مأموریت</th><th>مسافت مأموریت</th><th>GPS / اینترنت</th><th>هزینه</th><th>امتیاز</th></tr></thead><tbody>{rows.map(row=><tr key={row.id} className={selected?.id===row.id?"selected":""} onClick={()=>setSelectedId(row.id)}><td><b>{row.fullName}</b><small>{row.supervisorName ? `سرپرست: ${row.supervisorName}` : row.username}</small></td><td>{formatMinutes(row.attendance.activeMinutes)}</td><td><strong>{row.missions.completedCount.toLocaleString("fa-IR")}</strong><small>{row.missions.completionRate.toLocaleString("fa-IR")}٪ تکمیل</small></td><td><b>{row.missions.successRate.toLocaleString("fa-IR")}٪</b><small>{row.missions.successfulCount.toLocaleString("fa-IR")} موفق</small></td><td>{row.missions.firstVisitSuccessRate.toLocaleString("fa-IR")}٪</td><td><span>{row.missions.openCount.toLocaleString("fa-IR")} باز</span><em>{row.missions.overdueCount.toLocaleString("fa-IR")} معوق</em></td><td><b>{formatMinutes(row.missions.averageMissionMinutes)}</b><small>{formatMinutes(row.movement.averageTravelMinutes)} مسیر</small></td><td>{row.movement.missionDistanceKm.toLocaleString("fa-IR")} km<small>میانگین {row.movement.averageMissionDistanceKm.toLocaleString("fa-IR")}</small></td><td><b>{row.integrity.gpsCoverageRate.toLocaleString("fa-IR")}٪ پوشش</b><small>{row.integrity.gpsGapMinutes.toLocaleString("fa-IR")} / {row.integrity.internetGapMinutes.toLocaleString("fa-IR")} دقیقه</small></td><td>{row.finance.total.toLocaleString("fa-IR")}</td><td><b>{row.quality.confirmedScore.toLocaleString("fa-IR")}</b><small>{row.quality.pendingScore.toLocaleString("fa-IR")} در انتظار</small></td></tr>)}</tbody></table></div>:<div className="empty-state"><span>▤</span><h3>داده‌ای در این بازه وجود ندارد</h3><p>پس از ثبت فعالیت و مأموریت، گزارش واقعی اینجا نمایش داده می‌شود.</p></div>}</section>
    {selected&&<div className="report-detail-grid">
      <AdvisoryInsightsCard insights={advisoryInsights} loading={advisoryInsightsLoading} />
      <section className="panel report-detail destination-time-report"><h3>زمان ثبت مقصدها</h3><div className="report-metric-list"><span><small>اولین ثبت مقصد</small><b>{formatPersianDateTime(selected.movement.firstDestinationAt ?? undefined)}</b></span><span><small>آخرین ثبت مقصد</small><b>{formatPersianDateTime(selected.movement.lastDestinationAt ?? undefined)}</b></span></div><p>این زمان‌ها از اولین و آخرین باری که کارمند در بازه گزارش دکمه «ثبت مقصد» را زده محاسبه می‌شوند.</p></section>
      <section className="panel report-detail"><div className="report-detail-head"><span className="avatar large blue">{selected.fullName.slice(0,2)}</span><div><h2>{selected.fullName}</h2><p>{period==="daily"?"گزارش روزانه":period==="weekly"?"گزارش ۷ روز اخیر":"گزارش ۳۰ روز اخیر"}</p></div></div><h3>حضور و کارکرد</h3><div className="report-metric-list"><span><small>اولین ورود</small><b>{formatPersianDateTime(selected.attendance.firstStartAt ?? undefined)}</b></span><span><small>آخرین خروج</small><b>{formatPersianDateTime(selected.attendance.lastEndAt ?? undefined)}</b></span><span><small>تأخیر</small><b>{formatMinutes(selected.attendance.lateMinutes)}</b></span><span><small>اضافه‌کار / کسری</small><b>{formatMinutes(selected.attendance.overtimeMinutes)} / {formatMinutes(selected.attendance.shortfallMinutes)}</b></span><span><small>زمان بدون GPS و محاسبه‌نشده</small><b>{formatMinutes(selected.attendance.unverifiedGpsMinutes)}</b></span><span><small>خوداظهاری در انتظار</small><b>{formatMinutes(selected.attendance.pendingCorrectionMinutes)}</b></span><span><small>تعداد شروع خوداظهاری</small><b>{selected.attendance.selfReportedStartCount.toLocaleString("fa-IR")}</b></span></div></section>
      <section className="panel report-detail"><h3>ماموریت‌ها</h3><div className="report-metric-list"><span><small>تخصیص / تکمیل</small><b>{selected.missions.assignedCount.toLocaleString("fa-IR")} / {selected.missions.completedCount.toLocaleString("fa-IR")}</b></span><span><small>موفق / نیازمند پیگیری</small><b>{selected.missions.successfulCount.toLocaleString("fa-IR")} / {selected.missions.followUpCount.toLocaleString("fa-IR")}</b></span><span><small>درصد موفقیت / اولین مراجعه</small><b>{selected.missions.successRate.toLocaleString("fa-IR")}٪ / {selected.missions.firstVisitSuccessRate.toLocaleString("fa-IR")}٪</b></span><span><small>در انتظار / رد یا اصلاح</small><b>{selected.missions.pendingCount.toLocaleString("fa-IR")} / {selected.missions.rejectedCount.toLocaleString("fa-IR")}</b></span><span><small>میانگین زمان کل مأموریت</small><b>{formatMinutes(selected.missions.averageMissionMinutes)}</b></span><span><small>میانگین مسیر / حضور مقصد</small><b>{formatMinutes(selected.movement.averageTravelMinutes)} / {formatMinutes(selected.movement.averageOnSiteMinutes)}</b></span></div></section>
      <section className="panel report-detail"><h3>حرکت و یکپارچگی</h3><div className="report-metric-list"><span><small>کل زمان مسیر (شروع تا مقصد)</small><b>{formatMinutes(selected.movement.travelMinutes)}</b></span><span><small>حرکت واقعی با GPS</small><b>{formatMinutes(selected.movement.movingMinutes)}</b></span><span><small>توقف ثبت‌شده در مسیر</small><b>{formatMinutes(selected.movement.stoppedMinutes)}</b></span><span><small>مسافت / میانگین هر مأموریت</small><b>{selected.movement.missionDistanceKm.toLocaleString("fa-IR")} / {selected.movement.averageMissionDistanceKm.toLocaleString("fa-IR")} km</b></span><span><small>زمان حضور در مقصد</small><b>{formatMinutes(selected.movement.onSiteMinutes)}</b></span><span><small>پوشش معتبر GPS</small><b>{selected.integrity.gpsCoverageRate.toLocaleString("fa-IR")}٪</b></span><span><small>وقفه داخل فعالیت: GPS / اینترنت</small><b>{selected.integrity.gpsGapMinutes.toLocaleString("fa-IR")} / {selected.integrity.internetGapMinutes.toLocaleString("fa-IR")} دقیقه</b></span><span><small>نقاط GPS / هشدار باز</small><b>{selected.movement.locationPointCount.toLocaleString("fa-IR")} / {selected.integrity.openCount.toLocaleString("fa-IR")}</b></span></div>{selected.movement.destinations.length>0&&<div className="report-destinations">{selected.movement.destinations.map(value=><span key={value}>⌖ {value}</span>)}</div>}</section>
      <section className="panel report-detail"><h3>کیفیت، مدارک و هزینه</h3><div className="report-metric-list"><span><small>مدارک ثبت‌شده</small><b>{selected.quality.attachmentCount.toLocaleString("fa-IR")}</b></span><span><small>نرخ تأیید فعلی</small><b>{selected.quality.firstPassApprovalRate.toLocaleString("fa-IR")}٪</b></span><span><small>هزینه تأیید / در انتظار</small><b>{selected.finance.approved.toLocaleString("fa-IR")} / {selected.finance.pending.toLocaleString("fa-IR")}</b></span><span><small>میانگین هزینه هر مأموریت</small><b>{selected.finance.averagePerMission.toLocaleString("fa-IR")} تومان</b></span></div></section>
      {selected.attendance.endNotes.length>0&&<section className="panel report-end-notes"><h3>توضیحات ثبت‌شده هنگام پایان فعالیت</h3>{selected.attendance.endNotes.map(note=><div key={`${note.at}-${note.note}`}><time>{formatPersianDateTime(note.at)}</time><p>{note.note}</p></div>)}</section>}
    </div>}
  </div>;
}

function AdminPanel() {
  const [adminSignedIn, setAdminSignedIn] = useState(false);
  const [adminUserId, setAdminUserId] = useState("");
  const [adminRole, setAdminRole] = useState<"owner" | "admin" | "supervisor">("admin");
  const [adminDisplayName, setAdminDisplayName] = useState("مدیر سیستم");
  const [adminUsername, setAdminUsername] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [adminError, setAdminError] = useState("");
  const [adminNotificationCounts,setAdminNotificationCounts]=useState({unread:0,open:0});
  const [screen, setScreen] = useState<AdminScreen>(restoreAdminScreen);
  const [selected, setSelected] = useState(0);
  const [approvalFilter, setApprovalFilter] = useState("pending");
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);
  const [adminSearch, setAdminSearch] = useState("");
  const [userStatusFilter, setUserStatusFilter] = useState<"all" | "active" | "disabled">("all");
  const [adminHelpOpen, setAdminHelpOpen] = useState(false);
  const [toast, setToast] = useState("");
  const [accessStage, setAccessStage] = useState<"list" | "create" | "edit" | "issued">("list");
  const [accessEditingId, setAccessEditingId] = useState<string | null>(null);
  const [accessStatus, setAccessStatus] = useState<"active" | "disabled">("active");
  const [accessSubmitting, setAccessSubmitting] = useState(false);
  const [employeeName, setEmployeeName] = useState("");
  const [employeeUsername, setEmployeeUsername] = useState("");
  const [temporaryPassword, setTemporaryPassword] = useState("");
  const [employeeMobile, setEmployeeMobile] = useState("");
  const [accessRole, setAccessRole] = useState<"admin" | "supervisor" | "employee">("employee");
  const [accessSupervisorId, setAccessSupervisorId] = useState("");
  const [adminUsers, setAdminUsers] = useState<ApiUser[]>([]);
  const [adminMissions, setAdminMissions] = useState<ApiMission[]>([]);
  const [adminMissionFilter, setAdminMissionFilter] = useState<"all"|"open"|"in_progress"|"pending"|"follow_up"|"done"|"cancelled">("all");
  const [adminMissionSort, setAdminMissionSort] = useState<"newest"|"oldest"|"deadline"|"priority"|"execution_rank"|"employee"|"status">("execution_rank");
  const [adminMissionAssignees, setAdminMissionAssignees] = useState<string[]>([]);
  const [missionFormOpen, setMissionFormOpen] = useState(false);
  const [missionAssigneeList, setMissionAssigneeList] = useState<MissionAssigneesResponse | null>(null);
  const missionFormRequest = useRef<AbortController | null>(null);
  const missionAssigneeOptions = missionAssigneeList?.accountId === adminUserId ? missionAssigneeList.assignees : [];
  useEffect(() => () => { missionFormRequest.current?.abort(); }, [adminUserId, adminSignedIn]);
  const [missionEditingId, setMissionEditingId] = useState<string | null>(null);
  const [missionCancelTarget, setMissionCancelTarget] = useState<ApiMission | null>(null);
  const [missionCancelReason, setMissionCancelReason] = useState("");
  const [missionCancelSaving, setMissionCancelSaving] = useState(false);
  const [missionTitle, setMissionTitle] = useState("");
  const [missionDescription, setMissionDescription] = useState("");
  const [missionDestination, setMissionDestination] = useState("");
  const [missionPriority, setMissionPriority] = useState("normal");
  const [missionExecutionRank,setMissionExecutionRank]=useState("5");
  const [missionDeadlineDate, setMissionDeadlineDate] = useState("");
  const [missionDeadlineTime, setMissionDeadlineTime] = useState("");
  const [missionAssignee, setMissionAssignee] = useState("");
  const [missionWorkflowType, setMissionWorkflowType] = useState<"single"|"multi_stage"|"task_list">("single");
  const [missionSteps, setMissionSteps] = useState<MissionStepDraft[]>([emptyMissionStepDraft(0), emptyMissionStepDraft(1)]);
  const [missionTasks, setMissionTasks] = useState<MissionTaskDraft[]>(()=>[emptyMissionTaskDraft(0), emptyMissionTaskDraft(1)]);
  const [missionDraftAttachments, setMissionDraftAttachments] = useState<File[]>([]);
  const [missionSubmitting, setMissionSubmitting] = useState(false);
  const [missionTrace, setMissionTrace] = useState<ApiMissionTrace | null>(null);
  const [missionTraceEvents, setMissionTraceEvents] = useState<ApiMissionEvent[]>([]);
  const [missionTraceOpen, setMissionTraceOpen] = useState(false);
  const [missionTraceLoading, setMissionTraceLoading] = useState(false);
  const [missionTraceScore, setMissionTraceScore] = useState("12");
  const [missionTraceScoreNote, setMissionTraceScoreNote] = useState("");
  const [missionTraceScoreSaving, setMissionTraceScoreSaving] = useState(false);
  const [approvalItems, setApprovalItems] = useState<ApiApproval[]>([]);
  const [liveLocations, setLiveLocations] = useState<ApiLocation[]>([]);
  const [lastLocations, setLastLocations] = useState<ApiLocation[]>([]);
  const [routeSegments, setRouteSegments] = useState<MapRouteSegment[]>([]);
  const [locationView, setLocationView] = useState<"live"|"last">("live");
  const [destinationPins, setDestinationPins] = useState<ApiDestination[]>([]);
  const [lastDestinationPins, setLastDestinationPins] = useState<ApiDestination[]>([]);
  const [reportDestinations, setReportDestinations] = useState<ApiDestination[]>([]);
  const [integrityEvents, setIntegrityEvents] = useState<ApiIntegrityEvent[]>([]);
  const [reportRows, setReportRows] = useState<ApiReportRow[]>([]);
  const [reportTotals, setReportTotals] = useState<ApiReportTotals | null>(null);
  const [reportDailySeries, setReportDailySeries] = useState<ApiReportDailyPoint[]>([]);
  const [reportComparison, setReportComparison] = useState<ApiReportComparison | null>(null);
  const [adminReportPeriod, setAdminReportPeriod] = useState<"daily"|"weekly"|"monthly">("daily");
  const [reportPolicy, setReportPolicy] = useState<{standardStart:string;standardDailyMinutes:number;note:string}>();
  const notify = useCallback((message: string) => { setToast(message); window.setTimeout(() => setToast(""), 2500); }, []);
  const updateFollowUpCount = useCallback((open:number)=>setAdminNotificationCounts(current=>({...current,open})),[]);
  const titles: Record<AdminScreen, [string,string]> = {
    dashboard:["نمای کلی عملیات","وضعیت زنده سامانه بر اساس اطلاعات ثبت‌شده"], live:["ردیابی زنده","موقعیت نیروهای مجاز و جزئیات فعالیت امروز"], missions:["مدیریت مأموریت‌ها","برنامه‌ریزی، تخصیص و پیگیری مأموریت‌های تیم"], actions:["نیازمند اقدام","گفت‌وگو، بررسی و تعیین تکلیف درخواست‌های پیگیری"], access:adminRole === "supervisor" ? ["کاربران زیرمجموعه","مشاهده کارکنانی که مستقیماً زیر نظر شما هستند"] : ["کاربران و دسترسی‌ها","ساخت حساب، تعیین نقش و مدیریت ورود کارکنان"], approvals:["تأییدهای در انتظار","بررسی گزارش‌های خودساخته و هزینه‌ها"], integrity:["مرکز یکپارچگی","بررسی قطعی GPS، فاصله زمانی و رویدادهای مشکوک"], reports:["گزارش‌ها و عملکرد","تحلیل فعالیت میدانی و امتیازهای قطعی"], notifications:["اعلان‌ها و درخواست‌های باز","رویدادهای جدید و کارهای قابل اقدام"], account:["حساب و امنیت","تغییر اطلاعات حساب، نام کاربری، رمز و اعلان گوشی"]
  };
  const nav: {id:AdminScreen; label:string; icon:string; count?:number}[] = [
    {id:"dashboard",label:"داشبورد",icon:"▦"},{id:"live",label:"ردیابی زنده",icon:"⌖"},{id:"missions",label:"مأموریت‌ها",icon:"▣",count:adminMissions.length},{id:"actions",label:"نیازمند اقدام",icon:"↻",count:adminNotificationCounts.open},{id:"access",label:adminRole === "supervisor" ? "کاربران زیرمجموعه" : "کاربران و دسترسی‌ها",icon:"♙",count:adminUsers.length},{id:"approvals",label:"تأییدها",icon:"✓",count:approvalItems.length},{id:"integrity",label:"مرکز یکپارچگی",icon:"◇",count:integrityEvents.filter(event=>event.status==="open").length},{id:"reports",label:"گزارش‌ها",icon:"▤"},{id:"notifications",label:"اعلان‌ها",icon:"♧",count:adminNotificationCounts.unread},{id:"account",label:"حساب و امنیت",icon:"♙"}
  ];

  useEffect(() => {
    persistNavigation("admin", screen);
  }, [screen]);

  const loadAdminData = async (target = screen) => {
    if (target === "access") setAdminUsers((await api<{users:ApiUser[]}>("/api/admin/users")).users);
    if (target === "missions") {
      const [missionData, userData] = await Promise.all([
        api<{missions:ApiMission[]}>("/api/missions"),
        api<{users:ApiUser[]}>("/api/admin/users"),
      ]);
      setAdminMissions(missionData.missions);
      setAdminUsers(userData.users);
    }
    if (target === "approvals") setApprovalItems((await api<{approvals:ApiApproval[]}>("/api/approvals")).approvals);
    if (target === "dashboard") {
      void api<{segments:MapRouteSegment[]}>("/api/locations/routes").then(routes=>setRouteSegments(routes.segments)).catch(()=>undefined);
      const [locations, lastKnown, destinations, lastDestinations, missions, users, approvals, integrity] = await Promise.all([
        api<{locations:ApiLocation[]}>("/api/locations"), api<{locations:ApiLocation[]}>("/api/locations?mode=last"), api<{destinations:ApiDestination[]}>("/api/destinations?period=daily&live=1"), api<{destinations:ApiDestination[]}>("/api/destinations?period=daily&active=1"),
        api<{missions:ApiMission[]}>("/api/missions"), api<{users:ApiUser[]}>("/api/admin/users"), api<{approvals:ApiApproval[]}>("/api/approvals"), api<{events:ApiIntegrityEvent[]}>("/api/integrity"),
      ]);
      setLiveLocations(locations.locations); setLastLocations(lastKnown.locations); setDestinationPins(destinations.destinations); setLastDestinationPins(lastDestinations.destinations); setAdminMissions(missions.missions); setAdminUsers(users.users); setApprovalItems(approvals.approvals); setIntegrityEvents(integrity.events);
    }
    if (target === "live") {
      void api<{segments:MapRouteSegment[]}>("/api/locations/routes").then(routes=>setRouteSegments(routes.segments)).catch(()=>undefined);
      const [locations, lastKnown, destinations, lastDestinations] = await Promise.all([api<{locations:ApiLocation[]}>("/api/locations"), api<{locations:ApiLocation[]}>("/api/locations?mode=last"), api<{destinations:ApiDestination[]}>("/api/destinations?period=daily&live=1"), api<{destinations:ApiDestination[]}>("/api/destinations?period=daily&active=1")]);
      setLiveLocations(locations.locations); setLastLocations(lastKnown.locations); setDestinationPins(destinations.destinations); setLastDestinationPins(lastDestinations.destinations);
    }
    if (target === "integrity") setIntegrityEvents((await api<{events:ApiIntegrityEvent[]}>("/api/integrity")).events);
    if (target === "reports") {
      const [report, destinations, users] = await Promise.all([
        api<{rows:ApiReportRow[];totals:ApiReportTotals;dailySeries:ApiReportDailyPoint[];comparison:ApiReportComparison|null;policy:{standardStart:string;standardDailyMinutes:number;note:string}}>(`/api/reports/summary?period=${adminReportPeriod}`),
        api<{destinations:ApiDestination[]}>(`/api/destinations?period=${adminReportPeriod}`),
        api<{users:ApiUser[]}>("/api/admin/users"),
      ]);
      setReportRows(report.rows); setReportTotals(report.totals); setReportDailySeries(report.dailySeries); setReportComparison(report.comparison); setReportPolicy(report.policy); setReportDestinations(destinations.destinations); setAdminUsers(users.users);
    }
  };

  useEffect(() => {
    if (!adminSignedIn) return;
    const timer = window.setTimeout(() => loadAdminData().catch(error => notify(error.message)), 0);
    return () => window.clearTimeout(timer);
    // Each admin screen owns its matching collection and refreshes after mutations.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminSignedIn, screen]);
  useEffect(() => {
    if (!adminSignedIn || screen !== "reports") return;
    const timer = window.setTimeout(() => loadAdminData("reports").catch(error => notify(error.message)), 0);
    return () => window.clearTimeout(timer);
    // Report period intentionally refreshes only the report collection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminReportPeriod]);
  useEffect(() => {
    if (!adminSignedIn || (screen !== "dashboard" && screen !== "live")) return;
    const timer = window.setInterval(() => loadAdminData("live").catch(error => notify(error.message)), 30_000);
    return () => window.clearInterval(timer);
    // Live tracking refreshes independently so stale or disabled users disappear without a page reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminSignedIn, screen]);
  useEffect(() => { api<{user:{id:string;role:"owner"|"admin"|"supervisor"|"employee";fullName:string;username:string}}>("/api/auth/me").then(({user})=>{if(['owner','admin','supervisor'].includes(user.role)){setNativeAuthenticatedUser(user.id);setAdminUserId(user.id);setAdminRole(user.role as "owner"|"admin"|"supervisor");setAdminDisplayName(user.fullName);setAdminUsername(user.username);setAdminSignedIn(true)}}).catch(()=>undefined); }, []);
  useEffect(()=>{if(!adminSignedIn)return;let active=true;const load=()=>api<{unreadCount:number;openRequestCount:number}>("/api/notifications").then(result=>{if(active)setAdminNotificationCounts({unread:result.unreadCount,open:result.openRequestCount})}).catch(()=>undefined);load();const timer=window.setInterval(load,60_000);return()=>{active=false;window.clearInterval(timer)}},[adminSignedIn]);

  const adminSignIn = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const result = await api<{user:{id:string;role:"owner"|"admin"|"supervisor"|"employee";fullName:string;username:string}}>("/api/auth/login", { method:"POST", body:JSON.stringify({username:adminUsername,password:adminPassword}) });
      if (!['owner','admin','supervisor'].includes(result.user.role)) { await detachPushDevice(); await api("/api/auth/logout",{method:"POST"}); clearNativeAuthenticatedUser(); throw new Error("این حساب دسترسی مدیریتی ندارد."); }
      setNativeAuthenticatedUser(result.user.id); setAdminUserId(result.user.id); setAdminRole(result.user.role as "owner"|"admin"|"supervisor"); setAdminDisplayName(result.user.fullName); setAdminSignedIn(true); setAdminError("");
    } catch (error) { setAdminError(error instanceof Error ? error.message : "ورود ناموفق بود"); }
  };

  const saveAccess = async (e: FormEvent) => {
    e.preventDefault();
    if (accessRole === "employee" && !accessSupervisorId) return notify("برای کارمند باید یک سرپرست انتخاب کنید");
    setAccessSubmitting(true);
    try {
      const editing = accessStage === "edit" && accessEditingId;
      await api(editing ? `/api/admin/users/${accessEditingId}` : "/api/admin/users", {
        method:editing ? "PATCH" : "POST",
        body:JSON.stringify({
          fullName:employeeName,mobile:employeeMobile,username:employeeUsername,
          ...(temporaryPassword ? {temporaryPassword} : {}),role:accessRole,
          supervisorId:accessRole === "employee" ? accessSupervisorId : null,
          ...(editing ? {status:accessStatus} : {}),
        }),
      });
      if (editing && accessEditingId === adminUserId && temporaryPassword) {
        setAccessStage("list"); setAdminUsername(employeeUsername); setAdminPassword(""); setAdminSignedIn(false);
        setAdminError("رمز حساب شما تغییر کرد. برای ادامه با رمز جدید دوباره وارد شوید.");
        return;
      }
      if (editing && accessEditingId && accessStatus === "disabled") {
        setLiveLocations(current => current.filter(location => location.userId !== accessEditingId));
        setLastLocations(current => current.filter(location => location.userId !== accessEditingId));
        setDestinationPins(current => current.filter(destination => destination.userId !== accessEditingId));
        setSelected(0);
      }
      await loadAdminData("access");
      if (editing) { setAccessStage("list"); notify(temporaryPassword ? "اطلاعات و رمز جدید ذخیره شد" : "اطلاعات کاربر ذخیره شد"); }
      else setAccessStage("issued");
    } catch (error) { notify(error instanceof Error ? error.message : "ذخیره دسترسی ناموفق بود"); }
    finally { setAccessSubmitting(false); }
  };

  const openAccessForm = () => {
    setAccessEditingId(null);
    setEmployeeName(""); setEmployeeMobile(""); setEmployeeUsername("");
    setTemporaryPassword(`Rahkar@${Math.floor(1000+Math.random()*9000)}`);
    setAccessRole("employee");
    setAccessStatus("active");
    setAccessSupervisorId(adminUsers.find(user => user.role === "supervisor" && user.status === "active")?.id ?? "");
    setAccessStage("create");
  };

  const openEditUser = (user: ApiUser) => {
    setAccessEditingId(user.id);
    setEmployeeName(user.fullName); setEmployeeMobile(user.mobile); setEmployeeUsername(user.username);
    setTemporaryPassword("");
    setAccessRole(user.role as "admin" | "supervisor" | "employee");
    setAccessSupervisorId(user.role === "employee" ? user.supervisorId ?? "" : "");
    setAccessStatus(user.status === "active" ? "active" : "disabled");
    setAccessStage("edit");
  };

  const toggleUserStatus = async (user: ApiUser) => {
    const nextStatus = user.status === "active" ? "disabled" : "active";
    if (nextStatus === "disabled" && !window.confirm(`حساب «${user.fullName}» غیرفعال شود؟ ورودهای باز او نیز بسته می‌شود.`)) return;
    try {
      await api(`/api/admin/users/${user.id}`, { method:"PATCH", body:JSON.stringify({status:nextStatus}) });
      if (nextStatus === "disabled") {
        setLiveLocations(current => current.filter(location => location.userId !== user.id));
        setLastLocations(current => current.filter(location => location.userId !== user.id));
        setDestinationPins(current => current.filter(destination => destination.userId !== user.id));
        setSelected(0);
      }
      await loadAdminData("access");
      notify(nextStatus === "active" ? "حساب کاربر فعال شد" : "حساب کاربر غیرفعال شد");
    } catch (error) { notify(error instanceof Error ? error.message : "تغییر وضعیت حساب ناموفق بود"); }
  };

  const deleteUser = async (user: ApiUser) => {
    if (!window.confirm(`حساب «${user.fullName}» حذف شود؟ حساب‌های دارای سابقه عملیاتی فقط قابل غیرفعال‌سازی هستند.`)) return;
    try {
      await api(`/api/admin/users/${user.id}`, { method:"DELETE" });
      if (accessEditingId === user.id) setAccessStage("list");
      await loadAdminData("access");
      notify("حساب کاربر حذف شد");
    } catch (error) { notify(error instanceof Error ? error.message : "حذف حساب ناموفق بود"); }
  };

  const openMissionForm = async (mission?: ApiMission) => {
    missionFormRequest.current?.abort();
    const controller = new AbortController();
    missionFormRequest.current = controller;
    const accountId = adminUserId;
    try {
      const list = await api<MissionAssigneesResponse>("/api/missions/assignees", {
        signal: controller.signal, cache: "no-store", headers: { "X-Tapra-User-Id": accountId },
      });
      if (controller.signal.aborted) return;
      if (list.accountId !== accountId || !Array.isArray(list.assignees)) throw new Error("حساب جاری تغییر کرده است؛ صفحه را تازه کنید.");
      const assignable = list.assignees;
      const parsedDeadline = splitStoredDeadline(mission?.deadline);
      setMissionAssigneeList(list);
      setMissionEditingId(mission?.id ?? null);
      setMissionTitle(mission?.title ?? ""); setMissionDescription(mission?.description ?? ""); setMissionDestination(mission?.destinationName ?? "");
      setMissionPriority(mission?.priority ?? "normal");setMissionExecutionRank(String(mission?.executionRank??5)); setMissionDeadlineDate(parsedDeadline.date); setMissionDeadlineTime(parsedDeadline.time);
      setMissionWorkflowType(mission?.workflowType === "multi_stage" ? "multi_stage" : mission?.workflowType === "task_list" ? "task_list" : "single");
      setMissionDraftAttachments([]);
      setMissionSteps(mission?.steps?.length ? mission.steps.map((step,index)=>{const deadline=splitStoredDeadline(step.deadline);return {localId:step.id||`step-${index}`,title:step.title,actionType:step.actionType||"other",description:step.description||"",requiresLocation:Boolean(step.requiresLocation),destinationName:step.destinationName||"",evidenceRequirement:step.evidenceRequirement||"none",deadlineDate:deadline.date,deadlineTime:deadline.time}}) : [emptyMissionStepDraft(0),emptyMissionStepDraft(1)]);
      setMissionTasks(mission?.tasks?.length ? mission.tasks.map((task,index)=>({localId:task.id||`task-${index}`,title:task.title,description:task.description||""})) : [emptyMissionTaskDraft(0),emptyMissionTaskDraft(1)]);
      // Ranking is a suggestion, never consent to assign the first person.
      setMissionAssignee(mission?.assignedTo && assignable.some(user => user.id === mission.assignedTo) ? mission.assignedTo : "");
      setMissionFormOpen(true);
    } catch (error) { if (!controller.signal.aborted) notify(error instanceof Error ? error.message : "دریافت فهرست کاربران ناموفق بود"); }
  };

  const createAdminMission = async (e: FormEvent) => {
    e.preventDefault();
    if (!missionTitle.trim() || !missionAssignee) return notify("عنوان و مسئول مأموریت را انتخاب کنید");
    if (missionAssigneeList?.accountId !== adminUserId || !missionAssigneeOptions.some(user => user.id === missionAssignee)) return notify("مسئول مأموریت در دسترس نیست؛ دوباره انتخاب کنید");
    if (missionWorkflowType === "multi_stage" && (missionSteps.length < 2 || missionSteps.some(step=>step.title.trim().length < 2))) return notify("برای مأموریت چندمرحله‌ای حداقل دو مرحله با عنوان مشخص لازم است");
    if (missionWorkflowType === "task_list" && (missionTasks.length < 2 || missionTasks.length > 10 || missionTasks.some(task=>task.title.trim().length < 2))) return notify("برای مأموریت چندتسکی بین ۲ تا ۱۰ تسک با عنوان مشخص لازم است");
    setMissionSubmitting(true);
    try {
      const editingId = missionEditingId;
      const result = await api<{mission:ApiMission}>(editingId ? `/api/missions/${editingId}` : "/api/missions", { method:editingId ? "PATCH" : "POST", headers:{"X-Tapra-User-Id":adminUserId}, body:JSON.stringify({
        title:missionTitle, description:missionDescription, destinationName:missionDestination,
        priority:missionPriority, executionRank:Number(missionExecutionRank), deadlineDate:missionDeadlineDate || null, deadlineTime:missionDeadlineTime || null, assignedTo:missionAssignee,
        workflowType:missionWorkflowType,
        steps:missionWorkflowType === "multi_stage" ? missionSteps.map(step=>({title:step.title,actionType:step.actionType,description:step.description,requiresLocation:step.requiresLocation,destinationName:step.requiresLocation?step.destinationName:null,evidenceRequirement:step.evidenceRequirement,deadlineDate:step.deadlineDate||null,deadlineTime:step.deadlineTime||null})) : undefined,
        tasks:missionWorkflowType === "task_list" ? missionTasks.map(task=>({title:task.title,description:task.description})) : undefined,
      }) });
      const uploads = await Promise.allSettled(missionDraftAttachments.map(file=>uploadMissionAttachment(String(result.mission.id), file)));
      const failedFiles = missionDraftAttachments.filter((_,index)=>uploads[index].status === "rejected");
      if (failedFiles.length) {
        setMissionDraftAttachments(failedFiles);
        setMissionEditingId(result.mission.id);
        await loadAdminData("missions");
        notify(`مأموریت ذخیره شد؛ بارگذاری ${failedFiles.length.toLocaleString("fa-IR")} فایل ناموفق بود. فایل‌ها را بررسی و دوباره ذخیره کنید.`);
        return;
      }
      setMissionTitle(""); setMissionDescription(""); setMissionDestination(""); setMissionPriority("normal");setMissionExecutionRank("5"); setMissionDeadlineDate(""); setMissionDeadlineTime("");
      setMissionDraftAttachments([]);
      setMissionWorkflowType("single"); setMissionSteps([emptyMissionStepDraft(0),emptyMissionStepDraft(1)]); setMissionTasks([emptyMissionTaskDraft(0),emptyMissionTaskDraft(1)]);
      setMissionFormOpen(false); setScreen("missions");
      await loadAdminData("missions");
      notify(editingId ? "تغییرات مأموریت و فایل‌ها ذخیره شد" : missionDraftAttachments.length ? "مأموریت همراه فایل‌های راهنما ثبت و تخصیص داده شد" : "مأموریت ثبت و به کاربر انتخاب‌شده تخصیص داده شد");
      setMissionEditingId(null);
    } catch (error) { notify(error instanceof Error ? error.message : "ثبت مأموریت ناموفق بود"); }
    finally { setMissionSubmitting(false); }
  };

  const updateMissionExecutionRank=async(mission:ApiMission,executionRank:number)=>{
    if(mission.executionRank===executionRank)return;
    try{
      const result=await api<{mission:Pick<ApiMission,"id"|"executionRank"|"executionRankVersion">}>(`/api/missions/${mission.id}/execution-rank`,{
        method:"PATCH",body:JSON.stringify({executionRank,expectedVersion:Number(mission.executionRankVersion??0)}),
      });
      setAdminMissions(current=>current.map(item=>item.id===mission.id?{...item,...result.mission}:item));
      notify(`رتبه اجرای مأموریت به ${executionRank.toLocaleString("fa-IR")} تغییر کرد`);
    }catch(error){
      notify(error instanceof Error?error.message:"تغییر رتبه اجرا ناموفق بود");
      await loadAdminData("missions").catch(()=>undefined);
    }
  };

  const deleteMission = async (mission: ApiMission) => {
    if (!window.confirm(`مأموریت «${mission.title}» حذف شود؟ این کار فقط قبل از شروع مأموریت مجاز است.`)) return;
    try {
      await api(`/api/missions/${mission.id}`, { method:"DELETE" });
      await loadAdminData("missions");
      notify("مأموریت حذف شد");
    } catch (error) { notify(error instanceof Error ? error.message : "حذف مأموریت ناموفق بود"); }
  };

  const cancelAdminMission = async (event: FormEvent) => {
    event.preventDefault();
    if (!missionCancelTarget) return;
    const reason = missionCancelReason.trim();
    if (reason.length < 3) return notify("دلیل لغو مأموریت را کامل بنویسید");
    setMissionCancelSaving(true);
    try {
      await api(`/api/missions/${missionCancelTarget.id}/cancel`, { method:"POST", body:JSON.stringify({ reason }) });
      setMissionCancelTarget(null);
      setMissionCancelReason("");
      await loadAdminData("missions");
      notify("مأموریت لغو شد و اعلان برای کارمند ارسال شد");
    } catch (error) {
      notify(error instanceof Error ? error.message : "لغو مأموریت ناموفق بود");
    } finally { setMissionCancelSaving(false); }
  };

  const openMissionTrace = async (mission: ApiMission) => {
    setMissionTraceOpen(true);
    setMissionTrace(null);
    setMissionTraceEvents([]);
    setMissionTraceLoading(true);
    try {
      const [result, eventResult] = await Promise.all([
        api<{trace:ApiMissionTrace}>(`/api/missions/${mission.id}/trace`),
        api<{events:ApiMissionEvent[]}>(`/api/missions/${mission.id}/events`),
      ]);
      setMissionTrace(result.trace);
      setMissionTraceEvents(eventResult.events);
      setMissionTraceScore(String(["pending","pending_approval"].includes(result.trace.mission.status) ? result.trace.mission.scorePending : result.trace.mission.scoreConfirmed));
      setMissionTraceScoreNote(result.trace.mission.scoreNote ?? "");
    } catch (error) {
      setMissionTraceOpen(false);
      notify(error instanceof Error ? error.message : "دریافت نقاط مأموریت ناموفق بود");
    } finally { setMissionTraceLoading(false); }
  };

  const saveMissionTraceScore = async () => {
    if (!missionTrace) return;
    const score = Number(missionTraceScore);
    if (!Number.isInteger(score) || score < 0 || score > 12) return notify("امتیاز باید عدد صحیح بین صفر تا ۱۲ باشد");
    if (missionTraceScoreNote.trim().length < 3) return notify("دلیل ارزیابی و امتیاز را بنویسید");
    setMissionTraceScoreSaving(true);
    try {
      const result = await api<{score:number;note:string;scoreState:"pending"|"confirmed"}>(`/api/missions/${missionTrace.mission.id}/trace`, { method:"PATCH", body:JSON.stringify({score,note:missionTraceScoreNote.trim()}) });
      setMissionTrace(current=>current ? { ...current, mission:{ ...current.mission, scorePending:result.scoreState === "pending" ? result.score : current.mission.scorePending, scoreConfirmed:result.scoreState === "confirmed" ? result.score : current.mission.scoreConfirmed, scoreNote:result.note } } : current);
      setAdminMissions(current=>current.map(mission=>mission.id===missionTrace.mission.id ? { ...mission, scorePending:result.scoreState === "pending" ? result.score : mission.scorePending, scoreConfirmed:result.scoreState === "confirmed" ? result.score : mission.scoreConfirmed, scoreNote:result.note } : mission));
      notify(result.scoreState === "pending" ? "ارزیابی ذخیره شد و امتیاز تا تأیید سرپرست در انتظار است" : "ارزیابی و امتیاز قطعی ذخیره شد");
    } catch (error) { notify(error instanceof Error ? error.message : "ثبت امتیاز ناموفق بود"); }
    finally { setMissionTraceScoreSaving(false); }
  };

  const activeApproval = approvalItems.find(item => item.id === selectedApprovalId) ?? approvalItems[0] ?? null;

  const decideApproval = async (decision:"approved"|"rejected"|"revision") => {
    const current = activeApproval;
    if (!current) return notify("موردی برای بررسی وجود ندارد");
    try {
      await api(`/api/approvals/${current.id}/decision`, {method:"POST",body:JSON.stringify({decision,reason:decision === "approved" ? undefined : "نیازمند بررسی و اصلاح گزارش"})});
      setSelectedApprovalId(null);
      await loadAdminData("approvals");notify(decision === "approved" ? "مأموریت تأیید و امتیاز قطعی شد" : "تصمیم ثبت شد");
    } catch (error) { notify(error instanceof Error ? error.message : "ثبت تصمیم ناموفق بود"); }
  };

  const reviewIntegrity = async (event: ApiIntegrityEvent, status:"resolved"|"dismissed"="resolved") => {
    try {
      await api("/api/integrity", { method:"PATCH", body:JSON.stringify({id:event.id,status,note:status==="resolved"?"بررسی و تأیید توسط مدیر":"رد پس از بررسی مدیر"}) });
      await loadAdminData("integrity");
      notify(event.type==="self_reported_work_start"?status==="resolved"?"زمان خوداظهاری تأیید شد":"زمان خوداظهاری رد شد":"تصمیم در گزارش ممیزی ثبت شد");
    } catch (error) { notify(error instanceof Error ? error.message : "ثبت تصمیم ناموفق بود"); }
  };

  const lastLocationsWithFallback = latestLocationsWithWorkFallback(lastLocations, lastDestinationPins);
  const displayedLocations = locationView === "live" ? liveLocations : lastLocationsWithFallback;
  const displayedDestinationPins = locationView === "live" ? destinationPins : lastDestinationPins;
  const selectedLocation = displayedLocations[selected] ?? displayedLocations[0];
  const activeEmployeeCount = new Set(liveLocations.map(location=>location.userId)).size;
  const lastKnownEmployeeCount = new Set(lastLocationsWithFallback.map(location=>location.userId)).size;
  const totalEmployeeCount = adminUsers.filter(user=>user.role==="employee" && user.status==="active").length;
  const todayKey = new Date().toLocaleDateString("en-CA", { timeZone:"Asia/Tehran" });
  const isToday = (value?:string|null) => Boolean(value && new Date(value).toLocaleDateString("en-CA", { timeZone:"Asia/Tehran" }) === todayKey);
  const todayMissions = adminMissions.filter(mission=>isToday(mission.createdAt) || isToday(mission.completedAt));
  const todayCompleted = todayMissions.filter(mission=>["approved","pending","rejected"].includes(mission.status) || Boolean(mission.completedAt));
  const openIntegrityCount = integrityEvents.filter(event=>event.status==="open").length;
  const completionTrend = Array.from({length:7},(_,index)=>{
    const date = new Date(); date.setDate(date.getDate()-(6-index));
    const key = date.toLocaleDateString("en-CA", { timeZone:"Asia/Tehran" });
    const count = adminMissions.filter(mission=>mission.completedAt && new Date(mission.completedAt).toLocaleDateString("en-CA", { timeZone:"Asia/Tehran" })===key).length;
    return { count, label:new Intl.DateTimeFormat("fa-IR",{weekday:"narrow",timeZone:"Asia/Tehran"}).format(date) };
  });
  const trendMax = Math.max(1,...completionTrend.map(day=>day.count));
  const missionMatchesFilter = (mission: ApiMission, filter: typeof adminMissionFilter) => {
    if (filter === "all") return true;
    if (filter === "open") return ["open", "revision", "stage_waiting"].includes(mission.status);
    if (filter === "in_progress") return mission.status === "in_progress";
    if (filter === "pending") return ["pending", "pending_approval"].includes(mission.status);
    if (filter === "follow_up") return ["follow_up", "follow_up_pending"].includes(mission.status);
    if (filter === "cancelled") return mission.status === "cancelled";
    return ["approved", "completed", "rejected"].includes(mission.status);
  };
  const adminMissionEmployeeOptions = [...new Map([
    ...adminUsers.filter(user=>user.role==="employee").map(user=>[user.id,{id:user.id,name:user.fullName}] as const),
    ...adminMissions.filter(mission=>mission.assignedTo).map(mission=>[mission.assignedTo!,{id:mission.assignedTo!,name:mission.employeeName ?? "کاربر"}] as const),
  ]).values()].sort((a,b)=>a.name.localeCompare(b.name,"fa"));
  const employeeFilteredAdminMissions = adminMissionAssignees.length
    ? adminMissions.filter(mission=>Boolean(mission.assignedTo && adminMissionAssignees.includes(mission.assignedTo)))
    : adminMissions;
  const priorityOrder:Record<string,number> = {urgent:0,normal:1,low:2};
  const statusOrder:Record<string,number> = {in_progress:0,stage_waiting:1,open:2,revision:3,follow_up:4,follow_up_pending:5,pending:6,pending_approval:6,approved:7,completed:7,rejected:8,cancelled:9};
  const compareMissionFallback = (a:ApiMission,b:ApiMission) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "");
  const adminSearchNormalized = adminSearch.trim().toLowerCase();
  const filteredAdminMissions = employeeFilteredAdminMissions.filter(mission => {
    if (!missionMatchesFilter(mission, adminMissionFilter)) return false;
    if (!adminSearchNormalized) return true;
    return [mission.title, mission.description, mission.destinationName, mission.employeeName, mission.referrerName]
      .some(value => String(value ?? "").toLowerCase().includes(adminSearchNormalized));
  }).sort((a,b)=>{
    if(adminMissionSort==="oldest") return Date.parse(a.createdAt ?? "") - Date.parse(b.createdAt ?? "");
    if(adminMissionSort==="deadline") {
      const aDeadline = a.deadlineAt ? Date.parse(a.deadlineAt) : Number.POSITIVE_INFINITY;
      const bDeadline = b.deadlineAt ? Date.parse(b.deadlineAt) : Number.POSITIVE_INFINITY;
      return aDeadline-bDeadline || compareMissionFallback(a,b);
    }
    if(adminMissionSort==="priority") return (priorityOrder[a.priority] ?? 9)-(priorityOrder[b.priority] ?? 9) || compareMissionFallback(a,b);
    if(adminMissionSort==="execution_rank")return executionRankSortValue(a.executionRank)-executionRankSortValue(b.executionRank)||compareMissionFallback(a,b);
    if(adminMissionSort==="employee") return (a.employeeName ?? "").localeCompare(b.employeeName ?? "","fa") || compareMissionFallback(a,b);
    if(adminMissionSort==="status") return (statusOrder[a.status] ?? 9)-(statusOrder[b.status] ?? 9) || compareMissionFallback(a,b);
    return compareMissionFallback(a,b);
  });
  const toggleAdminMissionAssignee = (userId:string) => setAdminMissionAssignees(current=>current.includes(userId)?current.filter(id=>id!==userId):[...current,userId]);
  const adminMissionFilters = [
    {id:"all" as const,label:"همه"},{id:"open" as const,label:"باز"},{id:"in_progress" as const,label:"در حال انجام"},
    {id:"pending" as const,label:"منتظر تأیید"},{id:"follow_up" as const,label:"پیگیری مجدد"},{id:"done" as const,label:"انجام‌شده"},{id:"cancelled" as const,label:"لغوشده"},
  ];
  const missionTracePoints: MapTracePoint[] = missionTrace?.steps?.length ? missionTrace.steps.flatMap(step=>[
    step.start ? {...step.start,kind:"start" as const,title:`شروع مرحله ${step.stepNo.toLocaleString("fa-IR")}: ${step.title}`} : null,
    step.destination ? {...step.destination,kind:"destination" as const,title:`مقصد ${step.stepNo.toLocaleString("fa-IR")}: ${step.destinationName||step.title}`} : null,
    step.end ? {...step.end,kind:"end" as const,title:`پایان مرحله ${step.stepNo.toLocaleString("fa-IR")}: ${step.title}`} : null,
  ]).filter((point):point is MapTracePoint=>point!==null) : missionTrace ? [
    missionTrace.points.start ? { ...missionTrace.points.start, kind:"start", title:"نقطه شروع مأموریت" } as MapTracePoint : null,
    missionTrace.points.destination ? { ...missionTrace.points.destination, kind:"destination", title:`مقصد: ${missionTrace.points.destination.destinationName}` } as MapTracePoint : null,
    missionTrace.points.end ? { ...missionTrace.points.end, kind:"end", title:"نقطه پایان مأموریت" } as MapTracePoint : null,
  ].filter((point): point is MapTracePoint => point !== null) : [];

  if (!adminSignedIn) return <main className="admin-login-page" dir="rtl"><section className="admin-login-card"><div className="login-brand"><span className="brand-mark">ر</span><b>راهکار</b><small>ورود مدیریت</small></div><div className="login-copy"><h1>ورود به پنل ادمین</h1><p>فقط مدیر، مالک و سرپرست مجاز هستند.</p></div><form onSubmit={adminSignIn}><label>نام کاربری<input value={adminUsername} onChange={e=>setAdminUsername(e.target.value)} autoComplete="username" /></label><label>رمز عبور<input type="password" value={adminPassword} onChange={e=>setAdminPassword(e.target.value)} autoComplete="current-password" /></label>{adminError&&<div className="login-error">! {adminError}</div>}<button className="primary-wide" type="submit">ورود مدیریت</button></form></section></main>;
  return <main className="admin-app" dir="rtl">
    <aside className="admin-sidebar">
      <div className="brand"><span className="brand-mark">ر</span><span><b>راهکار</b><small>مدیریت عملیات میدانی</small></span></div>
      <nav>{nav.map(n => <button key={n.id} className={screen === n.id ? "active" : ""} onClick={() => setScreen(n.id)}><Icon>{n.icon}</Icon><span>{n.label}</span>{n.count && <i>{n.count}</i>}</button>)}</nav>
      <div className="sidebar-help"><Icon>?</Icon><b>نیاز به راهنما دارید؟</b><p>راهنمای سریع سامانه را ببینید.</p><button type="button" onClick={() => setAdminHelpOpen(true)}>مشاهده راهنما</button></div>
      <div className="admin-profile" role="button" aria-label="حساب و امنیت" tabIndex={0} onClick={()=>setScreen("account")} onKeyDown={event=>{if(event.key==="Enter" || event.key===" "){event.preventDefault();setScreen("account")}}}><div className="avatar">{adminDisplayName.slice(0,2)}</div><span><b>{adminDisplayName}</b><small>{adminRole === "supervisor" ? "سرپرست تیم" : adminRole === "owner" ? "مالک سیستم" : "مدیر سیستم"}</small></span><span aria-hidden="true">⋮</span></div>
    </aside>
    <section className="admin-main">
      <PushNotificationBootstrap active={adminSignedIn && Boolean(adminUserId)} userId={adminUserId} onMessage={notify} />
      <nav className="admin-mobile-nav" aria-label="منوی مدیریت موبایل">
        {nav.map(n => <button key={`mob-${n.id}`} type="button" className={screen === n.id ? "active" : ""} onClick={() => setScreen(n.id)}><Icon>{n.icon}</Icon><span>{n.label}</span>{n.count ? <i>{n.count}</i> : null}</button>)}
      </nav>
      <header className="admin-header"><div><h1>{titles[screen][0]}</h1><p>{titles[screen][1]}</p></div><div className="admin-actions"><label className="search"><Icon>⌕</Icon><input aria-label="جستجو در سامانه" value={adminSearch} onChange={event => setAdminSearch(event.target.value)} placeholder="جستجو در مأموریت، کاربر، هشدار..." />{adminSearch && <button type="button" className="search-clear" aria-label="پاک کردن جستجو" onClick={() => setAdminSearch("")}>×</button>}</label><button className="round notification-round" onClick={()=>setScreen("notifications")} aria-label="اعلان‌ها">♧{adminNotificationCounts.unread>0&&<i/>}{adminNotificationCounts.open>0&&<b>{adminNotificationCounts.open.toLocaleString("fa-IR")}</b>}</button>{!["notifications","account","actions"].includes(screen)&&<button className="primary" onClick={() => screen === "access" && adminRole !== "supervisor" ? openAccessForm() : openMissionForm()}><Icon>＋</Icon> {screen === "access" && adminRole !== "supervisor" ? "ساخت دسترسی" : "مأموریت جدید"}</button>}</div></header>
      <div className="admin-content">
        {screen === "dashboard" && <>
          <div className="kpi-grid">
            <div className="kpi"><span className="kpi-icon blue">♙</span><span><small>نیروی فعال</small><b>{activeEmployeeCount.toLocaleString("fa-IR")} <em>از {totalEmployeeCount.toLocaleString("fa-IR")} نفر</em></b></span><i>GPS واقعی</i></div>
            <div className="kpi"><span className="kpi-icon teal">▣</span><span><small>مأموریت امروز</small><b>{todayMissions.length.toLocaleString("fa-IR")} <em>{todayCompleted.length.toLocaleString("fa-IR")} تعیین‌تکلیف‌شده</em></b></span><i>{todayMissions.length ? `${Math.round(todayCompleted.length/todayMissions.length*100).toLocaleString("fa-IR")}٪` : "بدون داده"}</i></div>
            <div className="kpi"><span className="kpi-icon amber">◷</span><span><small>منتظر تأیید</small><b>{approvalItems.length.toLocaleString("fa-IR")} <em>نیازمند بررسی</em></b></span><i className={approvalItems.length?"warning":""}>{approvalItems.length?"مشاهده":"صف خالی"}</i></div>
            <div className="kpi"><span className="kpi-icon red">◇</span><span><small>هشدار یکپارچگی</small><b>{openIntegrityCount.toLocaleString("fa-IR")} <em>هشدار باز</em></b></span><i className={openIntegrityCount?"warning":""}>{openIntegrityCount?"بررسی":"بدون هشدار"}</i></div>
          </div>
          <div className="dashboard-grid">
            <section className="panel map-panel"><div className="panel-head"><div><h2>{locationView === "live" ? "موقعیت زنده و مقصدهای امروز" : "آخرین موقعیت GPS یا نقطه کاری نیروها"}</h2><p>{locationView === "live" ? `${liveLocations.length.toLocaleString("fa-IR")} موقعیت زنده · ${destinationPins.length.toLocaleString("fa-IR")} مقصد شماره‌دار` : `${lastKnownEmployeeCount.toLocaleString("fa-IR")} کارمند · ${lastDestinationPins.length.toLocaleString("fa-IR")} نقطه کاری امروز؛ نقاط خاکستری زنده نیستند`}</p></div><div className="location-panel-actions"><div className="location-view-toggle"><button className={locationView==="live"?"active":""} onClick={()=>{setLocationView("live");setSelected(0)}}>زنده</button><button className={locationView==="last"?"active":""} onClick={()=>{setLocationView("last");setSelected(0)}}>آخرین موقعیت</button></div><button onClick={() => setScreen("live")}>نمایش کامل ←</button></div></div><LiveMap locations={displayedLocations} destinations={displayedDestinationPins} routeSegments={routeSegments} /></section>
            <section className="panel active-staff"><div className="panel-head"><div><h2>{locationView === "live" ? "نیروهای دارای موقعیت زنده" : "آخرین موقعیت نیروها"}</h2><p>{(locationView === "live" ? activeEmployeeCount : lastKnownEmployeeCount).toLocaleString("fa-IR")} نفر با موقعیت ثبت‌شده</p></div><button onClick={()=>loadAdminData("dashboard").catch(error=>notify(error.message))}>↻</button></div>
              <div className="staff-list">{displayedLocations.length ? displayedLocations.map((location,i)=>{const freshness=locationFreshness(location);return <button key={location.id} onClick={()=>{setSelected(i);setScreen("live")}}><span className="avatar blue">{location.fullName.slice(0,2)}</span><span><b>{location.fullName}</b><small><i className={freshness}/>{location.isLive ? " موقعیت زنده" : location.source === "work_point" ? " آخرین نقطه کاری" : " آخرین موقعیت ثبت‌شده"}</small></span><time>{new Date(location.recordedAt).toLocaleTimeString("fa-IR",{hour:"2-digit",minute:"2-digit"})}<small>{locationAgeLabel(location.recordedAt)}</small></time></button>}) : <div className="empty-state compact"><span>⌖</span><h3>{locationView === "live" ? "هنوز نیروی فعالی نیست" : "هنوز موقعیتی ثبت نشده است"}</h3><p>{locationView === "live" ? "پس از شروع فعالیت و دریافت GPS، نیروی آنلاین اینجا دیده می‌شود." : "آخرین GPS یا نقطه کاری ثبت‌شده در این قسمت باقی می‌ماند."}</p></div>}</div>
            </section>
            <section className="panel approvals-preview"><div className="panel-head"><div><h2>نیازمند اقدام شما</h2><p>تأییدها و هشدارهای اخیر</p></div><button onClick={() => setScreen("approvals")}>مشاهده همه ←</button></div>
              {approvalItems.slice(0,2).map(item=><div className="action-row" key={item.id}><span className="avatar blue">{item.employeeName.slice(0,2)}</span><div><b>{item.title}</b><small>{item.employeeName} · مأموریت خودساخته</small></div><span className="tag amber">تأیید مأموریت</span><button onClick={()=>setScreen("approvals")}>بررسی</button></div>)}
              {integrityEvents.filter(event=>event.status==="open").slice(0,1).map(event=><div className="action-row" key={event.id}><span className="avatar orange">{event.employeeName.slice(0,2)}</span><div><b>هشدار {event.employeeName}</b><small>{event.type === "gps_gap" ? "وقفه ثبت GPS" : event.type === "tracking_gps_stale" ? "GPS معتبر دریافت نمی‌شود" : event.type === "tracking_contact_stale" ? "ارتباطی از دستگاه دریافت نشده" : event.type === "mock_location_detected" ? "موقعیت GPS غیرواقعی" : event.type === "mission_completed_without_start" ? "پایان مأموریت بدون شروع کار" : "رویداد یکپارچگی"} · {formatPersianDateTime(event.occurredAt)}</small></div><span className="tag red">هشدار</span><button onClick={()=>setScreen("integrity")}>بررسی</button></div>)}
              {!approvalItems.length && !openIntegrityCount && <div className="empty-state compact"><span>✓</span><h3>اقدامی در انتظار نیست</h3><p>تأییدها و هشدارهای واقعی در این قسمت نمایش داده می‌شوند.</p></div>}
            </section>
            <section className="panel chart-panel"><div className="panel-head"><div><h2>روند تکمیل مأموریت‌ها</h2><p>اطلاعات واقعی ۷ روز گذشته</p></div></div><div className="chart"><div className="gridlines"/><div className="bars">{completionTrend.map((day,index)=><div key={index}><span style={{height:`${day.count ? Math.max(12,day.count/trendMax*92) : 2}%`}}><i>{day.count.toLocaleString("fa-IR")}</i></span><small>{day.label}</small></div>)}</div></div></section>
          </div>
        </>}

        {screen === "live" && <div className="live-layout">
          <section className="panel live-map-panel"><div className="map-toolbar"><div className="map-tabs"><button className={locationView==="live"?"active":""} onClick={()=>{setLocationView("live");setSelected(0)}}>موقعیت زنده</button><button className={locationView==="last"?"active":""} onClick={()=>{setLocationView("last");setSelected(0)}}>آخرین موقعیت</button><button>{displayedLocations.length.toLocaleString("fa-IR")} نیرو · {displayedDestinationPins.length.toLocaleString("fa-IR")} نقطه کاری</button></div><div><button>OpenStreetMap</button><button onClick={()=>loadAdminData("live").catch(error=>notify(error.message))}>↻ به‌روزرسانی</button></div></div><LiveMap locations={displayedLocations} destinations={displayedDestinationPins} routeSegments={routeSegments} focus /></section>
          <aside className="person-detail"><div className={`detail-head location-${locationFreshness(selectedLocation)}`}><span className="avatar large blue">{selectedLocation?.fullName.slice(0,2) ?? "—"}</span><div><h2>{selectedLocation?.fullName ?? (locationView === "live" ? "بدون موقعیت زنده" : "بدون سابقه موقعیت")}</h2><p><i/> {selectedLocation ? `${selectedLocation.isLive ? "ثبت زنده" : selectedLocation.source === "work_point" ? "آخرین نقطه کاری" : "آخرین دریافت"} · ${locationAgeLabel(selectedLocation.recordedAt)}` : "منتظر دریافت GPS"}</p></div><button type="button" aria-label="بستن جزئیات" onClick={() => setSelected(0)}>×</button></div><div className="detail-metrics"><span><small>{selectedLocation?.source === "work_point" ? "دقت نقطه کاری" : "دقت GPS"}</small><b>{selectedLocation ? `${Math.round(selectedLocation.accuracy).toLocaleString("fa-IR")} متر` : "—"}</b></span><span><small>سرعت ثبت‌شده</small><b>{selectedLocation?.speed == null ? "—" : `${Math.round(selectedLocation.speed*3.6).toLocaleString("fa-IR")} km/h`}</b></span></div><div className={`current-mission location-${locationFreshness(selectedLocation)}`}><small>{selectedLocation?.isLive ? "موقعیت فعلی" : selectedLocation?.source === "work_point" ? "آخرین نقطه کاری؛ GPS زنده در دسترس نیست" : "آخرین موقعیت ثبت‌شده"}</small><h3>{selectedLocation ? `${selectedLocation.latitude.toFixed(5)}, ${selectedLocation.longitude.toFixed(5)}` : "هنوز ثبت نشده"}</h3><p>{selectedLocation ? `${formatPersianDateTime(selectedLocation.recordedAt)} · دقت ${Math.round(selectedLocation.accuracy).toLocaleString("fa-IR")} متر` : "بعد از دریافت اولین GPS معتبر تکمیل می‌شود"}</p><span>{selectedLocation ? selectedLocation.isLive ? "زنده" : selectedLocation.source === "work_point" ? "نقطه کاری" : "زنده نیست" : "بدون داده"}</span></div><h3 className="timeline-title">خط زمانی موقعیت</h3><div className="timeline"><div className={selectedLocation?.isLive ? "green" : "gray"}><time>{selectedLocation ? new Date(selectedLocation.recordedAt).toLocaleTimeString("fa-IR",{hour:"2-digit",minute:"2-digit"}) : "—"}</time><span><b>{selectedLocation?.isLive ? "آخرین موقعیت زنده GPS" : selectedLocation?.source === "work_point" ? "آخرین نقطه کاری ثبت‌شده" : "آخرین موقعیت دریافت‌شده"}</b><small>{selectedLocation ? `${locationAgeLabel(selectedLocation.recordedAt)} · دقت ${Math.round(selectedLocation.accuracy).toLocaleString("fa-IR")} متر` : "در انتظار ثبت از گوشی"}</small></span></div><div className="blue"><time>—</time><span><b>همگام‌سازی امن</b><small>نقاط آفلاین پس از اتصال به ترتیب ارسال می‌شوند</small></span></div></div><button className="outline-wide" onClick={()=>loadAdminData("live").catch(error=>notify(error.message))}>به‌روزرسانی اطلاعات</button></aside>
        </div>}

        {screen === "missions" && <section className="panel table-panel">
          <div className="table-toolbar mission-table-toolbar">
            <div className="filter-tabs">{adminMissionFilters.map(filter=><button key={filter.id} className={adminMissionFilter===filter.id?"active":""} onClick={()=>setAdminMissionFilter(filter.id)}>{filter.label} <span>{employeeFilteredAdminMissions.filter(mission=>missionMatchesFilter(mission,filter.id)).length.toLocaleString("fa-IR")}</span></button>)}</div>
            <div className="mission-list-controls"><label className="mission-sort-control"><span>مرتب‌سازی</span><select aria-label="مرتب‌سازی مأموریت‌ها" value={adminMissionSort} onChange={event=>setAdminMissionSort(event.target.value as typeof adminMissionSort)}><option value="newest">جدیدترین ثبت</option><option value="oldest">قدیمی‌ترین ثبت</option><option value="deadline">مهلت نزدیک‌تر</option><option value="priority">اولویت بالاتر</option><option value="execution_rank">رتبه اجرا</option><option value="employee">نام کارمند</option><option value="status">وضعیت مأموریت</option></select></label><details className="mission-employee-filter"><summary>♙ {adminMissionAssignees.length ? `${adminMissionAssignees.length.toLocaleString("fa-IR")} کارمند انتخاب‌شده` : "همه کارکنان"}</summary><div className="mission-employee-filter-menu"><button type="button" className={!adminMissionAssignees.length?"active":""} onClick={()=>setAdminMissionAssignees([])}>همه کارکنان <small>{adminMissions.length.toLocaleString("fa-IR")} مأموریت</small></button>{adminMissionEmployeeOptions.map(user=><label key={user.id}><input type="checkbox" checked={adminMissionAssignees.includes(user.id)} onChange={()=>toggleAdminMissionAssignee(user.id)}/><span>{user.name}<small>{adminMissions.filter(mission=>mission.assignedTo===user.id).length.toLocaleString("fa-IR")} مأموریت</small></span></label>)}</div></details><button className="assign-mission-button" onClick={()=>openMissionForm()}>＋ تخصیص مأموریت</button></div>
          </div>
          {filteredAdminMissions.length ? <table><thead><tr><th>مأموریت</th><th>مسئول</th><th>ایجادکننده</th><th>تاریخ و ساعت ثبت</th><th>مهلت</th><th>وضعیت</th><th>امتیاز</th><th>عملیات</th></tr></thead><tbody>{filteredAdminMissions.map((m)=><tr key={m.id} className={m.completedAt ? "clickable-mission-row" : ""} onClick={()=>m.completedAt&&openMissionTrace(m)}>
            <td><b>{m.title}</b>{m.workflowType==="multi_stage" && <MissionProgress mission={m} />}{m.executionRank!=null&&<span className="execution-rank-tag">رتبه اجرا {m.executionRank.toLocaleString("fa-IR")}</span>}<small>{m.destinationName || m.description || "مقصد هنگام انجام ثبت می‌شود"}{Number(m.attemptCount ?? 0)>0?` · ${Number(m.attemptCount).toLocaleString("fa-IR")} مراجعه`:""}</small>{m.workflowType==="task_list"&&<small className="mission-task-progress-inline">کارها: {(m.tasks??[]).filter(task=>task.status!=="open").length.toLocaleString("fa-IR")} از {(m.tasks??[]).length.toLocaleString("fa-IR")} تعیین وضعیت شده</small>}{Number(m.startCancellationCount ?? 0)>0&&<small className="mission-cancel-audit">انصراف از شروع: {m.lastStartCancellationReason || "بدون توضیح"} · {formatPersianDateTime(m.lastStartCancelledAt ?? undefined)}</small>}{m.status==="cancelled"&&<small className="mission-manager-cancel-audit">لغو توسط {m.cancelledByName || "مدیریت"}: {m.cancellationReason} · {formatPersianDateTime(m.cancelledAt ?? undefined)}</small>}</td>
            <td><span className="mini-user blue">{m.employeeName?.slice(0,2) ?? "—"}</span>{m.employeeName ?? "کاربر"}</td>
            <td>{m.source === "employee" ? "کارمند" : adminRole === "supervisor" ? "سرپرست" : "مدیر"}</td>
            <td className="mission-created-at"><b>{formatPersianDateTime(m.createdAt)}</b><small>ثبت خودکار سرور</small></td>
            <td>{m.deadline || "بدون مهلت"}</td>
            <td><span className={`status ${m.status === "cancelled" ? "cancelled" : m.status === "stage_waiting" || m.status === "open" || m.status === "revision" ? "open" : m.status === "in_progress" ? "running" : ["pending","pending_approval"].includes(m.status) ? "pending" : ["follow_up","follow_up_pending"].includes(m.status) ? "follow-up" : "done"}`}>{m.status === "cancelled" ? "لغوشده" : m.status === "stage_waiting" ? "در انتظار مرحله بعد" : m.status === "open" ? "باز" : m.status === "in_progress" ? "در حال انجام" : ["pending","pending_approval"].includes(m.status) ? "منتظر تأیید" : m.status === "follow_up_pending" ? "پیگیری مجدد · منتظر بررسی" : m.status === "follow_up" ? "پیگیری مجدد" : ["approved","completed"].includes(m.status) ? "انجام‌شده" : m.status === "revision" ? "نیازمند اصلاح" : m.status === "rejected" ? "ردشده" : "نیازمند بررسی"}</span></td>
            <td>{m.status === "cancelled" ? "—" : ["pending","pending_approval","follow_up_pending"].includes(m.status) ? <span className="score-pending">Pending</span> : Number(m.scoreConfirmed) > 0 ? `+${Number(m.scoreConfirmed).toLocaleString("fa-IR")}` : "—"}</td>
            <td><div className="mission-row-actions">{ACTIONABLE_EXECUTION_RANK_STATUSES.includes(m.status as typeof ACTIONABLE_EXECUTION_RANK_STATUSES[number])&&<div className="mission-rank-quick-group"><button type="button" className="rank-step-btn" title="افزایش اولویت (عدد کمتر)" disabled={(m.executionRank??5)<=1} onClick={event=>{event.stopPropagation();void updateMissionExecutionRank(m,Math.max(1,(m.executionRank??5)-1))}}>▲</button><label className="mission-rank-quick"><span>اولویت انجام</span><select aria-label={`اولویت انجام ${m.title}`} onClick={event=>event.stopPropagation()} value={m.executionRank??5} onChange={event=>void updateMissionExecutionRank(m,Number(event.target.value))}>{Array.from({length:9},(_,index)=>index+1).map(rank=><option key={rank} value={rank}>{rank.toLocaleString("fa-IR")}</option>)}</select></label><button type="button" className="rank-step-btn" title="کاهش اولویت (عدد بیشتر)" disabled={(m.executionRank??5)>=9} onClick={event=>{event.stopPropagation();void updateMissionExecutionRank(m,Math.min(9,(m.executionRank??5)+1))}}>▼</button></div>}{m.status === "open"&&<><button className="edit" onClick={event=>{event.stopPropagation();openMissionForm(m)}}><Icon>✎</Icon> ویرایش</button><button className="delete" onClick={event=>{event.stopPropagation();deleteMission(m)}}><Icon>×</Icon> حذف</button></>}{m.completedAt&&<button className="mission-trace-action" onClick={event=>{event.stopPropagation();openMissionTrace(m)}}><Icon>⌖</Icon> بررسی مراجعه ثبت‌شده</button>}{m.status !== "open"&&ADMIN_CANCELLABLE_MISSION_STATUSES.includes(m.status)&&<span className="mission-locked"><Icon>▣</Icon> قفل‌شده پس از شروع</span>}{ADMIN_CANCELLABLE_MISSION_STATUSES.includes(m.status)&&<button className="cancel" onClick={event=>{event.stopPropagation();setMissionCancelTarget(m);setMissionCancelReason("")}}><Icon>×</Icon> لغو مأموریت</button>}{m.status==="cancelled"&&<span className="mission-locked"><Icon>✓</Icon> تعیین‌تکلیف‌شده</span>}</div></td>
          </tr>)}</tbody></table> : <div className="empty-state"><span>▣</span><h3>موردی با این فیلتر پیدا نشد</h3><p>وضعیت، کارمند انتخاب‌شده یا روش مرتب‌سازی را تغییر دهید.</p></div>}
        </section>}

        {screen === "actions" && <FollowUpActionCenter key={adminUserId} accountId={adminUserId} onMessage={notify} onCountChange={updateFollowUpCount}/>}

        {screen === "access" && <div className="access-layout">
          <section className="panel users-panel">
            <div className="users-toolbar"><div className="filter-tabs"><button type="button" className={userStatusFilter === "all" ? "active" : ""} onClick={() => setUserStatusFilter("all")}>{adminRole === "supervisor" ? "زیرمجموعه من" : "همه کاربران"} <span>{adminUsers.length.toLocaleString("fa-IR")}</span></button><button type="button" className={userStatusFilter === "active" ? "active" : ""} onClick={() => setUserStatusFilter("active")}>فعال <span>{adminUsers.filter(user=>user.status==="active").length.toLocaleString("fa-IR")}</span></button><button type="button" className={userStatusFilter === "disabled" ? "active" : ""} onClick={() => setUserStatusFilter("disabled")}>غیرفعال <span>{adminUsers.filter(user=>user.status!=="active").length.toLocaleString("fa-IR")}</span></button></div>{userStatusFilter !== "all" && <button type="button" onClick={() => setUserStatusFilter("all")}>نمایش همه</button>}</div>
            <div className="access-summary"><div><span className="kpi-icon blue">♙</span><p><b>{adminUsers.length.toLocaleString("fa-IR")} کاربر</b><small>{adminRole === "supervisor" ? "کارکنان مستقیماً زیر نظر شما" : "مدیر، سرپرست و کارمند"}</small></p></div><div><span className="kpi-icon teal">✓</span><p><b>{adminUsers.filter(user=>user.status==="active").length.toLocaleString("fa-IR")} حساب فعال</b><small>آماده دریافت مأموریت</small></p></div><div><span className="kpi-icon amber">◷</span><p><b>{adminUsers.filter(user=>!user.lastLoginAt).length.toLocaleString("fa-IR")} ورود اولیه</b><small>هنوز وارد سامانه نشده‌اند</small></p></div></div>
            <table className="users-table"><thead><tr><th>کاربر</th><th>نقش</th><th>سرپرست</th><th>نام کاربری</th><th>آخرین ورود</th><th>وضعیت</th><th>عملیات</th></tr></thead><tbody>
              {adminUsers.filter(u => {
                if (userStatusFilter === "active" && u.status !== "active") return false;
                if (userStatusFilter === "disabled" && u.status === "active") return false;
                if (adminSearchNormalized) return [u.fullName, u.username, u.mobile, u.supervisorName].some(v => String(v ?? "").toLowerCase().includes(adminSearchNormalized));
                return true;
              }).map((u)=>{const protectedAccount=u.id===adminUserId||u.role==="owner";return <tr key={u.id}><td><span className="mini-user blue">{u.fullName.slice(0,2)}</span><b>{u.fullName}</b></td><td><span className={`role-badge ${u.role === "supervisor" ? "supervisor" : u.role === "admin" || u.role === "owner" ? "admin" : "employee"}`}>{u.role === "owner" ? "مالک" : u.role === "admin" ? "مدیر" : u.role === "supervisor" ? "سرپرست" : "کارمند"}</span></td><td>{u.supervisorName ?? "—"}</td><td className="ltr-cell">{u.username}</td><td>{u.lastLoginAt ? formatPersianDateTime(u.lastLoginAt) : "هنوز وارد نشده"}</td><td><span className={`account-active ${u.status !== "active" ? "disabled" : ""}`}><i />{u.status === "active" ? "فعال" : "غیرفعال"}</span></td><td>{adminRole === "supervisor" ? <span className="read-only-action">فقط مشاهده</span> : u.role === "owner" ? <span className="read-only-action">حساب محافظت‌شده</span> : <div className="user-row-actions"><button className="edit" onClick={()=>openEditUser(u)}>✎ ویرایش / رمز</button><button className={u.status === "active" ? "disable" : "activate"} disabled={protectedAccount} title={protectedAccount ? "وضعیت حساب جاری از اینجا تغییر نمی‌کند" : ""} onClick={()=>toggleUserStatus(u)}>{u.status === "active" ? "◉ غیرفعال" : "✓ فعال‌سازی"}</button><button className="delete" disabled={protectedAccount} title={protectedAccount ? "حساب جاری یا مالک قابل حذف نیست" : ""} onClick={()=>deleteUser(u)}>× حذف</button></div>}</td></tr>})}
            </tbody></table>
          </section>

          {accessStage !== "list" && <aside className="panel access-drawer">
            {accessStage !== "issued" ? <form onSubmit={saveAccess}>
              <div className="drawer-head"><div><h2>{accessStage === "edit" ? "ویرایش کاربر و دسترسی" : `ساخت دسترسی ${accessRole === "admin" ? "مدیر" : accessRole === "supervisor" ? "سرپرست" : "کارمند"}`}</h2><p>{accessStage === "edit" ? "نام کاربری، نقش، سرپرست، وضعیت و رمز را مدیریت کنید." : "حساب بلافاصله آماده تحویل می‌شود."}</p></div><button type="button" onClick={()=>setAccessStage("list")}>×</button></div>
              <div className="security-note"><Icon>◇</Icon><p><b>{accessStage === "edit" ? "تغییر رمز، ورودهای قبلی را می‌بندد" : "رمز فقط یک‌بار نمایش داده می‌شود"}</b><small>{accessStage === "edit" ? "اگر رمز فعلی باید حفظ شود، کادر رمز جدید را خالی بگذارید." : "کاربر باید در اولین ورود آن را تغییر دهد."}</small></p></div>
              <label>نام و نام خانوادگی <b>*</b><input value={employeeName} onChange={e=>setEmployeeName(e.target.value)} required /></label>
              <label>شماره موبایل <b>*</b><input value={employeeMobile} onChange={e=>setEmployeeMobile(e.target.value)} inputMode="tel" required /></label>
              <div className={`drawer-fields ${accessRole !== "employee" ? "single" : ""}`}><label>نقش <b>*</b><select value={accessRole} disabled={accessStage === "edit" && accessEditingId === adminUserId} onChange={e=>{const nextRole=e.target.value as "admin"|"supervisor"|"employee";setAccessRole(nextRole);setAccessSupervisorId(nextRole === "employee" ? adminUsers.find(user=>user.role==="supervisor"&&user.status==="active")?.id ?? "" : "")}}><option value="employee">کارمند</option><option value="supervisor">سرپرست</option><option value="admin">مدیر</option></select></label>{accessRole === "employee" && <label>سرپرست <b>*</b><select value={accessSupervisorId} onChange={e=>setAccessSupervisorId(e.target.value)} required><option value="">انتخاب سرپرست...</option>{adminUsers.filter(user=>user.role==="supervisor"&&user.status==="active").map(user=><option key={user.id} value={user.id}>{user.fullName}</option>)}</select></label>}</div>
              <label>نام کاربری <b>*</b><input className="ltr-input" value={employeeUsername} onChange={e=>setEmployeeUsername(e.target.value)} required /></label>
              <label>{accessStage === "edit" ? "رمز عبور جدید (اختیاری)" : <>رمز موقت <b>*</b></>}<div className="password-generator"><input className="ltr-input" value={temporaryPassword} onChange={e=>setTemporaryPassword(e.target.value)} required={accessStage === "create"} placeholder={accessStage === "edit" ? "برای حفظ رمز فعلی خالی بگذارید" : "حداقل ۴ کاراکتر"} /><button type="button" onClick={()=>setTemporaryPassword(`Rahkar@${Math.floor(1000+Math.random()*9000)}`)}>↻ تولید رمز</button></div></label>
              {accessStage === "edit" && <label>وضعیت حساب <b>*</b><select value={accessStatus} onChange={e=>setAccessStatus(e.target.value as "active"|"disabled")} disabled={accessEditingId===adminUserId}><option value="active">فعال و مجاز به ورود</option><option value="disabled">غیرفعال و مسدود</option></select>{accessEditingId===adminUserId && <small className="field-help">برای امنیت، حسابی که اکنون با آن وارد شده‌اید از همین فرم غیرفعال نمی‌شود.</small>}</label>}
              <div className="drawer-check"><input id="force-password-change" aria-label="اجبار به تغییر رمز در اولین ورود" type="checkbox" defaultChecked disabled /><span><b>تغییر رمز در اولین ورود اجباری است</b><small>پس از ساخت یا بازنشانی رمز، کاربر باید رمز شخصی خودش را تعیین کند.</small></span></div>
              <div className="drawer-actions"><button type="button" onClick={()=>setAccessStage("list")}>انصراف</button><button className="primary" type="submit" disabled={accessSubmitting}>{accessSubmitting ? "در حال ذخیره..." : accessStage === "edit" ? "ذخیره تغییرات" : "ساخت دسترسی"}</button></div>
            </form> : <div className="issued-access">
              <span className="issued-check">✓</span><h2>دسترسی ساخته شد</h2><p>این اطلاعات را امن و مستقیم به کاربر تحویل دهید.</p>
              <div className="employee-issued"><span className="avatar large blue">ا‌ک</span><div><b>{employeeName}</b><small>{accessRole === "admin" ? "مدیر · بدون سرپرست" : accessRole === "supervisor" ? "سرپرست · بدون سرپرست" : `کارمند · زیر نظر ${adminUsers.find(user=>user.id===accessSupervisorId)?.fullName ?? "سرپرست انتخاب‌شده"}`}</small></div></div>
              <div className="credential-box"><span><small>نام کاربری</small><b>{employeeUsername}</b></span><button onClick={async()=>{await navigator.clipboard.writeText(employeeUsername);notify("نام کاربری کپی شد")}}>□ کپی</button><span><small>رمز موقت</small><b>{temporaryPassword}</b></span><button onClick={async()=>{await navigator.clipboard.writeText(temporaryPassword);notify("رمز موقت کپی شد")}}>□ کپی</button></div>
              <div className="expiry-note"><Icon>◷</Icon><p><b>رمز موقت تا اولین ورود معتبر است</b><small>پس از تغییر رمز، رمز موقت دیگر قابل استفاده نیست.</small></p></div>
              <button className="primary-wide" onClick={()=>{setAccessStage("list");notify("دسترسی به فهرست کاربران اضافه شد")}}>تمام شد</button>
            </div>}
          </aside>}
        </div>}

        {screen === "approvals" && <div className="approval-layout"><section className="panel approval-queue"><div className="filter-tabs"><button className={approvalFilter==="pending"?"active":""} onClick={()=>setApprovalFilter("pending")}>در انتظار <span>{approvalItems.length}</span></button><button className={approvalFilter==="done"?"active":""} onClick={()=>setApprovalFilter("done")}>بررسی‌شده</button></div>{approvalFilter === "pending" ? <div className="approval-items">{approvalItems.length ? approvalItems.map((item)=><button type="button" key={item.id} className={activeApproval?.id===item.id?"active":""} onClick={()=>setSelectedApprovalId(item.id)}><span className="avatar blue">{item.employeeName.slice(0,2)}</span><span><b>{item.employeeName}</b><small>{item.title}</small><em>ثبت‌شده در سرور</em></span><i>مأموریت خودساخته</i></button>) : <div className="empty-state"><span>✓</span><h3>صف تأیید خالی است</h3><p>مأموریت‌های خودساخته پس از پایان اینجا دیده می‌شوند.</p></div>}</div> : <div className="empty-state"><span>✓</span><h3>تصمیم‌ها در Audit Log ثبت می‌شوند</h3><p>تاریخچه بررسی در Backend نگهداری می‌شود.</p></div>}</section>
          {activeApproval ? <section className="panel approval-review"><div className="review-head"><div><span className="avatar large blue">{activeApproval.employeeName.slice(0,2)}</span><span><h2>{activeApproval.title}</h2><p>{activeApproval.employeeName} · ایجادشده توسط کارمند</p></span></div><span className="tag amber">منتظر تأیید</span></div><div className="review-stats"><span><small>وضعیت</small><b>Pending</b></span><span><small>هزینه</small><b>{activeApproval.expenseAmount.toLocaleString("fa-IR")}</b></span><span><small>نتیجه</small><b>{activeApproval.result}</b></span><span><small>امتیاز پیشنهادی</small><b>+{activeApproval.scorePending}</b></span></div><div className="review-section"><h3>نتیجه گزارش‌شده</h3><span className="result-badge">✓ {activeApproval.result}</span><p>{activeApproval.report}</p></div><div className="review-section"><h3>مقصد ثبت‌شده</h3><div className="mini-map"><i/><span>{activeApproval.destinationName || "بدون نام مقصد"}</span><small>اطلاعات مقصد از گزارش همان مأموریت خوانده شده است.</small></div></div><div className="review-actions"><button className="reject" onClick={()=>decideApproval("rejected")}>رد گزارش</button><button className="revise" onClick={()=>decideApproval("revision")}>بازگشت برای اصلاح</button><button className="approve" onClick={()=>decideApproval("approved")}>✓ تأیید مأموریت</button></div></section> : <section className="panel approval-review empty-state"><span>✓</span><h3>موردی برای بررسی نیست</h3><p>با پایان یک مأموریت خودساخته، جزئیات آن اینجا نمایش داده می‌شود.</p></section>}</div>}

        {screen === "integrity" && <div className="integrity-layout"><div className="kpi-grid compact"><div className="kpi"><span className="kpi-icon red">◇</span><span><small>هشدار باز</small><b>{integrityEvents.filter(event=>event.status==="open").length.toLocaleString("fa-IR")}</b></span></div><div className="kpi"><span className="kpi-icon amber">⌖</span><span><small>GPS / خوداظهاری</small><b>{integrityEvents.filter(event=>["gps_gap","gps_permission_denied","gps_unavailable","tracking_gps_stale","tracking_contact_stale","mock_location_detected","self_reported_work_start"].includes(event.type)).length.toLocaleString("fa-IR")}</b></span></div><div className="kpi"><span className="kpi-icon teal">✓</span><span><small>رویداد بررسی‌شده</small><b>{integrityEvents.filter(event=>event.status!=="open").length.toLocaleString("fa-IR")}</b></span></div></div><section className="panel integrity-panel"><div className="panel-head"><div><h2>رویدادهای واقعی نیازمند بررسی</h2><p>تصمیم شما در گزارش ممیزی ثبت می‌شود</p></div><button onClick={()=>loadAdminData("integrity").catch(error=>notify(error.message))}>↻ به‌روزرسانی</button></div>{integrityEvents.length ? integrityEvents.map(event=><div key={event.id} className={`alert-card ${event.severity === "high" ? "critical" : "warning-card"}`}><span className="alert-icon">{event.type === "self_reported_work_start" ? "−۳" : event.severity === "high" ? "!" : event.type === "mission_completed_without_start" ? "−۳" : "⌖"}</span><div><div><b>{event.type === "gps_gap" ? "وقفه در ثبت GPS" : event.type === "tracking_gps_stale" ? "GPS معتبر دریافت نمی‌شود" : event.type === "tracking_contact_stale" ? "ارتباطی از دستگاه دریافت نشده" : event.type === "gps_permission_denied" ? "مجوز GPS مسدود شده" : event.type === "gps_unavailable" ? "موقعیت GPS دریافت نمی‌شود" : event.type === "mock_location_detected" ? "موقعیت غیرواقعی شناسایی شد" : event.type === "low_accuracy" ? "دقت پایین موقعیت" : event.type === "mission_completed_without_start" ? "پایان مأموریت بدون ثبت شروع کار" : event.type === "self_reported_work_start" ? "خوداظهاری شروع فعالیت ثبت‌نشده" : "قطع ارتباط دستگاه"}</b><span>{event.severity === "high" ? "اهمیت بالا" : "اهمیت متوسط"}</span></div><p>{event.employeeName} · {new Date(event.occurredAt).toLocaleString("fa-IR")}</p><small>{event.type === "gps_gap" ? `مدت وقفه: ${String(event.details.gapMinutes ?? "—")} دقیقه` : ["tracking_gps_stale","tracking_contact_stale"].includes(event.type) ? `مدت تا آخرین دریافت: ${Math.max(1,Math.floor(Number(event.details.ageSeconds??0)/60)).toLocaleString("fa-IR")} دقیقه · بدون اثر خودکار روی امتیاز و کارکرد` : event.type === "mock_location_detected" ? `${String(event.details.rejectedPoints ?? "—")} نقطه جعلی توسط اندروید رد شد و در مسیر و کارکرد محاسبه نشد` : event.type === "mission_completed_without_start" ? `مأموریت: ${String(event.details.missionId ?? "—")} · کسر امتیاز: ${String(event.details.scorePenalty ?? 3)}` : event.type === "self_reported_work_start" ? `${formatPersianDateTime(String(event.details.claimedStart))} تا ${formatPersianDateTime(String(event.details.claimedEnd))} · ${String(event.details.claimedMinutes ?? "—")} دقیقه · کسر ${String(event.details.scorePenalty ?? 3)} امتیاز · علت: ${String(event.details.reason ?? "—")}` : `جزئیات ثبت‌شده: ${JSON.stringify(event.details)}`}</small></div>{event.status === "open" ? event.type === "self_reported_work_start" ? <div className="integrity-decision-actions"><button className="approve" onClick={()=>reviewIntegrity(event,"resolved")}>تأیید زمان</button><button className="reject" onClick={()=>reviewIntegrity(event,"dismissed")}>رد زمان</button></div> : <button onClick={()=>reviewIntegrity(event)}>ثبت بررسی</button> : <button disabled>بررسی‌شده</button>}</div>) : <div className="empty-state"><span>✓</span><h3>هشدار بازی وجود ندارد</h3><p>وقفه GPS، موقعیت غیرواقعی، مجوز مسدود، دقت نامناسب، خوداظهاری یا پایان مأموریت بدون شروع اینجا ثبت می‌شود.</p></div>}</section></div>}

        {screen === "reports" && <AdminPerformanceReports rows={reportRows} totals={reportTotals} dailySeries={reportDailySeries} comparison={reportComparison} destinations={reportDestinations} routeUsers={adminUsers.filter(user=>user.role==="employee"&&(adminRole!=="supervisor"||user.status==="active"))} period={adminReportPeriod} onPeriodChange={setAdminReportPeriod} policy={reportPolicy} />}
        {screen === "notifications" && <section className="admin-settings-layout"><NotificationCenter key={adminUserId} accountId={adminUserId} onOpenMissions={()=>setScreen("missions")} onOpenFollowUps={()=>setScreen("actions")} onCounts={setAdminNotificationCounts}/></section>}
        {screen === "account" && <div className="admin-settings-layout"><AccountSettings initialFullName={adminDisplayName} initialUsername={adminUsername} onSaved={user=>{setAdminDisplayName(user.fullName);setAdminUsername(user.username)}} onMessage={notify}/><NotificationSettings onMessage={notify}/></div>}
      </div>
      {missionFormOpen && missionAssigneeList?.accountId === adminUserId && <div className="mission-modal-backdrop">
        <section className="mission-modal panel" role="dialog" aria-modal="true" aria-labelledby="new-admin-mission-title">
          <form onSubmit={createAdminMission}>
            <div className="drawer-head"><div><h2 id="new-admin-mission-title">{missionEditingId ? "ویرایش مأموریت" : "مأموریت جدید"}</h2><p>{missionEditingId ? "تا قبل از شروع کارمند می‌توانید جزئیات مأموریت را تغییر دهید." : adminRole === "supervisor" ? "مأموریت را به یکی از کاربران زیرمجموعه خود تخصیص دهید." : "مأموریت را ثبت و به کاربر موردنظر ارجاع دهید."}</p></div><button type="button" aria-label="بستن فرم" onClick={()=>{setMissionFormOpen(false);setMissionEditingId(null)}}>×</button></div>
            <label>عنوان مأموریت <b>*</b><input value={missionTitle} onChange={e=>setMissionTitle(e.target.value)} placeholder="مثلاً: تحویل اسناد قرارداد" required /></label>
            <label>مسئول مأموریت <b>*</b><select value={missionAssignee} onChange={e=>setMissionAssignee(e.target.value)} required aria-describedby="mission-assignee-help" disabled={!missionAssigneeOptions.length}>
              <option value="">انتخاب مسئول مأموریت...</option>
              {([true, false] as const).map(recent => {
                const group = missionAssigneeOptions.filter(user => (user.recentAssignmentCount > 0) === recent);
                return group.length ? <optgroup key={String(recent)} label={recent ? "ارجاع‌های پرتکرار اخیر شما" : "سایر افراد"}>{group.map(user => <option key={user.id} value={user.id}>{user.fullName} · {user.role === "employee" ? "کارمند" : user.role === "supervisor" ? "سرپرست" : user.role === "admin" ? "مدیر" : "مالک"} · {user.username}</option>)}</optgroup> : null;
              })}
            </select></label>
            <small id="mission-assignee-help">{!missionAssigneeOptions.length ? "کاربر فعال و مجازی برای تخصیص وجود ندارد." : missionAssigneeList?.orderMode === "name" ? "سابقه ارجاع دریافت نشد؛ افراد فعلاً به‌ترتیب نام هستند." : "ثبت‌های پرتکرار شما در ۳۰ روز اخیر بالاترند؛ در تعداد برابر، آخرین ثبت اول است."} {missionAssignee ? `انتخاب شما: ${missionAssigneeOptions.find(user=>user.id===missionAssignee)?.fullName ?? ""}` : "مسئول را خودتان انتخاب کنید."}</small>
            <div className="mission-workflow-selector"><button type="button" className={missionWorkflowType==="single"?"active":""} onClick={()=>setMissionWorkflowType("single")}><b>تک‌مرحله‌ای</b><small>یک مراجعه یا یک کار مشخص</small></button><button type="button" className={missionWorkflowType==="multi_stage"?"active":""} onClick={()=>setMissionWorkflowType("multi_stage")}><b>چندمرحله‌ای</b><small>چند کار یا مقصد پشت سر هم</small></button><button type="button" className={missionWorkflowType==="task_list"?"active":""} onClick={()=>setMissionWorkflowType("task_list")}><b>یک مقصد + چند کار</b><small>چند کار مستقل در یک مراجعه</small></button></div>
            {adminRole === "supervisor" && <div className="assignment-rule"><Icon>✓</Icon><span><b>محدوده تخصیص سرپرست</b><small>فقط کارکنانی نمایش داده می‌شوند که مستقیماً زیر نظر شما هستند.</small></span></div>}
            {!missionAssigneeOptions.length && <div className="mission-form-error">کاربر فعالی برای تخصیص مأموریت پیدا نشد.</div>}
            <div className="mission-form-grid"><label>اولویت<select value={missionPriority} onChange={e=>setMissionPriority(e.target.value)}><option value="normal">عادی</option><option value="urgent">فوری</option><option value="low">کم</option></select></label><label className="mission-execution-rank-field">اولویت انجام <small>۱ بالاترین</small><select value={missionExecutionRank} onChange={event=>setMissionExecutionRank(event.target.value)}>{Array.from({length:9},(_,index)=>index+1).map(rank=><option key={rank} value={rank}>{rank.toLocaleString("fa-IR")}</option>)}</select></label><label>تاریخ شمسی مهلت <small>اختیاری</small><input value={missionDeadlineDate} onChange={e=>setMissionDeadlineDate(e.target.value)} inputMode="numeric" placeholder="مثلاً: ۱۴۰۵/۰۵/۲۷" aria-describedby="jalali-deadline-help" /></label><label>ساعت مهلت <small>اختیاری</small><input value={missionDeadlineTime} onChange={e=>setMissionDeadlineTime(e.target.value)} inputMode="numeric" placeholder="مثلاً: ۱۴:۳۰" aria-describedby="jalali-deadline-help" /></label></div>
            <p id="jalali-deadline-help" className="deadline-help">تاریخ را به‌صورت شمسی وارد کنید؛ اگر مهلت تعیین می‌کنید، تاریخ و ساعت را با هم بنویسید.</p>
            {/* The checkbox label has visible Persian text in its nested span; the accessibility rule cannot resolve it inside this mapped editor. */}
            {/* eslint-disable-next-line jsx-a11y/label-has-associated-control */}
            {missionWorkflowType !== "multi_stage" ? <label>نام یا آدرس مقصد <small>اختیاری</small><input value={missionDestination} onChange={e=>setMissionDestination(e.target.value)} placeholder="مثلاً: بانک رفاه، خیابان ولیعصر" /></label> : <section className="mission-steps-editor"><div className="mission-steps-head"><span><b>مراحل مأموریت</b><small>کارمند مراحل را به همین ترتیب انجام می‌دهد؛ فقط مرحله جاری فعال است.</small></span><button type="button" disabled={missionSteps.length>=10} onClick={()=>setMissionSteps(current=>[...current,emptyMissionStepDraft(current.length)])}>＋ افزودن مرحله</button></div>{missionSteps.map((step,index)=><article key={step.localId} className="mission-step-editor"><header><b>مرحله {(index+1).toLocaleString("fa-IR")}</b><div><button type="button" disabled={index===0} onClick={()=>setMissionSteps(current=>{const next=[...current];[next[index-1],next[index]]=[next[index],next[index-1]];return next})}>↑</button><button type="button" disabled={index===missionSteps.length-1} onClick={()=>setMissionSteps(current=>{const next=[...current];[next[index],next[index+1]]=[next[index+1],next[index]];return next})}>↓</button><button type="button" disabled={missionSteps.length<=2} onClick={()=>setMissionSteps(current=>current.filter(item=>item.localId!==step.localId))}>×</button></div></header><label>عنوان مرحله <b>*</b><input value={step.title} onChange={event=>setMissionSteps(current=>current.map(item=>item.localId===step.localId?{...item,title:event.target.value}:item))} placeholder="مثلاً: دریافت مدارک از دفتر" required /></label><div className="mission-step-grid"><label>نوع اقدام<select value={step.actionType} onChange={event=>setMissionSteps(current=>current.map(item=>item.localId===step.localId?{...item,actionType:event.target.value}:item))}><option value="visit">مراجعه</option><option value="follow_up">پیگیری</option><option value="receive">دریافت</option><option value="deliver">تحویل</option><option value="signature">امضا</option><option value="payment">پرداخت</option><option value="purchase">خرید</option><option value="inspection">بازرسی</option><option value="other">سایر</option></select></label><label>مدرک لازم<select value={step.evidenceRequirement} onChange={event=>setMissionSteps(current=>current.map(item=>item.localId===step.localId?{...item,evidenceRequirement:event.target.value}:item))}><option value="none">لازم نیست</option><option value="optional">اختیاری</option><option value="photo">عکس</option><option value="file">فایل</option><option value="receipt">رسید</option><option value="any">هر نوع مدرک</option></select></label></div><label className="mission-step-location"><input type="checkbox" checked={step.requiresLocation} onChange={event=>setMissionSteps(current=>current.map(item=>item.localId===step.localId?{...item,requiresLocation:event.target.checked}:item))}/><span><b>این مرحله مقصد و مسیر دارد</b><small>فقط زمان و کیلومتر همین بازه در مأموریت محاسبه می‌شود.</small></span></label>{step.requiresLocation&&<label>نام یا آدرس مقصد مرحله<input value={step.destinationName} onChange={event=>setMissionSteps(current=>current.map(item=>item.localId===step.localId?{...item,destinationName:event.target.value}:item))} placeholder="در صورت مشخص‌بودن مقصد وارد کنید" /></label>}<label>شرح مرحله <small>اختیاری</small><textarea value={step.description} onChange={event=>setMissionSteps(current=>current.map(item=>item.localId===step.localId?{...item,description:event.target.value}:item))} placeholder="دقیقاً چه کاری باید انجام شود؟" /></label><div className="mission-step-grid"><label>تاریخ شمسی مهلت<input value={step.deadlineDate} onChange={event=>setMissionSteps(current=>current.map(item=>item.localId===step.localId?{...item,deadlineDate:event.target.value}:item))} placeholder="۱۴۰۵/۰۶/۰۱" /></label><label>ساعت مهلت<input value={step.deadlineTime} onChange={event=>setMissionSteps(current=>current.map(item=>item.localId===step.localId?{...item,deadlineTime:event.target.value}:item))} placeholder="۱۴:۳۰" /></label></div></article>)}</section>}
            {missionWorkflowType === "task_list" && <section className="mission-tasks-editor"><div className="mission-steps-head"><span><b>کارهای این مقصد</b><small>بین ۲ تا ۱۰ کار؛ ترتیب فقط برای نمایش کارمند است.</small></span><button type="button" disabled={missionTasks.length>=10} onClick={()=>setMissionTasks(current=>[...current,emptyMissionTaskDraft(current.length)])}>＋ افزودن کار</button></div>{missionTasks.map((task,index)=><article key={task.localId} className="mission-task-editor"><header><b>کار {(index+1).toLocaleString("fa-IR")}</b><div><button type="button" disabled={index===0} onClick={()=>setMissionTasks(current=>{const next=[...current];[next[index-1],next[index]]=[next[index],next[index-1]];return next})}>↑</button><button type="button" disabled={index===missionTasks.length-1} onClick={()=>setMissionTasks(current=>{const next=[...current];[next[index],next[index+1]]=[next[index+1],next[index]];return next})}>↓</button><button type="button" disabled={missionTasks.length<=2} onClick={()=>setMissionTasks(current=>current.filter(item=>item.localId!==task.localId))}>×</button></div></header><label>عنوان کار <b>*</b><input value={task.title} onChange={event=>setMissionTasks(current=>current.map(item=>item.localId===task.localId?{...item,title:event.target.value}:item))} placeholder="مثلاً: تحویل اصل قرارداد" required /></label><label>شرح کوتاه <small>اختیاری</small><textarea value={task.description} onChange={event=>setMissionTasks(current=>current.map(item=>item.localId===task.localId?{...item,description:event.target.value}:item))} placeholder="جزئیات لازم برای همین کار" /></label></article>)}</section>}
            <label>توضیحات مأموریت <small>اختیاری</small><textarea value={missionDescription} onChange={e=>setMissionDescription(e.target.value)} placeholder="توضیحات و جزئیات لازم برای انجام مأموریت را بنویسید..." /></label>
            <MissionAttachmentPicker files={missionDraftAttachments} disabled={missionSubmitting} onChange={setMissionDraftAttachments} onMessage={notify}/>
            <div className="server-time-note"><Icon>◷</Icon><span><b>تاریخ و ساعت ثبت خودکار است</b><small>هم‌زمان با ثبت مأموریت، زمان دقیق سرور ذخیره می‌شود و قابل تغییر نیست.</small></span></div>
            <div className="drawer-actions"><button type="button" onClick={()=>{setMissionFormOpen(false);setMissionEditingId(null)}} disabled={missionSubmitting}>انصراف</button><button className="primary" type="submit" disabled={missionSubmitting || !missionAssignee}>{missionSubmitting ? "در حال ثبت..." : missionEditingId ? "ذخیره تغییرات" : "ثبت و تخصیص مأموریت"}</button></div>
          </form>
        </section>
      </div>}
      {missionCancelTarget && <div className="mission-modal-backdrop">
        <section className="mission-modal mission-cancel-modal panel" role="dialog" aria-modal="true" aria-labelledby="cancel-admin-mission-title">
          <form onSubmit={cancelAdminMission}>
            <div className="drawer-head"><div><h2 id="cancel-admin-mission-title">لغو مأموریت</h2><p>کار متوقف می‌شود و دیگر در فهرست پیگیری کارمند قرار نمی‌گیرد.</p></div><button type="button" aria-label="بستن فرم لغو" onClick={()=>{setMissionCancelTarget(null);setMissionCancelReason("")}} disabled={missionCancelSaving}>×</button></div>
            <div className="mission-cancel-warning"><Icon>!</Icon><span><b>{missionCancelTarget.title}</b><small>{missionCancelTarget.employeeName} · وضعیت فعلی: {missionCancelTarget.status}</small></span></div>
            <label>دلیل لغو مأموریت <b>*</b><textarea value={missionCancelReason} onChange={event=>setMissionCancelReason(event.target.value)} maxLength={1000} placeholder="مثلاً: انجام این کار دیگر لازم نیست یا درخواست مربوطه از طرف شرکت لغو شده است..." required /></label>
            <p className="mission-cancel-help">دلیل، نام مدیر و زمان لغو در سابقه مأموریت حفظ می‌شود و همان لحظه برای کارمند اعلان ارسال خواهد شد.</p>
            <div className="drawer-actions"><button type="button" onClick={()=>{setMissionCancelTarget(null);setMissionCancelReason("")}} disabled={missionCancelSaving}>بازگشت</button><button className="cancel-confirm" type="submit" disabled={missionCancelSaving || missionCancelReason.trim().length < 3}>{missionCancelSaving ? "در حال لغو..." : "تأیید لغو و ارسال اعلان"}</button></div>
          </form>
        </section>
      </div>}
      {missionTraceOpen && <div className="mission-modal-backdrop mission-trace-backdrop">
        <section className="panel mission-trace-modal" role="dialog" aria-modal="true" aria-labelledby="mission-trace-title">
          <div className="drawer-head"><div><h2 id="mission-trace-title">بررسی مکانی مأموریت</h2><p>سه نقطه شروع کار، مقصد و پایان برای ارزیابی عملکرد</p></div><button type="button" aria-label="بستن بررسی مأموریت" onClick={()=>setMissionTraceOpen(false)}>×</button></div>
          {missionTraceLoading && <div className="trace-loading"><span>⌖</span><b>در حال دریافت نقاط واقعی مأموریت...</b></div>}
          {missionTrace && <>
            <div className="trace-mission-head"><div><span className="avatar large blue">{missionTrace.mission.employeeName.slice(0,2)}</span><span><h3>{missionTrace.mission.title}</h3><p>{missionTrace.mission.employeeName} · {missionTrace.mission.result ?? "نتیجه ثبت‌شده"}</p></span></div><span className={`trace-confidence ${missionTrace.evaluation.confidence}`}>{missionTrace.evaluation.confidence === "high" ? "اطمینان مکانی بالا" : missionTrace.evaluation.confidence === "medium" ? "نیازمند بررسی" : "اطلاعات ناقص"}</span></div>
            <div className="trace-map"><OperationsMap currentLocations={[]} destinations={[]} tracePoints={missionTracePoints} /></div>
            <div className="trace-point-cards">
              <div className={`start ${missionTrace.points.start ? "available" : "missing"}`}><i>شروع</i><span><b>نقطه شروع کار</b><small>{missionTrace.points.start ? `${formatPersianDateTime(missionTrace.points.start.recordedAt)} · دقت ${Math.round(missionTrace.points.start.accuracy).toLocaleString("fa-IR")} متر` : "شروع کار یا موقعیت آن ثبت نشده است"}</small>{missionTrace.points.start?.source === "nearest_gps" && <em>برآورد از نزدیک‌ترین GPS</em>}</span></div>
              <div className={`destination ${missionTrace.points.destination ? "available" : "missing"}`}><i>مقصد</i><span><b>{missionTrace.points.destination?.destinationName ?? "نقطه مقصد ثبت نشده"}</b><small>{missionTrace.points.destination ? `${formatPersianDateTime(missionTrace.points.destination.recordedAt)} · دقت ${Math.round(missionTrace.points.destination.accuracy).toLocaleString("fa-IR")} متر` : "مختصات مقصد موجود نیست"}</small></span></div>
              <div className={`end ${missionTrace.points.end ? "available" : "missing"}`}><i>پایان</i><span><b>نقطه پایان کار</b><small>{missionTrace.points.end ? `${formatPersianDateTime(missionTrace.points.end.recordedAt)} · دقت ${Math.round(missionTrace.points.end.accuracy).toLocaleString("fa-IR")} متر` : "موقعیت پایان مأموریت ثبت نشده است"}</small>{missionTrace.points.end?.source === "nearest_gps" && <em>برآورد از نزدیک‌ترین GPS</em>}</span></div>
            </div>
            <div className="trace-evaluation-grid"><section><h3>فاصله و زمان</h3><div><span><small>شروع تا مقصد</small><b>{missionTrace.metrics.startToDestinationMeters == null ? "—" : `${missionTrace.metrics.startToDestinationMeters.toLocaleString("fa-IR")} متر`}</b></span><span><small>مقصد تا پایان</small><b>{missionTrace.metrics.destinationToEndMeters == null ? "—" : `${missionTrace.metrics.destinationToEndMeters.toLocaleString("fa-IR")} متر`}</b></span><span><small>زمان کل مأموریت</small><b>{missionTrace.metrics.totalElapsedMinutes == null ? "بدون شروع" : formatMinutes(missionTrace.metrics.totalElapsedMinutes)}</b></span></div></section><section><h3>وضعیت امتیاز</h3><div><span><small>امتیاز قطعی</small><b>{missionTrace.mission.scoreConfirmed.toLocaleString("fa-IR")}</b></span><span><small>در انتظار تأیید</small><b>{missionTrace.mission.scorePending.toLocaleString("fa-IR")}</b></span><span><small>کسر ثبت‌شده</small><b>{missionTrace.mission.scorePenalty.toLocaleString("fa-IR")}</b></span></div></section></div>
            <MissionStatusTimeline events={missionTraceEvents} compact/>
            {Boolean(missionTrace.steps?.length)&&<section className="trace-multi-steps"><h3>مراحل و مسافت معتبر مأموریت</h3><p>فقط GPS ثبت‌شده داخل بازه فعال هر مرحله محاسبه شده است؛ فاصله بین مراحل وارد کیلومتر مأموریت نمی‌شود.</p>{missionTrace.steps?.map(step=><article key={step.id}><i>{step.stepNo.toLocaleString("fa-IR")}</i><span><b>{step.title}</b><small>{step.result??step.status} · شروع {formatPersianDateTime(step.startedAt??undefined)} · رسیدن {formatPersianDateTime(step.arrivedAt??undefined)} · پایان {formatPersianDateTime(step.completedAt??undefined)}</small><small>مسافت معتبر: {(step.validDistanceMeters/1000).toLocaleString("fa-IR",{maximumFractionDigits:2})} کیلومتر{step.gapToNextMinutes!=null?` · فاصله تا مرحله بعد: ${formatMinutes(step.gapToNextMinutes)}`:""}</small>{step.report&&<em>{step.report}</em>}</span></article>)}<footer><span>جمع مسافت معتبر مأموریت</span><b>{(Number(missionTrace.metrics.totalValidDistanceMeters??0)/1000).toLocaleString("fa-IR",{maximumFractionDigits:2})} کیلومتر</b></footer></section>}
            {Boolean(missionTrace.tasks?.length)&&<section className="trace-mission-tasks"><h3>نتیجه کارهای این مقصد</h3><p>هر تغییر نتیجه در سابقه ممیزی نگهداری شده است.</p>{missionTrace.tasks?.map(task=><article key={task.id}><i>{task.taskNo.toLocaleString("fa-IR")}</i><span><b>{task.title}</b><small>{task.result??"تعیین‌نشده"} · آخرین ثبت {formatPersianDateTime(task.completedAt??task.updatedAt)}</small>{task.description&&<small>{task.description}</small>}{task.report&&<em>{task.report}</em>}</span></article>)}</section>}
            <section className="trace-score-hints"><h3>موارد مؤثر در ارزیابی و نمره</h3>{missionTrace.evaluation.scoreHints.map((hint,index)=><p key={index}><Icon>{missionTrace.evaluation.confidence === "high" ? "✓" : "!"}</Icon>{hint}</p>)}</section>
            {["pending","pending_approval","approved","completed"].includes(missionTrace.mission.status) ? <section className="trace-score-form"><div><h3>ثبت نمره مدیر یا سرپرست</h3><p>بر اساس سه نقطه، دقت GPS و گزارش کارمند، نمره نهایی را در مقیاس فعلی سامانه ثبت کنید.</p></div><label>نمره از ۱۲<input type="number" min="0" max="12" step="1" inputMode="numeric" value={missionTraceScore} onChange={event=>setMissionTraceScore(event.target.value)} /></label><label>دلیل ارزیابی <b>*</b><textarea value={missionTraceScoreNote} onChange={event=>setMissionTraceScoreNote(event.target.value)} placeholder="مثلاً: هر سه نقطه صحیح است و پایان کار در محدوده مقصد ثبت شده..." /></label><button type="button" onClick={saveMissionTraceScore} disabled={missionTraceScoreSaving}>{missionTraceScoreSaving ? "در حال ثبت..." : "ثبت ارزیابی و نمره"}</button></section> : <div className="trace-score-locked">این مأموریت رد شده یا برای اصلاح برگشته است؛ تا ثبت مجدد نتیجه، امتیاز جدیدی برای آن قطعی نمی‌شود.</div>}
            {missionTrace.mission.report && <section className="trace-report"><h3>گزارش ثبت‌شده کارمند</h3><p>{missionTrace.mission.report}</p></section>}
            <div className="drawer-actions"><button className="primary" type="button" onClick={()=>setMissionTraceOpen(false)}>بستن بررسی مأموریت</button></div>
          </>}
        </section>
      </div>}
      {adminHelpOpen && <div className="mission-modal-backdrop">
        <section className="mission-modal panel admin-help-modal" role="dialog" aria-modal="true" aria-labelledby="admin-help-title">
          <div className="drawer-head"><div><h2 id="admin-help-title">راهنمای سریع پنل مدیریت</h2><p>تنظیم اولویت مأموریت‌ها، پیگیری زنده و گزارش‌گیری</p></div><button type="button" aria-label="بستن راهنما" onClick={() => setAdminHelpOpen(false)}>×</button></div>
          <ol className="admin-help-steps">
            <li><b>تخصیص و اولویت‌بندی (۱ تا ۹):</b> از دکمه «مأموریت جدید» کار را ثبت کنید. عدد ۱ بالاترین اولویت است و با دکمه‌های ▲ و ▼ در جدول مأموریت‌ها می‌توانید ترتیب کار کارمند را همان لحظه جابه‌جا کنید.</li>
            <li><b>ردیابی زنده و مقصدها:</b> پس از اینکه کارمند در گوشی «شروع فعالیت» را بزند، موقعیت زنده GPS و پین شماره‌دار مقصدها در بخش «ردیابی زنده» نمایش داده می‌شود.</li>
            <li><b>گزارش‌ها و خروجی Excel:</b> در بخش «گزارش‌ها» کارکرد روزانه، هفتگی و ماهانه با خروجی Excel واقعی و چاپ PDF آماده است.</li>
            <li><b>اعلان فوری:</b> برای دریافت هشدار قطع GPS و پیام‌های پیگیری، از بخش «حساب و امنیت» اعلان مرورگر را فعال کنید.</li>
          </ol>
          <div className="drawer-actions"><button type="button" className="primary" onClick={() => setAdminHelpOpen(false)}>متوجه شدم</button></div>
        </section>
      </div>}
      {toast && <div className="admin-toast"><Icon>✓</Icon>{toast}</div>}
    </section>
  </main>;
}

export default function Home() {
  const [mode, setMode] = useState<PanelMode>("employee");
  const [navigationReady, setNavigationReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const restore = async () => {
      const url = new URL(window.location.href);
      const requested = url.searchParams.get("panel");
      const stored = sessionStorage.getItem(PANEL_STORAGE_KEY);
      if (isPanelMode(requested) || isPanelMode(stored)) {
        if (!cancelled) { setMode(isPanelMode(requested) ? requested : stored as PanelMode); setNavigationReady(true); }
        return;
      }
      try {
        const response = await fetch("/api/auth/me", { cache: "no-store", credentials: "same-origin" });
        const body = await response.json() as { user?: { role?: string } };
        const restoredMode: PanelMode = response.ok && ["owner", "admin", "supervisor"].includes(body.user?.role ?? "") ? "admin" : "employee";
        if (!cancelled) setMode(restoredMode);
      } catch { /* The login screen remains available while offline. */ }
      if (!cancelled) setNavigationReady(true);
    };
    void restore();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (navigationReady) persistNavigation(mode);
  }, [mode, navigationReady]);

  if (!navigationReady) return <div className="prototype app-navigation-loading" dir="rtl"><AppVersionGuard /><div className="navigation-loading-card"><span className="brand-mark">ر</span><b>در حال بازگردانی صفحه شما…</b></div></div>;
  return <div className="prototype"><AppVersionGuard /><TopSwitcher mode={mode} setMode={setMode} />{mode === "employee" ? <EmployeeApp /> : <AdminPanel />}</div>;
}
