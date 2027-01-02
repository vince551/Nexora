import { lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Activity, Briefcase, ArrowUpRight, Bell, Building2, CalendarClock, CalendarDays, Camera, ChevronDown, CircleHelp, ClipboardCheck, ClipboardList, CreditCard, Download, FileText, LayoutDashboard, LogOut, Menu, MoreHorizontal, Plus, Search, Settings2, ShieldCheck, Sparkles, Users, WalletCards, X } from "lucide-react";
import nexoraIcon from "../logo.jpg";
import { apiRequest } from "./lib/api";
const BillingSection = lazy(() => import("./BillingSection"));
const BillingProfileSettings = lazy(() => import("./BillingProfileSettings"));
const RecruitmentSection = lazy(() => import("./RecruitmentSection"));
const ShiftsSection = lazy(() => import("./ShiftsSection"));
const ProbationSection = lazy(() => import("./ProbationSection"));
const ContractRenewalsSection = lazy(() => import("./ContractRenewalsSection"));
const EmployeeAccessSection = lazy(() => import("./EmployeeAccessSection"));
const EmployeePortal = lazy(() => import("./EmployeePortal"));
import { useAuth } from "./lib/auth";
const SupportCenter = lazy(() => import("./SupportCenter"));
import { EmployeeIdentity } from "./Identity";
const KenyaPayrollEstimator = lazy(() => import("./KenyaPayrollEstimator"));

function urlBase64ToUint8Array(value: string): Uint8Array {
  const padding = "=".repeat((4 - value.length % 4) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), character => character.charCodeAt(0));
}

type Person = { id?: string; name: string; email?: string; role: string; department: string; status: string; initials: string; color: string; profileImageData?: string | null; accountLinked?: boolean; accountRole?: string; phone?: string; workLocation?: string; employmentType?: string; employmentStartDate?: string | null; contractEndDate?: string | null; probationEndDate?: string | null; managerEmployeeId?: string | null; managerName?: string | null };

const DEPARTMENT_ALIASES: Record<string, string> = {
  hr: "Human Resources", "human resources": "Human Resources", "human resource": "Human Resources",
  it: "Information Technology", "information technology": "Information Technology",
  operations: "Operations", operation: "Operations", finance: "Finance", accounting: "Finance",
  marketing: "Marketing", sales: "Sales", admin: "Administration", administration: "Administration",
};

function canonicalDepartment(value: string): string {
  const clean = value.trim().replace(/\s+/g, " ");
  return DEPARTMENT_ALIASES[clean.toLowerCase()] ?? clean.replace(/\b\w/g, letter => letter.toUpperCase());
}

function normalizeEmployeeClassification(jobTitle: string, department: string): { jobTitle: string; department: string } {
  const title = jobTitle.trim();
  const team = department.trim();
  const titleIsDepartment = Object.prototype.hasOwnProperty.call(DEPARTMENT_ALIASES, title.toLowerCase());
  const departmentLooksLikeJobTitle = ["assistant", "officer", "executive", "technician", "accountant", "specialist", "coordinator", "analyst", "designer", "developer", "supervisor", "clerk", "representative"].some(word => team.toLowerCase().includes(word));
  const swapped = titleIsDepartment && departmentLooksLikeJobTitle;
  return {
    jobTitle: swapped ? team : title,
    department: canonicalDepartment(swapped ? title : team || "Unassigned"),
  };
}
type LeaveRequest = { id: string; type: string; startDate: string; endDate: string; reason: string; status: "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED"; reviewNote: string; createdAt: string; employee: { id: string; name: string; email: string; jobTitle: string; department: string; user?: { profileImageData?: string | null } | null } };
type OffboardingCase = { id: string; lastWorkingDay: string; reason: string; notes: string; status: "OPEN" | "IN_PROGRESS" | "COMPLETED"; completedAt: string | null; employee: { id: string; name: string; email: string; jobTitle: string; department: string; status: string; user?: { profileImageData?: string | null } | null }; tasks: Array<{ id: string; title: string; description: string; status: "PENDING" | "IN_PROGRESS" | "COMPLETED"; completedAt: string | null }> };
type AssetAssignment = { id: string; employeeId: string; assignedAt: string; dueBackAt: string | null; returnedAt: string | null; returnCondition: string; notes: string; employee: { id: string; name: string; email: string; jobTitle: string; department: string; user?: { profileImageData?: string | null } | null } };
type AssetRecord = { id: string; name: string; category: string; assetTag: string; serialNumber: string; manufacturer: string; model: string; purchaseDate: string | null; purchaseCost: number | null; condition: string; status: "AVAILABLE" | "ASSIGNED" | "UNDER_MAINTENANCE" | "RETIRED" | "LOST"; notes: string; assignments: AssetAssignment[] };
type OnboardingTask = { id: string; title: string; description: string; dueDate: string | null; status: "PENDING" | "IN_PROGRESS" | "COMPLETED"; completedAt: string | null; createdAt: string; employee: { id: string; name: string; email: string; jobTitle: string; department: string; user?: { profileImageData?: string | null } | null } };
type PerformanceReview = { id: string; reviewPeriod: string; rating: number; summary: string; strengths: string; improvements: string; nextPeriodGoals: string; publishedAt: string; employee: { id: string; name: string; email: string; jobTitle: string; department: string; user?: { profileImageData?: string | null } | null } };
type PerformanceGoal = { id: string; title: string; description: string; dueDate: string | null; progress: number; status: "ACTIVE" | "COMPLETED" | "CANCELLED"; createdAt: string; employee: { id: string; name: string; email: string; jobTitle: string; department: string; user?: { profileImageData?: string | null } | null } };
type EmployeeDocumentRecord = { id: string; employeeId: string; title: string; fileName: string; mimeType: string; sizeBytes: number; category: string; expiresAt: string | null; createdAt: string; employee: { id: string; name: string; email: string; jobTitle: string; department: string; user?: { profileImageData?: string | null } | null } };
type AttendanceRecord = { id: string; date: string; checkInAt: string | null; checkOutAt: string | null; note: string; employee: { id: string; name: string; email: string; jobTitle: string; department: string; status: string; user?: { profileImageData?: string | null } | null } };
type AuditLogItem = { id: string; action: string; entityType: string; entityId: string | null; metadata: unknown; createdAt: string; user: { name: string; email: string; profileImageData?: string | null } | null };
function auditLabel(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, letter => letter.toUpperCase());
}

function auditDisplayValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "Not provided";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string") {
    if (/^[A-Z][A-Z0-9_ -]*$/.test(value) && value.length < 60) return auditLabel(value.toLowerCase());
    return value;
  }
  return String(value);
}

function AuditMetadataValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="audit-meta-value muted">Not provided</span>;
  if (Array.isArray(value)) {
    if (!value.length) return <span className="audit-meta-value muted">None</span>;
    return <div className="audit-meta-list">{value.map((item, index) => (
      <div className="audit-meta-list-item" key={index}><AuditMetadataValue value={item}/></div>
    ))}</div>;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (!entries.length) return <span className="audit-meta-value muted">No details</span>;
    return <div className="audit-meta-nested">{entries.map(([key, item]) => (
      <div className="audit-meta-row" key={key}>
        <span className="audit-meta-label">{auditLabel(key)}</span>
        <div className="audit-meta-content"><AuditMetadataValue value={item}/></div>
      </div>
    ))}</div>;
  }
  return <span className="audit-meta-value">{auditDisplayValue(value)}</span>;
}

function AuditMetadata({ metadata }: { metadata: unknown }) {
  if (metadata === null || metadata === undefined) return <p className="audit-meta-empty">No additional details were recorded for this event.</p>;
  if (typeof metadata !== "object" || Array.isArray(metadata)) return <AuditMetadataValue value={metadata}/>;
  const entries = Object.entries(metadata as Record<string, unknown>);
  if (!entries.length) return <p className="audit-meta-empty">No additional details were recorded for this event.</p>;
  return <div className="audit-meta-grid">{entries.map(([key, value]) => (
    <div className="audit-meta-card" key={key}>
      <span className="audit-meta-label">{auditLabel(key)}</span>
      <div className="audit-meta-content"><AuditMetadataValue value={value}/></div>
    </div>
  ))}</div>;
}

type NotificationItem = { id: string; type: string; title: string; message: string; href: string; readAt: string | null; createdAt: string };
type WorkspaceNotificationPreferences = { inAppNotifications: boolean; notifyLeaveUpdates: boolean; notifyShiftUpdates: boolean; notifyDocumentUpdates: boolean; notifyPeopleUpdates: boolean; notifyPayrollUpdates: boolean };
type PayrollItem = { id: string; grossPay: string | number; deductions: string | number; netPay: string | number; notes: string; statutoryBreakdown?: { deductions?: Record<string, number>; employerContributions?: Record<string, number>; tax?: Record<string, number>; taxableEmploymentIncome?: number; employerCost?: number; assumptions?: string[] } | null; employee: { id: string; name: string; email: string; jobTitle: string; department: string; user?: { profileImageData?: string | null } | null } };
type PayrollPayment = { id: string; amount: string | number; method: string; reference: string; paidAt: string; note: string; createdAt: string };
type PayrollRun = { id: string; periodStart: string; periodEnd: string; currency: string; status: "DRAFT" | "APPROVED"; approvedAt: string | null; items: PayrollItem[]; payments: PayrollPayment[] };
type CompensationRecord = { id: string; amount: string | number; currency: string; frequency: "MONTHLY" | "BIWEEKLY" | "WEEKLY" | "HOURLY"; effectiveFrom: string; effectiveTo: string | null; notes: string; employee: { id: string; name: string; email: string; jobTitle: string; department: string; status: string; user?: { profileImageData?: string | null } | null } };
type LeavePolicy = { id: string; type: string; annualEntitlementDays: string | number; carryForwardDays: string | number; isPaid: boolean };
type PublicHoliday = { id: string; name: string; date: string };
type LeaveBalance = { employee: { id: string; name: string; email: string; jobTitle: string; department: string; user?: { profileImageData?: string | null } | null }; leaveTypes: Array<{ type: string; entitlement: number; carryForwardDays: number; usedDays: number; pendingDays: number; remainingDays: number; isPaid: boolean }> };
 type Department = { id: string; name: string; description: string; profileImageData?: string | null; headEmployeeId: string | null; announcements?: Array<{ id: string; title: string; message: string; createdAt: string; author: { name: string; profileImageData?: string | null } }>; headEmployee: { id: string; name: string; jobTitle: string; email: string; user?: { profileImageData?: string | null } | null } | null; employeeCount: number; employees: Array<{ id: string; name: string; email: string; jobTitle: string; department: string; status: string; user?: { profileImageData?: string | null } | null }> };
type SubscriptionPlan = { id: string; code: string; name: string; description: string; monthlyPrice: string | null; yearlyPrice: string | null; currency: string; maxEmployees: number | null; maxStorageMb: number | null; features: Record<string, unknown>; sortOrder: number };
type EntitlementInfo = { plan: { code: string; name: string }; isGrandfathered: boolean; features: Record<string, unknown>; featureAccess: Record<string, boolean> };
type SubscriptionInfo = { subscription: { id: string; status: string; billingInterval: string; isGrandfathered: boolean; startedAt: string; currentPeriodStart: string; currentPeriodEnd: string | null; trialEndsAt: string | null; canceledAt: string | null; plan: SubscriptionPlan }; usage: { employees: number; employeeLimit: number | null; storageBytes: number; storageLimitBytes: number | null } };
type PlatformAccess = { isPlatformAdmin: boolean; canBootstrap: boolean; platformAdminSince: string | null };
type PlatformOrganization = { id: string; name: string; slug: string; createdAt: string; employees: number; members: number; plan: string; planCode: string | null; subscriptionStatus: string };
type PlatformOverview = { metrics: { organizations: number; users: number; employees: number; activeSubscriptions: number }; plans: Array<{ id: string; code: string; name: string; isActive: boolean; monthlyPrice: string | null; yearlyPrice: string | null; subscribers: number }>; recentOrganizations: PlatformOrganization[] };
const subscriptionFeatureLabels: Record<string, string> = {
  employeeSelfService: "Employee self-service",
  advancedAttendance: "Advanced attendance",
  payroll: "Payroll tools",
  payslips: "Digital payslips",
  performance: "Performance management",
  documents: "Employee documents",
  onboarding: "Onboarding",
  offboarding: "Offboarding",
  recruitment: "Recruitment",
  shiftScheduling: "Shift scheduling",
  timesheets: "Timesheets",
  assets: "Asset management",
  auditLogs: "Audit trail",
  advancedLeave: "Advanced leave management",
  dataExports: "Report exports",
};
function includedPlanFeatures(features: Record<string, unknown>) {
  return Object.entries(features)
    .filter(([key, value]) => Boolean(subscriptionFeatureLabels[key]) && (value === true || (typeof value === "string" && value !== "none" && value !== "false")))
    .map(([key]) => subscriptionFeatureLabels[key]);
}

const navigation = [
  { name: "Overview", icon: LayoutDashboard },
  { name: "Employees", icon: Users },
  { name: "Employee access", icon: ShieldCheck },
  { name: "Probation", icon: ClipboardCheck },
  { name: "Contract renewals", icon: CalendarClock },
  { name: "Recruitment", icon: Briefcase },
  { name: "Shifts & Timesheets", icon: CalendarClock },
  { name: "Documents", icon: FileText },
  { name: "Onboarding", icon: ClipboardCheck },
  { name: "Offboarding", icon: ClipboardList },
  { name: "Assets", icon: WalletCards },
  { name: "Performance", icon: Activity },
  { name: "Departments", icon: Building2 },
  { name: "Attendance", icon: CalendarDays },
  { name: "Leave management", icon: CalendarDays },
  { name: "Audit log", icon: ClipboardList },
  { name: "Subscription", icon: CreditCard },
  { name: "Payroll", icon: WalletCards },
];

export default function App() {
  const { user, organizations, activeOrganization, logout, selectOrganization, updateProfile, updateOrganizationName, updateOrganizationLogo, changePassword } = useAuth();
  const canManageDepartments = ["OWNER", "ADMIN", "HR_MANAGER"].includes(activeOrganization?.role ?? "");
  const canManageAccounts = ["OWNER", "ADMIN", "HR_MANAGER"].includes(activeOrganization?.role ?? "");
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [workspaceLogoSaving, setWorkspaceLogoSaving] = useState(false);
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const pushSupported = typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [promotionNotice, setPromotionNotice] = useState<NotificationItem | null>(null);
  const [renewalAlertId, setRenewalAlertId] = useState<string | null>(null);
  const [dismissedRenewalIds, setDismissedRenewalIds] = useState<string[]>([]);
  const [notificationUnreadCount, setNotificationUnreadCount] = useState(0);
  const [notificationLoading, setNotificationLoading] = useState(false);
  const [active, setActive] = useState(() => window.location.pathname.replace(/\/+$/, "") === "/platform" ? "Super Admin" : "Overview");
  useEffect(() => {
    const page = document.querySelector(".content");
    if (!page) return;
    page.classList.remove("page-enter");
    void (page as HTMLElement).offsetWidth;
    page.classList.add("page-enter");
  }, [active]);
  useEffect(() => {
    const navigate = (event: Event) => {
      const destination = (event as CustomEvent<string>).detail;
      if (destination === "Employees") setActive(destination);
    };
    window.addEventListener("nexora:navigate", navigate);
    return () => window.removeEventListener("nexora:navigate", navigate);
  }, []);
  const [workspaceSuspended, setWorkspaceSuspended] = useState(false);
  const [workspaceSuspensionMessage, setWorkspaceSuspensionMessage] = useState("This workspace has been suspended by Nexora.");
  const [platformAccess, setPlatformAccess] = useState<PlatformAccess | null>(null);
  const [platformOverview, setPlatformOverview] = useState<PlatformOverview | null>(null);
  const [platformOrganizations, setPlatformOrganizations] = useState<PlatformOrganization[]>([]);
  const [platformLoading, setPlatformLoading] = useState(false);
  const [platformError, setPlatformError] = useState("");
  const [platformSearch, setPlatformSearch] = useState("");
  const [platformSetupToken, setPlatformSetupToken] = useState("");
  const [platformSetupBusy, setPlatformSetupBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [employeeStatusFilter, setEmployeeStatusFilter] = useState("ALL");
  const [employeeDepartmentFilter, setEmployeeDepartmentFilter] = useState("ALL");
  const [employeeTypeFilter, setEmployeeTypeFilter] = useState("ALL");
  const [employeeManagerFilter, setEmployeeManagerFilter] = useState("ALL");
  const [employeeLeadershipFilter, setEmployeeLeadershipFilter] = useState("ALL");
  const [directoryView, setDirectoryView] = useState<"TABLE" | "CARDS">("TABLE");
  const [employeeImportBusy, setEmployeeImportBusy] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const [mobileMenu, setMobileMenu] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [addEmployeeError, setAddEmployeeError] = useState("");
  const [addEmployeeSaving, setAddEmployeeSaving] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [invitationLink, setInvitationLink] = useState("");
  const [invitationBusyId, setInvitationBusyId] = useState("");
  const [editingEmployee, setEditingEmployee] = useState<Person | null>(null);
  const [viewingEmployee, setViewingEmployee] = useState<Person | null>(null);
  const [employeeHistory, setEmployeeHistory] = useState<Array<{ id: string; summary: string; changeType: string; effectiveDate: string; details?: Record<string, unknown> | null }>>([]);
  const [employeeHistoryLoading, setEmployeeHistoryLoading] = useState(false);
  const [employeeHistoryError, setEmployeeHistoryError] = useState("");
  const [editName, setEditName] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [editRole, setEditRole] = useState("");
  const [editTeam, setEditTeam] = useState("Unassigned");
  const [editStatus, setEditStatus] = useState("ACTIVE");
  const [editPhone, setEditPhone] = useState("");
  const [editLocation, setEditLocation] = useState("");
  const [editEmploymentType, setEditEmploymentType] = useState("FULL_TIME");
  const [editStartDate, setEditStartDate] = useState("");
  const [editContractEndDate, setEditContractEndDate] = useState("");
  const [editProbationEndDate, setEditProbationEndDate] = useState("");
  const [editManagerId, setEditManagerId] = useState("");
  const [employeeSaving, setEmployeeSaving] = useState(false);
  const [managedDepartments, setManagedDepartments] = useState<Department[]>([]);
  const [departmentLoading, setDepartmentLoading] = useState(false);
  const [departmentSaving, setDepartmentSaving] = useState(false);
  const [editingDepartment, setEditingDepartment] = useState<Department | null>(null);
  const [showDepartmentForm, setShowDepartmentForm] = useState(false);
  const [selectedDepartment, setSelectedDepartment] = useState<Department | null>(null);
  const [departmentName, setDepartmentName] = useState("");
  const [departmentDescription, setDepartmentDescription] = useState("");
  const [departmentHeadId, setDepartmentHeadId] = useState("");
  const [departmentProfileImageData, setDepartmentProfileImageData] = useState<string | null>(null);
  const [departmentTransferTargets, setDepartmentTransferTargets] = useState<Record<string,string>>({});
  const [departmentAnnouncementTitle, setDepartmentAnnouncementTitle] = useState("");
  const [departmentAnnouncementMessage, setDepartmentAnnouncementMessage] = useState("");
  const [attendanceRecords, setAttendanceRecords] = useState<AttendanceRecord[]>([]);
  const [myAttendanceHistory, setMyAttendanceHistory] = useState<Array<{ id: string; date: string; checkInAt: string | null; checkOutAt: string | null; note: string }>>([]);
  const [attendanceHistoryMonth, setAttendanceHistoryMonth] = useState(new Date().toISOString().slice(0, 7));
  const [attendanceHistoryLoading, setAttendanceHistoryLoading] = useState(false);
  const [attendanceDate, setAttendanceDate] = useState("");
  const [attendanceToday, setAttendanceToday] = useState("");
  const [attendanceLoading, setAttendanceLoading] = useState(false);
  const [attendanceEmployeeId, setAttendanceEmployeeId] = useState("");
  const [attendanceNote, setAttendanceNote] = useState("");
  const [attendanceSaving, setAttendanceSaving] = useState(false);
  const [editingAttendance, setEditingAttendance] = useState<AttendanceRecord | null>(null);
  const [editAttendanceCheckIn, setEditAttendanceCheckIn] = useState("");
  const [editAttendanceCheckOut, setEditAttendanceCheckOut] = useState("");
  const [editAttendanceNote, setEditAttendanceNote] = useState("");

  const [settingsName, setSettingsName] = useState("");
  const [settingsTimezone, setSettingsTimezone] = useState("UTC");
  const [settingsCurrency, setSettingsCurrency] = useState("KES");
  const [settingsEmailNotifications, setSettingsEmailNotifications] = useState(true);
  const [settingsWeeklySummary, setSettingsWeeklySummary] = useState(false);
  const [notificationPreferences, setNotificationPreferences] = useState<WorkspaceNotificationPreferences>({ inAppNotifications: true, notifyLeaveUpdates: true, notifyShiftUpdates: true, notifyDocumentUpdates: true, notifyPeopleUpdates: true, notifyPayrollUpdates: true });
  const [settingsLoading, setSettingsLoading] = useState(false);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"general" | "notifications" | "billing">("general");
  useEffect(() => {
    const openBillingSettings = () => { setActive("Settings"); setSettingsTab("billing"); };
    window.addEventListener("nexora:open-billing-settings", openBillingSettings);
    return () => window.removeEventListener("nexora:open-billing-settings", openBillingSettings);
  }, []);
  const [subscriptionInfo, setSubscriptionInfo] = useState<SubscriptionInfo | null>(null);
  const [entitlementInfo, setEntitlementInfo] = useState<EntitlementInfo | null>(null);
  const [subscriptionPlans, setSubscriptionPlans] = useState<SubscriptionPlan[]>([]);
  const [selectedBillingPlanId, setSelectedBillingPlanId] = useState("");
  const [subscriptionLoading, setSubscriptionLoading] = useState(false);
  const [subscriptionError, setSubscriptionError] = useState("");
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [selectedAuditLog, setSelectedAuditLog] = useState<AuditLogItem | null>(null);
  const [compensationRecords, setCompensationRecords] = useState<CompensationRecord[]>([]);
  const [compensationLoading, setCompensationLoading] = useState(false);
  const [compensationSaving, setCompensationSaving] = useState(false);
  const [compensationEmployeeId, setCompensationEmployeeId] = useState("");
  const [compensationAmount, setCompensationAmount] = useState("");
  const [compensationCurrency, setCompensationCurrency] = useState("KES");
  const [compensationFrequency, setCompensationFrequency] = useState<CompensationRecord["frequency"]>("MONTHLY");
  const [compensationEffectiveFrom, setCompensationEffectiveFrom] = useState(new Date().toISOString().slice(0, 10));
  const [compensationNotes, setCompensationNotes] = useState("");
  const [compensationHistory, setCompensationHistory] = useState<CompensationRecord[]>([]);
  const [compensationHistoryEmployee, setCompensationHistoryEmployee] = useState<CompensationRecord["employee"] | null>(null);
  const [compensationHistoryLoading, setCompensationHistoryLoading] = useState(false);
  const [payrollRuns, setPayrollRuns] = useState<PayrollRun[]>([]);
  const [payrollRunsLoading, setPayrollRunsLoading] = useState(false);
  const [payrollRunSaving, setPayrollRunSaving] = useState(false);
  const [payrollRunStart, setPayrollRunStart] = useState(new Date(new Date().getFullYear(),new Date().getMonth(),1).toISOString().slice(0,10));
  const [payrollRunEnd, setPayrollRunEnd] = useState(new Date().toISOString().slice(0,10));
  const [payrollRunCurrency, setPayrollRunCurrency] = useState("KES");
  const [selectedPayrollRunId, setSelectedPayrollRunId] = useState("");
  const [payrollEmployeeId, setPayrollEmployeeId] = useState("");
  const [payrollGrossPay, setPayrollGrossPay] = useState("");
  const [payrollDeductions, setPayrollDeductions] = useState("0");
  const [payrollItemNotes, setPayrollItemNotes] = useState("");
  const [payrollItemSaving, setPayrollItemSaving] = useState(false);
  const [payrollGenerationBusy, setPayrollGenerationBusy] = useState(false);
  const [payrollPaymentAmount, setPayrollPaymentAmount] = useState("");
  const [payrollPaymentMethod, setPayrollPaymentMethod] = useState("MPESA");
  const [payrollPaymentReference, setPayrollPaymentReference] = useState("");
  const [payrollPaymentDate, setPayrollPaymentDate] = useState(new Date().toISOString().slice(0, 10));
  const [payrollPaymentNote, setPayrollPaymentNote] = useState("");
  const [payrollPaymentSaving, setPayrollPaymentSaving] = useState(false);
  const [auditLoading, setAuditLoading] = useState(false);
  const [leaveRequests, setLeaveRequests] = useState<LeaveRequest[]>([]);
  const [leavePolicies, setLeavePolicies] = useState<LeavePolicy[]>([]);
  const [publicHolidays, setPublicHolidays] = useState<PublicHoliday[]>([]);
  const [leaveBalances, setLeaveBalances] = useState<LeaveBalance[]>([]);
  const [leaveYear, setLeaveYear] = useState(new Date().getFullYear());
  const [leaveCalendarMonth, setLeaveCalendarMonth] = useState(new Date().toISOString().slice(0, 7));
  const [leavePolicyType, setLeavePolicyType] = useState("ANNUAL");
  const [leaveEntitlement, setLeaveEntitlement] = useState("21");
  const [leaveCarryForward, setLeaveCarryForward] = useState("0");
  const [leavePolicyPaid, setLeavePolicyPaid] = useState(true);
  const [leavePolicySaving, setLeavePolicySaving] = useState(false);
  const [holidayName, setHolidayName] = useState("");
  const [holidayDate, setHolidayDate] = useState("");
  const [holidaySaving, setHolidaySaving] = useState(false);
  const [leaveLoading, setLeaveLoading] = useState(false);
  const [leaveSaving, setLeaveSaving] = useState(false);
  const [leaveEmployeeId, setLeaveEmployeeId] = useState("");
  const [leaveType, setLeaveType] = useState("ANNUAL");
  const [leaveStartDate, setLeaveStartDate] = useState(new Date().toISOString().slice(0, 10));
  const [leaveEndDate, setLeaveEndDate] = useState(new Date().toISOString().slice(0, 10));
  const [leaveReason, setLeaveReason] = useState("");
  const [reviewingLeaveId, setReviewingLeaveId] = useState("");
  const [leaveReviewNote, setLeaveReviewNote] = useState("");
  const [profileName, setProfileName] = useState("");
  const [profileEmail, setProfileEmail] = useState("");
  const [profileImageData, setProfileImageData] = useState<string | null>(null);
  const [profileSaving, setProfileSaving] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("");
  const [team, setTeam] = useState("");
  const [employeePhone, setEmployeePhone] = useState("");
  const [employeeLocation, setEmployeeLocation] = useState("");
  const [employeeType, setEmployeeType] = useState("FULL_TIME");
  const [employmentStartDate, setEmploymentStartDate] = useState("");
  const [contractEndDate, setContractEndDate] = useState("");
  const [probationEndDate, setProbationEndDate] = useState("");
  const [employeeManagerId, setEmployeeManagerId] = useState("");
  const [offboardingCases, setOffboardingCases] = useState<OffboardingCase[]>([]);
  const [offboardingLoading, setOffboardingLoading] = useState(false);
  const [offboardingSaving, setOffboardingSaving] = useState(false);
  const [offboardingTaskSavingId, setOffboardingTaskSavingId] = useState("");
  const [offboardingEmployeeId, setOffboardingEmployeeId] = useState("");
  const [offboardingDate, setOffboardingDate] = useState("");
  const [offboardingReason, setOffboardingReason] = useState("");
  const [offboardingNotes, setOffboardingNotes] = useState("");
  const [assets, setAssets] = useState<AssetRecord[]>([]);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [assetSaving, setAssetSaving] = useState(false);
  const [assetName, setAssetName] = useState("");
  const [assetCategory, setAssetCategory] = useState("IT Equipment");
  const [assetTag, setAssetTag] = useState("");
  const [assetSerial, setAssetSerial] = useState("");
  const [assetManufacturer, setAssetManufacturer] = useState("");
  const [assetModel, setAssetModel] = useState("");
  const [assetPurchaseDate, setAssetPurchaseDate] = useState("");
  const [assetPurchaseCost, setAssetPurchaseCost] = useState("");
  const [assetCondition, setAssetCondition] = useState("GOOD");
  const [assetNotes, setAssetNotes] = useState("");
  const [assetAssignEmployeeId, setAssetAssignEmployeeId] = useState("");
  const [assetDueBackAt, setAssetDueBackAt] = useState("");
  const [assetReturnCondition, setAssetReturnCondition] = useState("GOOD");
  const [assetSearch, setAssetSearch] = useState("");
  const [assetStatusFilter, setAssetStatusFilter] = useState("ALL");

  const [onboardingTasks, setOnboardingTasks] = useState<OnboardingTask[]>([]);
  const [onboardingLoading, setOnboardingLoading] = useState(false);
  const [onboardingSaving, setOnboardingSaving] = useState(false);
  const [onboardingEmployeeId, setOnboardingEmployeeId] = useState("");
  const [onboardingTitle, setOnboardingTitle] = useState("");
  const [onboardingDescription, setOnboardingDescription] = useState("");
  const [onboardingDueDate, setOnboardingDueDate] = useState("");
  const [performanceGoals, setPerformanceGoals] = useState<PerformanceGoal[]>([]);
  const [performanceReviews, setPerformanceReviews] = useState<PerformanceReview[]>([]);
  const [reviewEmployeeId, setReviewEmployeeId] = useState("");
  const [reviewPeriod, setReviewPeriod] = useState(new Date().getFullYear().toString());
  const [reviewRating, setReviewRating] = useState("3");
  const [reviewSummary, setReviewSummary] = useState("");
  const [reviewStrengths, setReviewStrengths] = useState("");
  const [reviewImprovements, setReviewImprovements] = useState("");
  const [reviewNextGoals, setReviewNextGoals] = useState("");
  const [reviewSaving, setReviewSaving] = useState(false);
  const [performanceLoading, setPerformanceLoading] = useState(false);
  const [performanceSaving, setPerformanceSaving] = useState(false);
  const [performanceEmployeeId, setPerformanceEmployeeId] = useState("");
  const [performanceTitle, setPerformanceTitle] = useState("");
  const [performanceDescription, setPerformanceDescription] = useState("");
  const [performanceDueDate, setPerformanceDueDate] = useState("");
  const [performanceProgressSavingId, setPerformanceProgressSavingId] = useState("");
  const [employeeDocuments, setEmployeeDocuments] = useState<EmployeeDocumentRecord[]>([]);
  const [documentsLoading, setDocumentsLoading] = useState(false);
  const [documentSaving, setDocumentSaving] = useState(false);
  const [documentEmployeeId, setDocumentEmployeeId] = useState("");
  const [documentTitle, setDocumentTitle] = useState("");
  const [documentCategory, setDocumentCategory] = useState("CONTRACT");
  const [documentExpiresAt, setDocumentExpiresAt] = useState("");
  const [documentExpiryEdits, setDocumentExpiryEdits] = useState<Record<string, string>>({});
  const [documentExpirySavingId, setDocumentExpirySavingId] = useState("");
  const [documentFile, setDocumentFile] = useState<File | null>(null);
  const [documentSearch, setDocumentSearch] = useState("");
  const [documentCategoryFilter, setDocumentCategoryFilter] = useState("ALL");
  const [documentExpiryFilter, setDocumentExpiryFilter] = useState("ALL");
  const [customPeople, setCustomPeople] = useState<Person[]>([]);
  const [employeeLoading, setEmployeeLoading] = useState(true);
  const allPeople = useMemo(() => customPeople.filter(p => {
    const isDepartmentHead = managedDepartments.some(department => department.headEmployee?.id === p.id);
    const isLeader = ["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(p.accountRole ?? "") || isDepartmentHead;
    return (employeeStatusFilter === "ALL" || p.status.toUpperCase().replace(" ", "_") === employeeStatusFilter)
      && (employeeDepartmentFilter === "ALL" || p.department === employeeDepartmentFilter)
      && (employeeTypeFilter === "ALL" || p.employmentType === employeeTypeFilter)
      && (employeeManagerFilter === "ALL" || (employeeManagerFilter === "UNASSIGNED" ? !p.managerEmployeeId : p.managerEmployeeId === employeeManagerFilter))
      && (employeeLeadershipFilter === "ALL" || (employeeLeadershipFilter === "LEADERS" ? isLeader : employeeLeadershipFilter === "DEPARTMENT_HEADS" ? isDepartmentHead : ["OWNER", "ADMIN", "HR_MANAGER"].includes(p.accountRole ?? "")))
      && [p.name, p.email ?? "", p.role, p.department, p.managerName ?? ""].some(v => v.toLowerCase().includes(search.toLowerCase()));
  }), [customPeople, search, employeeStatusFilter, employeeDepartmentFilter, employeeTypeFilter, employeeManagerFilter, employeeLeadershipFilter, managedDepartments]);
  const activePeople = useMemo(() => customPeople.filter(person => person.status === "Active"), [customPeople]);
  const departments = useMemo(() => {
    const palette = ["#2563eb", "#16a36a", "#f59e0b", "#8b5cf6", "#0ea5e9", "#e879a8", "#64748b", "#14b8a6"];
    const counts = activePeople.reduce<Record<string, number>>((acc, person) => {
      const key = canonicalDepartment(person.department || "Unassigned");
      acc[key] = (acc[key] || 0) + 1;
      return acc;
    }, {});
    const total = activePeople.length;
    const ranked = Object.entries(counts)
      .sort(([nameA, countA], [nameB, countB]) => countB - countA || nameA.localeCompare(nameB))
      .map(([name, count], index) => {
        const exact = total ? count / total * 100 : 0;
        return { name, count, percent: Math.floor(exact), remainder: exact - Math.floor(exact), color: palette[index % palette.length] };
      });
    let remaining = Math.max(0, 100 - ranked.reduce((sum, item) => sum + item.percent, 0));
    [...ranked].sort((a, b) => b.remainder - a.remainder || b.count - a.count).forEach(item => {
      if (remaining > 0) { item.percent += 1; remaining -= 1; }
    });
    return ranked;
  }, [activePeople]);
  const departmentGradient = departments.length
    ? `conic-gradient(${departments.reduce((stops, department) => {
        const start = stops.end;
        const end = start + department.percent;
        stops.parts.push(`${department.color} ${start}% ${end}%`);
        stops.end = end;
        return stops;
      }, { parts: [] as string[], end: 0 }).parts.join(", ")})`
    : "#edf1f6";
  const selectedPayrollRun = payrollRuns.find(run => run.id === selectedPayrollRunId) ?? null;
  function exportEmployeeDirectory() {
    const headers = ["Employee name", "Work email", "Job title", "Department", "Employment status", "Account linked", "Workspace role"];
    const escapeCsv = (value: unknown) => {
      const text = String(value ?? "");
      return `"${text.replace(/"/g, '""')}"`;
    };
    const rows = allPeople.map(person => [
      person.name,
      person.email ?? "",
      person.role,
      person.department,
      person.status,
      person.accountLinked ? "Yes" : "No",
      person.accountRole ?? "",
    ]);
    const csv = "\uFEFF" + [headers, ...rows].map(row => row.map(escapeCsv).join(",")).join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `nexora-employee-directory-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setNotice(`Exported ${allPeople.length} employee record(s) to CSV.`);
  }


  function parseEmployeeCsvLine(line: string): string[] {
    const values: string[] = []; let value = ""; let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (char === '"' && quoted && line[i + 1] === '"') { value += '"'; i++; }
      else if (char === '"') quoted = !quoted;
      else if (char === "," && !quoted) { values.push(value.trim()); value = ""; }
      else value += char;
    }
    values.push(value.trim());
    return values;
  }
  async function importEmployeeCsv(file: File) {
    if (!activeOrganization?.id) return;
    setEmployeeImportBusy(true);
    let created = 0; const failures: string[] = [];
    try {
      const lines = (await file.text()).replace(/^\uFEFF/, "").split(/\r?\n/).filter(line => line.trim());
      if (lines.length < 2) throw new Error("The CSV must contain a header row and at least one employee.");
      const headers = parseEmployeeCsvLine(lines[0]).map(value => value.toLowerCase().replace(/\\s+/g, ""));
      const required = ["name", "email", "jobtitle", "department"];
      const missing = required.filter(key => !headers.includes(key));
      if (missing.length) throw new Error("Missing required CSV columns: " + missing.join(", "));
      if (lines.length > 251) throw new Error("Import is limited to 250 employees per file.");
      for (let rowIndex = 1; rowIndex < lines.length; rowIndex++) {
        const cells = parseEmployeeCsvLine(lines[rowIndex]);
        const row = Object.fromEntries(headers.map((header, index) => [header, cells[index] ?? ""]));
        if (!row.name || !row.email || !row.jobtitle || !row.department) { failures.push("Row " + (rowIndex + 1) + ": missing required values"); continue; }
        try {
          const result = await apiRequest<{ employee: { id: string; name: string; email: string; jobTitle: string; department: string; status: string; phone?: string; workLocation?: string; employmentType?: string; employmentStartDate?: string | null; contractEndDate?: string | null; probationEndDate?: string | null } }>("/api/employees", {
            method: "POST", body: JSON.stringify({
              name: row.name, email: row.email, jobTitle: row.jobtitle, department: row.department,
              phone: row.phone || "", workLocation: row.worklocation || "", employmentType: row.employmenttype || "FULL_TIME",
              employmentStartDate: row.employmentstartdate || null, contractEndDate: row.contractenddate || null,
              probationEndDate: row.probationenddate || null,
            }),
          }, activeOrganization.id);
          const employee = result.employee;
          setCustomPeople(current => [...current, {
            id: employee.id, name: employee.name, email: employee.email, role: employee.jobTitle,
            department: canonicalDepartment(employee.department), status: employee.status === "ON_LEAVE" ? "On leave" : employee.status === "INACTIVE" ? "Inactive" : employee.status === "TERMINATED" ? "Terminated" : "Active",
            initials: employee.name.split(/\\s+/).slice(0, 2).map(part => part[0] ?? "").join("").toUpperCase(), color: "blue",
            accountLinked: false, phone: employee.phone, workLocation: employee.workLocation, employmentType: employee.employmentType,
            employmentStartDate: employee.employmentStartDate, contractEndDate: employee.contractEndDate, probationEndDate: employee.probationEndDate,
          }]);
          created++;
        } catch (error) { failures.push("Row " + (rowIndex + 1) + ": " + (error instanceof Error ? error.message : "Import failed")); }
      }
      setNotice(created + " employee(s) imported." + (failures.length ? " " + failures.length + " row(s) need attention: " + failures.slice(0, 3).join("; ") : ""));
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not import this CSV file."); }
    finally { setEmployeeImportBusy(false); }
  }

  const closeNotice = () => setNotice("");
  const pageDescriptions: Record<string, string> = { "Super Admin": "Monitor Nexora as a SaaS platform and review customer organizations.", "Platform setup": "Initialize the first protected platform administrator account.", Overview: "Here’s your organization’s workforce at a glance.", Employees: "Manage your organization’s employee directory.", Recruitment: "Manage job openings, applicants and candidate progress.", "Shifts & Timesheets": "Schedule employee shifts, track working hours and review submitted timesheets.", Departments: "Explore departments based on saved employee records.", Attendance: "Review attendance records for your organization.", "Leave management": "Manage employee time-off requests and approvals.", "Audit log": "Review important activity across your organization.", Performance: "Set employee goals, track progress and publish reviews.", Offboarding: "Coordinate employee exits and complete clearance tasks.", Payroll: "Manage compensation and prepare draft payroll runs.", Assets: "Register company equipment, manage assignments and record returns.", Documents: "Store and manage private employee records.", Onboarding: "Coordinate new-starter tasks and track onboarding progress.", Settings: "Manage workspace preferences and account settings.", Subscription: "Review your current plan, subscription status and workspace usage." };
  useEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);
  useEffect(() => {
    let cancelled = false;
    async function checkPlatformAccess() {
      if (!user) { setPlatformAccess(null); setPlatformOverview(null); setPlatformOrganizations([]); return; }
      try {
        const access = await apiRequest<PlatformAccess>("/api/platform/me");
        if (cancelled) return;
        setPlatformAccess(access);
        if (access.isPlatformAdmin) {
          setPlatformLoading(true);
          const [overview, organizationsResult] = await Promise.all([
            apiRequest<PlatformOverview>("/api/platform/overview"),
            apiRequest<{ organizations: PlatformOrganization[] }>("/api/platform/organizations?page=1&limit=100"),
          ]);
          if (cancelled) return;
          setPlatformOverview(overview);
          setPlatformOrganizations(organizationsResult.organizations);
        } else {
          setPlatformOverview(null);
          setPlatformOrganizations([]);
        }
      } catch (error) {
        if (!cancelled) setPlatformError(error instanceof Error ? error.message : "Platform access could not be checked.");
      } finally { if (!cancelled) setPlatformLoading(false); }
    }
    void checkPlatformAccess();
    return () => { cancelled = true; };
  }, [user?.id]);
  useEffect(() => {
    const handleKeys = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (event.key === "Escape") {
        setSearchOpen(false);
        setMobileMenu(false);
        setShowAdd(false);
        setWorkspaceMenuOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeys);
    return () => window.removeEventListener("keydown", handleKeys);
  }, []);
  useEffect(() => {
    setWorkspaceSuspended(false);
    setWorkspaceSuspensionMessage("This workspace has been suspended by Nexora.");
    const handleWorkspaceSuspended = (event: Event) => {
      const detail = (event as CustomEvent<{ organizationId?: string; message?: string }>).detail;
      if (detail?.organizationId !== activeOrganization?.id) return;
      setWorkspaceSuspensionMessage(detail.message || "This workspace has been suspended by Nexora.");
      setWorkspaceSuspended(true);
      setWorkspaceMenuOpen(false);
      setMobileMenu(false);
      setSearchOpen(false);
      setShowAdd(false);
      setNotificationOpen(false);
    };
    window.addEventListener("nexora:workspace-suspended", handleWorkspaceSuspended);
    return () => window.removeEventListener("nexora:workspace-suspended", handleWorkspaceSuspended);
  }, [activeOrganization?.id]);

  useEffect(() => {
    if (!activeOrganization?.id) return;
    const verifyWorkspaceAccess = () => {
      void apiRequest("/api/entitlements", {}, activeOrganization.id).catch(() => undefined);
    };
    verifyWorkspaceAccess();
    const interval = window.setInterval(verifyWorkspaceAccess, 12000);
    return () => window.clearInterval(interval);
  }, [activeOrganization?.id]);

  useEffect(() => {
    void loadNotifications();
    const timer = window.setInterval(() => { void loadNotifications(true); }, 30000);
    return () => window.clearInterval(timer);
  }, [activeOrganization?.id]);
  useEffect(() => {
    setAttendanceDate("");
    setAttendanceToday("");
  }, [activeOrganization?.id]);
  useEffect(() => {
    let cancelled = false;
    async function loadWorkspace() {
      if (!activeOrganization?.id) { setCustomPeople([]); setEmployeeLoading(false); return; }
      setEmployeeLoading(true);
      try {
        const result = await apiRequest<{ employees: Array<{ id: string; name: string; email: string; jobTitle: string; department: string; status: string; phone?: string; workLocation?: string; employmentType?: string; employmentStartDate?: string | null; contractEndDate?: string | null; probationEndDate?: string | null; managerEmployeeId?: string | null; manager?: { id: string; name: string; jobTitle: string } | null; user: { id: string; name: string; email: string; profileImageData?: string | null; memberships: Array<{ role: string }> } | null }> }>("/api/employees", {}, activeOrganization.id);
        if (cancelled) return;
        const loaded: Person[] = result.employees.map((record) => {
          const classification = normalizeEmployeeClassification(record.jobTitle, record.department);
          return {
          id: record.id, name: record.name, email: record.email, role: classification.jobTitle,
          department: classification.department,
          status: record.status === "ON_LEAVE" ? "On leave" : record.status === "INACTIVE" ? "Inactive" : record.status === "TERMINATED" ? "Terminated" : "Active",
          initials: record.name.split(/\s+/).slice(0, 2).map((part) => part[0] ?? "").join("").toUpperCase(),
          color: "blue", profileImageData: record.user?.profileImageData ?? null, accountLinked: !!record.user, accountRole: record.user?.memberships?.[0]?.role, phone: record.phone, workLocation: record.workLocation, employmentType: record.employmentType, employmentStartDate: record.employmentStartDate, contractEndDate: record.contractEndDate, probationEndDate: record.probationEndDate, managerEmployeeId: record.managerEmployeeId ?? null, managerName: record.manager?.name ?? null,
          };
        });
        setCustomPeople(loaded);
      } catch (error) {
        if (!cancelled) setNotice(error instanceof Error ? error.message : "Could not load employee records.");
      } finally { if (!cancelled) setEmployeeLoading(false); }
    }
    void loadWorkspace();
    return () => { cancelled = true; };
  }, [activeOrganization?.id]);


  async function inviteEmployee(person: Person) {
    if (!activeOrganization?.id || !person.id) return;
    setInvitationBusyId(person.id);
    try {
      const result = await apiRequest<{ invitation: { url: string | null } }>(`/api/employees/${person.id}/invite`, { method: "POST" }, activeOrganization.id);
      if (!result.invitation.url) throw new Error("Invitation link could not be generated. Check the frontend URL configuration.");
      setInvitationLink(result.invitation.url);
      setNotice("Secure invitation created. Share the link with the employee.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not create the invitation.");
    } finally { setInvitationBusyId(""); }
  }

  async function changeEmployeeRole(person: Person, nextRole: string) {
    if (!activeOrganization?.id || !person.id) return;
    try {
      await apiRequest(`/api/employees/${person.id}/access`, { method: "PATCH", body: JSON.stringify({ role: nextRole }) }, activeOrganization.id);
      setCustomPeople(current => current.map(item => item.id === person.id ? { ...item, accountRole: nextRole } : item));
      setNotice(`Access role updated for ${person.name}.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not update employee access.");
    }
  }

  async function loadLeaveRequests() {
    if (!activeOrganization?.id) { setLeaveRequests([]); return; }
    setLeaveLoading(true);
    try {
      const result = await apiRequest<{ requests: LeaveRequest[] }>("/api/leave-requests", {}, activeOrganization.id);
      setLeaveRequests(result.requests);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load leave requests.");
    } finally { setLeaveLoading(false); }
  }

  async function loadLeaveAdminData() {
    if (!activeOrganization?.id) return;
    try {
      const [policyResult, holidayResult, balanceResult] = await Promise.all([
        apiRequest<{ policies: LeavePolicy[] }>("/api/leave-policies", {}, activeOrganization.id),
        apiRequest<{ holidays: PublicHoliday[] }>("/api/holidays?year=" + leaveYear, {}, activeOrganization.id),
        apiRequest<{ balances: LeaveBalance[] }>("/api/leave-balances?year=" + leaveYear, {}, activeOrganization.id),
      ]);
      setLeavePolicies(policyResult.policies);
      setPublicHolidays(holidayResult.holidays);
      setLeaveBalances(balanceResult.balances);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load leave policies, holidays, and balances.");
    }
  }

  async function saveLeavePolicy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setLeavePolicySaving(true);
    try {
      await apiRequest("/api/leave-policies", { method: "PUT", body: JSON.stringify({ type: leavePolicyType, annualEntitlementDays: Number(leaveEntitlement), carryForwardDays: Number(leaveCarryForward), isPaid: leavePolicyPaid }) }, activeOrganization.id);
      setNotice("Leave policy saved for this workspace.");
      await loadLeaveAdminData();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Leave policy could not be saved.");
    } finally { setLeavePolicySaving(false); }
  }

  async function addPublicHoliday(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setHolidaySaving(true);
    try {
      await apiRequest("/api/holidays", { method: "POST", body: JSON.stringify({ name: holidayName.trim(), date: holidayDate }) }, activeOrganization.id);
      setHolidayName(""); setHolidayDate("");
      setNotice("Public holiday added to the workspace calendar.");
      await loadLeaveAdminData();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Holiday could not be added.");
    } finally { setHolidaySaving(false); }
  }

  async function removePublicHoliday(id: string) {
    if (!activeOrganization?.id) return;
    try {
      await apiRequest("/api/holidays/" + id, { method: "DELETE" }, activeOrganization.id);
      setNotice("Holiday removed.");
      await loadLeaveAdminData();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Holiday could not be removed.");
    }
  }

  async function createLeaveRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setLeaveSaving(true);
    try {
      await apiRequest("/api/leave-requests", { method: "POST", body: JSON.stringify({ ...(activeOrganization.role !== "EMPLOYEE" ? { employeeId: leaveEmployeeId } : {}), type: leaveType, startDate: leaveStartDate, endDate: leaveEndDate, reason: leaveReason.trim() }) }, activeOrganization.id);
      setLeaveReason(""); setLeaveEmployeeId("");
      setNotice("Leave request submitted for review.");
      await loadLeaveRequests();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Leave request could not be submitted.");
    } finally { setLeaveSaving(false); }
  }

  async function cancelLeaveRequest(requestId: string) {
    if (!activeOrganization?.id) return;
    setLeaveSaving(true);
    try {
      await apiRequest(`/api/leave-requests/${requestId}/cancel`, { method: "PATCH" }, activeOrganization.id);
      setNotice("Your leave request has been cancelled.");
      await loadLeaveRequests();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Leave request could not be cancelled.");
    } finally { setLeaveSaving(false); }
  }

  async function reviewLeaveRequest(requestId: string, status: "APPROVED" | "REJECTED") {
    if (!activeOrganization?.id) return;
    setLeaveSaving(true);
    try {
      await apiRequest(`/api/leave-requests/${requestId}/review`, { method: "PATCH", body: JSON.stringify({ status, reviewNote: leaveReviewNote.trim() }) }, activeOrganization.id);
      setReviewingLeaveId(""); setLeaveReviewNote("");
      setNotice(status === "APPROVED" ? "Leave request approved." : "Leave request rejected.");
      await loadLeaveRequests();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Leave request could not be reviewed.");
    } finally { setLeaveSaving(false); }
  }


  async function loadAssets() {
    if (!activeOrganization?.id) { setAssets([]); return; }
    setAssetsLoading(true);
    try {
      const result = await apiRequest<{ assets: AssetRecord[] }>("/api/assets", {}, activeOrganization.id);
      setAssets(result.assets);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not load company assets."); }
    finally { setAssetsLoading(false); }
  }

  async function createAsset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setAssetSaving(true);
    try {
      await apiRequest("/api/assets", { method: "POST", body: JSON.stringify({
        name: assetName.trim(), category: assetCategory.trim(), assetTag: assetTag.trim(),
        serialNumber: assetSerial.trim(), manufacturer: assetManufacturer.trim(), model: assetModel.trim(),
        purchaseDate: assetPurchaseDate || null, purchaseCost: assetPurchaseCost === "" ? null : Number(assetPurchaseCost),
        condition: assetCondition, notes: assetNotes.trim(),
      }) }, activeOrganization.id);
      setAssetName(""); setAssetTag(""); setAssetSerial(""); setAssetManufacturer(""); setAssetModel("");
      setAssetPurchaseDate(""); setAssetPurchaseCost(""); setAssetCondition("GOOD"); setAssetNotes("");
      setNotice("Company asset registered successfully.");
      await loadAssets();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not register the asset."); }
    finally { setAssetSaving(false); }
  }

  async function updateAssetStatus(asset: AssetRecord, status: "AVAILABLE" | "UNDER_MAINTENANCE" | "RETIRED" | "LOST") {
    if (!activeOrganization?.id) return;
    try {
      await apiRequest("/api/assets/" + asset.id, { method: "PATCH", body: JSON.stringify({ status }) }, activeOrganization.id);
      setNotice(asset.name + " status updated.");
      await loadAssets();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not update asset status."); }
  }

  async function assignAsset(asset: AssetRecord) {
    if (!activeOrganization?.id || !assetAssignEmployeeId) { setNotice("Select an employee before assigning this asset."); return; }
    try {
      await apiRequest("/api/assets/" + asset.id + "/assign", { method: "POST", body: JSON.stringify({ employeeId: assetAssignEmployeeId, dueBackAt: assetDueBackAt || null }) }, activeOrganization.id);
      setAssetAssignEmployeeId(""); setAssetDueBackAt("");
      setNotice(asset.name + " assigned successfully.");
      await loadAssets();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not assign this asset."); }
  }

  async function returnAsset(asset: AssetRecord) {
    if (!activeOrganization?.id || !window.confirm("Record the return of " + asset.name + "?")) return;
    try {
      await apiRequest("/api/assets/" + asset.id + "/return", { method: "POST", body: JSON.stringify({ returnCondition: assetReturnCondition }) }, activeOrganization.id);
      setNotice(asset.name + " return recorded.");
      await loadAssets();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not record the asset return."); }
  }

  async function loadOffboardingCases() {
    if (!activeOrganization?.id) { setOffboardingCases([]); return; }
    setOffboardingLoading(true);
    try {
      const result = await apiRequest<{ cases: OffboardingCase[] }>("/api/offboarding-cases", {}, activeOrganization.id);
      setOffboardingCases(result.cases);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not load offboarding cases."); }
    finally { setOffboardingLoading(false); }
  }

  async function createOffboardingCase(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setOffboardingSaving(true);
    const tasks = [
      { title: "Complete knowledge and work handover", description: "Document responsibilities, open work and hand over ownership." },
      { title: "Return company property", description: "Collect keys, ID cards, devices, tools and other assigned assets." },
      { title: "Revoke system and facility access", description: "Coordinate account, application, email and premises access removal." },
      { title: "Reconcile final pay and benefits", description: "Review outstanding salary, leave, benefits and approved deductions." },
      { title: "Conduct exit interview", description: "Record feedback and complete the employee exit discussion where applicable." },
    ];
    try {
      await apiRequest("/api/offboarding-cases", { method: "POST", body: JSON.stringify({ employeeId: offboardingEmployeeId, lastWorkingDay: offboardingDate, reason: offboardingReason.trim(), notes: offboardingNotes.trim(), tasks }) }, activeOrganization.id);
      setOffboardingEmployeeId(""); setOffboardingDate(""); setOffboardingReason(""); setOffboardingNotes("");
      setNotice("Offboarding case created with five clearance tasks. The employee record remains active until their final working day.");
      await loadOffboardingCases();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not create the offboarding case."); }
    finally { setOffboardingSaving(false); }
  }

  async function updateOffboardingTask(taskId: string, status: "PENDING" | "IN_PROGRESS" | "COMPLETED") {
    if (!activeOrganization?.id || offboardingTaskSavingId) return;
    const previousCases = offboardingCases;
    setOffboardingTaskSavingId(taskId);
    setOffboardingCases(current => current.map(record => ({
      ...record,
      status: record.status === "COMPLETED" ? record.status : "IN_PROGRESS",
      tasks: record.tasks.map(task => task.id === taskId ? { ...task, status, completedAt: status === "COMPLETED" ? new Date().toISOString() : null } : task),
    })));
    try {
      const result = await apiRequest<{ success: boolean; task: OffboardingCase["tasks"][number] }>(
        `/api/offboarding-tasks/${taskId}`,
        { method: "PATCH", body: JSON.stringify({ status }) },
        activeOrganization.id,
      );
      if (!result?.success || result.task?.id !== taskId || result.task.status !== status) {
        throw new Error("The server did not confirm the selected clearance status. Refresh and try again.");
      }
      setOffboardingCases(current => current.map(record => ({
        ...record,
        tasks: record.tasks.map(task => task.id === taskId ? { ...task, ...result.task } : task),
      })));
      setNotice("Clearance task saved.");
    } catch (error) {
      setOffboardingCases(previousCases);
      setNotice(error instanceof Error ? error.message : "Could not update the clearance task.");
    } finally {
      setOffboardingTaskSavingId("");
    }
  }

  async function closeOffboardingCase(record: OffboardingCase) {
    if (!activeOrganization?.id || !window.confirm(`Close the offboarding case for ${record.employee.name}? Every clearance task must be complete.`)) return;
    try {
      await apiRequest(`/api/offboarding-cases/${record.id}`, { method: "PATCH", body: JSON.stringify({ status: "COMPLETED" }) }, activeOrganization.id);
      await loadOffboardingCases(); setNotice("Clearance completed. Finalize the exit on or after the employee’s last working day to revoke workspace access.");
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not close the offboarding case."); }
  }

  async function loadOnboardingTasks() {
    if (!activeOrganization?.id) { setOnboardingTasks([]); return; }
    setOnboardingLoading(true);
    try {
      const result = await apiRequest<{ tasks: OnboardingTask[] }>("/api/onboarding-tasks", {}, activeOrganization.id);
      setOnboardingTasks(result.tasks);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load onboarding tasks.");
    } finally { setOnboardingLoading(false); }
  }

  async function createOnboardingTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setOnboardingSaving(true);
    try {
      await apiRequest("/api/onboarding-tasks", {
        method: "POST",
        body: JSON.stringify({ employeeId: onboardingEmployeeId, title: onboardingTitle.trim(), description: onboardingDescription.trim(), dueDate: onboardingDueDate || null }),
      }, activeOrganization.id);
      setOnboardingTitle(""); setOnboardingDescription(""); setOnboardingDueDate(""); setOnboardingEmployeeId("");
      setNotice("Onboarding task assigned. The employee has been notified if their account is linked.");
      await loadOnboardingTasks();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not assign the onboarding task.");
    } finally { setOnboardingSaving(false); }
  }

  async function updateOnboardingTask(task: OnboardingTask, status: OnboardingTask["status"]) {
    if (!activeOrganization?.id) return;
    try {
      await apiRequest(`/api/onboarding-tasks/${task.id}`, { method: "PATCH", body: JSON.stringify({ status }) }, activeOrganization.id);
      setOnboardingTasks(current => current.map(item => item.id === task.id ? { ...item, status, completedAt: status === "COMPLETED" ? new Date().toISOString() : null } : item));
      setNotice("Onboarding task updated.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not update onboarding task.");
    }
  }

  async function deleteOnboardingTask(task: OnboardingTask) {
    if (!activeOrganization?.id || !window.confirm(`Remove “${task.title}” from this onboarding checklist?`)) return;
    try {
      await apiRequest(`/api/onboarding-tasks/${task.id}`, { method: "DELETE" }, activeOrganization.id);
      setOnboardingTasks(current => current.filter(item => item.id !== task.id));
      setNotice("Onboarding task removed.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not remove onboarding task.");
    }
  }

  async function loadPerformanceGoals() {
    if (!activeOrganization?.id) { setPerformanceGoals([]); return; }
    setPerformanceLoading(true);
    try {
      const [goalResult, reviewResult] = await Promise.all([
        apiRequest<{ goals: PerformanceGoal[] }>("/api/performance-goals", {}, activeOrganization.id),
        apiRequest<{ reviews: PerformanceReview[] }>("/api/performance-reviews", {}, activeOrganization.id),
      ]);
      setPerformanceGoals(goalResult.goals);
      setPerformanceReviews(reviewResult.reviews);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load performance goals.");
    } finally { setPerformanceLoading(false); }
  }

  async function createPerformanceGoal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setPerformanceSaving(true);
    try {
      await apiRequest("/api/performance-goals", {
        method: "POST",
        body: JSON.stringify({
          ...(activeOrganization.role === "EMPLOYEE" ? {} : { employeeId: performanceEmployeeId }),
          title: performanceTitle.trim(),
          description: performanceDescription.trim(),
          dueDate: performanceDueDate || null,
        }),
      }, activeOrganization.id);
      setPerformanceTitle("");
      setPerformanceDescription("");
      setPerformanceDueDate("");
      setPerformanceEmployeeId("");
      setNotice("Performance goal saved.");
      await loadPerformanceGoals();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not save the performance goal.");
    } finally { setPerformanceSaving(false); }
  }

  async function publishPerformanceReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setReviewSaving(true);
    try {
      await apiRequest("/api/performance-reviews", {
        method: "POST",
        body: JSON.stringify({
          employeeId: reviewEmployeeId,
          reviewPeriod: reviewPeriod.trim(),
          rating: Number(reviewRating),
          summary: reviewSummary.trim(),
          strengths: reviewStrengths.trim(),
          improvements: reviewImprovements.trim(),
          nextPeriodGoals: reviewNextGoals.trim(),
        }),
      }, activeOrganization.id);
      setReviewSummary(""); setReviewStrengths(""); setReviewImprovements(""); setReviewNextGoals("");
      setNotice("Performance review published. The employee has been notified if their account is linked.");
      await loadPerformanceGoals();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not publish the performance review.");
    } finally { setReviewSaving(false); }
  }

  async function updatePerformanceProgress(goal: PerformanceGoal, progress: number) {
    if (!activeOrganization?.id) return;
    setPerformanceProgressSavingId(goal.id);
    try {
      await apiRequest(`/api/performance-goals/${goal.id}`, {
        method: "PATCH",
        body: JSON.stringify({ progress }),
      }, activeOrganization.id);
      setPerformanceGoals(current => current.map(item => item.id === goal.id ? { ...item, progress, status: progress === 100 ? "COMPLETED" : item.status === "COMPLETED" ? "ACTIVE" : item.status } : item));
      setNotice("Goal progress updated.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not update goal progress.");
    } finally { setPerformanceProgressSavingId(""); }
  }

  async function loadEmployeeDocuments() {
    if (!activeOrganization?.id || (!canManageAccounts && activeOrganization.role !== "EMPLOYEE")) {
      setEmployeeDocuments([]);
      return;
    }
    setDocumentsLoading(true);
    try {
      const result = await apiRequest<{ documents: EmployeeDocumentRecord[] }>("/api/documents", {}, activeOrganization.id);
      setEmployeeDocuments(result.documents);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load employee documents.");
    } finally {
      setDocumentsLoading(false);
    }
  }

  async function uploadEmployeeDocument(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id || !documentFile) {
      setNotice("Choose a document file before uploading.");
      return;
    }
    if (documentFile.size <= 0 || documentFile.size > 4 * 1024 * 1024) {
      setNotice("Choose a file smaller than 4 MB.");
      return;
    }
    const supportedTypes = ["application/pdf", "image/jpeg", "image/png", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain"];
    if (!supportedTypes.includes(documentFile.type)) {
      setNotice("Supported files: PDF, JPG, PNG, DOCX and TXT.");
      return;
    }
    setDocumentSaving(true);
    try {
      const fileBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const value = typeof reader.result === "string" ? reader.result : "";
          const separator = value.indexOf(",");
          if (separator < 0) reject(new Error("The selected file could not be read."));
          else resolve(value.slice(separator + 1));
        };
        reader.onerror = () => reject(new Error("The selected file could not be read."));
        reader.readAsDataURL(documentFile);
      });
      await apiRequest("/api/documents", {
        method: "POST",
        body: JSON.stringify({
          employeeId: documentEmployeeId,
          title: documentTitle.trim(),
          category: documentCategory,
          expiresAt: documentExpiresAt || null,
          fileName: documentFile.name,
          mimeType: documentFile.type,
          fileBase64,
        }),
      }, activeOrganization.id);
      setDocumentTitle("");
      setDocumentExpiresAt("");
      setDocumentFile(null);
      const fileInput = document.getElementById("employee-document-file") as HTMLInputElement | null;
      if (fileInput) fileInput.value = "";
      setNotice("Employee document uploaded securely.");
      await loadEmployeeDocuments();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Document upload failed.");
    } finally {
      setDocumentSaving(false);
    }
  }

  async function saveDocumentExpiry(item: EmployeeDocumentRecord) {
    if (!activeOrganization?.id) return;
    setDocumentExpirySavingId(item.id);
    try {
      const expiresAt = documentExpiryEdits[item.id] ?? (item.expiresAt ? item.expiresAt.slice(0, 10) : "");
      const result = await apiRequest<{ document: { id: string; expiresAt: string | null } }>(
        `/api/documents/${item.id}/expiry`,
        { method: "PATCH", body: JSON.stringify({ expiresAt: expiresAt || null }) },
        activeOrganization.id,
      );
      setEmployeeDocuments(current => current.map(document => document.id === item.id ? { ...document, expiresAt: result.document.expiresAt } : document));
      setDocumentExpiryEdits(current => { const next = { ...current }; delete next[item.id]; return next; });
      setNotice("Document expiry date updated.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not update the document expiry date.");
    } finally { setDocumentExpirySavingId(""); }
  }

  async function downloadEmployeeDocument(item: EmployeeDocumentRecord) {
    if (!activeOrganization?.id) return;
    try {
      const result = await apiRequest<{ fileName: string; mimeType: string; fileBase64: string }>(`/api/documents/${item.id}/download`, {}, activeOrganization.id);
      const binary = atob(result.fileBase64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
      const blob = new Blob([bytes], { type: result.mimeType });
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement("a");
      link.href = url;
      link.download = result.fileName;
      window.document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Document download failed.");
    }
  }

  async function deleteEmployeeDocument(document: EmployeeDocumentRecord) {
    if (!activeOrganization?.id || !window.confirm(`Delete "${document.title}" for ${document.employee.name}? This cannot be undone.`)) return;
    try {
      await apiRequest(`/api/documents/${document.id}`, { method: "DELETE" }, activeOrganization.id);
      setNotice("Employee document deleted.");
      await loadEmployeeDocuments();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Document could not be deleted.");
    }
  }

  async function loadAttendance() {
    if (!activeOrganization?.id) { setAttendanceRecords([]); return; }
    setAttendanceLoading(true);
    try {
      const result = await apiRequest<{ records: AttendanceRecord[]; date: string; today: string }>("/api/attendance" + (attendanceDate ? "?date=" + attendanceDate : ""), {}, activeOrganization.id);
      setAttendanceRecords(result.records);
      setAttendanceToday(result.today);
      if (!attendanceDate) setAttendanceDate(result.date);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load attendance records.");
    } finally { setAttendanceLoading(false); }
  }

  async function loadMyAttendanceHistory() {
    if (!activeOrganization?.id || activeOrganization.role !== "EMPLOYEE") { setMyAttendanceHistory([]); return; }
    const [year, month] = attendanceHistoryMonth.split("-").map(Number);
    if (!year || !month || month < 1 || month > 12) return;
    const from = `${attendanceHistoryMonth}-01`;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const to = `${attendanceHistoryMonth}-${String(lastDay).padStart(2, "0")}`;
    setAttendanceHistoryLoading(true);
    try {
      const result = await apiRequest<{ records: Array<{ id: string; date: string; checkInAt: string | null; checkOutAt: string | null; note: string }> }>(`/api/my-attendance-history?from=${from}&to=${to}`, {}, activeOrganization.id);
      setMyAttendanceHistory(result.records);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load your attendance history.");
    } finally { setAttendanceHistoryLoading(false); }
  }

  function localDateTimeInput(value: string | null) {
    if (!value) return "";
    const date = new Date(value);
    const pad = (part: number) => String(part).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function openAttendanceEditor(record: AttendanceRecord) {
    setEditingAttendance(record);
    setEditAttendanceCheckIn(localDateTimeInput(record.checkInAt));
    setEditAttendanceCheckOut(localDateTimeInput(record.checkOutAt));
    setEditAttendanceNote(record.note ?? "");
  }

  async function saveAttendanceCorrection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id || !editingAttendance) return;
    if (editAttendanceCheckOut && !editAttendanceCheckIn) {
      setNotice("A check-out time requires a check-in time.");
      return;
    }
    const checkInAt = editAttendanceCheckIn ? new Date(editAttendanceCheckIn).toISOString() : null;
    const checkOutAt = editAttendanceCheckOut ? new Date(editAttendanceCheckOut).toISOString() : null;
    if (checkInAt && checkOutAt && new Date(checkOutAt) < new Date(checkInAt)) {
      setNotice("Check-out time cannot be earlier than check-in time.");
      return;
    }
    setAttendanceSaving(true);
    try {
      await apiRequest(`/api/attendance/${editingAttendance.id}`, {
        method: "PATCH",
        body: JSON.stringify({ checkInAt, checkOutAt, note: editAttendanceNote.trim() }),
      }, activeOrganization.id);
      setEditingAttendance(null);
      setNotice("Attendance record corrected. The change has been recorded in the audit log.");
      await loadAttendance();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Attendance correction could not be saved.");
    } finally {
      setAttendanceSaving(false);
    }
  }

  async function recordAttendance(action: "check-in" | "check-out", employeeId: string) {
    if (!activeOrganization?.id) return;
    setAttendanceSaving(true);
    try {
      await apiRequest("/api/attendance/" + action, { method: "POST", body: JSON.stringify({ employeeId, note: attendanceNote.trim() }) }, activeOrganization.id);
      setAttendanceNote("");
      setNotice(action === "check-in" ? "Employee checked in successfully." : "Employee checked out successfully.");
      await loadAttendance();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Attendance could not be recorded.");
    } finally { setAttendanceSaving(false); }
  }

  useEffect(() => { setSelectedBillingPlanId(""); }, [activeOrganization?.id]);

  useEffect(() => {
    setEntitlementInfo(null);
    if (!activeOrganization?.id) return;
    let cancelled = false;
    apiRequest<EntitlementInfo>("/api/entitlements", {}, activeOrganization.id)
      .then(result => { if (!cancelled) setEntitlementInfo(result); })
      .catch(() => { if (!cancelled) setEntitlementInfo(null); });
    return () => { cancelled = true; };
  }, [activeOrganization?.id]);

  useEffect(() => {
    if (!entitlementInfo) return;
    const sectionFeatures: Record<string, string> = {
      "Recruitment": "recruitment",
      "Shifts & Timesheets": "shiftScheduling",
      "Documents": "documents",
      "Onboarding": "onboarding",
      "Offboarding": "offboarding",
      "Assets": "assets",
      "Performance": "performance",
      "Audit log": "auditLogs",
      "Payroll": "payroll",
    };
    const feature = sectionFeatures[active];
    if (feature && entitlementInfo.featureAccess[feature] !== true) {
      setActive("Overview");
      setNotice(`The ${feature.replace(/([A-Z])/g, " $1").toLowerCase()} module is not included in the ${entitlementInfo.plan.name} plan. Ask your workspace administrator about upgrading.`);
    }
  }, [entitlementInfo, active]);

  useEffect(() => {
    if (!activeOrganization?.id) return;
    if (active === "Attendance" || active === "Overview") void loadAttendance();
    if (activeOrganization?.role === "EMPLOYEE" && (active === "Attendance" || active === "Overview")) void loadMyAttendanceHistory();
    if (active === "Leave management" || active === "Overview") void loadLeaveRequests();
    if (active === "Leave management") void loadLeaveAdminData();
    if (active === "Departments") void loadDepartments();
    if (active === "Documents") void loadEmployeeDocuments();
    if (active === "Onboarding") void loadOnboardingTasks();
    if (active === "Offboarding") void loadOffboardingCases();
    if (active === "Assets") void loadAssets();
    if (active === "Performance") void loadPerformanceGoals();
    if (active === "Audit log") void loadAuditLogs();
    if (active === "Settings") void loadWorkspaceSettings();
    if (active === "Subscription" && ["OWNER", "ADMIN"].includes(activeOrganization?.role ?? "")) void loadSubscription();
    if (active === "Payroll") { void loadCompensation(); void loadPayrollRuns(); }
  }, [active, activeOrganization?.id, attendanceDate]);

  useEffect(() => { if (active === "Leave management" && activeOrganization?.id) void loadLeaveAdminData(); }, [leaveYear]);
  useEffect(() => { if (activeOrganization?.role === "EMPLOYEE" && (active === "Attendance" || active === "Overview")) void loadMyAttendanceHistory(); }, [attendanceHistoryMonth]);

  async function loadNotifications(silent = false) {
    if (!silent) setNotificationLoading(true);
    try {
      const [workspaceResult, platformResult] = await Promise.all([
        activeOrganization?.id
          ? apiRequest<{ notifications: NotificationItem[]; unreadCount: number }>("/api/notifications", {}, activeOrganization.id).catch(() => ({ notifications: [], unreadCount: 0 }))
          : Promise.resolve({ notifications: [], unreadCount: 0 }),
        apiRequest<{ announcements: NotificationItem[]; unreadCount: number }>("/api/platform/announcements/inbox").catch(() => ({ announcements: [], unreadCount: 0 })),
      ]);
      const combined = [...platformResult.announcements, ...workspaceResult.notifications].sort((a,b)=>new Date(b.createdAt).getTime()-new Date(a.createdAt).getTime());
      setNotifications(combined.slice(0,40));
      setNotificationUnreadCount(platformResult.unreadCount + workspaceResult.unreadCount);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load notifications.");
    } finally { if (!silent) setNotificationLoading(false); }
  }

  useEffect(() => {
    const renewal = notifications.find(item => item.type.startsWith("SUBSCRIPTION_RENEWAL_") && !item.readAt && !dismissedRenewalIds.includes(item.id));
    if (!renewalAlertId && renewal) setRenewalAlertId(renewal.id);
    if (renewalAlertId && !notifications.some(item => item.id === renewalAlertId && !item.readAt)) setRenewalAlertId(null);
  }, [notifications, dismissedRenewalIds, renewalAlertId]);

  useEffect(() => {
    const pendingAppointment = notifications.find(item =>
      !item.readAt && ["ROLE_PROMOTION", "DEPARTMENT_HEAD_APPOINTMENT"].includes(item.type)
    );
    if (!promotionNotice && pendingAppointment) setPromotionNotice(pendingAppointment);
    if (promotionNotice && !notifications.some(item => item.id === promotionNotice.id && !item.readAt)) setPromotionNotice(null);
  }, [notifications, promotionNotice]);

  async function markNotificationRead(notification: NotificationItem) {
    try {
      if (!notification.readAt) {
        if (notification.type === "PLATFORM_ANNOUNCEMENT") await apiRequest(`/api/platform/announcements/inbox/${notification.id}/read`, { method: "PATCH" });
        else if (activeOrganization?.id) await apiRequest(`/api/notifications/${notification.id}/read`, { method: "PATCH" }, activeOrganization.id);
      }
      setNotifications(current => current.map(item => item.id === notification.id ? { ...item, readAt: item.readAt ?? new Date().toISOString() } : item));
      if (!notification.readAt) setNotificationUnreadCount(count => Math.max(0, count - 1));
      if (notification.type === "SUPPORT_REPLY") setHelpOpen(true);
      else if (notification.href) setActive(notification.href);
      setNotificationOpen(false);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not update notification.");
    }
  }

  async function markAllNotificationsRead() {
    try {
      const requests: Promise<unknown>[] = [apiRequest("/api/platform/announcements/inbox/read-all", { method: "POST" })];
      if (activeOrganization?.id) requests.push(apiRequest("/api/notifications/read-all", { method: "POST" }, activeOrganization.id));
      await Promise.all(requests);
      setNotifications(current => current.map(item => ({ ...item, readAt: item.readAt ?? new Date().toISOString() })));
      setNotificationUnreadCount(0);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not mark notifications as read.");
    }
  }

  async function loadPlatformConsole() {
    setPlatformLoading(true); setPlatformError("");
    try {
      const [overview, organizationsResult] = await Promise.all([
        apiRequest<PlatformOverview>("/api/platform/overview"),
        apiRequest<{ organizations: PlatformOrganization[] }>("/api/platform/organizations"),
      ]);
      setPlatformOverview(overview); setPlatformOrganizations(organizationsResult.organizations);
    } catch (error) { setPlatformError(error instanceof Error ? error.message : "Platform information could not be loaded."); }
    finally { setPlatformLoading(false); }
  }
  async function initializePlatformAdmin() {
    if (platformSetupToken.length < 32) { setPlatformError("The setup token must contain at least 32 characters."); return; }
    setPlatformSetupBusy(true); setPlatformError("");
    try {
      await apiRequest("/api/platform/bootstrap", { method: "POST", body: JSON.stringify({ setupToken: platformSetupToken }) });
      setPlatformSetupToken("");
      const access = await apiRequest<PlatformAccess>("/api/platform/me");
      setPlatformAccess(access); setActive("Super Admin");
      await loadPlatformConsole();
      setNotice("Nexora platform administrator initialized successfully.");
    } catch (error) { setPlatformError(error instanceof Error ? error.message : "Platform setup could not be completed."); }
    finally { setPlatformSetupBusy(false); }
  }
  async function loadSubscription() {
    if (!activeOrganization?.id) return;
    setSubscriptionLoading(true);
    setSubscriptionError("");
    try {
      const [subscriptionResult, plansResult] = await Promise.all([
        apiRequest<SubscriptionInfo>("/api/subscription", {}, activeOrganization.id),
        apiRequest<{ plans: SubscriptionPlan[] }>("/api/plans"),
      ]);
      setSubscriptionInfo(subscriptionResult);
      setSubscriptionPlans(plansResult.plans);
    } catch (error) {
      setSubscriptionError(error instanceof Error ? error.message : "Subscription information could not be loaded.");
    } finally {
      setSubscriptionLoading(false);
    }
  }

  async function loadWorkspaceSettings() {
    if (!activeOrganization?.id) return;
    setSettingsLoading(true);
    try {
      const result = await apiRequest<{ settings: { name: string; timezone: string; currency: string; emailNotifications: boolean; weeklySummary: boolean; logoData: string | null } & WorkspaceNotificationPreferences }>("/api/settings", {}, activeOrganization.id);
      setSettingsName(result.settings.name);
      setSettingsTimezone(result.settings.timezone);
      setSettingsCurrency(result.settings.currency);
      setSettingsEmailNotifications(result.settings.emailNotifications);
      setSettingsWeeklySummary(result.settings.weeklySummary);
      setNotificationPreferences({ inAppNotifications: result.settings.inAppNotifications, notifyLeaveUpdates: result.settings.notifyLeaveUpdates, notifyShiftUpdates: result.settings.notifyShiftUpdates, notifyDocumentUpdates: result.settings.notifyDocumentUpdates, notifyPeopleUpdates: result.settings.notifyPeopleUpdates, notifyPayrollUpdates: result.settings.notifyPayrollUpdates });
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load workspace settings.");
    } finally { setSettingsLoading(false); }
  }

  useEffect(() => { void refreshBrowserPushStatus(); }, [activeOrganization?.id]);

  async function refreshBrowserPushStatus() {
    if (!activeOrganization?.id || !("serviceWorker" in navigator)) { setPushEnabled(false); return; }
    try {
      const result = await apiRequest<{ subscribed: boolean }>("/api/push/status", {}, activeOrganization.id);
      setPushEnabled(result.subscribed);
    } catch { setPushEnabled(false); }
  }

  async function enableBrowserPush() {
    if (!activeOrganization?.id) return;
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      setNotice("This browser does not support push notifications. Try a current version of Chrome, Edge or Firefox.");
      return;
    }
    setPushBusy(true);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") throw new Error(permission === "denied" ? "Notifications are blocked in this browser's site settings." : "Notification permission was not granted.");
      const keyResult = await apiRequest<{ publicKey: string }>("/api/push/public-key", {}, activeOrganization.id);
      const registration = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyResult.publicKey) as BufferSource,
        });
      }
      await apiRequest("/api/push/subscribe", {
        method: "POST",
        body: JSON.stringify(subscription.toJSON()),
      }, activeOrganization.id);
      setPushEnabled(true);
      setNotice("Browser push notifications enabled on this device.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not enable browser notifications.");
    } finally { setPushBusy(false); }
  }

  async function disableBrowserPush() {
    if (!activeOrganization?.id || !("serviceWorker" in navigator)) return;
    setPushBusy(true);
    try {
      const registration = await navigator.serviceWorker.getRegistration("/");
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        await apiRequest("/api/push/subscribe", { method: "DELETE", body: JSON.stringify({ endpoint: subscription.endpoint }) }, activeOrganization.id);
        await subscription.unsubscribe();
      }
      setPushEnabled(false);
      setNotice("Browser push notifications disabled on this device.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not disable browser notifications.");
    } finally { setPushBusy(false); }
  }

  async function sendBrowserPushTest() {
    if (!activeOrganization?.id) return;
    setPushBusy(true);
    try {
      const result = await apiRequest<{ message: string }>("/api/push/test", { method: "POST" }, activeOrganization.id);
      setNotice(result.message);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not send a test notification.");
    } finally { setPushBusy(false); }
  }

  async function saveWorkspaceSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setSettingsSaving(true);
    try {
      const result = await apiRequest<{ settings: { name: string; timezone: string; currency: string; emailNotifications: boolean; weeklySummary: boolean; logoData: string | null } & WorkspaceNotificationPreferences }>("/api/settings", {
        method: "PATCH",
        body: JSON.stringify({ name: settingsName.trim(), timezone: settingsTimezone.trim(), currency: settingsCurrency.trim().toUpperCase(), emailNotifications: settingsEmailNotifications, weeklySummary: settingsWeeklySummary, ...notificationPreferences }),
      }, activeOrganization.id);
      setSettingsName(result.settings.name);
      setSettingsCurrency(result.settings.currency);
      updateOrganizationName(activeOrganization.id, result.settings.name);
      setNotice("Workspace settings saved.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Workspace settings could not be saved.");
    } finally { setSettingsSaving(false); }
  }

  async function loadAuditLogs() {
    if (!activeOrganization?.id) { setAuditLogs([]); return; }
    setAuditLoading(true);
    try {
      const result = await apiRequest<{ logs: AuditLogItem[] }>("/api/audit-logs?limit=100", {}, activeOrganization.id);
      setAuditLogs(result.logs);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load audit history.");
    } finally { setAuditLoading(false); }
  }

  async function loadPayrollRuns() {
    if (!activeOrganization?.id || !canManageAccounts) { setPayrollRuns([]); return; }
    setPayrollRunsLoading(true);
    try {
      const result = await apiRequest<{ runs: PayrollRun[] }>("/api/payroll-runs", {}, activeOrganization.id);
      setPayrollRuns(result.runs);
      setSelectedPayrollRunId(current => result.runs.some(run => run.id === current) ? current : result.runs[0]?.id ?? "");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load payroll runs.");
    } finally { setPayrollRunsLoading(false); }
  }

  async function createPayrollRun(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setPayrollRunSaving(true);
    try {
      const result = await apiRequest<{ run: PayrollRun }>("/api/payroll-runs", {
        method: "POST",
        body: JSON.stringify({ periodStart: payrollRunStart, periodEnd: payrollRunEnd, currency: payrollRunCurrency.toUpperCase() }),
      }, activeOrganization.id);
      setSelectedPayrollRunId(result.run.id);
      setNotice("Draft payroll run created. Add employee pay items for review.");
      await loadPayrollRuns();
      setSelectedPayrollRunId(result.run.id);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Payroll run could not be created.");
    } finally { setPayrollRunSaving(false); }
  }

  async function generatePayrollFromCompensation(runId: string) {
    if (!activeOrganization?.id) return;
    if (!window.confirm("Generate payroll items for active employees with monthly compensation? Existing payroll items will be preserved. No statutory deductions will be calculated.")) return;
    setPayrollGenerationBusy(true);
    try {
      const result = await apiRequest<{ generated: number; skippedExisting: number; skippedFrequency: number; skippedCurrency: number; skippedNoCompensation: number; message: string }>(`/api/payroll-runs/${runId}/generate-from-compensation`, { method: "POST" }, activeOrganization.id);
      setNotice(`${result.message} Skipped: ${result.skippedExisting} existing, ${result.skippedFrequency} non-monthly, ${result.skippedCurrency} currency mismatch, ${result.skippedNoCompensation} without active compensation.`);
      await loadPayrollRuns();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Payroll generation could not be completed.");
    } finally { setPayrollGenerationBusy(false); }
  }

  async function savePayrollItem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id || !selectedPayrollRunId) return;
    setPayrollItemSaving(true);
    try {
      await apiRequest(`/api/payroll-runs/${selectedPayrollRunId}/items`, {
        method: "POST",
        body: JSON.stringify({ employeeId: payrollEmployeeId, grossPay: Number(payrollGrossPay), deductions: Number(payrollDeductions), notes: payrollItemNotes.trim() }),
      }, activeOrganization.id);
      setPayrollEmployeeId(""); setPayrollGrossPay(""); setPayrollDeductions("0"); setPayrollItemNotes("");
      setNotice("Payroll item saved. Net pay is calculated as gross pay less entered deductions.");
      await loadPayrollRuns();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Payroll item could not be saved.");
    } finally { setPayrollItemSaving(false); }
  }

  async function recordPayrollPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id || !selectedPayrollRunId) return;
    setPayrollPaymentSaving(true);
    try {
      const result = await apiRequest<{ reconciliation: { status: string; outstanding: number; paidTotal: number } }>(`/api/payroll-runs/${selectedPayrollRunId}/payments`, {
        method: "POST",
        body: JSON.stringify({
          amount: Number(payrollPaymentAmount), method: payrollPaymentMethod,
          reference: payrollPaymentReference.trim(), paidAt: payrollPaymentDate, note: payrollPaymentNote.trim(),
        }),
      }, activeOrganization.id);
      setPayrollPaymentAmount(""); setPayrollPaymentReference(""); setPayrollPaymentNote("");
      setNotice(`Payment reference recorded. Reconciliation: ${result.reconciliation.status.replace("_", " ").toLowerCase()}; outstanding ${selectedPayrollRun?.currency ?? "KES"} ${result.reconciliation.outstanding.toLocaleString()}.`);
      await loadPayrollRuns();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Payment could not be reconciled.");
    } finally { setPayrollPaymentSaving(false); }
  }

  async function removePayrollItem(runId: string, itemId: string) {
    if (!activeOrganization?.id) return;
    if (!window.confirm("Remove this employee from the draft payroll run?")) return;
    try {
      await apiRequest(`/api/payroll-runs/${runId}/items/${itemId}`, { method: "DELETE" }, activeOrganization.id);
      setNotice("Payroll item removed from the draft run.");
      await loadPayrollRuns();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Payroll item could not be removed.");
    }
  }

  function printPayrollStatement(run: PayrollRun, item: PayrollItem) {
    if (run.status !== "APPROVED") {
      setNotice("Payroll statements are available only after a run is approved.");
      return;
    }
    const printWindow = window.open("", "_blank", "width=900,height=800");
    if (!printWindow) {
      setNotice("Allow pop-ups for Nexora to print this payroll statement.");
      return;
    }
    const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character] ?? character));
    const money = (value: string | number) => new Intl.NumberFormat(undefined, { style: "currency", currency: run.currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value));
    const date = (value: string) => { const [year, month, day] = value.slice(0, 10).split("-").map(Number); return new Date(year, month - 1, day).toLocaleDateString(); };
    const notes = item.notes ? escapeHtml(item.notes).replace(/\n/g, "<br>") : "—";
    const statutoryLabels: Array<[string, number | undefined]> = [
      ["Employee NSSF", item.statutoryBreakdown?.deductions?.employeeNssf],
      ["SHIF", item.statutoryBreakdown?.deductions?.shif],
      ["Affordable Housing Levy", item.statutoryBreakdown?.deductions?.employeeAhl],
      ["PAYE", item.statutoryBreakdown?.deductions?.paye],
      ["Registered pension", item.statutoryBreakdown?.deductions?.registeredPensionContribution],
      ["Post-retirement medical fund", item.statutoryBreakdown?.deductions?.postRetirementMedicalContribution],
    ];
    const statutoryRows = statutoryLabels.filter(([, amount]) => typeof amount === "number").map(([label, amount]) => `<tr><td>${escapeHtml(label)}</td><td>− ${money(amount as number)}</td></tr>`).join("");
    const statutoryTable = statutoryRows ? `<div class="notes"><span class="detail-label">Itemized statutory deductions · estimate</span><table class="amounts"><tbody>${statutoryRows}</tbody></table></div>` : "";
    const statementDisclaimer = item.statutoryBreakdown
      ? "This statement includes an estimated statutory payroll breakdown saved with the approved run. It is not a statutory tax certificate, statutory filing confirmation, or proof of salary payment. Employer must verify calculations and remit statutory amounts."
      : "This statement reflects manually entered and approved payroll values. Deductions are not itemized or independently calculated by Nexora. This document is not a statutory tax certificate or proof of payment.";
    const companyName = escapeHtml(activeOrganization?.name ?? "Organization");
    const companyLogo = activeOrganization?.logoData ? `<img class="company-logo" src="${escapeHtml(activeOrganization.logoData)}" alt="${companyName} logo">` : `<div class="company-logo-fallback">${escapeHtml((activeOrganization?.name ?? "C").slice(0, 1).toUpperCase())}</div>`;
    const employeePhoto = item.employee.user?.profileImageData ? `<img class="employee-photo" src="${escapeHtml(item.employee.user.profileImageData)}" alt="${escapeHtml(item.employee.name)} profile photo">` : `<div class="employee-photo-fallback">${escapeHtml(item.employee.name.split(/\\s+/).map(part => part[0] ?? "").slice(0, 2).join("").toUpperCase())}</div>`;
    const nexoraLogo = escapeHtml(nexoraIcon);
    printWindow.document.write(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payroll receipt - ${escapeHtml(item.employee.name)}</title><style>
      *{box-sizing:border-box}
      body{font-family:Arial,Helvetica,sans-serif;color:#182438;margin:0;padding:34px 18px;background:#f2f5f9;font-kerning:normal}
      .document-type,.detail-label,.amounts th,.amounts td:last-child,.status,.receipt-footer strong{font-family:"IBM Plex Mono","SFMono-Regular",Consolas,"Liberation Mono",monospace;font-variant-numeric:tabular-nums}
      .amounts td:last-child{letter-spacing:-.25px;font-size:13px}
      .sheet{position:relative;max-width:720px;margin:0 auto;background:#fff;border:1px solid #dce3ec;border-radius:16px;overflow:hidden;box-shadow:0 14px 38px rgba(25,42,66,.09)}
      .receipt-top{padding:34px 42px 26px;text-align:center;background:linear-gradient(180deg,#fbfdff 0%,#fff 100%)}
      .company-logo{display:block;width:112px;height:112px;max-width:112px;max-height:112px;object-fit:cover;object-position:center;border-radius:50%;border:4px solid #fff;outline:1px solid #d8e1eb;box-shadow:0 5px 16px rgba(24,43,69,.12);margin:0 auto 14px}
      .company-logo-fallback{width:112px;height:112px;margin:0 auto 14px;border-radius:50%;border:4px solid #fff;outline:1px solid #d8e1eb;background:#edf3f9;color:#17365d;display:grid;place-items:center;font-size:38px;font-weight:800;box-shadow:0 5px 16px rgba(24,43,69,.12)}
      .company-name{margin:0;color:#142b49;font-size:23px;font-weight:800;letter-spacing:.2px}
      .document-type{margin:9px 0 0;color:#63748b;font-size:11px;font-weight:800;letter-spacing:2px;text-transform:uppercase}
      .receipt-band{height:5px;background:#173b66}
      .receipt-body{padding:30px 42px 28px}
      .receipt-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;padding-bottom:22px;border-bottom:1px dashed #cbd5e1}
      .receipt-heading h1{margin:0;font-size:22px;letter-spacing:-.4px;color:#172b45}
      .receipt-heading p{margin:7px 0 0;color:#718096;font-size:12px}
      .status{display:inline-flex;align-items:center;padding:7px 11px;border-radius:999px;background:#eaf6ef;color:#17623c;font-size:10px;font-weight:800;letter-spacing:.7px}
      .details{display:grid;grid-template-columns:1fr 1fr;gap:18px 26px;padding:24px 0;border-bottom:1px dashed #cbd5e1}
      .detail-label{display:block;margin-bottom:6px;color:#718096;font-size:10px;font-weight:800;letter-spacing:1px;text-transform:uppercase}
      .detail-value{color:#1d2d43;font-size:13px;font-weight:700;line-height:1.45;overflow-wrap:anywhere}
      .employee-block{grid-column:1/-1;display:flex;align-items:center;gap:15px;padding:15px 17px;background:#f6f8fb;border:1px solid #e8edf3;border-radius:10px}
      .employee-photo,.employee-photo-fallback{flex:0 0 68px;width:68px;height:68px;border-radius:50%;object-fit:cover;object-position:center;border:3px solid #fff;outline:1px solid #dbe3ec;box-shadow:0 3px 10px rgba(24,43,69,.1)}
      .employee-photo-fallback{display:grid;place-items:center;background:#e8eef5;color:#304a68;font-size:20px;font-weight:800}
      .employee-identity{min-width:0;flex:1}
      .employee-name{font-size:18px}
      .employee-meta{margin-top:5px;color:#65758b;font-size:12px;line-height:1.5;overflow-wrap:anywhere}
      .amounts{width:100%;border-collapse:collapse;margin-top:22px}
      .amounts th{text-align:left;padding:0 12px 11px;color:#718096;font-size:10px;letter-spacing:1px;text-transform:uppercase}
      .amounts th:last-child,.amounts td:last-child{text-align:right;font-variant-numeric:tabular-nums}
      .amounts td{padding:15px 12px;border-top:1px solid #e8edf3;font-size:13px}
      .amounts .net td{padding:18px 12px;background:#f0f5fa;color:#173b66;font-size:16px;font-weight:800;border-top:2px solid #d7e2ee}
      .notes{margin-top:22px;padding:15px 17px;background:#fafbfd;border:1px solid #e8edf3;border-radius:9px;line-height:1.55;font-size:12px}
      .notes p{margin:7px 0 0;color:#475569}
      .disclaimer{margin-top:24px;padding-top:15px;border-top:1px solid #e8edf3;color:#718096;font-size:10px;line-height:1.55}
      .receipt-footer{display:flex;justify-content:center;align-items:center;gap:8px;padding:18px 20px;border-top:1px dashed #cbd5e1;background:#fbfcfe;color:#7b8797;font-size:10px;letter-spacing:.2px}
      .receipt-footer img{width:23px;height:23px;object-fit:contain}
      .receipt-footer strong{color:#31445e;font-size:11px;letter-spacing:.8px}
      .actions{max-width:720px;margin:18px auto;display:flex;justify-content:flex-end;gap:10px}
      .actions button{padding:11px 17px;border:0;border-radius:7px;background:#173b66;color:white;font-weight:700;cursor:pointer}
      @media(max-width:560px){body{padding:12px 8px}.receipt-top{padding:25px 18px 21px}.company-logo{width:92px;height:92px;max-width:92px;max-height:92px}.receipt-body{padding:22px 18px}.receipt-heading{align-items:flex-start}.receipt-heading h1{font-size:19px}.details{gap:15px 12px}.employee-block{grid-column:1/-1;gap:12px}.employee-photo,.employee-photo-fallback{flex-basis:56px;width:56px;height:56px}.amounts td{padding:13px 8px;font-size:12px}.amounts .net td{font-size:14px}}
      @media print{@page{size:A4 portrait;margin:7mm 8mm}html,body{margin:0!important;padding:0!important;background:#fff!important}.sheet{width:80mm;max-width:80mm;margin:0 auto;border:1px dashed #b8c5d4;border-radius:4px;box-shadow:none;overflow:hidden;break-inside:avoid;page-break-inside:avoid}.receipt-top{padding:2.5mm 4mm 1.5mm}.company-logo,.company-logo-fallback{width:25px;height:25px;max-width:25px;max-height:25px;margin:0 auto 2px;border-width:1px;outline:0;box-shadow:none;font-size:12px}.company-name{font-size:10px;line-height:1.15}.document-type{margin:2px 0 0;font-size:6px;letter-spacing:1.1px}.receipt-band{height:1.2mm}.receipt-body{padding:2.5mm 4mm 2mm}.receipt-heading{gap:6px;padding-bottom:2mm}.receipt-heading h1{font-size:12px;letter-spacing:0}.receipt-heading p{margin:1px 0 0;font-size:7px}.status{padding:2px 5px;font-size:6px}.details{gap:2mm 4mm;padding:2mm 0}.detail-label{margin-bottom:1px;font-size:6px;letter-spacing:.5px}.detail-value{font-size:8px;line-height:1.2}.employee-block{gap:2mm;padding:1.5mm 2mm;border-radius:3px}.employee-photo,.employee-photo-fallback{flex-basis:25px;width:25px;height:25px;border-width:1px;outline:0;box-shadow:none;font-size:9px}.employee-name{font-size:9px}.employee-meta{margin-top:1px;font-size:6.5px;line-height:1.2}.amounts{margin-top:2mm}.amounts th{padding:0 2mm 1mm;font-size:6px;letter-spacing:.5px}.amounts td{padding:1.2mm 2mm;font-size:7.5px}.amounts td:last-child{font-size:7.5px}.amounts .net td{padding:1.5mm 2mm;font-size:9px;border-top-width:1px}.notes{margin-top:2mm;padding:1.5mm 2mm;border-radius:3px;font-size:7px;line-height:1.25}.notes p{margin:1px 0 0}.disclaimer{margin-top:2mm;padding-top:1.5mm;font-size:6px;line-height:1.25}.receipt-footer{gap:1.5mm;padding:1.5mm 2mm;font-size:6px}.receipt-footer img{width:12px;height:12px}.receipt-footer strong{font-size:7px;letter-spacing:.4px}.actions{display:none}}
    </style></head><body><main class="sheet">
      <header class="receipt-top">${companyLogo}<h2 class="company-name">${companyName}</h2><p class="document-type">Official payroll document</p></header>
      <div class="receipt-band"></div>
      <section class="receipt-body">
        <div class="receipt-heading"><div><h1>Salary receipt</h1><p>Employee payroll statement</p></div><span class="status">APPROVED</span></div>
        <div class="details">
          <div class="employee-block">${employeePhoto}<div class="employee-identity"><span class="detail-label">Employee</span><div class="detail-value employee-name">${escapeHtml(item.employee.name)}</div><div class="employee-meta">${escapeHtml(item.employee.jobTitle)} · ${escapeHtml(item.employee.department)}<br>${escapeHtml(item.employee.email)}</div></div></div>
          <div><span class="detail-label">Payroll period</span><div class="detail-value">${date(run.periodStart)} – ${date(run.periodEnd)}</div></div>
          <div><span class="detail-label">Approval date</span><div class="detail-value">${run.approvedAt ? date(run.approvedAt) : "—"}</div></div>
          <div><span class="detail-label">Currency</span><div class="detail-value">${escapeHtml(run.currency)}</div></div>
          <div><span class="detail-label">Document status</span><div class="detail-value">Approved · Locked</div></div>
        </div>
        <table class="amounts"><thead><tr><th>Pay description</th><th>Amount</th></tr></thead><tbody><tr><td>Gross pay</td><td>${money(item.grossPay)}</td></tr><tr><td>Total employee deductions</td><td>− ${money(item.deductions)}</td></tr><tr class="net"><td>Net pay</td><td>${money(item.netPay)}</td></tr></tbody></table>
        ${statutoryTable}
        <div class="notes"><span class="detail-label">Payroll notes</span><p>${notes}</p></div>
        <div class="disclaimer">${escapeHtml(statementDisclaimer)}</div>
      </section>
      <footer class="receipt-footer"><img src="${nexoraLogo}" alt="Nexora"><span>Generated with</span><strong>NEXORA</strong><span>· People, moving forward</span></footer>
      </main><div class="actions"><button onclick="window.print()">Print / Save as PDF</button></div></body></html>`);
    printWindow.document.close();
    printWindow.focus();
  }

  async function approvePayrollRun(runId: string) {
    if (!activeOrganization?.id) return;
    try {
      await apiRequest(`/api/payroll-runs/${runId}/approve`, { method: "PATCH" }, activeOrganization.id);
      setNotice("Payroll run approved and locked. This does not initiate a payment.");
      await loadPayrollRuns();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Payroll run could not be approved.");
    }
  }

  async function loadCompensation() {
    if (!activeOrganization?.id || !canManageAccounts) { setCompensationRecords([]); return; }
    setCompensationLoading(true);
    try {
      const result = await apiRequest<{ records: CompensationRecord[] }>("/api/compensation", {}, activeOrganization.id);
      setCompensationRecords(result.records);
      setCompensationCurrency(settingsCurrency || "KES");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load compensation records.");
    } finally { setCompensationLoading(false); }
  }

  async function saveCompensation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setCompensationSaving(true);
    try {
      await apiRequest("/api/compensation", {
        method: "POST",
        body: JSON.stringify({
          employeeId: compensationEmployeeId,
          amount: Number(compensationAmount),
          currency: compensationCurrency.trim().toUpperCase(),
          frequency: compensationFrequency,
          effectiveFrom: compensationEffectiveFrom,
          notes: compensationNotes.trim(),
        }),
      }, activeOrganization.id);
      setCompensationAmount("");
      setCompensationNotes("");
      setCompensationEmployeeId("");
      setNotice("Compensation record saved. The previous record, if any, has been retained in history.");
      await loadCompensation();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Compensation could not be saved.");
    } finally { setCompensationSaving(false); }
  }

  async function loadCompensationHistory(employee: CompensationRecord["employee"]) {
    if (!activeOrganization?.id) return;
    setCompensationHistoryEmployee(employee);
    setCompensationHistoryLoading(true);
    try {
      const result = await apiRequest<{ history: CompensationRecord[] }>(`/api/compensation/${employee.id}/history`, {}, activeOrganization.id);
      setCompensationHistory(result.history);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load compensation history.");
    } finally { setCompensationHistoryLoading(false); }
  }

  async function loadDepartments() {
    if (!activeOrganization?.id) { setManagedDepartments([]); return; }
    setDepartmentLoading(true);
    try {
      const result = await apiRequest<{ departments: Department[] }>("/api/departments", {}, activeOrganization.id);
      setManagedDepartments(result.departments);
      setSelectedDepartment(current => current ? result.departments.find(item => item.id === current.id) ?? null : null);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load departments.");
    } finally { setDepartmentLoading(false); }
  }

  function exportCurrentReport() {
    const escapeCell = (value: unknown) => {
      const text = value === null || value === undefined ? "" : String(value);
      return text.includes(",") || text.includes('"') || text.includes("\n") || text.includes("\r") ? '"' + text.replace(/"/g, '""') + '"' : text;
    };
    let filename = "nexora-report";
    let rows: Array<Record<string, unknown>> = [];
    if (active === "Attendance") {
      filename = "attendance";
      rows = attendanceRecords.map(record => ({ employee: record.employee.name, email: record.employee.email, department: record.employee.department, date: record.date, checkIn: record.checkInAt, checkOut: record.checkOutAt, note: record.note }));
    } else if (active === "Leave management") {
      filename = "leave-requests";
      rows = leaveRequests.map(request => ({ employee: request.employee.name, email: request.employee.email, type: request.type, startDate: request.startDate, endDate: request.endDate, status: request.status, reason: request.reason, reviewNote: request.reviewNote }));
    } else if (active === "Departments") {
      filename = "departments";
      rows = managedDepartments.map(department => ({ name: department.name, description: department.description, head: department.headEmployee?.name ?? "", employeeCount: department.employeeCount }));
    } else if (active === "Payroll") {
      if (selectedPayrollRun) {
        filename = "payroll-run";
        rows = selectedPayrollRun.items.map(item => ({ periodStart: selectedPayrollRun.periodStart, periodEnd: selectedPayrollRun.periodEnd, status: selectedPayrollRun.status, employee: item.employee.name, email: item.employee.email, grossPay: item.grossPay, deductions: item.deductions, netPay: item.netPay, currency: selectedPayrollRun.currency, notes: item.notes }));
      } else {
        filename = "compensation";
        rows = compensationRecords.map(record => ({ employee: record.employee.name, email: record.employee.email, amount: record.amount, currency: record.currency, frequency: record.frequency, effectiveFrom: record.effectiveFrom, notes: record.notes }));
      }
    } else if (active === "Audit log") {
      filename = "audit-log";
      rows = auditLogs.map(log => ({ date: log.createdAt, actor: log.user?.email ?? "System", action: log.action, entity: log.entityType, entityId: log.entityId ?? "", details: log.metadata ? JSON.stringify(log.metadata) : "" }));
    } else if (active === "Onboarding") {
      filename = "onboarding-tasks";
      rows = onboardingTasks.map(task => ({ employee: task.employee.name, email: task.employee.email, department: task.employee.department, task: task.title, description: task.description, dueDate: task.dueDate ?? "", status: task.status, completedAt: task.completedAt ?? "", assignedAt: task.createdAt }));
    } else if (active === "Offboarding") {
      filename = "offboarding-cases";
      rows = offboardingCases.map(record => ({ employee: record.employee.name, email: record.employee.email, department: record.employee.department, lastWorkingDay: record.lastWorkingDay, reason: record.reason, notes: record.notes, caseStatus: record.status, completedAt: record.completedAt ?? "", clearanceTasks: JSON.stringify(record.tasks.map(task => ({ task: task.title, status: task.status, completedAt: task.completedAt }))) }));
    } else if (active === "Performance") {
      filename = "performance";
      const goalRows = performanceGoals.map(goal => ({ recordType: "Goal", employee: goal.employee.name, email: goal.employee.email, department: goal.employee.department, goalTitle: goal.title, description: goal.description, targetDate: goal.dueDate ?? "", progress: goal.progress, goalStatus: goal.status, reviewPeriod: "", rating: "", reviewSummary: "", strengths: "", developmentAreas: "", goalsForNextPeriod: "", publishedAt: "" }));
      const reviewRows = performanceReviews.map(review => ({ recordType: "Review", employee: review.employee.name, email: review.employee.email, department: review.employee.department, goalTitle: "", description: "", targetDate: "", progress: "", goalStatus: "", reviewPeriod: review.reviewPeriod, rating: review.rating, reviewSummary: review.summary, strengths: review.strengths, developmentAreas: review.improvements, goalsForNextPeriod: review.nextPeriodGoals, publishedAt: review.publishedAt }));
      rows = [...goalRows, ...reviewRows];
    } else {
      filename = "employees";
      rows = customPeople.map(person => ({ name: person.name, email: person.email ?? "", jobTitle: person.role, department: person.department, status: person.status, accountLinked: person.accountLinked ? "Yes" : "No", accountRole: person.accountRole ?? "" }));
    }
    if (!rows.length) { setNotice("There are no records in this view to export."); return; }
    const columns = Object.keys(rows[0]);
    const csv = [columns.map(escapeCell).join(","), ...rows.map(row => columns.map(column => escapeCell(row[column])).join(","))].join("\r\n");
    const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${filename}-${new Date().toISOString().slice(0,10)}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    setNotice(`Exported ${rows.length} records to CSV.`);
  }

  function openProfileEditor() {
    setProfileName(user?.name ?? "");
    setProfileEmail(user?.email ?? "");
    setProfileImageData(user?.profileImageData ?? null);
    setShowProfile(true);
  }

  async function handleProfilePhoto(file?: File) {
    if (!file) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) { setNotice("Choose a JPG, PNG or WebP image."); return; }
    if (file.size > 8 * 1024 * 1024) { setNotice("Choose an image smaller than 8 MB."); return; }
    const objectUrl = URL.createObjectURL(file);
    try {
      const image = new Image();
      await new Promise<void>((resolve, reject) => { image.onload = () => resolve(); image.onerror = () => reject(new Error("This image could not be opened.")); image.src = objectUrl; });
      const side = Math.min(image.naturalWidth, image.naturalHeight);
      const sx = Math.round((image.naturalWidth - side) / 2), sy = Math.round((image.naturalHeight - side) / 2);
      const canvas = document.createElement("canvas"); canvas.width = 512; canvas.height = 512;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Your browser could not prepare this image.");
      context.drawImage(image, sx, sy, side, side, 0, 0, 512, 512);
      setProfileImageData(canvas.toDataURL("image/jpeg", 0.84));
    } catch (error) { setNotice(error instanceof Error ? error.message : "Could not prepare this image."); }
    finally { URL.revokeObjectURL(objectUrl); }
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setProfileSaving(true);
    try {
      await updateProfile(profileName.trim(), profileEmail.trim(), profileImageData);
      setShowProfile(false);
      setNotice("Your profile has been updated.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Your profile could not be updated.");
    } finally { setProfileSaving(false); }
  }

  async function savePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (newPassword !== confirmPassword) { setNotice("The new passwords do not match."); return; }
    setPasswordSaving(true);
    try {
      await changePassword(currentPassword, newPassword);
      setCurrentPassword(""); setNewPassword(""); setConfirmPassword("");
      setNotice("Password changed. Other active sessions have been signed out; sign in again after you finish this session.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Password could not be changed.");
    } finally { setPasswordSaving(false); }
  }

  async function addPerson(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) { setAddEmployeeError("Your account is not connected to an organization workspace."); return; }
    const fullName = name.trim();
    setAddEmployeeError("");
    setAddEmployeeSaving(true);
    try {
      const result = await apiRequest<{ employee: { id: string } }>("/api/employees", {
        method: "POST",
        body: JSON.stringify({ name: fullName, email: email.trim(), jobTitle: role.trim(), department: team, phone: employeePhone.trim(), workLocation: employeeLocation.trim(), employmentType: employeeType, employmentStartDate: employmentStartDate || null, contractEndDate: contractEndDate || null, probationEndDate: probationEndDate || null, managerEmployeeId: employeeManagerId || null }),
      }, activeOrganization.id);
      const employee: Person = { id: result.employee.id, name: fullName, email: email.trim(), role: role.trim(), department: team, phone: employeePhone.trim(), workLocation: employeeLocation.trim(), employmentType: employeeType, employmentStartDate: employmentStartDate || null, contractEndDate: contractEndDate || null, probationEndDate: probationEndDate || null, managerEmployeeId: employeeManagerId || null, managerName: customPeople.find(person => person.id === employeeManagerId)?.name ?? null, status: "Active", initials: fullName.split(/\s+/).slice(0,2).map(v => v[0] ?? "").join("").toUpperCase(), color: "blue" };
      setCustomPeople(current => [employee, ...current]);
      setName(""); setEmail(""); setRole(""); setTeam(""); setEmployeePhone(""); setEmployeeLocation(""); setEmployeeType("FULL_TIME"); setEmploymentStartDate(""); setContractEndDate(""); setProbationEndDate(""); setEmployeeManagerId(""); setShowAdd(false); setNotice("Employee saved to your organization workspace.");
    } catch (error) {
      setAddEmployeeError(error instanceof Error ? error.message : "Employee could not be saved. Please try again.");
    } finally {
      setAddEmployeeSaving(false);
    }
  }

  async function saveDepartment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeOrganization?.id) return;
    setDepartmentSaving(true);
    try {
      const payload = { name: departmentName.trim(), description: departmentDescription.trim(), profileImageData: departmentProfileImageData, ...(canManageDepartments ? { headEmployeeId: departmentHeadId || null } : {}) };
      if (editingDepartment) {
        await apiRequest<{ department: Department }>(`/api/departments/${editingDepartment.id}`, { method: "PATCH", body: JSON.stringify(payload) }, activeOrganization.id);
        setNotice("Department details updated.");
      } else {
        await apiRequest<{ department: Department }>("/api/departments", { method: "POST", body: JSON.stringify(payload) }, activeOrganization.id);
        setNotice("Department created successfully.");
      }
      setEditingDepartment(null);
      setShowDepartmentForm(false);
      setDepartmentName(""); setDepartmentDescription(""); setDepartmentHeadId(""); setDepartmentProfileImageData(null);
      await loadDepartments();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Department could not be saved.");
    } finally { setDepartmentSaving(false); }
  }

  async function publishDepartmentAnnouncement(department: Department) {
    if (!activeOrganization?.id || !departmentAnnouncementTitle.trim() || !departmentAnnouncementMessage.trim()) return;
    try {
      await apiRequest(`/api/departments/${department.id}/announcements`, { method: "POST", body: JSON.stringify({ title: departmentAnnouncementTitle.trim(), message: departmentAnnouncementMessage.trim() }) }, activeOrganization.id);
      setDepartmentAnnouncementTitle(""); setDepartmentAnnouncementMessage("");
      await loadDepartments(); setNotice("Department announcement published to its members.");
    } catch (error) { setNotice(error instanceof Error ? error.message : "Announcement could not be published."); }
  }

  async function dismissDepartment(department: Department) {
    if (!activeOrganization?.id || !window.confirm(`Dismiss ${department.name}? Its employees will be retained and moved to Unassigned.`)) return;
    try {
      await apiRequest(`/api/departments/${department.id}`, { method: "DELETE" }, activeOrganization.id);
      setSelectedDepartment(null); await loadDepartments();
      setNotice(`${department.name} was dismissed. Employee records were preserved.`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Department could not be dismissed."); }
  }

  async function transferDepartmentEmployee(department: Department, employeeId: string) {
    const targetDepartmentId = departmentTransferTargets[employeeId];
    if (!activeOrganization?.id || !targetDepartmentId) return;
    try {
      await apiRequest(`/api/departments/${department.id}/transfer`, { method: "POST", body: JSON.stringify({ employeeId, targetDepartmentId }) }, activeOrganization.id);
      setDepartmentTransferTargets(current => ({ ...current, [employeeId]: "" }));
      await loadDepartments();
      setNotice("Employee transferred to the selected department.");
    } catch (error) { setNotice(error instanceof Error ? error.message : "Employee transfer failed."); }
  }

  function openDepartmentEditor(department?: Department) {
    setEditingDepartment(department ?? null);
    setShowDepartmentForm(true);
    setDepartmentName(department?.name ?? "");
    setDepartmentDescription(department?.description ?? "");
    setDepartmentHeadId(department?.headEmployeeId ?? "");
    setDepartmentProfileImageData(department?.profileImageData ?? null);
  }

  async function saveEmployee(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingEmployee?.id || !activeOrganization?.id) return;
    setEmployeeSaving(true);
    try {
      const result = await apiRequest<{ employee: { id: string; name: string; email: string; jobTitle: string; department: string; status: string; userId: string | null } }>(
        `/api/employees/${editingEmployee.id}`,
        { method: "PATCH", body: JSON.stringify({ name: editName.trim(), email: editEmail.trim(), jobTitle: editRole.trim(), department: editTeam, status: editStatus, phone: editPhone.trim(), workLocation: editLocation.trim(), employmentType: editEmploymentType, employmentStartDate: editStartDate || null, contractEndDate: editContractEndDate || null, probationEndDate: editProbationEndDate || null, managerEmployeeId: editManagerId || null }) },
        activeOrganization.id,
      );
      const record = result.employee;
      const updated: Person = {
        id: record.id, name: record.name, email: record.email, role: record.jobTitle, department: record.department,
        status: record.status === "ON_LEAVE" ? "On leave" : record.status === "INACTIVE" ? "Inactive" : record.status === "TERMINATED" ? "Terminated" : "Active",
        initials: record.name.split(/\s+/).slice(0, 2).map(part => part[0] ?? "").join("").toUpperCase(), color: "blue",
        accountLinked: !!record.userId, accountRole: record.userId ? editingEmployee.accountRole : undefined, phone: editPhone, workLocation: editLocation, employmentType: editEmploymentType, employmentStartDate: editStartDate || null, contractEndDate: editContractEndDate || null, probationEndDate: editProbationEndDate || null, managerEmployeeId: editManagerId || null, managerName: customPeople.find(person => person.id === editManagerId)?.name ?? null,
      };
      setCustomPeople(current => current.map(person => person.id === updated.id ? updated : person));
      setEditingEmployee(null);
      setNotice(editStatus === "TERMINATED" && editingEmployee.accountLinked
        ? "Employee offboarded. Their Nexora workspace access has been revoked."
        : "Employee record updated successfully.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Employee could not be updated.");
    } finally { setEmployeeSaving(false); }
  }

  useEffect(() => {
    const role = activeOrganization?.role;
    if (!viewingEmployee || !activeOrganization?.id || !["OWNER", "ADMIN", "HR_MANAGER"].includes(role ?? "")) {
      setEmployeeHistory([]); setEmployeeHistoryError(""); return;
    }
    let cancelled = false;
    setEmployeeHistoryLoading(true); setEmployeeHistoryError("");
    apiRequest<{ history: Array<{ id: string; summary: string; changeType: string; effectiveDate: string; details?: Record<string, unknown> | null }> }>(
      "/api/employees/" + viewingEmployee.id + "/history", {}, activeOrganization.id
    ).then(data => { if (!cancelled) setEmployeeHistory(data.history || []); })
      .catch(error => { if (!cancelled) setEmployeeHistoryError(error instanceof Error ? error.message : "Employment history could not be loaded."); })
      .finally(() => { if (!cancelled) setEmployeeHistoryLoading(false); });
    return () => { cancelled = true; };
  }, [viewingEmployee?.id, activeOrganization?.id, activeOrganization?.role]);

  function openEmployeeProfile(employee: { id: string; name: string; email: string; jobTitle?: string; department?: string; status?: string; user?: { profileImageData?: string | null } | null; profileImageData?: string | null }) {
    setViewingEmployee({
      id: employee.id, name: employee.name, email: employee.email,
      role: employee.jobTitle ?? "Employee", department: employee.department || "Unassigned",
      status: employee.status === "TERMINATED" ? "Terminated" : employee.status === "INACTIVE" ? "Inactive" : employee.status === "ON_LEAVE" ? "On leave" : "Active",
      initials: employee.name.split(/\s+/).slice(0, 2).map(part => part[0] ?? "").join("").toUpperCase(),
      color: "blue", profileImageData: employee.profileImageData ?? employee.user?.profileImageData ?? null,
      accountLinked: !!employee.user,
    });
  }

  function openEmployeeEditor(person: Person) {
    setEditingEmployee(person);
    setEditName(person.name);
    setEditEmail(person.email ?? "");
    setEditRole(person.role);
    setEditTeam(person.department || "Unassigned");
    setEditStatus(person.status === "On leave" ? "ON_LEAVE" : person.status === "Inactive" ? "INACTIVE" : person.status === "Terminated" ? "TERMINATED" : "ACTIVE");
    setEditPhone(person.phone ?? ""); setEditLocation(person.workLocation ?? ""); setEditEmploymentType(person.employmentType ?? "FULL_TIME");
    setEditStartDate(person.employmentStartDate ? person.employmentStartDate.slice(0, 10) : "");
    setEditContractEndDate(person.contractEndDate ? person.contractEndDate.slice(0, 10) : "");
    setEditProbationEndDate(person.probationEndDate ? person.probationEndDate.slice(0, 10) : "");
    setEditManagerId(person.managerEmployeeId ?? "");
  }

  function renderWorkspaceView() {

    if (active === "Assets") {
      const canManageAssets = ["OWNER", "ADMIN", "HR_MANAGER"].includes(activeOrganization?.role ?? "");
      const visibleAssets = assets.filter(asset =>
        (assetStatusFilter === "ALL" || asset.status === assetStatusFilter) &&
        [asset.name, asset.category, asset.assetTag, asset.serialNumber, asset.manufacturer, asset.model].some(value => value.toLowerCase().includes(assetSearch.toLowerCase()))
      );
      const availableCount = assets.filter(asset => asset.status === "AVAILABLE").length;
      const assignedCount = assets.filter(asset => asset.status === "ASSIGNED").length;
      const maintenanceCount = assets.filter(asset => asset.status === "UNDER_MAINTENANCE").length;
      const retiredCount = assets.filter(asset => asset.status === "RETIRED" || asset.status === "LOST").length;
      return <section className="workspace-view">
        <div className="view-intro"><div><h2>Asset management</h2><p>Register company equipment, assign it to employees and maintain a traceable return history.</p></div><span className="demo-tag">INVENTORY & ASSIGNMENTS</span></div>
        <div className="view-summary"><div><span>Total assets</span><strong>{assets.length}</strong></div><div><span>Available</span><strong>{availableCount}</strong></div><div><span>Assigned</span><strong>{assignedCount}</strong></div><div><span>Maintenance / retired</span><strong>{maintenanceCount + retiredCount}</strong></div></div>
        {canManageAssets && <form className="panel simple-panel asset-form" onSubmit={createAsset}>
          <div><h2>Register a company asset</h2><p>Asset tags must be unique within this company workspace.</p></div>
          <label>Asset name<input required minLength={2} maxLength={160} value={assetName} onChange={event=>setAssetName(event.target.value)} placeholder="e.g. Lenovo ThinkPad T14"/></label>
          <label>Category<input required minLength={2} maxLength={80} value={assetCategory} onChange={event=>setAssetCategory(event.target.value)} placeholder="IT Equipment, Furniture, Vehicle…"/></label>
          <label>Asset tag<input required minLength={2} maxLength={80} value={assetTag} onChange={event=>setAssetTag(event.target.value)} placeholder="e.g. NX-LAP-001"/></label>
          <label>Serial number<input maxLength={120} value={assetSerial} onChange={event=>setAssetSerial(event.target.value)}/></label>
          <label>Manufacturer<input maxLength={100} value={assetManufacturer} onChange={event=>setAssetManufacturer(event.target.value)}/></label>
          <label>Model<input maxLength={100} value={assetModel} onChange={event=>setAssetModel(event.target.value)}/></label>
          <label>Purchase date<input type="date" value={assetPurchaseDate} onChange={event=>setAssetPurchaseDate(event.target.value)}/></label>
          <label>Purchase cost<input type="number" min="0" step="0.01" value={assetPurchaseCost} onChange={event=>setAssetPurchaseCost(event.target.value)} placeholder="Optional"/></label>
          <label>Condition<select value={assetCondition} onChange={event=>setAssetCondition(event.target.value)}><option value="NEW">New</option><option value="GOOD">Good</option><option value="FAIR">Fair</option><option value="POOR">Poor</option></select></label>
          <label className="asset-form-wide">Notes<textarea maxLength={2000} value={assetNotes} onChange={event=>setAssetNotes(event.target.value)} placeholder="Warranty, location, accessories or other details."/></label>
          <button className="btn primary" type="submit" disabled={assetSaving||assetName.trim().length<2||assetTag.trim().length<2}>{assetSaving?"Registering…":"Register asset"}</button>
        </form>}
        <div className="panel simple-panel">
          <div className="panel-title"><div><h2>Company asset register</h2><p>Search by name, asset tag, serial number or manufacturer.</p></div></div>
          <div className="asset-filters"><input aria-label="Search assets" value={assetSearch} onChange={event=>setAssetSearch(event.target.value)} placeholder="Search assets…"/><select aria-label="Filter assets by status" value={assetStatusFilter} onChange={event=>setAssetStatusFilter(event.target.value)}><option value="ALL">All statuses</option><option value="AVAILABLE">Available</option><option value="ASSIGNED">Assigned</option><option value="UNDER_MAINTENANCE">Under maintenance</option><option value="RETIRED">Retired</option><option value="LOST">Lost</option></select><select aria-label="Return condition" value={assetReturnCondition} onChange={event=>setAssetReturnCondition(event.target.value)}><option value="GOOD">Return: Good</option><option value="FAIR">Return: Fair</option><option value="POOR">Return: Poor</option><option value="DAMAGED">Return: Damaged</option><option value="MISSING">Return: Missing</option></select></div>
          {assetsLoading?<div className="empty">Loading company assets…</div>:visibleAssets.length===0?<div className="empty">{assets.length===0?"No assets registered yet. Add the first company asset above.":"No assets match these filters."}</div>:<div className="table-scroll asset-table-scroll"><table className="asset-register-table"><thead><tr><th>ASSET</th><th>TAG / SERIAL</th><th>STATUS</th><th>CURRENT HOLDER</th><th>ASSIGNMENT</th>{canManageAssets&&<th>ACTIONS</th>}</tr></thead><tbody>{visibleAssets.map(asset=>{const current=asset.assignments.find(item=>!item.returnedAt);return <tr key={asset.id}>
            <td data-label="Asset"><strong>{asset.name}</strong><small>{asset.category} · {[asset.manufacturer,asset.model].filter(Boolean).join(" ")||"—"}</small><small>{asset.condition} condition{asset.purchaseCost!==null?" · "+Number(asset.purchaseCost).toLocaleString():""}</small></td>
            <td data-label="Tag / serial"><strong>{asset.assetTag}</strong><small>{asset.serialNumber||"No serial number"}</small></td>
            <td data-label="Status"><span className={"onboarding-status onboarding-status-"+(asset.status==="AVAILABLE"?"completed":asset.status==="ASSIGNED"?"in-progress":"pending")}>{asset.status.replaceAll("_"," ")}</span></td>
            <td data-label="Current holder">{current?<><div className="person"><EmployeeIdentity employee={current.employee} onClick={() => openEmployeeProfile(current.employee)} subtitle={current.employee.department} /></div><small>Assigned {new Date(current.assignedAt).toLocaleDateString()}</small></>:"—"}</td>
            <td data-label="Assignment">{current?.dueBackAt?"Due "+new Date(current.dueBackAt).toLocaleDateString():current?"No due date":asset.notes||"—"}{asset.assignments.length>0&&<details className="asset-history"><summary>History ({asset.assignments.length})</summary>{asset.assignments.map(item=><p key={item.id}><EmployeeIdentity employee={item.employee} onClick={() => openEmployeeProfile(item.employee)} subtitle={item.employee.department} size="sm" /><small>Assigned {new Date(item.assignedAt).toLocaleDateString()} · {item.returnedAt?"Returned "+new Date(item.returnedAt).toLocaleDateString():"Currently assigned"}{item.returnCondition?" · "+item.returnCondition:""}</small></p>)}</details>}</td>
            {canManageAssets&&<td data-label="Actions"><div className="asset-actions">{asset.status==="AVAILABLE"&&<><select aria-label={"Assign "+asset.name+" to employee"} value={assetAssignEmployeeId} onChange={event=>setAssetAssignEmployeeId(event.target.value)}><option value="">Choose employee</option>{customPeople.filter(person=>person.id&&person.status!=="Terminated").map(person=><option key={person.id} value={person.id}>{person.name}</option>)}</select><input aria-label="Expected return date" type="date" value={assetDueBackAt} onChange={event=>setAssetDueBackAt(event.target.value)}/><button className="btn primary" disabled={!assetAssignEmployeeId} onClick={()=>void assignAsset(asset)}>Assign</button></>}
              {asset.status==="ASSIGNED"&&<button className="btn secondary" onClick={()=>void returnAsset(asset)}>Record return</button>}
              {asset.status!=="ASSIGNED"&&<select aria-label={"Update status for "+asset.name} value={asset.status} onChange={event=>void updateAssetStatus(asset,event.target.value as "AVAILABLE"|"UNDER_MAINTENANCE"|"RETIRED"|"LOST")}><option value="AVAILABLE">Available</option><option value="UNDER_MAINTENANCE">Under maintenance</option><option value="RETIRED">Retired</option><option value="LOST">Lost</option></select>}
            </div></td>}
          </tr>})}</tbody></table></div>}
        </div>
        <small className="demo-note"><ShieldCheck size={13}/> Asset assignments are recorded per company. Returned assets retain their assignment history; this module tracks inventory and custody, not depreciation or accounting.</small>
      </section>;
    }
    if (active === "Offboarding") {
      const canStartOffboarding = ["OWNER", "ADMIN", "HR_MANAGER"].includes(activeOrganization?.role ?? "");
      const openCases = offboardingCases.filter(record => record.status !== "COMPLETED");
      const completedCases = offboardingCases.filter(record => record.status === "COMPLETED");
      const outstanding = offboardingCases.reduce((count, record) => count + record.tasks.filter(task => task.status !== "COMPLETED").length, 0);
      return <section className="workspace-view">
        <div className="view-intro"><div><h2>Employee offboarding</h2><p>Coordinate employee exits, company-property returns, access removal and final clearance.</p></div><span className="demo-tag">EXIT & CLEARANCE MANAGEMENT</span></div>
        <div className="view-summary"><div><span>Total cases</span><strong>{offboardingCases.length}</strong></div><div><span>Open cases</span><strong>{openCases.length}</strong></div><div><span>Outstanding tasks</span><strong>{outstanding}</strong></div><div><span>Completed cases</span><strong>{completedCases.length}</strong></div></div>
        {canStartOffboarding && <form className="panel simple-panel offboarding-form" onSubmit={createOffboardingCase}>
          <div className="offboarding-form-heading"><div><span className="offboarding-form-kicker">EXIT WORKFLOW · CASE SETUP</span><h2>Start an offboarding case</h2><p>Set the final working day and create a standard five-step clearance checklist.</p></div><span className="offboarding-checklist-badge"><ShieldCheck size={14}/> 5-step clearance</span></div>
          <label>Employee<select required value={offboardingEmployeeId} onChange={event=>setOffboardingEmployeeId(event.target.value)}><option value="">Select employee</option>{customPeople.filter(person=>person.id&&person.status!=="Terminated"&&!offboardingCases.some(record=>record.employee.id===person.id&&record.status!=="COMPLETED")).map(person=><option key={person.id} value={person.id}>{person.name} — {person.department}</option>)}</select></label>
          <label>Last working day<input type="date" required value={offboardingDate} onChange={event=>setOffboardingDate(event.target.value)}/></label>
          <label>Exit reason<input maxLength={500} value={offboardingReason} onChange={event=>setOffboardingReason(event.target.value)} placeholder="e.g. Resignation, contract end, retirement"/></label>
          <label>HR notes<textarea maxLength={2000} value={offboardingNotes} onChange={event=>setOffboardingNotes(event.target.value)} placeholder="Internal handover notes and exit arrangements."/></label>
          <button className="btn primary" type="submit" disabled={offboardingSaving||!offboardingEmployeeId||!offboardingDate}>{offboardingSaving?"Creating case…":"Create offboarding case"}</button>
        </form>}
        <div className="panel simple-panel"><div className="panel-title"><div><h2>Exit clearance register</h2><p>Complete each clearance item before closing a case.</p></div></div>
          {offboardingLoading?<div className="empty">Loading offboarding cases…</div>:offboardingCases.length===0?<div className="empty">No offboarding cases have been started.</div>:<div className="offboarding-case-list">{offboardingCases.map(record=><article className="offboarding-case" key={record.id}>
            <div className="offboarding-case-heading"><div className="offboarding-person"><EmployeeIdentity employee={record.employee} onClick={() => openEmployeeProfile(record.employee)} subtitle={record.employee.jobTitle + " · " + record.employee.department} size="lg" /><small>Last working day: {new Date(record.lastWorkingDay).toLocaleDateString([],{day:"numeric",month:"short",year:"numeric"})} · {record.reason||"No reason recorded"}</small></div><span className={`offboarding-case-status offboarding-case-${record.status.toLowerCase().replace("_","-")}`}>{record.status.replace("_"," ")}</span></div>
            {record.notes&&<p className="offboarding-notes">{record.notes}</p>}
            <div className="offboarding-task-list">{record.tasks.map(task=><div className="offboarding-task" key={task.id}><div><strong>{task.title}</strong><small>{task.description}</small></div><select aria-label={`Clearance status: ${task.title}`} value={task.status} disabled={record.status==="COMPLETED"||offboardingTaskSavingId===task.id||Boolean(offboardingTaskSavingId)} onChange={event=>void updateOffboardingTask(task.id,event.target.value as "PENDING"|"IN_PROGRESS"|"COMPLETED")}><option value="PENDING">Pending</option><option value="IN_PROGRESS">In progress</option><option value="COMPLETED">Completed</option></select></div>)}</div>
            {record.status!=="COMPLETED"&&canStartOffboarding&&<div className="offboarding-case-footer"><span>{record.tasks.filter(task=>task.status==="COMPLETED").length} of {record.tasks.length} clearance tasks complete</span><button className="btn primary" disabled={record.tasks.length===0||record.tasks.some(task=>task.status!=="COMPLETED")} onClick={()=>void closeOffboardingCase(record)}>Close clearance</button></div>}{record.status==="COMPLETED"&&record.employee.status!=="TERMINATED"&&canStartOffboarding&&<div className="offboarding-case-footer"><span>Clearance complete · exit date {new Date(record.lastWorkingDay).toLocaleDateString()}</span><button className="btn primary" onClick={async()=>{if(!activeOrganization?.id||!window.confirm("Finalize "+record.employee.name+"’s exit and revoke their workspace access?"))return;try{const result=await apiRequest<{employee:{id:string}}>("/api/offboarding-cases/"+record.id+"/finalize",{method:"POST"},activeOrganization.id);setCustomPeople(current=>current.map(person=>person.id===result.employee.id?{...person,status:"Terminated"}:person));await loadOffboardingCases();setNotice("Employee exit finalized. Workspace access has been revoked.");}catch(error){setNotice(error instanceof Error?error.message:"Could not finalize this exit.");}}}>Finalize exit</button></div>}
          </article>)}</div>}
        </div>
        <small className="demo-note"><ShieldCheck size={13}/> Complete every clearance task, close the case, then finalize the exit on or after the last working day. Nexora will terminate the employee record, revoke workspace membership and record the change in employment history.</small>
      </section>;
    }
    if (active === "Onboarding") {
      const isEmployee = activeOrganization?.role === "EMPLOYEE";
      const pending = onboardingTasks.filter(task => task.status === "PENDING");
      const inProgress = onboardingTasks.filter(task => task.status === "IN_PROGRESS");
      const completed = onboardingTasks.filter(task => task.status === "COMPLETED");
      return <section className="workspace-view">
        <div className="view-intro"><div><h2>{isEmployee ? "My onboarding checklist" : "Employee onboarding"}</h2><p>{isEmployee ? "Complete your assigned starter tasks and keep track of your progress." : "Give every new employee a clear, consistent start with assigned tasks and due dates."}</p></div><span className="demo-tag">NEW STARTER EXPERIENCE</span></div>
        <div className="view-summary"><div><span>Total tasks</span><strong>{onboardingTasks.length}</strong></div><div><span>Pending</span><strong>{pending.length}</strong></div><div><span>In progress</span><strong>{inProgress.length}</strong></div><div><span>Completed</span><strong>{completed.length}</strong></div></div>
        {!isEmployee && <form className="panel simple-panel onboarding-task-form" onSubmit={createOnboardingTask}>
          <div><h2>Assign an onboarding task</h2><p>Create a checklist item for an employee. Linked employees receive an in-app notification.</p></div>
          <label>Employee<select required value={onboardingEmployeeId} onChange={event=>setOnboardingEmployeeId(event.target.value)}><option value="">Select employee</option>{customPeople.filter(person=>person.id&&person.status!=="Terminated").map(person=><option key={person.id} value={person.id}>{person.name} — {person.department}</option>)}</select></label>
          <label>Task title<input required minLength={3} maxLength={160} value={onboardingTitle} onChange={event=>setOnboardingTitle(event.target.value)} placeholder="e.g. Complete workplace safety induction"/></label>
          <label>Description<textarea maxLength={1500} value={onboardingDescription} onChange={event=>setOnboardingDescription(event.target.value)} placeholder="Add instructions, resources or completion criteria."/></label>
          <label>Due date<input type="date" value={onboardingDueDate} onChange={event=>setOnboardingDueDate(event.target.value)}/></label>
          <button className="btn primary" type="submit" disabled={onboardingSaving||!onboardingEmployeeId||onboardingTitle.trim().length<3}>{onboardingSaving?"Assigning…":"Assign task"}</button>
        </form>}
        <div className="panel simple-panel">
          <div className="panel-title"><div><h2>{isEmployee ? "Your onboarding tasks" : "Onboarding task register"}</h2><p>{isEmployee ? "Update each task as you work through your induction." : "Track progress across employees and keep onboarding responsibilities visible."}</p></div></div>
          {onboardingLoading ? <div className="empty">Loading onboarding tasks…</div> : onboardingTasks.length===0 ? <div className="empty">No onboarding tasks yet. Assign the first checklist item above.</div> : <div className="table-scroll"><table><thead><tr>{!isEmployee&&<th>EMPLOYEE</th>}<th>TASK</th><th>DUE DATE</th><th>STATUS</th><th>ACTIONS</th></tr></thead><tbody>{onboardingTasks.map(task=><tr key={task.id}>{!isEmployee&&<td><div className="person"><EmployeeIdentity employee={task.employee} onClick={() => openEmployeeProfile(task.employee)} subtitle={task.employee.department} /></div></td>}<td><strong>{task.title}</strong><small>{task.description||"No additional instructions"}</small></td><td>{task.dueDate?new Date(task.dueDate).toLocaleDateString([],{day:"numeric",month:"short",year:"numeric"}):"—"}</td><td><span className={`onboarding-status onboarding-status-${task.status.toLowerCase().replace("_","-")}`}>{task.status.replace("_"," ")}</span></td><td><div className="onboarding-actions"><select aria-label={`Status for ${task.title}`} value={task.status} onChange={event=>void updateOnboardingTask(task,event.target.value as OnboardingTask["status"])}><option value="PENDING">Pending</option><option value="IN_PROGRESS">In progress</option><option value="COMPLETED">Completed</option></select>{!isEmployee&&<button className="text-action danger" onClick={()=>void deleteOnboardingTask(task)}>Remove</button>}</div></td></tr>)}</tbody></table></div>}
        </div>
      </section>;
    }
    if (active === "Performance") {
      const isEmployee = activeOrganization?.role === "EMPLOYEE";
      const activeGoals = performanceGoals.filter(goal => goal.status === "ACTIVE");
      const completedGoals = performanceGoals.filter(goal => goal.status === "COMPLETED");
      return <section className="workspace-view">
        <div className="view-intro"><div><h2>{isEmployee ? "My performance goals" : "Performance management"}</h2><p>{isEmployee ? "Track the goals agreed with your manager and keep your progress up to date." : "Set clear objectives, track progress and support employee development."}</p></div><span className="demo-tag">GOALS & DEVELOPMENT</span></div>
        <div className="view-summary"><div><span>Total goals</span><strong>{performanceGoals.length}</strong></div><div><span>In progress</span><strong>{activeGoals.length}</strong></div><div><span>Completed</span><strong>{completedGoals.length}</strong></div></div>
        <form className="panel simple-panel performance-goal-form" onSubmit={createPerformanceGoal}>
          <div><h2>{isEmployee ? "Add a personal goal" : "Create an employee goal"}</h2><p>{isEmployee ? "Add a goal you are working toward. Your workspace manager can see it." : "Assign a measurable objective to an employee in this workspace."}</p></div>
          {!isEmployee && <label>Employee<select required value={performanceEmployeeId} onChange={event=>setPerformanceEmployeeId(event.target.value)}><option value="">Select employee</option>{customPeople.filter(person=>person.id&&person.status!=="Terminated").map(person=><option key={person.id} value={person.id}>{person.name} — {person.department}</option>)}</select></label>}
          <label>Goal title<input required minLength={3} maxLength={160} value={performanceTitle} onChange={event=>setPerformanceTitle(event.target.value)} placeholder="e.g. Complete customer service training"/></label>
          <label>Description<textarea maxLength={1500} value={performanceDescription} onChange={event=>setPerformanceDescription(event.target.value)} placeholder="Describe the expected outcome or success measure."/></label>
          <label>Target date<input type="date" value={performanceDueDate} onChange={event=>setPerformanceDueDate(event.target.value)}/></label>
          <button className="btn primary" type="submit" disabled={performanceSaving||!performanceTitle.trim()||(!isEmployee&&!performanceEmployeeId)}>{performanceSaving?"Saving…":"Create goal"}</button>
        </form>
        {!isEmployee && <form className="panel simple-panel performance-review-form" onSubmit={publishPerformanceReview}>
          <div><h2>Publish a performance review</h2><p>Record a structured review and share it with an employee.</p></div>
          <label>Employee<select required value={reviewEmployeeId} onChange={event=>setReviewEmployeeId(event.target.value)}><option value="">Select employee</option>{customPeople.filter(person=>person.id&&person.status!=="Terminated").map(person=><option key={person.id} value={person.id}>{person.name} — {person.department}</option>)}</select></label>
          <label>Review period<input required maxLength={40} value={reviewPeriod} onChange={event=>setReviewPeriod(event.target.value)} placeholder="e.g. 2026 Q4"/></label>
          <label>Overall rating<select value={reviewRating} onChange={event=>setReviewRating(event.target.value)}><option value="1">1 — Needs significant improvement</option><option value="2">2 — Needs improvement</option><option value="3">3 — Meets expectations</option><option value="4">4 — Exceeds expectations</option><option value="5">5 — Outstanding</option></select></label>
          <label className="performance-review-wide">Review summary<textarea required minLength={10} maxLength={2000} value={reviewSummary} onChange={event=>setReviewSummary(event.target.value)} placeholder="Summarize performance during this review period."/></label>
          <label>Strengths<textarea maxLength={1500} value={reviewStrengths} onChange={event=>setReviewStrengths(event.target.value)} placeholder="Key strengths and achievements."/></label>
          <label>Development areas<textarea maxLength={1500} value={reviewImprovements} onChange={event=>setReviewImprovements(event.target.value)} placeholder="Areas for improvement and support."/></label>
          <label className="performance-review-wide">Goals for next period<textarea maxLength={1500} value={reviewNextGoals} onChange={event=>setReviewNextGoals(event.target.value)} placeholder="Suggested objectives for the next review period."/></label>
          <button className="btn primary" type="submit" disabled={reviewSaving||!reviewEmployeeId||reviewSummary.trim().length<10}>{reviewSaving?"Publishing…":"Publish review"}</button>
        </form>}
        <div className="panel simple-panel">
          <div className="panel-title"><div><h2>{isEmployee ? "My performance reviews" : "Published performance reviews"}</h2><p>{isEmployee ? "Reviews shared with your employee account." : "Published reviews are visible to the reviewed employee."}</p></div></div>
          {performanceReviews.length===0?<div className="empty">No performance reviews have been published yet.</div>:<div className="performance-review-list">{performanceReviews.map(review=><article className="performance-review-card" key={review.id}><div className="performance-goal-heading"><div><h3>{review.reviewPeriod}</h3><p>{isEmployee?"Your review":<EmployeeIdentity employee={review.employee} onClick={() => openEmployeeProfile(review.employee)} subtitle={review.employee.department} size="sm" />}</p></div><span className="performance-rating">{review.rating}/5</span></div><p>{review.summary}</p>{review.strengths&&<div><strong>Strengths</strong><p>{review.strengths}</p></div>}{review.improvements&&<div><strong>Development areas</strong><p>{review.improvements}</p></div>}{review.nextPeriodGoals&&<div><strong>Next-period goals</strong><p>{review.nextPeriodGoals}</p></div>}<small>Published {new Date(review.publishedAt).toLocaleDateString()}</small></article>)}</div>}
        </div>
        <div className="panel simple-panel">
          <div className="panel-title"><div><h2>{isEmployee ? "My goals" : "Team goals"}</h2><p>{isEmployee ? "Only goals linked to your employee record are displayed." : "Goals are visible only inside this organization workspace."}</p></div></div>
          {performanceLoading?<div className="empty">Loading performance goals…</div>:performanceGoals.length===0?<div className="empty">No performance goals yet. Create the first goal above.</div>:<div className="performance-goal-list">{performanceGoals.map(goal=><article className="performance-goal-card" key={goal.id}>
            <div className="performance-goal-heading"><div><h3>{goal.title}</h3><p>{isEmployee?"Your goal":goal.employee.name+" · "+goal.employee.department}</p></div><span className={"status "+(goal.status==="COMPLETED"?"active":goal.status==="CANCELLED"?"inactive":"on-leave")}><i/>{goal.status==="COMPLETED"?"Completed":goal.status==="CANCELLED"?"Cancelled":"In progress"}</span></div>
            {goal.description&&<p className="performance-goal-description">{goal.description}</p>}
            <div className="performance-goal-meta"><span>{goal.dueDate?"Target "+new Date(goal.dueDate).toLocaleDateString([], {day:"numeric",month:"short",year:"numeric",timeZone:"UTC"}):"No target date"}</span><strong>{goal.progress}%</strong></div>
            <div className="performance-progress"><span style={{width:goal.progress+"%"}}/></div>
            {goal.status!=="CANCELLED"&&<label className="performance-progress-control">Progress<input type="range" min="0" max="100" step="5" value={goal.progress} disabled={performanceProgressSavingId===goal.id} onChange={event=>void updatePerformanceProgress(goal,Number(event.target.value))}/></label>}
          </article>)}</div>}
        </div>
        <p className="demo-note"><ShieldCheck size={13}/> Goal creation, assignment and progress updates are organization-scoped and recorded in the audit log. Employees can update progress only on their own goals.</p>
      </section>;
    }
    if (active === "Documents") {
      const isEmployee = activeOrganization?.role === "EMPLOYEE";
      const canUploadDocuments = canManageAccounts;
      const categoryLabel = (category: string) => ({
        CONTRACT: "Employment contract",
        APPOINTMENT_LETTER: "Appointment letter",
        ID_DOCUMENT: "Identity document",
        CERTIFICATE: "Certificate",
        POLICY_ACKNOWLEDGEMENT: "Policy acknowledgement",
        OTHER: "Other",
      }[category] ?? category);
      const fileSizeLabel = (size: number) => size < 1024 * 1024 ? `${Math.max(1, Math.round(size / 1024))} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`;
      const expiryStatus = (item: EmployeeDocumentRecord) => {
        if (!item.expiresAt) return "NO_EXPIRY";
        const days = Math.ceil((Date.parse(item.expiresAt.slice(0, 10) + "T00:00:00Z") - Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z")) / 86400000);
        return days < 0 ? "EXPIRED" : days <= 30 ? "SOON" : days <= 90 ? "UPCOMING" : "VALID";
      };
      const expiredDocuments = employeeDocuments.filter(item => expiryStatus(item) === "EXPIRED");
      const expiringDocuments = employeeDocuments.filter(item => expiryStatus(item) === "SOON");
      const upcomingDocuments = employeeDocuments.filter(item => expiryStatus(item) === "UPCOMING");
      const filteredDocuments = employeeDocuments.filter(item => {
        const status = expiryStatus(item);
        const expiryMatches = documentExpiryFilter === "ALL" ||
          (documentExpiryFilter === "ACTION_REQUIRED" && ["EXPIRED", "SOON"].includes(status)) ||
          documentExpiryFilter === status;
        return expiryMatches && (documentCategoryFilter === "ALL" || item.category === documentCategoryFilter) &&
          [item.title, item.fileName, item.employee.name, item.employee.email, item.employee.department].some(value => value.toLowerCase().includes(documentSearch.trim().toLowerCase()));
      });
      return <section className="workspace-view">
        <div className="view-intro"><div><h2>{isEmployee ? "My documents" : "Employee documents"}</h2><p>{isEmployee ? "Access documents shared with you by your HR team." : "Keep employment records organized and securely linked to each employee."}</p></div><span className="demo-tag">{isEmployee ? "PRIVATE EMPLOYEE ACCESS" : "HR DOCUMENT VAULT"}</span></div>
        <div className="view-summary"><div><span>Documents</span><strong>{employeeDocuments.length}</strong></div><div><span>Expired</span><strong>{expiredDocuments.length}</strong></div><div><span>Due within 30 days</span><strong>{expiringDocuments.length}</strong></div><div><span>Due in 31–90 days</span><strong>{upcomingDocuments.length}</strong></div></div>
        {(expiredDocuments.length > 0 || expiringDocuments.length > 0 || upcomingDocuments.length > 0) && <div className="panel document-expiry-alert"><strong>Document renewal alerts</strong><p>{expiredDocuments.length} expired, {expiringDocuments.length} due within 30 days and {upcomingDocuments.length} due in the following 60 days. Review renewal requirements before documents lapse.</p><div>{[...expiredDocuments,...expiringDocuments,...upcomingDocuments].slice(0,8).map(item=><span key={item.id}>{item.title} — {item.employee.name} ({expiryStatus(item)==="EXPIRED"?"Expired":expiryStatus(item)==="SOON"?"Due soon":"Due "+new Date(item.expiresAt!).toLocaleDateString([], {day:"numeric",month:"short",year:"numeric"})})</span>)}</div><button className="btn secondary" onClick={()=>{setDocumentExpiryFilter("ACTION_REQUIRED");setDocumentSearch("");setDocumentCategoryFilter("ALL");}}>View documents needing action</button></div>}
        {canUploadDocuments && <div className="panel simple-panel">
          <div className="panel-title"><div><h2>Upload a document</h2><p>Attach a private record to an employee profile. Supported: PDF, JPG, PNG, DOCX and TXT.</p></div></div>
          <form className="document-upload-form" onSubmit={uploadEmployeeDocument}>
            <label>Employee<select required value={documentEmployeeId} onChange={event=>setDocumentEmployeeId(event.target.value)}><option value="">Select employee</option>{customPeople.filter(person=>person.id).map(person=><option key={person.id} value={person.id}>{person.name} — {person.department}</option>)}</select></label>
            <label>Document title<input required minLength={2} maxLength={160} value={documentTitle} onChange={event=>setDocumentTitle(event.target.value)} placeholder="e.g. Signed employment contract"/></label>
            <label>Expiry date (optional)<input type="date" value={documentExpiresAt} onChange={event=>setDocumentExpiresAt(event.target.value)}/></label>
            <label>Category<select value={documentCategory} onChange={event=>setDocumentCategory(event.target.value)}><option value="CONTRACT">Employment contract</option><option value="APPOINTMENT_LETTER">Appointment letter</option><option value="ID_DOCUMENT">Identity document</option><option value="CERTIFICATE">Certificate</option><option value="POLICY_ACKNOWLEDGEMENT">Policy acknowledgement</option><option value="OTHER">Other</option></select></label>
            <label>Choose file<input id="employee-document-file" type="file" required accept=".pdf,.jpg,.jpeg,.png,.docx,.txt,application/pdf,image/jpeg,image/png,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain" onChange={event=>setDocumentFile(event.target.files?.[0]??null)}/></label>
            <div className="document-upload-footer"><small>{documentFile ? `${documentFile.name} · ${fileSizeLabel(documentFile.size)}` : "Maximum file size: 4 MB. Files are private to this workspace."}</small><button className="btn primary" type="submit" disabled={documentSaving||!documentEmployeeId||!documentTitle.trim()||!documentFile}>{documentSaving?"Uploading…":"Upload document"}</button></div>
          </form>
        </div>}
        <div className="panel simple-panel">
          <div className="panel-title"><div><h2>{isEmployee ? "Documents shared with me" : "Document register"}</h2><p>{isEmployee ? "Only documents assigned to your linked employee record appear here." : "Files are only visible to HR, administrators, owners and the employee they belong to."}</p></div></div>
          <div className="document-filters"><label className="document-search"><Search size={15}/><input type="search" value={documentSearch} onChange={event=>setDocumentSearch(event.target.value)} placeholder={isEmployee ? "Search my documents" : "Search title, file or employee"}/></label><label className="document-category-filter"><span>Category</span><select value={documentCategoryFilter} onChange={event=>setDocumentCategoryFilter(event.target.value)}><option value="ALL">All categories</option><option value="CONTRACT">Employment contracts</option><option value="APPOINTMENT_LETTER">Appointment letters</option><option value="ID_DOCUMENT">Identity documents</option><option value="CERTIFICATE">Certificates</option><option value="POLICY_ACKNOWLEDGEMENT">Policy acknowledgements</option><option value="OTHER">Other</option></select></label><label className="document-category-filter"><span>Expiry</span><select value={documentExpiryFilter} onChange={event=>setDocumentExpiryFilter(event.target.value)}><option value="ALL">All expiry dates</option><option value="ACTION_REQUIRED">Needs action</option><option value="EXPIRED">Expired</option><option value="SOON">Due within 30 days</option><option value="UPCOMING">Due in 31–90 days</option><option value="VALID">Valid / later</option><option value="NO_EXPIRY">No expiry date</option></select></label><span className="document-result-count">{filteredDocuments.length} of {employeeDocuments.length} documents</span></div>
          {documentsLoading ? <div className="empty">Loading documents…</div> : <div className="table-scroll"><table><thead><tr><th>DOCUMENT</th>{!isEmployee&&<th>EMPLOYEE</th>}<th>CATEGORY</th><th>EXPIRY / RENEWAL</th><th>FILE</th><th>UPLOADED</th><th>ACTION</th></tr></thead><tbody>{filteredDocuments.map(item=><tr key={item.id}><td><div className="person"><span className="avatar avatar-blue"><FileText size={16}/></span><span><strong>{item.title}</strong><small>{item.fileName}</small></span></div></td>{!isEmployee&&<td><div className="person"><EmployeeIdentity employee={item.employee} onClick={() => openEmployeeProfile(item.employee)} subtitle={item.employee.department} /></div></td>}<td>{categoryLabel(item.category)}</td><td><div className="document-expiry-cell">{item.expiresAt ? <><span className={`status ${expiryStatus(item)==="EXPIRED"?"rejected":expiryStatus(item)==="SOON"?"pending":"approved"}`}><i/>{expiryStatus(item)==="EXPIRED"?"Expired":expiryStatus(item)==="SOON"?"Due soon":"Valid"}</span><small>{new Date(item.expiresAt).toLocaleDateString([], {day:"numeric",month:"short",year:"numeric",timeZone:"UTC"})}</small></> : <span className="muted">No expiry date</span>}{canUploadDocuments&&<div className="document-expiry-edit"><input aria-label={`Expiry date for ${item.title}`} type="date" value={documentExpiryEdits[item.id] ?? (item.expiresAt ? item.expiresAt.slice(0,10) : "")} onChange={event=>setDocumentExpiryEdits(current=>({...current,[item.id]:event.target.value}))}/><button className="btn secondary" disabled={documentExpirySavingId===item.id} onClick={()=>void saveDocumentExpiry(item)}>{documentExpirySavingId===item.id?"Saving…":"Save"}</button></div>}</div></td><td>{fileSizeLabel(item.sizeBytes)}</td><td>{new Date(item.createdAt).toLocaleDateString([], {day:"numeric",month:"short",year:"numeric"})}</td><td><div className="table-actions"><button className="btn secondary" onClick={()=>void downloadEmployeeDocument(item)}><Download size={14}/> Download</button>{canUploadDocuments&&<button className="btn secondary" onClick={()=>void deleteEmployeeDocument(item)}><X size={14}/> Delete</button>}</div></td></tr>)}</tbody></table>{filteredDocuments.length===0&&<div className="empty">{employeeDocuments.length===0?(isEmployee?"No documents have been shared with you yet.":"No employee documents have been uploaded yet."):"No documents match your search or category filter."}</div>}</div>}
        </div>
        <small className="demo-note"><ShieldCheck size={13}/> Documents are served through authenticated, organization-scoped endpoints. Uploads and downloads are recorded in the audit log.</small>
      </section>;
    }
    if (active === "Recruitment") return <Suspense fallback={<div className="panel simple-panel">Loading section…</div>}><RecruitmentSection organizationId={activeOrganization?.id} organizationSlug={activeOrganization?.slug} role={activeOrganization?.role}/></Suspense>;
    if (active === "Probation") return <Suspense fallback={<div className="panel simple-panel">Loading probation reviews…</div>}><ProbationSection organizationId={activeOrganization?.id} role={activeOrganization?.role}/></Suspense>;
    if (active === "Contract renewals") return <Suspense fallback={<div className="panel simple-panel">Loading contract renewals…</div>}><ContractRenewalsSection organizationId={activeOrganization?.id}/></Suspense>;
    if (active === "Shifts & Timesheets") return <Suspense fallback={<div className="panel simple-panel">Loading section…</div>}><ShiftsSection organizationId={activeOrganization?.id} role={activeOrganization?.role} timesheetsEnabled={entitlementInfo?.featureAccess.timesheets === true} onOpenEmployeeProfile={openEmployeeProfile}/></Suspense>;
    if (active === "Employee access") return activeOrganization?.id ? <Suspense fallback={<div className="panel simple-panel">Loading employee access…</div>}><EmployeeAccessSection organizationId={activeOrganization.id}/></Suspense> : null;
    if (active === "Employees") return <section className="panel workspace-view"><div className="panel-title"><div><h2>Employee directory</h2><p>Manage employee profiles, leadership assignments and employment lifecycle.</p></div><div className="directory-actions"><button className="btn secondary" onClick={()=>setDirectoryView(current=>current==="TABLE"?"CARDS":"TABLE")}>{directoryView==="TABLE"?"Card view":"Table view"}</button><button className="btn secondary" onClick={exportEmployeeDirectory} disabled={allPeople.length===0}><Download size={15}/> Export CSV</button>{canManageAccounts && <><label className="btn secondary" style={{cursor:"pointer"}}>{employeeImportBusy?"Importing…":"Import CSV"}<input type="file" accept=".csv,text/csv" disabled={employeeImportBusy} style={{display:"none"}} onChange={event=>{const file=event.target.files?.[0];if(file)void importEmployeeCsv(file);event.currentTarget.value="";}}/></label><button className="btn primary" onClick={() => setShowAdd(true)}><Plus size={15}/> Add employee</button></>}</div></div><div className="view-summary"><div><span>Employees shown</span><strong>{allPeople.length}</strong></div><div><span>Departments</span><strong>{new Set(allPeople.map(p => p.department)).size}</strong></div><div><span>Active workforce</span><strong>{customPeople.filter(p => p.status === "Active").length}</strong></div></div><div className="employee-directory-filters"><input aria-label="Search employees" placeholder="Search name, email, title or manager…" value={search} onChange={event=>setSearch(event.target.value)}/><select aria-label="Filter by status" value={employeeStatusFilter} onChange={event=>setEmployeeStatusFilter(event.target.value)}><option value="ALL">All statuses</option><option value="ACTIVE">Active</option><option value="ON_LEAVE">On leave</option><option value="INACTIVE">Inactive</option><option value="TERMINATED">Terminated</option></select><select aria-label="Filter by department" value={employeeDepartmentFilter} onChange={event=>setEmployeeDepartmentFilter(event.target.value)}><option value="ALL">All departments</option>{[...new Set(customPeople.map(person=>person.department))].sort().map(department=><option key={department} value={department}>{department}</option>)}</select><select aria-label="Filter by employment type" value={employeeTypeFilter} onChange={event=>setEmployeeTypeFilter(event.target.value)}><option value="ALL">All employment types</option>{["FULL_TIME","PART_TIME","CONTRACT","TEMPORARY","INTERN","CASUAL"].map(type=><option key={type} value={type}>{type.replace("_"," ")}</option>)}</select><select aria-label="Filter by manager" value={employeeManagerFilter} onChange={event=>setEmployeeManagerFilter(event.target.value)}><option value="ALL">All reporting lines</option><option value="UNASSIGNED">No manager assigned</option>{customPeople.filter(person=>customPeople.some(candidate=>candidate.managerEmployeeId===person.id)).map(manager=><option key={manager.id} value={manager.id}>{manager.name}</option>)}</select><select aria-label="Filter by leadership" value={employeeLeadershipFilter} onChange={event=>setEmployeeLeadershipFilter(event.target.value)}><option value="ALL">All roles</option><option value="LEADERS">All leaders</option><option value="DEPARTMENT_HEADS">Department heads</option><option value="WORKSPACE_ADMINS">Workspace administrators</option></select><button className="btn secondary" onClick={()=>{setSearch("");setEmployeeStatusFilter("ALL");setEmployeeDepartmentFilter("ALL");setEmployeeTypeFilter("ALL");setEmployeeManagerFilter("ALL");setEmployeeLeadershipFilter("ALL");}}>Clear filters</button></div>{directoryView==="TABLE"?<div className="table-scroll"><table><thead><tr><th>EMPLOYEE</th><th>DEPARTMENT</th><th>EMPLOYMENT</th><th>LIFECYCLE</th><th>ACCOUNT ACCESS</th><th/></tr></thead><tbody>{allPeople.map(p=>{const isHead=managedDepartments.some(department=>department.headEmployee?.id===p.id);const leadership=[p.accountRole&&p.accountRole!=="EMPLOYEE"?p.accountRole.replace("_"," "):"",isHead?"Department head":""].filter(Boolean);const lifecycle=p.status==="Terminated"?"Exited":p.status==="On leave"?"On leave":p.probationEndDate&&new Date(p.probationEndDate)>=new Date()?"On probation":p.contractEndDate&&new Date(p.contractEndDate)<new Date()?"Contract overdue":p.contractEndDate&&new Date(p.contractEndDate).getTime()-Date.now()<30*86400000?"Contract ending soon":"Active employment";return <tr key={p.id??p.name}><td><div className="person"><EmployeeIdentity employee={p} onClick={()=>setViewingEmployee(p)} subtitle={p.role+" · "+p.department}/>{leadership.length>0&&<div className="employee-leadership-tags">{leadership.map(tag=><span key={tag}>{tag}</span>)}</div>}</div></td><td>{p.department}<small>{p.managerName?"Reports to "+p.managerName:"No reporting manager"}</small></td><td>{(p.employmentType??"FULL_TIME").replace("_"," ")}<small>{p.employmentStartDate?"Started "+new Date(p.employmentStartDate).toLocaleDateString():"Start date not set"}</small></td><td><span className="employee-lifecycle-tag">{lifecycle}</span><small>{p.contractEndDate?"Contract: "+new Date(p.contractEndDate).toLocaleDateString():p.probationEndDate?"Probation: "+new Date(p.probationEndDate).toLocaleDateString():""}</small></td><td>{p.accountLinked?<div className="account-access"><span className="status active"><i/>Linked</span>{canManageAccounts&&<select aria-label={`Role for ${p.name}`} value={p.accountRole??"EMPLOYEE"} onChange={e=>void changeEmployeeRole(p,e.target.value)}><option value="EMPLOYEE">Employee</option><option value="MANAGER">Manager</option>{["OWNER","ADMIN"].includes(activeOrganization?.role??"")&&<option value="HR_MANAGER">HR manager</option>}{activeOrganization?.role==="OWNER"&&<option value="ADMIN">Administrator</option>}</select>}</div>:canManageAccounts?<button className="btn secondary invite-btn" disabled={invitationBusyId===p.id} onClick={()=>void inviteEmployee(p)}>{invitationBusyId===p.id?"Creating…":"Invite to Nexora"}</button>:<span className="muted">Not linked</span>}</td><td>{canManageAccounts&&<button className="icon-btn" aria-label={"Edit "+p.name} title="Edit employee" onClick={()=>openEmployeeEditor(p)}><MoreHorizontal size={17}/></button>}</td></tr>})}</tbody></table>{allPeople.length===0&&<div className="empty">No employees match the selected filters.</div>}</div>:<div className="employee-profile-card-grid">{allPeople.map(p=>{const isHead=managedDepartments.some(department=>department.headEmployee?.id===p.id);return <article className="employee-directory-card" key={p.id??p.name}><div className="employee-directory-card-top"><EmployeeIdentity employee={p} onClick={()=>setViewingEmployee(p)} subtitle={p.role}/><span className={"status "+p.status.toLowerCase().replace(" ","-")}>{p.status}</span></div><p>{p.department} · {(p.employmentType??"FULL_TIME").replace("_"," ")}</p><div className="employee-card-tags">{p.accountRole&&p.accountRole!=="EMPLOYEE"&&<span>{p.accountRole.replace("_"," ")}</span>}{isHead&&<span>Department head</span>}<span>{p.managerName?"Manager: "+p.managerName:"No manager"}</span></div><small>{p.employmentStartDate?"Started "+new Date(p.employmentStartDate).toLocaleDateString():"Start date not set"}{p.contractEndDate?" · Contract ends "+new Date(p.contractEndDate).toLocaleDateString():""}</small><button className="btn secondary" onClick={()=>setViewingEmployee(p)}>View employee profile</button></article>})}{allPeople.length===0&&<div className="empty">No employees match the selected filters.</div>}</div>}<p className="demo-banner"><ShieldCheck size={15}/>{employeeLoading?"Loading organization employee records…":allPeople.length?"Directory filters, leadership indicators and employment dates are based on saved employee records.":"No employee records match your filters. Clear filters or add an employee."}</p><p className="muted">CSV import columns: name, email, jobTitle, department. Optional: phone, workLocation, employmentType, employmentStartDate, contractEndDate, probationEndDate. Maximum 250 rows per import.</p></section>;
    if (active === "Departments") { const canEditDepartment = (department: Department) => canManageDepartments || (!!user?.email && department.headEmployee?.email?.toLowerCase() === user.email.toLowerCase()); return <section className="workspace-view">
      <div className="view-intro"><div><h2>Department management</h2><p>Create departments, assign department heads, and manage team membership.</p></div>{canManageDepartments && <button className="btn primary" onClick={() => openDepartmentEditor()}><Plus size={15}/> Create department</button>}</div>
      <div className="view-summary"><div><span>Total departments</span><strong>{managedDepartments.length}</strong></div><div><span>Employees assigned</span><strong>{customPeople.filter(person => person.department && person.department !== "Unassigned").length}</strong></div><div><span>Without a department head</span><strong>{managedDepartments.filter(department => !department.headEmployee).length}</strong></div></div>
      {departmentLoading ? <div className="panel simple-panel">Loading department records…</div> : managedDepartments.length === 0 ? <div className="panel simple-panel"><h2>No departments yet</h2><p>Create your first department. Existing employee department names are retained when the database migration runs.</p>{canManageDepartments && <button className="btn primary" onClick={() => openDepartmentEditor()}><Plus size={15}/> Create department</button>}</div> : <div className="department-grid">{managedDepartments.map((department, index) => {
        const palette = ["#2563eb", "#16a36a", "#60a5fa", "#34a853", "#173b70", "#73c9a0"];
        const color = palette[index % palette.length];
        return <article className="panel department-card" key={department.id}>
          <span className="department-symbol" style={{background: color + "20", color}}>{department.profileImageData ? <img src={department.profileImageData} alt="" /> : <Building2 size={20}/>}</span>
          <h3>{department.name}</h3><div className="department-count">{department.employeeCount}<span> people</span></div>
          <p>{department.description || "No department description yet."}</p>
          <div className="department-meta"><span>{department.headEmployee ? <EmployeeIdentity employee={department.headEmployee} onClick={() => department.headEmployee && openEmployeeProfile(department.headEmployee)} subtitle={"Department head · " + department.name} size="sm" /> : "No department head assigned"}</span><button onClick={() => setSelectedDepartment(department)}>View members <ArrowUpRight size={13}/></button></div>
          <div className="department-meta">{canEditDepartment(department) && <button onClick={() => openDepartmentEditor(department)}>Edit department <Settings2 size={13}/></button>}{canManageDepartments && <button className="department-dismiss" onClick={() => void dismissDepartment(department)}>Dismiss department <X size={13}/></button>}</div>
        </article>;
      })}</div>}
      {selectedDepartment && <div className="panel simple-panel"><div className="panel-title"><div><h2>{selectedDepartment.name} members</h2><p>{selectedDepartment.description || "Department member directory."}</p></div><button className="btn secondary" onClick={() => setSelectedDepartment(null)}>Close</button></div>{selectedDepartment.announcements?.length ? <div className="department-announcements">{selectedDepartment.announcements.map(item=><article key={item.id}><strong>{item.title}</strong><small>{item.author.name} · {new Date(item.createdAt).toLocaleString()}</small><p>{item.message}</p></article>)}</div> : <p className="muted">No announcements yet.</p>}{canEditDepartment(selectedDepartment) && <form className="department-announcement-form" onSubmit={event=>{event.preventDefault();void publishDepartmentAnnouncement(selectedDepartment)}}><h3>Publish department announcement</h3><input required minLength={3} maxLength={120} value={departmentAnnouncementTitle} onChange={event=>setDepartmentAnnouncementTitle(event.target.value)} placeholder="Announcement title"/><textarea required minLength={3} maxLength={5000} value={departmentAnnouncementMessage} onChange={event=>setDepartmentAnnouncementMessage(event.target.value)} placeholder="Write an update for department members…"/><button className="btn primary" type="submit">Publish announcement</button></form>}<div className="table-scroll"><table><thead><tr><th>EMPLOYEE</th><th>JOB TITLE</th><th>STATUS</th><th>EMAIL</th>{canEditDepartment(selectedDepartment)&&<th>ACTION</th>}{canManageDepartments&&<th>TRANSFER</th>}</tr></thead><tbody>{selectedDepartment.employees.map(employee => <tr key={employee.id}><td><EmployeeIdentity employee={employee} onClick={() => openEmployeeProfile(employee)} subtitle={employee.jobTitle} size="sm" /></td><td>{employee.jobTitle}</td><td>{employee.status.replace("_", " ")}</td><td>{employee.email}</td>{canEditDepartment(selectedDepartment)&&<td><button className="btn secondary" onClick={()=>{if(canManageDepartments){openEmployeeProfile(employee);}else{const name=window.prompt("Employee name",employee.name);if(name===null)return;const jobTitle=window.prompt("Job title",employee.jobTitle);if(jobTitle===null)return;void apiRequest("/api/departments/"+selectedDepartment.id+"/employees/"+employee.id,{method:"PATCH",body:JSON.stringify({name:name.trim(),jobTitle:jobTitle.trim()})},activeOrganization?.id).then(()=>loadDepartments()).then(()=>setNotice("Department member updated.")).catch(error=>setNotice(error instanceof Error?error.message:"Employee details could not be updated."));}}}>Edit member</button></td>}{canManageDepartments&&<td><div className="department-transfer"><select aria-label={"Transfer "+employee.name} value={departmentTransferTargets[employee.id]??""} onChange={event=>setDepartmentTransferTargets(current=>({...current,[employee.id]:event.target.value}))}><option value="">Move to…</option>{managedDepartments.filter(item=>item.id!==selectedDepartment.id).map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select><button className="btn secondary" disabled={!departmentTransferTargets[employee.id]} onClick={()=>void transferDepartmentEmployee(selectedDepartment,employee.id)}>Move</button></div></td>}</tr>)}</tbody></table>{selectedDepartment.employees.length === 0 && <div className="empty">No employees are assigned to this department yet.</div>}</div></div>}
    </section>; }
    if (active === "Attendance") {
      const activeEmployees = customPeople.filter(person => person.id && person.status === "Active");
      const checkedIn = attendanceRecords.filter(record => record.checkInAt);
      const checkedOut = attendanceRecords.filter(record => record.checkOutAt);
      const pending = checkedIn.filter(record => !record.checkOutAt);
      const recordedIds = new Set(attendanceRecords.map(record => record.employee.id));
      const selectedAttendance = attendanceRecords.find(record => record.employee.id === attendanceEmployeeId);
      const currentAttendance = activeOrganization?.role === "EMPLOYEE" ? attendanceRecords[0] : selectedAttendance;
      const notRecorded = activeEmployees.filter(person => !recordedIds.has(person.id!));
      const canRecord = ["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(activeOrganization?.role ?? "");
      const formatTime = (value: string | null) => value ? new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—";
      return <section className="workspace-view">
        <div className="view-intro"><div><h2>{activeOrganization?.role === "EMPLOYEE" ? "My attendance" : "Attendance management"}</h2><p>{activeOrganization?.role === "EMPLOYEE" ? "View your daily attendance and record your own work hours." : "Record employee check-ins and check-outs and review daily attendance."}</p></div>{activeOrganization?.role !== "EMPLOYEE" && <label className="attendance-date">Attendance date<input type="date" value={attendanceDate} onChange={event => setAttendanceDate(event.target.value)}/></label>}</div>
        <div className="view-summary attendance-summary">{activeOrganization?.role === "EMPLOYEE" ? <><div><span>Today</span><strong>{attendanceRecords.length ? "Recorded" : "Not started"}</strong></div><div><span>Check in</span><strong>{formatTime(attendanceRecords[0]?.checkInAt ?? null)}</strong></div><div><span>Check out</span><strong>{formatTime(attendanceRecords[0]?.checkOutAt ?? null)}</strong></div></> : <><div><span>Active employees</span><strong>{activeEmployees.length}</strong></div><div><span>Checked in</span><strong>{checkedIn.length}</strong></div><div><span>Checked out</span><strong>{checkedOut.length}</strong></div><div><span>Currently working</span><strong>{pending.length}</strong></div></>}</div>
        {(canRecord || activeOrganization?.role === "EMPLOYEE") && attendanceDate === attendanceToday && <div className="panel simple-panel attendance-entry"><div><h2>{activeOrganization?.role === "EMPLOYEE" ? "Today’s time clock" : "Record attendance"}</h2><p>{activeOrganization?.role === "EMPLOYEE" ? "Record your own check-in and check-out for today." : "Select an employee to record their attendance for today."}</p></div>{canRecord && <label>Employee<select value={attendanceEmployeeId} onChange={event => setAttendanceEmployeeId(event.target.value)}><option value="">Select an employee</option>{activeEmployees.map(person => <option key={person.id} value={person.id}>{person.name} — {person.department}</option>)}</select></label>}<label>Note (optional)<input value={attendanceNote} onChange={event => setAttendanceNote(event.target.value)} placeholder="e.g. Site visit, approved late arrival"/></label><button className="btn primary" disabled={(canRecord && !attendanceEmployeeId) || attendanceSaving || !!currentAttendance?.checkOutAt || !customPeople[0]?.id} onClick={() => void recordAttendance(currentAttendance?.checkInAt ? "check-out" : "check-in", canRecord ? attendanceEmployeeId : customPeople[0]?.id ?? "")}>{attendanceSaving ? "Saving…" : currentAttendance?.checkOutAt ? "Already checked out" : currentAttendance?.checkInAt ? "Check out" : "Check in"}</button></div>}
        {activeOrganization?.role === "EMPLOYEE" && <div className="panel simple-panel"><div className="panel-title"><div><h2>My attendance history</h2><p>Your attendance records for the selected month. Only your own records are shown.</p></div><label className="attendance-date">Month<input type="month" value={attendanceHistoryMonth} onChange={event=>setAttendanceHistoryMonth(event.target.value)}/></label></div><div className="view-summary attendance-summary"><div><span>Days recorded</span><strong>{myAttendanceHistory.length}</strong></div><div><span>Completed days</span><strong>{myAttendanceHistory.filter(record=>record.checkInAt&&record.checkOutAt).length}</strong></div><div><span>Still open</span><strong>{myAttendanceHistory.filter(record=>record.checkInAt&&!record.checkOutAt).length}</strong></div></div>{attendanceHistoryLoading?<div className="empty">Loading your attendance history…</div>:<div className="table-scroll"><table><thead><tr><th>DATE</th><th>CHECK IN</th><th>CHECK OUT</th><th>STATUS</th><th>NOTE</th></tr></thead><tbody>{myAttendanceHistory.map(record=><tr key={record.id}><td>{new Date(record.date).toLocaleDateString([], {day:"numeric",month:"short",year:"numeric",timeZone:"UTC"})}</td><td>{formatTime(record.checkInAt)}</td><td>{formatTime(record.checkOutAt)}</td><td><span className={"status "+(record.checkOutAt?"active":"on-leave")}><i/>{record.checkOutAt?"Completed":record.checkInAt?"In progress":"No check-in"}</span></td><td>{record.note||"—"}</td></tr>)}</tbody></table>{myAttendanceHistory.length===0&&<div className="empty">No attendance records were found for this month.</div>}</div>}</div>}<div className="panel simple-panel"><div className="panel-title"><div><h2>Daily attendance register</h2><p>Records for {attendanceDate}. All times are displayed in your browser's local timezone.</p></div></div>
          {attendanceLoading ? <div className="empty">Loading attendance records…</div> : <div className="table-scroll"><table><thead><tr><th>EMPLOYEE</th><th>DEPARTMENT</th><th>CHECK IN</th><th>CHECK OUT</th><th>STATUS</th><th>ACTION</th></tr></thead><tbody>{attendanceRecords.map(record => <tr key={record.id}><td><EmployeeIdentity employee={record.employee} onClick={() => openEmployeeProfile(record.employee)} subtitle={record.employee.jobTitle} size="sm" /></td><td>{record.employee.department}</td><td>{formatTime(record.checkInAt)}</td><td>{formatTime(record.checkOutAt)}</td><td><span className={"status " + (record.checkOutAt ? "active" : "on-leave")}><i/>{record.checkOutAt ? "Completed" : "Working"}</span></td><td>{canRecord ? <div className="table-actions">{attendanceDate === attendanceToday && !record.checkOutAt && <button className="btn secondary" disabled={attendanceSaving} onClick={() => void recordAttendance("check-out", record.employee.id)}>Check out</button>}<button className="btn secondary" onClick={() => openAttendanceEditor(record)}>Adjust</button></div> : "—"}</td></tr>)}</tbody></table>{attendanceRecords.length === 0 && <div className="empty">No attendance has been recorded for this date.</div>}</div>}
        </div>
        {attendanceDate === attendanceToday && notRecorded.length > 0 && <div className="panel simple-panel"><h2>Not yet checked in</h2><p>{notRecorded.length} active employee{notRecorded.length === 1 ? "" : "s"} without an attendance record today.</p><div className="attendance-pending">{notRecorded.map(person=><span key={person.id}>{person.name}</span>)}</div></div>}
      </section>;
    }
    if (active === "Leave management") {
      const canReviewLeave = ["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(activeOrganization?.role ?? "");
      const isEmployee = activeOrganization?.role === "EMPLOYEE";
      if (!canReviewLeave && !isEmployee) return <section className="workspace-view"><div className="view-intro"><div><h2>Leave management</h2><p>Leave request access is managed by your workspace HR team.</p></div></div><div className="panel simple-panel"><h2>Leave access unavailable</h2><p>Your workspace role does not have access to leave management.</p></div></section>;
      const pendingLeave = leaveRequests.filter(request => request.status === "PENDING");
      const approvedLeave = leaveRequests.filter(request => request.status === "APPROVED");
      const calendarDate = new Date(leaveCalendarMonth + "-01T12:00:00");
      const calendarMonthLabel = calendarDate.toLocaleDateString([], { month: "long", year: "numeric" });
      const calendarFirstDay = new Date(calendarDate.getFullYear(), calendarDate.getMonth(), 1);
      const calendarGridStart = new Date(calendarFirstDay);
      calendarGridStart.setDate(calendarFirstDay.getDate() - ((calendarFirstDay.getDay() + 6) % 7));
      const calendarDays = Array.from({ length: 42 }, (_, index) => {
        const day = new Date(calendarGridStart);
        day.setDate(calendarGridStart.getDate() + index);
        const key = day.getFullYear() + "-" + String(day.getMonth()+1).padStart(2,"0") + "-" + String(day.getDate()).padStart(2,"0");
        return { date: day, key, inMonth: day.getMonth() === calendarDate.getMonth() };
      });
      const moveLeaveCalendar = (offset: number) => {
        const next = new Date(calendarDate.getFullYear(), calendarDate.getMonth() + offset, 1);
        setLeaveCalendarMonth(next.getFullYear() + "-" + String(next.getMonth()+1).padStart(2,"0"));
        setLeaveYear(next.getFullYear());
      };
      const leaveTypeLabel = (type: string) => ({ ANNUAL: "Annual", SICK: "Sick", PERSONAL: "Personal", MATERNITY: "Maternity", PATERNITY: "Paternity", UNPAID: "Unpaid", OTHER: "Other" }[type] ?? type);
      const dateLabel = (value: string) => new Date(value).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
      return <section className="workspace-view">
        <div className="view-intro"><div><h2>{isEmployee ? "My leave" : "Leave management"}</h2><p>{isEmployee ? "Submit time-off requests and track their approval status." : "Submit employee leave requests and manage approval decisions."}</p></div><span className="demo-tag">{isEmployee ? "MY REQUESTS" : "WORKSPACE RECORDS"}</span></div>
        <div className="view-summary"><div><span>Total requests</span><strong>{leaveRequests.length}</strong></div><div><span>Awaiting review</span><strong>{pendingLeave.length}</strong></div><div><span>Approved</span><strong>{approvedLeave.length}</strong></div></div>
        <div className="panel simple-panel leave-calendar-panel">
          <div className="panel-title"><div><h2>{isEmployee ? "My leave calendar" : "Team leave calendar"}</h2><p>Approved leave and workspace public holidays for the selected month.</p></div><div className="leave-calendar-controls"><button className="btn secondary" onClick={()=>moveLeaveCalendar(-1)} aria-label="Previous month">‹</button><strong>{calendarMonthLabel}</strong><button className="btn secondary" onClick={()=>moveLeaveCalendar(1)} aria-label="Next month">›</button><button className="btn secondary" onClick={()=>{const now=new Date();setLeaveCalendarMonth(now.toISOString().slice(0,7));setLeaveYear(now.getFullYear());}}>Today</button></div></div>
          <div className="leave-calendar-grid leave-calendar-weekdays">{["Mon","Tue","Wed","Thu","Fri","Sat","Sun"].map(day=><div key={day}>{day}</div>)}</div>
          <div className="leave-calendar-grid">{calendarDays.map(day=>{
            const dayRequests=approvedLeave.filter(request=>request.startDate.slice(0,10)<=day.key&&request.endDate.slice(0,10)>=day.key);
            const dayHolidays=publicHolidays.filter(holiday=>holiday.date.slice(0,10)===day.key);
            return <div key={day.key} className={"leave-calendar-day"+(!day.inMonth?" outside":"")+(day.key===new Date().toISOString().slice(0,10)?" today":"")}>
              <span className="leave-calendar-date">{day.date.getDate()}</span>
              {dayHolidays.map(holiday=><span key={holiday.id} className="leave-calendar-event holiday" title={holiday.name}>{holiday.name}</span>)}
              {dayRequests.slice(0,2).map(request=><span key={request.id} className="leave-calendar-event approved" title={request.employee.name + " — " + leaveTypeLabel(request.type)}>{request.employee.name.split(" ")[0]}{!isEmployee&&request.employee.department?" · "+request.employee.department:""}</span>)}
              {dayRequests.length>2&&<small className="leave-calendar-more">+{dayRequests.length-2} more</small>}
            </div>;
          })}</div>
          <div className="leave-calendar-legend"><span><i className="holiday-dot"/> Public holiday</span><span><i className="approved-dot"/> Approved leave</span></div>
        </div>
        <div className="panel simple-panel">
          <div className="panel-title"><div><h2>{isEmployee ? "My leave balance" : "Leave balances"}</h2><p>Approved working days used exclude weekends and the workspace holiday calendar. Pending requests are shown separately.</p></div><label>Year<select value={leaveYear} onChange={event=>setLeaveYear(Number(event.target.value))}>{[new Date().getFullYear()-1,new Date().getFullYear(),new Date().getFullYear()+1].map(year=><option key={year} value={year}>{year}</option>)}</select></label></div>
          {leaveBalances.length===0?<div className="empty">No active employee leave balances or leave policies are configured for {leaveYear}.</div>:leaveBalances.map(balance=><div key={balance.employee.id} className="leave-balance-person"><h3>{isEmployee ? "Your entitlement" : balance.employee.name}</h3><div className="table-scroll"><table><thead><tr><th>LEAVE TYPE</th><th>ENTITLEMENT</th><th>APPROVED USED</th><th>PENDING</th><th>REMAINING</th><th>PAID</th></tr></thead><tbody>{balance.leaveTypes.map(item=><tr key={item.type}><td>{leaveTypeLabel(item.type)}</td><td>{item.entitlement}</td><td>{item.usedDays}</td><td>{item.pendingDays}</td><td><strong>{item.remainingDays}</strong></td><td>{item.isPaid?"Yes":"No"}</td></tr>)}</tbody></table>{balance.leaveTypes.length===0&&<div className="empty">No leave policies have been configured yet.</div>}</div></div>)}
        </div>
        {canManageAccounts && <div className="panel simple-panel">
          <h2>Leave policy settings</h2><p>Set organization-specific entitlements. These are policy values, not statutory defaults. Carry-forward is currently configured as a fixed additional allowance per employee.</p>
          <form className="leave-form" onSubmit={saveLeavePolicy}>
            <label>Leave type<select value={leavePolicyType} onChange={event=>setLeavePolicyType(event.target.value)}>{["ANNUAL","SICK","PERSONAL","MATERNITY","PATERNITY","UNPAID","OTHER"].map(type=><option key={type} value={type}>{leaveTypeLabel(type)}</option>)}</select></label>
            <label>Annual entitlement (working days)<input type="number" min="0" max="365" step="0.5" required value={leaveEntitlement} onChange={event=>setLeaveEntitlement(event.target.value)}/></label>
            <label>Carry-forward allowance<input type="number" min="0" max="365" step="0.5" required value={leaveCarryForward} onChange={event=>setLeaveCarryForward(event.target.value)}/></label>
            <label>Paid leave<select value={leavePolicyPaid?"true":"false"} onChange={event=>setLeavePolicyPaid(event.target.value==="true")}><option value="true">Paid</option><option value="false">Unpaid</option></select></label>
            <button className="btn primary" type="submit" disabled={leavePolicySaving}>{leavePolicySaving?"Saving…":"Save policy"}</button>
          </form>
          <div className="table-scroll"><table><thead><tr><th>TYPE</th><th>ENTITLEMENT</th><th>CARRY FORWARD</th><th>PAID</th></tr></thead><tbody>{leavePolicies.map(policy=><tr key={policy.id}><td>{leaveTypeLabel(policy.type)}</td><td>{Number(policy.annualEntitlementDays)}</td><td>{Number(policy.carryForwardDays)}</td><td>{policy.isPaid?"Yes":"No"}</td></tr>)}</tbody></table>{leavePolicies.length===0&&<div className="empty">No leave policies configured yet.</div>}</div>
        </div>}
        <div className="panel simple-panel">
          <div className="panel-title"><div><h2>Public holiday calendar</h2><p>Workspace holidays are excluded from leave working-day calculations.</p></div><span className="demo-tag">{leaveYear}</span></div>
          {canManageAccounts && <form className="leave-form" onSubmit={addPublicHoliday}><label>Holiday name<input required minLength={2} maxLength={120} value={holidayName} onChange={event=>setHolidayName(event.target.value)} placeholder="e.g. National holiday"/></label><label>Date<input type="date" required value={holidayDate} onChange={event=>setHolidayDate(event.target.value)}/></label><button className="btn primary" type="submit" disabled={holidaySaving}>{holidaySaving?"Adding…":"Add holiday"}</button></form>}
          <div className="table-scroll"><table><thead><tr><th>HOLIDAY</th><th>DATE</th>{canManageAccounts&&<th/>}</tr></thead><tbody>{publicHolidays.map(holiday=><tr key={holiday.id}><td>{holiday.name}</td><td>{dateLabel(holiday.date)}</td>{canManageAccounts&&<td><button className="btn secondary" onClick={()=>void removePublicHoliday(holiday.id)}>Remove</button></td>}</tr>)}</tbody></table>{publicHolidays.length===0&&<div className="empty">No public holidays have been added for {leaveYear}.</div>}</div>
        </div>

        {(canReviewLeave || isEmployee) && <form className="panel simple-panel leave-form" onSubmit={createLeaveRequest}><div><h2>New leave request</h2><p>{isEmployee ? "Your request will be sent to your workspace manager for review." : "Record a request for an active employee in this workspace."}</p></div>{canReviewLeave && <label>Employee<select required value={leaveEmployeeId} onChange={event=>setLeaveEmployeeId(event.target.value)}><option value="">Select employee</option>{customPeople.filter(person=>person.id&&person.status==="Active").map(person=><option key={person.id} value={person.id}>{person.name} — {person.department}</option>)}</select></label>}<label>Leave type<select value={leaveType} onChange={event=>setLeaveType(event.target.value)}><option value="ANNUAL">Annual leave</option><option value="SICK">Sick leave</option><option value="PERSONAL">Personal leave</option><option value="MATERNITY">Maternity leave</option><option value="PATERNITY">Paternity leave</option><option value="UNPAID">Unpaid leave</option><option value="OTHER">Other</option></select></label><label>Start date<input type="date" required value={leaveStartDate} onChange={event=>setLeaveStartDate(event.target.value)}/></label><label>End date<input type="date" min={leaveStartDate} required value={leaveEndDate} onChange={event=>setLeaveEndDate(event.target.value)}/></label><label className="leave-reason">Reason (optional)<textarea maxLength={1000} value={leaveReason} onChange={event=>setLeaveReason(event.target.value)} placeholder="Add a short explanation"/></label><button className="btn primary" type="submit" disabled={leaveSaving||(canReviewLeave&&!leaveEmployeeId)||leaveEndDate<leaveStartDate}>{leaveSaving?"Saving…":"Submit request"}</button></form>}
        <div className="panel simple-panel"><div className="panel-title"><div><h2>Leave requests</h2><p>Requests are isolated to the selected organization workspace.</p></div></div>
          {leaveLoading?<div className="empty">Loading leave requests…</div>:<div className="table-scroll leave-requests-scroll"><table className="leave-requests-table"><thead><tr><th>EMPLOYEE</th><th>TYPE</th><th>DATES</th><th>STATUS</th><th>REASON / REVIEW</th><th>ACTION</th></tr></thead><tbody>{leaveRequests.map(request=><tr key={request.id}><td><div className="person"><EmployeeIdentity employee={request.employee} onClick={() => openEmployeeProfile(request.employee)} subtitle={request.employee.department} /></div></td><td>{leaveTypeLabel(request.type)}</td><td className="leave-date-cell"><span>{dateLabel(request.startDate)}</span><small>to</small><span>{dateLabel(request.endDate)}</span></td><td><span className={"status "+request.status.toLowerCase().replace("_","-")}><i/>{request.status}</span></td><td className="leave-reason-cell">{request.reason||request.reviewNote||"—"}</td><td>{canReviewLeave&&request.status==="PENDING"?<div className="leave-actions"><button className="btn primary" disabled={leaveSaving} onClick={()=>void reviewLeaveRequest(request.id,"APPROVED")}>Approve</button><button className="btn secondary" disabled={leaveSaving} onClick={()=>{setReviewingLeaveId(request.id);setLeaveReviewNote("")}}>Reject</button></div>:isEmployee&&request.status==="PENDING"?<button className="btn secondary" disabled={leaveSaving} onClick={()=>void cancelLeaveRequest(request.id)}>Cancel request</button>:"—"}</td></tr>)}</tbody></table>{leaveRequests.length===0&&<div className="empty">No leave requests have been recorded yet.</div>}</div>}
        </div>
        {reviewingLeaveId&&<div className="panel simple-panel"><h2>Reject leave request</h2><p>Add an optional reason for the employee record.</p><label className="review-note">Review note<textarea maxLength={500} value={leaveReviewNote} onChange={event=>setLeaveReviewNote(event.target.value)} placeholder="Reason for rejection"/></label><div className="leave-actions"><button className="btn secondary" onClick={()=>setReviewingLeaveId("")}>Cancel</button><button className="btn primary" disabled={leaveSaving} onClick={()=>void reviewLeaveRequest(reviewingLeaveId,"REJECTED")}>{leaveSaving?"Saving…":"Confirm rejection"}</button></div></div>}
      </section>;
    }
    if (active === "Audit log") return <section className="workspace-view">
      <div className="view-intro"><div><h2>Workspace audit log</h2><p>Security-relevant changes and actions recorded for this organization.</p></div></div>
      <div className="view-summary"><div><span>Recent events</span><strong>{auditLogs.length}</strong></div><div><span>Showing</span><strong>Latest 100</strong></div><div><span>Workspace</span><strong>{activeOrganization?.name ?? "—"}</strong></div></div>
      <div className="panel simple-panel audit-log-panel"><div className="table-scroll audit-log-table-scroll">{auditLoading ? <div className="empty">Loading audit history…</div> : <table className="audit-log-table"><thead><tr><th>DATE & TIME</th><th>ACTOR</th><th>ACTION</th><th>RECORD</th><th>DETAILS</th></tr></thead><tbody>{auditLogs.map(log=><tr key={log.id}><td data-label="Date & time">{new Date(log.createdAt).toLocaleString()}</td><td data-label="Actor">{log.user ? <EmployeeIdentity employee={{name:log.user.name,profileImageData:log.user.profileImageData}} subtitle={log.user.email} size="sm" /> : "System"}</td><td data-label="Action"><span className="status active"><i/>{log.action.replaceAll("_"," ")}</span></td><td data-label="Record"><span className="audit-record-name">{log.entityType}</span>{log.entityId ? <small className="audit-record-id">{log.entityId}</small> : ""}</td><td data-label="Details">{log.metadata ? <button className="audit-view-details" type="button" onClick={() => setSelectedAuditLog(log)}>View details <ArrowUpRight size={13}/></button> : "—"}</td></tr>)}</tbody></table>}{!auditLoading&&auditLogs.length===0&&<div className="empty">No audit events have been recorded yet.</div>}</div></div>
            {selectedAuditLog && <div className="modal-backdrop audit-modal-backdrop" role="presentation" onClick={() => setSelectedAuditLog(null)}>
        <section className="modal audit-detail-modal" role="dialog" aria-modal="true" aria-labelledby="audit-detail-title" onClick={event => event.stopPropagation()}>
          <button className="icon-btn modal-close" type="button" aria-label="Close audit details" onClick={() => setSelectedAuditLog(null)}><X size={18}/></button>
          <span className="modal-kicker">WORKSPACE SECURITY HISTORY</span>
          <h2 id="audit-detail-title">Audit event details</h2>
          <p>Review the actor, action, affected record and recorded metadata for this event.</p>
          <div className="audit-detail-grid">
            <div><span>Action</span><strong>{selectedAuditLog.action.replaceAll("_"," ")}</strong></div>
            <div><span>Date & time</span><strong>{new Date(selectedAuditLog.createdAt).toLocaleString()}</strong></div>
            <div><span>Performed by</span><strong>{selectedAuditLog.user?.name ?? "System"}</strong><small>{selectedAuditLog.user?.email ?? "Automated system event"}</small></div>
            <div><span>Record</span><strong>{selectedAuditLog.entityType}</strong><small>{selectedAuditLog.entityId ?? "No record ID"}</small></div>
          </div>
          <div className="audit-metadata-section"><div><strong>Event details</strong><span>Easy-to-read information about this activity</span></div><div className="audit-readable-metadata"><AuditMetadata metadata={selectedAuditLog.metadata}/></div></div>
          <div className="audit-modal-footer"><button className="btn secondary" type="button" onClick={() => setSelectedAuditLog(null)}>Close details</button></div>
        </section>
      </div>}
    </section>;
    if (active === "Payroll") {
      if (!canManageAccounts) return <section className="workspace-view"><div className="view-intro"><div><h2>Compensation</h2><p>Compensation information is restricted to authorized HR and workspace administrators.</p></div></div><div className="panel simple-panel"><h2>Restricted information</h2><p>Ask your workspace HR team if you need help with your compensation details.</p></div></section>;
      const money = (record: CompensationRecord) => new Intl.NumberFormat(undefined, { style: "currency", currency: record.currency, maximumFractionDigits: 2 }).format(Number(record.amount));
      const frequencyLabel = (frequency: CompensationRecord["frequency"]) => ({ MONTHLY: "Monthly", BIWEEKLY: "Every two weeks", WEEKLY: "Weekly", HOURLY: "Hourly" }[frequency]);
      const dateLabel = (value: string) => new Date(value).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
      return <section className="workspace-view payroll-view">
        <div className="view-intro"><div><h2>Compensation management</h2><p>Record agreed employee compensation and maintain an effective-dated history.</p></div><span className="demo-tag">COMPENSATION RECORDS</span></div>
        <div className="view-summary"><div><span>Current records</span><strong>{compensationRecords.length}</strong></div><div><span>Active employees</span><strong>{customPeople.filter(person => person.status === "Active").length}</strong></div><div><span>Currency</span><strong>{compensationCurrency}</strong></div></div>
        <form className="panel simple-panel leave-form" onSubmit={saveCompensation}>
          <div><h2>Set or update compensation</h2><p>A new effective date closes the previous record one day earlier. No tax or net-pay calculation is performed.</p></div>
          <label>Employee<select required value={compensationEmployeeId} onChange={event => setCompensationEmployeeId(event.target.value)}><option value="">Select employee</option>{customPeople.filter(person => person.id && person.status === "Active").map(person => <option key={person.id} value={person.id}>{person.name} — {person.department}</option>)}</select></label>
          <label>Gross agreed amount<input required type="number" min="0.01" max="999999999.99" step="0.01" value={compensationAmount} onChange={event => setCompensationAmount(event.target.value)} placeholder="e.g. 85000"/></label>
          <label>Currency code<input required minLength={3} maxLength={3} pattern="[A-Za-z]{3}" value={compensationCurrency} onChange={event => setCompensationCurrency(event.target.value.toUpperCase())}/></label>
          <label>Pay frequency<select value={compensationFrequency} onChange={event => setCompensationFrequency(event.target.value as CompensationRecord["frequency"])}><option value="MONTHLY">Monthly</option><option value="BIWEEKLY">Every two weeks</option><option value="WEEKLY">Weekly</option><option value="HOURLY">Hourly</option></select></label>
          <label>Effective from<input required type="date" value={compensationEffectiveFrom} onChange={event => setCompensationEffectiveFrom(event.target.value)}/></label>
          <label className="leave-reason">Notes (optional)<textarea maxLength={500} value={compensationNotes} onChange={event => setCompensationNotes(event.target.value)} placeholder="Contract reference or approved change reason"/></label>
          <button className="btn primary" type="submit" disabled={compensationSaving || !compensationEmployeeId || !compensationAmount || Number(compensationAmount) <= 0}>{compensationSaving ? "Saving…" : "Save compensation"}</button>
        </form>
        <div className="panel simple-panel payroll-card payroll-compensation-card"><div className="panel-title"><div><h2>Current compensation</h2><p>Visible only to workspace owners, administrators, and HR managers.</p></div></div>
          {compensationLoading ? <div className="empty">Loading compensation records…</div> : <div className="table-scroll payroll-table-scroll compensation-table-scroll"><table className="payroll-table compensation-table"><thead><tr><th>EMPLOYEE</th><th>AMOUNT</th><th>FREQUENCY</th><th>EFFECTIVE FROM</th><th>HISTORY</th></tr></thead><tbody>{compensationRecords.map(record => <tr key={record.id}><td><EmployeeIdentity employee={record.employee} onClick={() => openEmployeeProfile(record.employee)} subtitle={record.employee.jobTitle + " · " + record.employee.department} size="sm" /></td><td><strong>{money(record)}</strong></td><td>{frequencyLabel(record.frequency)}</td><td>{dateLabel(record.effectiveFrom)}</td><td><button className="btn secondary" onClick={() => void loadCompensationHistory(record.employee)}>View history</button></td></tr>)}</tbody></table>{compensationRecords.length===0&&<div className="empty">No current compensation records. Add an approved compensation record above.</div>}</div>}
        </div>
        {compensationHistoryEmployee && <div className="panel simple-panel"><div className="panel-title"><div><h2>{compensationHistoryEmployee.name} — compensation history</h2><p>Effective-dated record history. Previous records are retained when compensation changes.</p></div><button className="btn secondary" onClick={() => { setCompensationHistoryEmployee(null); setCompensationHistory([]); }}>Close</button></div>{compensationHistoryLoading ? <div className="empty">Loading history…</div> : <div className="table-scroll"><table><thead><tr><th>AMOUNT</th><th>FREQUENCY</th><th>FROM</th><th>TO</th><th>NOTES</th></tr></thead><tbody>{compensationHistory.map(record=><tr key={record.id}><td>{money(record)}</td><td>{frequencyLabel(record.frequency)}</td><td>{dateLabel(record.effectiveFrom)}</td><td>{record.effectiveTo ? dateLabel(record.effectiveTo) : "Current"}</td><td>{record.notes || "—"}</td></tr>)}</tbody></table>{compensationHistory.length===0&&<div className="empty">No compensation history found.</div>}</div>}</div>}
        <div className="view-intro"><div><h2>Payroll runs</h2><p>Prepare a draft payroll period using manually reviewed gross pay and deductions.</p></div><span className="demo-tag">DRAFT & APPROVAL</span></div>
        <form className="panel simple-panel leave-form payroll-run-form" onSubmit={createPayrollRun}>
          <div><h2>Create payroll run</h2><p>Each organization can create one run for a given date range.</p></div>
          <label>Period start<input type="date" required value={payrollRunStart} onChange={event=>setPayrollRunStart(event.target.value)}/></label>
          <label>Period end<input type="date" required min={payrollRunStart} value={payrollRunEnd} onChange={event=>setPayrollRunEnd(event.target.value)}/></label>
          <label>Currency<input required minLength={3} maxLength={3} pattern="[A-Za-z]{3}" value={payrollRunCurrency} onChange={event=>setPayrollRunCurrency(event.target.value.toUpperCase())}/></label>
          <button className="btn primary" type="submit" disabled={payrollRunSaving||payrollRunEnd<payrollRunStart}>{payrollRunSaving?"Creating…":"Create draft run"}</button>
        </form>
        <div className="panel simple-panel payroll-card payroll-periods-card"><div className="panel-title"><div><h2>Payroll periods</h2><p>Draft runs can be edited. Approved runs are locked.</p></div></div>
          {payrollRunsLoading?<div className="empty">Loading payroll runs…</div>:<div className="table-scroll payroll-table-scroll payroll-periods-scroll"><table className="payroll-table payroll-periods-table"><thead><tr><th>PERIOD</th><th>CURRENCY</th><th>EMPLOYEES</th><th>GROSS TOTAL</th><th>DEDUCTIONS</th><th>NET TOTAL</th><th>STATUS</th><th/></tr></thead><tbody>{payrollRuns.map(run=>{const sum=(key:"grossPay"|"deductions"|"netPay")=>run.items.reduce((total,item)=>total+Number(item[key]),0);const format=(amount:number)=>new Intl.NumberFormat(undefined,{style:"currency",currency:run.currency,maximumFractionDigits:2}).format(amount);return <tr key={run.id}><td>{dateLabel(run.periodStart)} – {dateLabel(run.periodEnd)}</td><td>{run.currency}</td><td>{run.items.length}</td><td>{format(sum("grossPay"))}</td><td>{format(sum("deductions"))}</td><td><strong>{format(sum("netPay"))}</strong></td><td><span className={"status "+(run.status==="APPROVED"?"active":"on-leave")}><i/>{run.status}</span></td><td><button className="btn secondary" onClick={()=>setSelectedPayrollRunId(run.id)}>{selectedPayrollRunId===run.id?"Selected":"Open"}</button></td></tr>})}</tbody></table>{payrollRuns.length===0&&<div className="empty">No payroll runs have been created yet.</div>}</div>}
        </div>
        {selectedPayrollRun && <div className="panel simple-panel payroll-card payroll-run-details"><div className="panel-title"><div><h2>Run details</h2><p>{dateLabel(selectedPayrollRun.periodStart)} – {dateLabel(selectedPayrollRun.periodEnd)} · {selectedPayrollRun.currency}</p></div><span className={"status "+(selectedPayrollRun.status==="APPROVED"?"active":"on-leave")}><i/>{selectedPayrollRun.status}</span></div>
          {selectedPayrollRun.status==="DRAFT" && <div className="leave-actions"><span className="muted">Generate base pay from effective monthly compensation. Statutory deductions are not included.</span><button className="btn secondary" type="button" onClick={()=>void generatePayrollFromCompensation(selectedPayrollRun.id)} disabled={payrollGenerationBusy}>{payrollGenerationBusy?"Generating…":"Generate from compensation"}</button></div>}
          {selectedPayrollRun.status==="DRAFT" && selectedPayrollRun.currency==="KES" && <Suspense fallback={<div className="panel simple-panel">Loading section…</div>}><KenyaPayrollEstimator organizationId={activeOrganization?.id ?? ""} runId={selectedPayrollRun.id} periodStart={selectedPayrollRun.periodStart} periodEnd={selectedPayrollRun.periodEnd} employees={customPeople.filter(person=>person.id&&person.status==="Active").map(person=>({id:person.id!,name:person.name,department:person.department}))} onSaved={loadPayrollRuns}/></Suspense>}{selectedPayrollRun.status==="DRAFT" && <form className="leave-form" onSubmit={savePayrollItem}><div><h3>Add or update employee pay item</h3><p>Enter manually verified amounts. Net pay is gross pay less deductions.</p></div><label>Employee<select required value={payrollEmployeeId} onChange={event=>setPayrollEmployeeId(event.target.value)}><option value="">Select employee</option>{customPeople.filter(person=>person.id&&person.status==="Active").map(person=><option key={person.id} value={person.id}>{person.name} — {person.department}</option>)}</select></label><label>Gross pay<input type="number" min="0" max="999999999.99" step="0.01" required value={payrollGrossPay} onChange={event=>setPayrollGrossPay(event.target.value)}/></label><label>Total deductions<input type="number" min="0" max="999999999.99" step="0.01" required value={payrollDeductions} onChange={event=>setPayrollDeductions(event.target.value)}/></label><label className="leave-reason">Notes (optional)<textarea maxLength={500} value={payrollItemNotes} onChange={event=>setPayrollItemNotes(event.target.value)} placeholder="Manual deduction breakdown or approval reference"/></label><button className="btn primary" type="submit" disabled={payrollItemSaving||!payrollEmployeeId||!payrollGrossPay||Number(payrollDeductions)>Number(payrollGrossPay)}>{payrollItemSaving?"Saving…":"Save pay item"}</button></form>}
          <div className="table-scroll payroll-table-scroll payroll-run-table-scroll"><table className="payroll-table payroll-run-table"><thead><tr><th>EMPLOYEE</th><th>GROSS</th><th>DEDUCTIONS</th><th>NET</th><th>NOTES</th>{selectedPayrollRun.status==="DRAFT"&&<th>ACTION</th>}{selectedPayrollRun.status==="APPROVED"&&<th>STATEMENT</th>}</tr></thead><tbody>{selectedPayrollRun.items.map(item=><tr key={item.id}><td><EmployeeIdentity employee={item.employee} onClick={() => openEmployeeProfile(item.employee)} subtitle={item.employee.jobTitle + " · " + item.employee.department} size="sm" /></td><td>{new Intl.NumberFormat(undefined,{style:"currency",currency:selectedPayrollRun.currency,maximumFractionDigits:2}).format(Number(item.grossPay))}</td><td>{new Intl.NumberFormat(undefined,{style:"currency",currency:selectedPayrollRun.currency,maximumFractionDigits:2}).format(Number(item.deductions))}</td><td><strong>{new Intl.NumberFormat(undefined,{style:"currency",currency:selectedPayrollRun.currency,maximumFractionDigits:2}).format(Number(item.netPay))}</strong></td><td>{item.notes||"—"}</td>{selectedPayrollRun.status==="DRAFT"&&<td><button className="btn secondary" onClick={()=>void removePayrollItem(selectedPayrollRun.id,item.id)}>Remove</button></td>}{selectedPayrollRun.status==="APPROVED"&&<td><button className="btn secondary" onClick={()=>printPayrollStatement(selectedPayrollRun,item)}>Print statement</button></td>}</tr>)}</tbody></table>{selectedPayrollRun.items.length===0&&<div className="empty">Add at least one employee pay item before approval.</div>}</div>
          {selectedPayrollRun.status==="DRAFT" && <div className="leave-actions"><span className="muted">Approval locks this run. It does not make payments.</span>{["OWNER","ADMIN"].includes(activeOrganization?.role??"")&&<button className="btn primary" disabled={!selectedPayrollRun.items.length} onClick={()=>void approvePayrollRun(selectedPayrollRun.id)}>Approve & lock run</button>}</div>}
          {selectedPayrollRun.status==="APPROVED"&&<div className="payroll-reconciliation">
            {(() => {
              const due = selectedPayrollRun.items.reduce((sum,item)=>sum+Number(item.netPay),0);
              const paid = selectedPayrollRun.payments.reduce((sum,payment)=>sum+Number(payment.amount),0);
              const outstanding = Math.max(0,Math.round((due-paid)*100)/100);
              const formatMoney = (amount:number) => new Intl.NumberFormat(undefined,{style:"currency",currency:selectedPayrollRun.currency,maximumFractionDigits:2}).format(amount);
              const status = outstanding===0?"PAID":paid>0?"PARTIALLY PAID":"UNPAID";
              return <><div className="panel-title"><div><h3>Payment reconciliation</h3><p>Record external M-Pesa, bank or other payment references. Nexora does not transfer money.</p></div><span className={"status "+(outstanding===0?"active":"on-leave")}><i/>{status}</span></div>
                <div className="payroll-reconciliation-totals"><div><span>Net payroll due</span><strong>{formatMoney(due)}</strong></div><div><span>Recorded as paid</span><strong>{formatMoney(paid)}</strong></div><div><span>Outstanding</span><strong>{formatMoney(outstanding)}</strong></div></div>
                {outstanding>0&&<form className="payroll-payment-form" onSubmit={recordPayrollPayment}>
                  <label>Amount paid<input required type="number" min="0.01" max={outstanding} step="0.01" value={payrollPaymentAmount} onChange={event=>setPayrollPaymentAmount(event.target.value)}/></label>
                  <label>Payment method<select value={payrollPaymentMethod} onChange={event=>setPayrollPaymentMethod(event.target.value)}><option value="MPESA">M-Pesa</option><option value="BANK_TRANSFER">Bank transfer</option><option value="CASH">Cash</option><option value="CHEQUE">Cheque</option><option value="OTHER">Other</option></select></label>
                  <label>Transaction / batch reference<input required minLength={3} maxLength={100} value={payrollPaymentReference} onChange={event=>setPayrollPaymentReference(event.target.value)} placeholder="e.g. QWE123ABC"/></label>
                  <label>Payment date<input required type="date" value={payrollPaymentDate} onChange={event=>setPayrollPaymentDate(event.target.value)}/></label>
                  <label className="full">Notes (optional)<input maxLength={1000} value={payrollPaymentNote} onChange={event=>setPayrollPaymentNote(event.target.value)} placeholder="Bank batch, M-Pesa batch or reconciliation note"/></label>
                  <button className="btn primary" type="submit" disabled={payrollPaymentSaving||!payrollPaymentAmount||Number(payrollPaymentAmount)>outstanding}>{payrollPaymentSaving?"Recording…":"Record payment reference"}</button>
                </form>}
                <div className="table-scroll payroll-table-scroll"><table className="payroll-table"><thead><tr><th>DATE</th><th>METHOD</th><th>REFERENCE</th><th>AMOUNT</th><th>NOTES</th></tr></thead><tbody>{selectedPayrollRun.payments.map(payment=><tr key={payment.id}><td>{dateLabel(payment.paidAt)}</td><td>{payment.method.replace("_"," ")}</td><td>{payment.reference}</td><td><strong>{formatMoney(Number(payment.amount))}</strong></td><td>{payment.note||"—"}</td></tr>)}</tbody></table>{selectedPayrollRun.payments.length===0&&<div className="empty">No payment references recorded yet.</div>}</div>
              </>;
            })()}
            <p className="demo-note"><ShieldCheck size={13}/> Approval does not initiate a transfer. This ledger records references supplied after payment outside Nexora.</p>
          </div>}
        </div>}
        <div className="panel simple-panel"><h2>Payroll compliance boundary</h2><p>Nexora now provides a Kenya 2026 statutory estimate for complete monthly KES payroll runs from February to December 2026. The estimate can be added to a draft payroll and its employee deductions are retained in the payroll item notes. It is not a statutory filing, tax certificate, final payslip compliance certification or salary payment. Arrears, special exemptions, benefits-in-kind, annualization, pension-specific treatment, remittance and statutory returns still require verification before live payroll use.</p></div>
      </section>;
    }
    if (active === "Subscription") {
      const info = subscriptionInfo;
      const employeePercent = info?.usage.employeeLimit ? Math.min(100, info.usage.employees / info.usage.employeeLimit * 100) : 0;
      const storagePercent = info?.usage.storageLimitBytes ? Math.min(100, info.usage.storageBytes / info.usage.storageLimitBytes * 100) : 0;
      const formatStorage = (bytes: number) => bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
      return <section className="workspace-view subscription-view">
        <div className="view-intro"><div><h2>Subscription & usage</h2><p>Understand your workspace plan, capacity and available upgrade paths.</p></div></div>
        {subscriptionLoading && !info ? <div className="panel simple-panel"><div className="empty">Loading subscription details…</div></div> : subscriptionError ? <div className="panel simple-panel"><div className="empty">{subscriptionError}</div></div> : info ? <>
          <div className="subscription-current">
            <div className="subscription-current-main">
              <span className="subscription-kicker">CURRENT WORKSPACE PLAN</span>
              <div className="subscription-plan-heading"><h2>{info.subscription.plan.name}</h2><span className="subscription-status"><i/>{info.subscription.status.replace("_", " ")}</span></div>
              <p>{info.subscription.plan.description}</p>
              <div className="subscription-meta"><span>Billing: {info.subscription.billingInterval.toLowerCase()}</span><span>Started {new Date(info.subscription.startedAt).toLocaleDateString()}</span>{info.subscription.isGrandfathered&&<span>Legacy workspace protection</span>}</div>
            </div>
            <div className="subscription-current-price"><strong>{info.subscription.plan.monthlyPrice === "0" ? "Free" : info.subscription.plan.monthlyPrice === null ? "Pricing pending" : `${info.subscription.plan.currency} ${info.subscription.plan.monthlyPrice}`}</strong><span>per month</span></div>
          </div>
          {info.subscription.isGrandfathered && <div className="subscription-notice"><ShieldCheck size={17}/><span><strong>Your existing workspace is protected.</strong> Current usage limits will not interrupt existing operations.</span></div>}
          <div className="subscription-usage-grid">
            <article className="panel subscription-usage-card"><div><span>Employee seats</span><strong>{info.usage.employees}{info.usage.employeeLimit === null ? " / Unlimited" : ` / ${info.usage.employeeLimit}`}</strong></div><div className="usage-track"><i style={{width: `${employeePercent}%`}}/></div><small>{info.usage.employeeLimit === null ? "No employee limit on this plan." : info.subscription.isGrandfathered ? "Legacy limits are not enforced." : `${Math.max(0, info.usage.employeeLimit - info.usage.employees)} seats remaining`}</small></article>
            <article className="panel subscription-usage-card"><div><span>Document storage</span><strong>{formatStorage(info.usage.storageBytes)}{info.usage.storageLimitBytes === null ? " / Unlimited" : ` / ${formatStorage(info.usage.storageLimitBytes)}`}</strong></div><div className="usage-track"><i style={{width: `${storagePercent}%`}}/></div><small>{info.usage.storageLimitBytes === null ? "No storage limit on this plan." : info.subscription.isGrandfathered ? "Legacy limits are not enforced." : `${formatStorage(Math.max(0, info.usage.storageLimitBytes - info.usage.storageBytes))} remaining`}</small></article>
          </div>
          <div className="subscription-section-heading"><div><h2>Available plans</h2><p>Choose a plan that fits your organization's growth.</p></div><span className="demo-tag">FREEMIUM</span></div>
          <div className="subscription-plan-grid">{subscriptionPlans.map(plan => {
            const current = plan.code === info.subscription.plan.code;
            const price = plan.monthlyPrice === "0" ? "Free forever" : plan.monthlyPrice === null ? "Custom pricing" : `${plan.currency} ${Number(plan.monthlyPrice).toLocaleString("en-KE")} / month`;
            return <article className={`panel subscription-plan-card ${current ? "current" : ""}`} key={plan.id}>
              <div className="subscription-plan-top"><h3>{plan.name}</h3>{current&&<span className="subscription-current-label">CURRENT</span>}</div>
              <strong className="subscription-plan-price">{price}</strong>{plan.yearlyPrice !== null && plan.monthlyPrice !== "0" && <small className="subscription-plan-annual">KES {Number(plan.yearlyPrice).toLocaleString("en-KE")} / year · save 15%</small>}<p>{plan.description}</p>
              <ul><li>{plan.maxEmployees === null ? "Unlimited employee records" : `Up to ${plan.maxEmployees} active employees`}</li><li>{plan.maxStorageMb === null ? "Unlimited document storage" : `${plan.maxStorageMb >= 1024 ? `${(plan.maxStorageMb / 1024).toFixed(plan.maxStorageMb % 1024 ? 1 : 0)} GB` : `${plan.maxStorageMb} MB`} document storage`}</li>{includedPlanFeatures(plan.features).map(feature=><li key={feature}>{feature}</li>)}</ul>
              <button className={current ? "btn secondary" : "btn primary"} disabled={current || plan.sortOrder < info.subscription.plan.sortOrder} onClick={()=>{setSelectedBillingPlanId(plan.id);window.setTimeout(()=>document.getElementById("billing-payment-panel")?.scrollIntoView({behavior:"smooth",block:"start"}),120);}}>{current ? "Your current plan" : selectedBillingPlanId===plan.id ? "Selected for upgrade" : "Choose this plan"}</button>
            </article>;
          })}</div>
          <p className="subscription-footnote">The prices shown are Nexora’s launch pricing catalogue. M-Pesa STK Push is available when payment credentials and the provider webhook are configured; a plan activates only after Paystack confirms and Nexora verifies the payment. Other payments must be verified by Nexora platform support.</p>
          <Suspense fallback={<div className="panel simple-panel">Loading section…</div>}><BillingSection canManage={["OWNER", "ADMIN"].includes(activeOrganization?.role ?? "")} organizationId={activeOrganization?.id ?? ""} companyName={activeOrganization?.name} companyLogoData={activeOrganization?.logoData} plans={subscriptionPlans} currentPlanId={info.subscription.plan.id} selectedPlanId={selectedBillingPlanId || info.subscription.plan.id} onSelectPlan={setSelectedBillingPlanId} defaultBillingInterval={info.subscription.billingInterval as "MONTHLY" | "YEARLY"} /></Suspense>
        </> : <div className="panel simple-panel"><div className="empty">No subscription information is available for this workspace.</div></div>}
      </section>;
    }
    if (active === "Platform setup") return <section className="workspace-view platform-setup-view">
      <div className="view-intro"><div><h2>Initialize platform access</h2><p>Securely register the first Nexora platform administrator.</p></div><span className="demo-tag">ONE-TIME SETUP</span></div>
      <article className="panel platform-setup-card"><span className="platform-shield"><ShieldCheck size={24}/></span><h2>Platform owner verification</h2><p>This setup token is generated by you and stored privately in the Nexora API environment. It is not your account password.</p>
        <label>Platform setup token<input type="password" autoComplete="off" value={platformSetupToken} onChange={event=>setPlatformSetupToken(event.target.value)} placeholder="Paste your 32+ character setup token"/></label>
        {platformError&&<div className="platform-error" role="alert">{platformError}</div>}
        <button className="btn primary" disabled={platformSetupBusy||platformSetupToken.length<32} onClick={()=>void initializePlatformAdmin()}>{platformSetupBusy?"Securing platform access…":"Initialize platform administrator"}</button>
        <small><ShieldCheck size={14}/> This can only succeed once. Ordinary workspace roles cannot grant platform privileges.</small>
      </article>
    </section>;
    if (active === "Super Admin") return <section className="workspace-view nx-admin-page">
      {platformError&&<div className="platform-error" role="alert">{platformError}</div>}
      {platformLoading&&!platformOverview?<div className="auth-loading nx-admin-auth-loading"><Activity size={19} className="spin"/><div><strong>Loading platform intelligence</strong><small>Collecting workspace and subscription metrics…</small></div></div>:platformOverview?<>
        <div className="view-intro nx-admin-section-label"><div><h2>Platform snapshot</h2><p>Current registered platform activity.</p></div><span className="nx-admin-live"><i/> LIVE DATA</span></div>
        <div className="nx-admin-metrics metrics">
          <article className="nx-admin-metric metric nx-admin-metric-blue"><div className="nx-admin-metric-top"><span>Customer workspaces</span><span className="nx-admin-metric-icon"><Building2 size={18}/></span></div><strong>{platformOverview.metrics.organizations.toLocaleString()}</strong><small>Registered organizations</small></article>
          <article className="nx-admin-metric metric nx-admin-metric-violet"><div className="nx-admin-metric-top"><span>User accounts</span><span className="nx-admin-metric-icon"><Users size={18}/></span></div><strong>{platformOverview.metrics.users.toLocaleString()}</strong><small>Across all workspaces</small></article>
          <article className="nx-admin-metric metric nx-admin-metric-cyan"><div className="nx-admin-metric-top"><span>Employee records</span><span className="nx-admin-metric-icon"><Users size={18}/></span></div><strong>{platformOverview.metrics.employees.toLocaleString()}</strong><small>Workforce records stored</small></article>
          <article className="nx-admin-metric metric nx-admin-metric-green"><div className="nx-admin-metric-top"><span>Active subscriptions</span><span className="nx-admin-metric-icon"><CreditCard size={18}/></span></div><strong>{platformOverview.metrics.activeSubscriptions.toLocaleString()}</strong><small>Currently active plans</small></article>
        </div>
        <section className="nx-admin-panel panel nx-admin-plans">
          <div className="nx-admin-panel-heading"><div><span className="nx-admin-overline">REVENUE &amp; PLANS</span><h3>Subscription distribution</h3><p>Customer workspaces grouped by their configured subscription plan.</p></div><span className="nx-admin-panel-icon"><Activity size={19}/></span></div>
          <div className="nx-admin-plan-grid">{platformOverview.plans.map((plan,index)=><article className="nx-admin-plan-card" key={plan.id}><div className="nx-admin-plan-top"><span className={`nx-admin-plan-dot nx-admin-plan-dot-${index%4}`}/><span>{plan.isActive?"Available plan":"Inactive plan"}</span></div><h4>{plan.name}</h4><strong>{plan.subscribers.toLocaleString()}</strong><small>{plan.subscribers===1?"workspace subscribed":"workspaces subscribed"}</small><div className="nx-admin-plan-track"><span style={{width:`${platformOverview.metrics.organizations?Math.min(100,plan.subscribers/platformOverview.metrics.organizations*100):0}%`}}/></div></article>)}</div>
        </section>
        <section className="nx-admin-panel panel people-panel nx-admin-org-panel">
          <div className="nx-admin-panel-heading people-heading nx-admin-org-heading"><div><span className="nx-admin-overline">CUSTOMER DIRECTORY</span><h3>Workspace management</h3><p>Review organization profiles and their current subscription status.</p></div><label className="nx-admin-search"><Search size={16}/><input value={platformSearch} onChange={event=>setPlatformSearch(event.target.value)} placeholder="Search name, slug or plan" aria-label="Search customer workspaces"/>{platformSearch&&<button type="button" onClick={()=>setPlatformSearch("")} aria-label="Clear search"><X size={14}/></button>}</label></div>
          <div className="nx-admin-table-scroll table-scroll"><table className="nx-admin-table"><thead><tr><th>WORKSPACE</th><th>SUBSCRIPTION</th><th>STATUS</th><th>EMPLOYEES</th><th>MEMBERS</th><th>CREATED</th></tr></thead><tbody>{platformOrganizations.filter(org=>[org.name,org.slug,org.plan].some(value=>value.toLowerCase().includes(platformSearch.toLowerCase()))).map(org=><tr key={org.id}><td><div className="nx-admin-org-cell"><span className="nx-admin-org-avatar"><Building2 size={16}/></span><span><strong>{org.name}</strong><small>{org.slug}</small></span></div></td><td><span className="nx-admin-plan-name">{org.plan}</span></td><td><span className={`nx-admin-status nx-admin-status-${org.subscriptionStatus.toLowerCase()}`}>{org.subscriptionStatus.replace(/_/g," ")}</span></td><td><strong className="nx-admin-number">{org.employees.toLocaleString()}</strong></td><td><strong className="nx-admin-number">{org.members.toLocaleString()}</strong></td><td><span className="nx-admin-date">{new Date(org.createdAt).toLocaleDateString()}</span></td></tr>)}</tbody></table>
            {platformOrganizations.filter(org=>[org.name,org.slug,org.plan].some(value=>value.toLowerCase().includes(platformSearch.toLowerCase()))).length===0&&<div className="nx-admin-empty"><Search size={22}/><strong>No matching workspaces</strong><span>Try a different organization name, slug or plan.</span></div>}
          </div>
          <footer className="nx-admin-table-footer"><span>Showing {platformOrganizations.filter(org=>[org.name,org.slug,org.plan].some(value=>value.toLowerCase().includes(platformSearch.toLowerCase()))).length} matching workspaces</span><span>Maximum 100 records · Read-only directory</span></footer>
        </section>
      </>:<div className="auth-loading nx-admin-auth-loading nx-admin-unavailable"><ShieldCheck size={22}/><div><strong>Platform data unavailable</strong><small>The platform data could not be loaded. Please try again later.</small></div></div>}
      <footer className="nx-admin-footnote"><ShieldCheck size={15}/><span>Administrative data is protected by a dedicated platform permission, separate from workspace OWNER and ADMIN roles.</span></footer>
    </section>;
    if (active === "Settings") return <section className="workspace-view"><div className="view-intro"><div><h2>Workspace settings</h2><p>Manage organization details, regional preferences and notification preferences.</p></div><span className="demo-tag">WORKSPACE SETTINGS</span></div><form className="settings-layout" onSubmit={saveWorkspaceSettings}><div className="panel settings-nav"><strong>Workspace</strong><button type="button" className={settingsTab==="general"?"settings-current":""} aria-pressed={settingsTab==="general"} onClick={()=>setSettingsTab("general")}>General</button><button type="button" className={settingsTab==="notifications"?"settings-current":""} aria-pressed={settingsTab==="notifications"} onClick={()=>setSettingsTab("notifications")}>Notifications</button><button type="button" className={settingsTab==="billing"?"settings-current":""} aria-pressed={settingsTab==="billing"} onClick={()=>setSettingsTab("billing")}>Billing & payment</button></div><div className="panel simple-panel settings-form">{settingsLoading?<div className="empty">Loading workspace settings…</div>:<>{settingsTab==="billing"?<Suspense fallback={<div className="empty">Loading billing details…</div>}><BillingProfileSettings organizationId={activeOrganization?.id ?? ""}/></Suspense>:settingsTab==="general"?<><h2>General preferences</h2><p>These details define the regional defaults for this organization.</p><div className="workspace-branding"><div className="workspace-branding-preview">{activeOrganization?.logoData?<img src={activeOrganization.logoData} alt="Company logo preview"/>:<Building2 size={28}/>}</div><div className="workspace-branding-copy"><strong>Company logo</strong><small>PNG, JPEG or WebP · maximum 1 MB. Shown in the workspace switcher.</small><label className="logo-upload-btn">Choose logo<input type="file" accept="image/png,image/jpeg,image/webp" disabled={workspaceLogoSaving} onChange={async event=>{const file=event.target.files?.[0];event.target.value="";if(!file)return;if(file.size>1024*1024){setNotice("Logo must be 1 MB or smaller.");return;}if(!["image/png","image/jpeg","image/webp"].includes(file.type)){setNotice("Choose a PNG, JPEG or WebP image.");return;}setWorkspaceLogoSaving(true);try{const data=await new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>typeof reader.result==="string"?resolve(reader.result):reject(new Error("Could not read image."));reader.onerror=()=>reject(new Error("Could not read image."));reader.readAsDataURL(file)});await apiRequest("/api/settings/logo",{method:"PATCH",body:JSON.stringify({logoData:data})},activeOrganization?.id);updateOrganizationLogo(activeOrganization!.id,data);setNotice("Company logo updated.");}catch(error){setNotice(error instanceof Error?error.message:"Could not update company logo.");}finally{setWorkspaceLogoSaving(false)}}}/></label>{activeOrganization?.logoData&&<button type="button" className="logo-remove-btn" disabled={workspaceLogoSaving} onClick={async()=>{setWorkspaceLogoSaving(true);try{await apiRequest("/api/settings/logo",{method:"PATCH",body:JSON.stringify({logoData:null})},activeOrganization.id);updateOrganizationLogo(activeOrganization.id,null);setNotice("Company logo removed.");}catch(error){setNotice(error instanceof Error?error.message:"Could not remove logo.");}finally{setWorkspaceLogoSaving(false)}}}>Remove logo</button>}</div></div><label>Workspace name<input value={settingsName} onChange={event=>setSettingsName(event.target.value)} aria-label="Workspace name" required minLength={2} maxLength={120}/></label><label>Timezone<input value={settingsTimezone} onChange={event=>setSettingsTimezone(event.target.value)} aria-label="Timezone" placeholder="Africa/Nairobi" required maxLength={80}/><small>Use an IANA timezone, such as Africa/Nairobi or Europe/London.</small></label><label>Currency code<input value={settingsCurrency} onChange={event=>setSettingsCurrency(event.target.value.toUpperCase().replace(/[^A-Z]/g,"").slice(0,3))} aria-label="Currency code" placeholder="KES" required minLength={3} maxLength={3}/><small>Three-letter ISO currency code used for workspace defaults.</small></label></>:<><h2>Notification preferences</h2><p>Choose which organization-level notification preferences should be enabled.</p><label className="setting-toggle"><span><strong>Email notifications</strong><small>Save the organization preference for email notifications. Actual email delivery becomes available when an email provider is configured.</small></span><input type="checkbox" checked={settingsEmailNotifications} onChange={event=>setSettingsEmailNotifications(event.target.checked)} aria-label="Email notifications"/></label><label className="setting-toggle"><span><strong>Weekly summary</strong><small>Enable the organization preference for a weekly workforce summary.</small></span><input type="checkbox" checked={settingsWeeklySummary} onChange={event=>setSettingsWeeklySummary(event.target.checked)} aria-label="Weekly summary"/></label><div className="settings-subheading"><strong>In-app notification categories</strong><small>These preferences apply to everyone in this workspace. Disabled categories are hidden from the notification bell and unread count.</small></div><label className="setting-toggle"><span><strong>All in-app notifications</strong><small>Master switch for the workspace notification centre.</small></span><input type="checkbox" checked={notificationPreferences.inAppNotifications} onChange={event=>setNotificationPreferences(current=>({...current,inAppNotifications:event.target.checked}))} aria-label="All in-app notifications"/></label><label className="setting-toggle"><span><strong>Leave updates</strong><small>Leave requests and approval decisions.</small></span><input type="checkbox" checked={notificationPreferences.notifyLeaveUpdates} disabled={!notificationPreferences.inAppNotifications} onChange={event=>setNotificationPreferences(current=>({...current,notifyLeaveUpdates:event.target.checked}))} aria-label="Leave updates"/></label><label className="setting-toggle"><span><strong>Shift updates</strong><small>Shift swap requests, decisions and assignments.</small></span><input type="checkbox" checked={notificationPreferences.notifyShiftUpdates} disabled={!notificationPreferences.inAppNotifications} onChange={event=>setNotificationPreferences(current=>({...current,notifyShiftUpdates:event.target.checked}))} aria-label="Shift updates"/></label><label className="setting-toggle"><span><strong>Document updates</strong><small>New employee documents shared by HR.</small></span><input type="checkbox" checked={notificationPreferences.notifyDocumentUpdates} disabled={!notificationPreferences.inAppNotifications} onChange={event=>setNotificationPreferences(current=>({...current,notifyDocumentUpdates:event.target.checked}))} aria-label="Document updates"/></label><label className="setting-toggle"><span><strong>People and performance updates</strong><small>Onboarding tasks and published performance reviews.</small></span><input type="checkbox" checked={notificationPreferences.notifyPeopleUpdates} disabled={!notificationPreferences.inAppNotifications} onChange={event=>setNotificationPreferences(current=>({...current,notifyPeopleUpdates:event.target.checked}))} aria-label="People and performance updates"/></label><label className="setting-toggle"><span><strong>Payroll updates</strong><small>Published payslips and payroll statements.</small></span><input type="checkbox" checked={notificationPreferences.notifyPayrollUpdates} disabled={!notificationPreferences.inAppNotifications} onChange={event=>setNotificationPreferences(current=>({...current,notifyPayrollUpdates:event.target.checked}))} aria-label="Payroll updates"/></label></>}{settingsTab!=="billing" && <button className="btn primary" type="submit" disabled={settingsSaving}>{settingsSaving?"Saving…":settingsTab==="general"?"Save general settings":"Save notification settings"}</button>}</>}</div></form></section>;
    return null;
  }

  if (workspaceSuspended && !platformAccess?.isPlatformAdmin) {
    return <main className="workspace-suspended-screen">
      <section className="workspace-suspended-card" role="alert" aria-live="assertive">
        <div className="workspace-suspended-mark"><ShieldCheck size={30}/></div>
        <span className="workspace-suspended-eyebrow">NEXORA WORKSPACE ACCESS</span>
        <h1>Workspace suspended</h1>
        <p>{workspaceSuspensionMessage}</p>
        <div className="workspace-suspended-status"><span/> Access to this workspace is currently disabled</div>
        <p className="workspace-suspended-help">Your workspace data is retained securely. Access will be restored automatically when the Nexora platform administrator reactivates this workspace.</p>
        <a className="workspace-suspended-support" href="mailto:architectvince7@gmail.com?subject=Nexora%20workspace%20suspension">Contact Nexora support</a>
        <button type="button" className="workspace-suspended-signout" onClick={() => void logout()}>Sign out</button>
      </section>
      <span className="workspace-suspended-brand">nexora<span>.</span> · PEOPLE, MOVING FORWARD</span>
    </main>;
  }

  if (activeOrganization?.role === "EMPLOYEE") {
    return <div className="employee-app-shell">
      {activeOrganization.id && entitlementInfo?.featureAccess.employeeSelfService === true
        ? <Suspense fallback={<div className="panel simple-panel">Loading section…</div>}><EmployeePortal organizationId={activeOrganization.id} organizationName={activeOrganization.name} organizationLogo={activeOrganization.logoData} user={user} updateProfile={updateProfile} onSignOut={() => void logout()} /></Suspense>
        : <main className="employee-access-message">
            <section>
              <span className="eyebrow">NEXORA / EMPLOYEE ACCESS</span>
              <h1>{entitlementInfo ? "Employee self-service is unavailable" : "Verifying workspace access"}</h1>
              <p>{entitlementInfo ? `Your employer's ${entitlementInfo.plan.name} plan does not include employee self-service. Please contact your workspace administrator.` : "Nexora could not verify your workspace plan. Refresh the page or contact your workspace administrator."}</p>
              <button className="btn secondary" onClick={() => void logout()}><LogOut size={15}/> Sign out</button>
            </section>
          </main>}
    </div>;
  }

  return <div className="app-shell">
    <aside className={`sidebar ${mobileMenu ? "sidebar-open" : ""}`}>
      <a className="brand" href="#overview" onClick={() => setActive("Overview")}><span className="brand-mark"><img src={nexoraIcon} alt="" width="29" height="29" style={{ objectFit: "contain" }} /></span><span className="brand-word">nexora<span>.</span><small>PEOPLE, MOVING FORWARD</small></span></a>
      <div className="workspace-switcher"><button type="button" className="workspace" onClick={() => {setWorkspaceMenuOpen(open => !open);setNotificationOpen(false)}} aria-expanded={workspaceMenuOpen}><span className="workspace-icon">{activeOrganization?.logoData?<img src={activeOrganization.logoData} alt=""/>:<Building2 size={17}/>}</span><span><strong>{activeOrganization?.name ?? "Workspace"}</strong><small>{organizations.length} workspace{organizations.length===1?"":"s"} · {activeOrganization?.role?.replace("_"," ") ?? "Select"}</small></span><ChevronDown size={15}/></button>{workspaceMenuOpen && <div className="workspace-menu"><div className="workspace-menu-title">Switch workspace</div>{organizations.map(org => <button type="button" key={org.id} className={activeOrganization?.id === org.id ? "selected" : ""} onClick={() => { selectOrganization(org.id); setActive("Overview"); setWorkspaceMenuOpen(false); setMobileMenu(false); }}><strong>{org.name}</strong><small>{org.role.replace("_", " ")}</small></button>)}{["OWNER","ADMIN"].includes(activeOrganization?.role ?? "")&&<button type="button" className="workspace-settings-link" onClick={()=>{setActive("Settings");setSettingsTab("general");setWorkspaceMenuOpen(false);setMobileMenu(false)}}><Settings2 size={15}/> Workspace settings <ArrowUpRight size={14}/></button>}</div>}</div>
      <p className="nav-caption">WORKSPACE</p>
      <nav aria-label="Workspace navigation">{navigation.filter(({name}) => {
        if (activeOrganization?.role === "EMPLOYEE") return name === "Overview";
        if (name === "Employee access" && !canManageAccounts) return false;
        if (["Documents", "Payroll", "Audit log"].includes(name) && !canManageAccounts) return false;
        if (name === "Subscription" && !["OWNER", "ADMIN"].includes(activeOrganization?.role ?? "")) return false;
        return true;
      }).map(({name,icon:Icon})=>{
        const featureBySection: Record<string, string> = {
          "Recruitment": "recruitment", "Shifts & Timesheets": "shiftScheduling",
          "Documents": "documents", "Onboarding": "onboarding", "Offboarding": "offboarding",
          "Assets": "assets", "Performance": "performance", "Audit log": "auditLogs", "Payroll": "payroll",
        };
        const feature = featureBySection[name];
        const access = entitlementInfo?.featureAccess;
        const locked = !!feature && !!entitlementInfo && access?.[feature] !== true;
        const checking = !!feature && !entitlementInfo;
        return <button type="button" key={name} className={`nav-item ${active===name?"active":""} ${locked?"nav-item-locked":""}`} aria-current={active===name?"page":undefined} aria-disabled={locked||checking} onClick={()=>{
          if (locked) { setNotice(`The ${name.toLowerCase()} module is not included in the ${entitlementInfo?.plan.name ?? "current"} plan. Ask your workspace administrator about upgrading.`); return; }
          if (checking) { setNotice("Workspace access is still being verified. Please try again in a moment."); return; }
          setActive(name);setMobileMenu(false);
        }}><Icon size={18}/><span>{name}</span>{locked&&<small className="nav-lock-label">Locked</small>}{checking&&<small className="nav-lock-label">…</small>}</button>;
      })}</nav>
      {platformAccess?.isPlatformAdmin && active !== "Super Admin" && <><p className="nav-caption preferences">PLATFORM</p><button type="button" className={`nav-item ${active==="Super Admin"?"active":""}`} aria-current={active==="Super Admin"?"page":undefined} onClick={()=>{window.location.assign("/platform")}}><ShieldCheck size={18}/><span>Super Admin</span></button></>}
       <p className="nav-caption preferences">PREFERENCES</p>
      {["OWNER","ADMIN"].includes(activeOrganization?.role ?? "") && <button type="button" className={`nav-item ${active==="Settings"?"active":""}`} aria-current={active==="Settings"?"page":undefined} onClick={()=>{setActive("Settings");setMobileMenu(false)}}><Settings2 size={18}/><span>Settings</span></button>}
      <button type="button" className="nav-item" onClick={()=>{setHelpOpen(true);setMobileMenu(false)}}><CircleHelp size={18}/><span>Help & support</span></button>
      <div className="sidebar-bottom"><div className="account"><span className="avatar avatar-peach">{user?.profileImageData?<img src={user.profileImageData} alt="" />:user?.name?.split(" ").map(part => part[0] ?? "").join("").slice(0,2).toUpperCase() ?? "NX"}</span><span className="account-name"><strong>{user?.name ?? "Account"}</strong><small>{user?.email ?? ""}</small></span><button className="signout-btn" title="Sign out" aria-label="Sign out" onClick={()=>void logout()}><LogOut size={15}/><span>Sign out</span></button></div></div>
    </aside>
    {mobileMenu&&<button className="scrim" aria-label="Close menu" onClick={()=>setMobileMenu(false)}/>}
    <main className="main-area">
      <header className="topbar"><button className="mobile-menu icon-btn" aria-label="Open menu" onClick={()=>setMobileMenu(true)}><Menu size={20}/></button><div className="breadcrumbs"><span>Workspace</span><b>/</b><strong>{active}</strong></div><div className="top-actions"><label className={`search ${searchOpen ? "search-open" : ""}`} onClick={() => setSearchOpen(true)}><Search size={16}/><input ref={searchInput} value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search people..." aria-label="Search people"/><kbd>⌘ K</kbd>{searchOpen&&<button type="button" className="search-clear" aria-label="Close search" onClick={e=>{e.preventDefault();e.stopPropagation();setSearchOpen(false);setSearch("")}}><X size={14}/></button>}</label><div className="notification-wrap"><button type="button" className="icon-btn notification" aria-label="Notifications" aria-expanded={notificationOpen} onClick={()=>{setNotificationOpen(open=>!open);setWorkspaceMenuOpen(false);if(!notificationOpen)void loadNotifications()}}><Bell size={18}/>{notificationUnreadCount>0&&<i/>}</button>{notificationOpen&&<><button type="button" className="notification-dismiss" aria-label="Close notifications" onClick={()=>setNotificationOpen(false)}/><div className="notification-menu"><div className="notification-menu-head"><div><strong>Notifications</strong><small>{notificationUnreadCount?`${notificationUnreadCount} unread update${notificationUnreadCount===1?"":"s"}`:"Your latest workspace activity"}</small></div><div className="notification-head-actions">{notificationUnreadCount>0&&<button type="button" onClick={()=>void markAllNotificationsRead()}>Mark all read</button>}<button type="button" className="notification-close" onClick={()=>setNotificationOpen(false)} aria-label="Close"><X size={16}/></button></div></div><div className="push-notification-controls">{!pushSupported?<small>Browser push is not supported on this device.</small>:<><span><strong>Browser alerts</strong><small>{pushEnabled?"Enabled on this device":"Get alerts when Nexora is not open"}</small></span>{pushEnabled?<><button type="button" disabled={pushBusy} onClick={()=>void sendBrowserPushTest()}>{pushBusy?"Working…":"Send test"}</button><button type="button" disabled={pushBusy} onClick={()=>void disableBrowserPush()}>Disable</button></>:<button type="button" disabled={pushBusy} onClick={()=>void enableBrowserPush()}>{pushBusy?"Enabling…":"Enable"}</button>}</>}</div>{notificationLoading?<div className="notification-empty">Loading notifications…</div>:notifications.length===0?<div className="notification-empty"><span className="notification-empty-icon"><Bell size={20}/></span><strong>You’re all caught up</strong><small>New workspace updates will appear here.</small></div>:<div className="notification-list">{notifications.map(notification=><button type="button" key={notification.id} className={"notification-item "+(!notification.readAt?"unread":"")} onClick={()=>void markNotificationRead(notification)}><span className="notification-dot"/><span className="notification-copy"><strong>{notification.title}</strong><small>{notification.message}</small><time>{new Date(notification.createdAt).toLocaleString([], {dateStyle:"short",timeStyle:"short"})}</time></span></button>)}</div>}</div></>}</div><span className="top-divider"/><button type="button" className="top-profile-trigger" onClick={openProfileEditor} aria-label="Edit your profile" title="Edit your profile">{user?.profileImageData?<img src={user.profileImageData} alt="" />:<span>{user?.name?.split(" ").map(part => part[0] ?? "").join("").slice(0,2).toUpperCase() ?? "NX"}</span>}</button></div></header>
      {promotionNotice && <div className="promotion-modal-backdrop" role="presentation">
        <section className="promotion-modal" role="dialog" aria-modal="true" aria-labelledby="promotion-modal-title">
          <div className="promotion-modal-icon"><Sparkles size={28}/></div>
          <span className="promotion-modal-eyebrow">{promotionNotice.type === "DEPARTMENT_HEAD_APPOINTMENT" ? "LEADERSHIP APPOINTMENT" : "ROLE UPDATE"}</span>
          <h2 id="promotion-modal-title">{promotionNotice.title}</h2>
          <p>{promotionNotice.message}</p>
          <div className="promotion-modal-details"><ShieldCheck size={17}/><span>{promotionNotice.type === "DEPARTMENT_HEAD_APPOINTMENT" ? "You are now recognised as the department lead. Your department leadership permissions are active." : "Your new workspace role and its permissions are now active. Your access has been updated."}</span></div>
          <button type="button" className="btn primary promotion-modal-acknowledge" onClick={async () => {
            await markNotificationRead({ ...promotionNotice, href: "" });
            setPromotionNotice(null);
          }}>Got it</button>
        </section>
      </div>}
      <div className="content">
        {notice&&<div className="notice" role="status" aria-live="polite"><span>{notice}</span><button onClick={closeNotice} aria-label="Dismiss"><X size={16}/></button></div>}
        <section className="page-heading"><div><div className="eyebrow"><i/> {active==="Super Admin"?"NEXORA PLATFORM CONTROL":active==="Platform setup"?"SECURE PLATFORM INITIALIZATION":"YOUR PEOPLE, AT A GLANCE"}</div><h1>{active==="Overview"?`Welcome back, ${user?.name?.split(" ")[0] ?? "there"}!`:active==="Super Admin"?"Platform administration":active}</h1><p>{active==="Super Admin"?"Manage customer workspaces, platform adoption and subscription health.":pageDescriptions[active] ?? "Manage your workspace."}</p></div><div className="heading-buttons">{["Employees","Attendance","Leave management","Departments","Payroll","Audit log","Onboarding","Offboarding","Performance"].includes(active)&&<button className="btn secondary" onClick={exportCurrentReport}><Download size={16}/> Export report</button>}{active==="Employees"&&canManageAccounts&&<button className="btn primary" onClick={()=>setShowAdd(true)}><Plus size={17}/> Add employee</button>}</div></section>
        {active === "Overview" && activeOrganization?.role === "EMPLOYEE" && activeOrganization.id && (entitlementInfo?.featureAccess.employeeSelfService === true ? <Suspense fallback={<div className="panel simple-panel">Loading section…</div>}><EmployeePortal organizationId={activeOrganization.id} organizationName={activeOrganization.name} user={user} updateProfile={updateProfile} onSignOut={() => void logout()} /></Suspense> : <section className="panel simple-panel"><h2>{entitlementInfo ? "Employee self-service is not included" : "Workspace access could not be verified"}</h2><p>{entitlementInfo ? `Your employer's ${entitlementInfo.plan.name} plan does not include the employee self-service portal. Please contact your workspace administrator about upgrading.` : "Nexora could not verify your workspace plan. Refresh the page or contact your workspace administrator."}</p></section>)}
        {active === "Overview" && activeOrganization?.role !== "EMPLOYEE" && <><section className="metrics">
          <article className="metric"><div className="metric-top">Total employees<span className="metric-icon purple"><Users size={18}/></span></div><div className="metric-value">{customPeople.length}</div><p>Across all departments</p></article>
          <article className="metric"><div className="metric-top">Attendance<span className="metric-icon green"><Activity size={18}/></span></div><div className="metric-value">{attendanceRecords.filter(record=>record.checkInAt).length}</div><p>Employees checked in today</p></article>
          <article className="metric"><div className="metric-top">Leave requests<span className="metric-icon amber"><CalendarDays size={18}/></span></div><div className="metric-value">{leaveRequests.filter(request=>request.status==="PENDING").length}</div><p>Requests awaiting review</p></article>
          <article className="metric"><div className="metric-top">Payroll<span className="metric-icon rose"><ShieldCheck size={18}/></span></div><div className="metric-value">Manual</div><p>Draft runs and approvals; no payments</p></article>
        </section>
        <section className="analytics">
          <article className="panel workforce"><div className="panel-title"><div><h2>Workforce overview</h2><p>Attendance snapshot for {attendanceDate || "today"}</p></div><button className="select-pill" onClick={()=>setActive("Attendance")}>View attendance <ArrowUpRight size={14}/></button></div><div className="chart-number"><strong>{customPeople.length}</strong><span>saved employee records</span><i><ShieldCheck size={13}/> Live</i></div><div className="attendance-snapshot"><div><span>Check-ins recorded</span><strong>{attendanceLoading ? "—" : attendanceRecords.filter(record=>record.checkInAt).length}</strong></div><div><span>Active employees</span><strong>{customPeople.filter(person=>person.status==="Active").length}</strong></div><p>{attendanceLoading ? "Loading attendance records…" : attendanceRecords.length ? "Live records for the selected attendance date." : "No attendance entries have been recorded for this date yet."}</p></div><div className="chart-footer"><span><i/> Active employees</span><span>Live employee directory data</span></div></article>
          <article className="panel distribution"><div className="panel-title"><div><h2>Team distribution</h2><p>Active employees by department</p></div><button className="icon-btn" aria-label="Department info" onClick={()=>setNotice("This chart uses active employee records only. Department shares are rounded to total exactly 100%.")}><MoreHorizontal size={18}/></button></div><div className="donut-area"><div className="donut" role="img" aria-label={`Department distribution across ${activePeople.length} active employees`} style={{background:departmentGradient}}><div><strong>{activePeople.length}</strong><span>active employees</span></div></div></div><div className="dept-list">{departments.map(d=><div className="dept" key={d.name}><span><i style={{background:d.color}}/>{d.name}<small>{d.count}</small></span><strong>{d.percent}%</strong></div>)}</div>{activePeople.length===0&&<p className="empty">No active employee records to display yet.</p>}</article>
        </section>
        <section className="panel people-panel"><div className="panel-title people-heading"><div><div className="title-line"><h2>{active==="Overview"?"People at a glance":active}</h2><span className="count">{allPeople.length} shown</span></div><p>Stay close to the people who move your business forward.</p></div><button className="link-btn" onClick={()=>setActive("Employees")}>View all <ArrowUpRight size={15}/></button></div><div className="table-scroll"><table><thead><tr><th>EMPLOYEE</th><th>DEPARTMENT</th><th>EMPLOYMENT</th><th>EMAIL</th><th/></tr></thead><tbody>{allPeople.slice(0,7).map(p=><tr key={p.name}><td><div className="person"><span className={`avatar avatar-${p.color}`}>{p.initials}</span><span><strong>{p.name}</strong><small>{p.role}</small></span></div></td><td>{p.department}</td><td><span className={`status ${p.status.toLowerCase().replace(" ","-")}`}><i/>{p.status}</span></td><td>{p.email || "—"}</td><td><button className="icon-btn" aria-label={`Edit ${p.name}`} onClick={()=>openEmployeeEditor(p)}><MoreHorizontal size={17}/></button></td></tr>)}</tbody></table>{allPeople.length===0&&<div className="empty">No people match “{search}”. Try another search.</div>}</div><div className="table-footer"><span>Showing <strong>{Math.min(allPeople.length,7)}</strong> employee records</span><button onClick={()=>setShowAdd(true)}>Add a team member <Plus size={14}/></button></div></section>
        <section className="callout"><span className="callout-icon"><Sparkles size={19}/></span><div><strong>Your workspace, your way.</strong><p>Bring employee records, attendance, leave and payroll together in one connected workspace.</p></div><button onClick={()=>setShowAdd(true)}>Add your first employee <ArrowUpRight size={15}/></button></section></>}
        {active !== "Overview" && renderWorkspaceView()}
        <footer className="footer"><span>© 2026 Nexora Workforce</span><span><i/> {active==="Super Admin"||active==="Platform setup"?"Platform administration":"Organization workspace"}</span><button type="button" className="footer-support-link" onClick={()=>setHelpOpen(true)}>Need a hand?</button></footer>
      </div>
    </main>
    {helpOpen && <Suspense fallback={<div className="panel simple-panel">Loading section…</div>}><SupportCenter onClose={()=>setHelpOpen(false)} userName={user?.name ?? ""} userEmail={user?.email ?? ""} organizationName={activeOrganization?.name ?? ""} organizationId={activeOrganization?.id} isPlatformAdmin={!!platformAccess?.isPlatformAdmin}/></Suspense>}
    {editingAttendance && <div className="modal-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget&&!attendanceSaving)setEditingAttendance(null)}}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="attendance-correction-title"><button className="modal-close icon-btn" onClick={()=>setEditingAttendance(null)} aria-label="Close" disabled={attendanceSaving}><X size={18}/></button><span className="modal-kicker">ATTENDANCE REGISTER</span><h2 id="attendance-correction-title">Correct attendance</h2><p>Update the recorded times for {editingAttendance.employee.name}. This correction will be saved in the workspace audit log.</p><form onSubmit={saveAttendanceCorrection}><label>Check-in time<input type="datetime-local" value={editAttendanceCheckIn} onChange={event=>setEditAttendanceCheckIn(event.target.value)}/></label><label>Check-out time<input type="datetime-local" value={editAttendanceCheckOut} onChange={event=>setEditAttendanceCheckOut(event.target.value)}/></label><label>Correction note<input maxLength={500} value={editAttendanceNote} onChange={event=>setEditAttendanceNote(event.target.value)} placeholder="Reason for adjustment"/></label><div className="modal-actions"><button type="button" className="btn secondary" onClick={()=>setEditingAttendance(null)} disabled={attendanceSaving}>Cancel</button><button type="submit" className="btn primary" disabled={attendanceSaving}>{attendanceSaving?"Saving…":"Save correction"}</button></div></form><small className="demo-note"><ShieldCheck size={13}/> Only HR and managers can correct records. All changes are auditable.</small></section></div>}
    {showDepartmentForm ? <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget&&!departmentSaving){setEditingDepartment(null);setShowDepartmentForm(false);setDepartmentName("");setDepartmentDescription("");setDepartmentHeadId("")}}}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="department-form-title"><button className="modal-close icon-btn" onClick={()=>{setEditingDepartment(null);setShowDepartmentForm(false);setDepartmentName("");setDepartmentDescription("");setDepartmentHeadId("")}} aria-label="Close" disabled={departmentSaving}><X size={18}/></button><span className="modal-kicker">WORKSPACE STRUCTURE</span><h2 id="department-form-title">{editingDepartment ? "Edit department" : "Create department"}</h2><p>Department records belong to the current organization workspace.</p><form onSubmit={saveDepartment}><label>Department name<input required minLength={2} maxLength={100} value={departmentName} onChange={e=>setDepartmentName(e.target.value)} placeholder="e.g. Engineering"/></label><label>Department profile picture<input type="file" accept="image/png,image/jpeg,image/webp" onChange={event=>{const file=event.target.files?.[0];if(!file)return;if(file.size>1024*1024){setNotice("Department image must be under 1 MB.");return;}const reader=new FileReader();reader.onload=()=>setDepartmentProfileImageData(typeof reader.result==="string"?reader.result:null);reader.readAsDataURL(file);}}/></label>{departmentProfileImageData&&<div className="department-photo-preview"><img src={departmentProfileImageData} alt="Department profile preview"/><button type="button" className="btn secondary" onClick={()=>setDepartmentProfileImageData(null)}>Remove photo</button></div>}<label>Description<textarea maxLength={500} value={departmentDescription} onChange={e=>setDepartmentDescription(e.target.value)} placeholder="What does this department do?"/></label>{canManageDepartments && <label>Department head<select value={departmentHeadId} onChange={e=>setDepartmentHeadId(e.target.value)}><option value="">No department head</option>{customPeople.filter(person => person.id && person.department.toLowerCase() === (editingDepartment?.name ?? departmentName).toLowerCase()).map(person=><option key={person.id} value={person.id}>{person.name} — {person.role}</option>)}</select></label>}<button className="btn primary submit" type="submit" disabled={departmentSaving}>{departmentSaving ? "Saving…" : editingDepartment ? "Save changes" : "Create department"}</button></form><small className="demo-note"><ShieldCheck size={13}/> Department changes are recorded in the audit log.</small></section></div> : null}
    {viewingEmployee&&<div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)setViewingEmployee(null)}}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="employee-profile-title"><button className="modal-close icon-btn" onClick={()=>setViewingEmployee(null)} aria-label="Close"><X size={18}/></button><span className="modal-kicker">EMPLOYEE PROFILE</span><div className="employee-profile-heading"><span className="avatar avatar-blue">{viewingEmployee.profileImageData?<img src={viewingEmployee.profileImageData} alt=""/>:viewingEmployee.initials}</span><h2 id="employee-profile-title">{viewingEmployee.name}</h2></div><p>Employee information saved in this organization workspace.</p><div className="employee-profile-details"><div><small>Job title</small><strong>{viewingEmployee.role}</strong></div><div><small>Work email</small><strong>{viewingEmployee.email || "Not provided"}</strong></div><div><small>Department</small><strong>{viewingEmployee.department}</strong></div><div><small>Employment status</small><strong>{viewingEmployee.status}</strong></div><div><small>Phone</small><strong>{viewingEmployee.phone || "Not provided"}</strong></div><div><small>Work location</small><strong>{viewingEmployee.workLocation || "Not provided"}</strong></div><div><small>Employment type</small><strong>{(viewingEmployee.employmentType || "FULL_TIME").replaceAll("_"," ")}</strong></div><div><small>Start date</small><strong>{viewingEmployee.employmentStartDate ? new Date(viewingEmployee.employmentStartDate).toLocaleDateString() : "Not set"}</strong></div><div><small>Contract end</small><strong>{viewingEmployee.contractEndDate ? new Date(viewingEmployee.contractEndDate).toLocaleDateString() : "Not set"}</strong></div><div><small>Probation end</small><strong>{viewingEmployee.probationEndDate ? new Date(viewingEmployee.probationEndDate).toLocaleDateString() : "Not set"}</strong></div><div><small>Reports to</small><strong>{viewingEmployee.managerName || "No direct manager"}</strong></div></div>
      <section className="employee-history-section"><div className="panel-title"><div><h3>Employment history</h3><p>Recorded changes and HR decisions for this employee.</p></div></div>
        {employeeHistoryLoading ? <p>Loading employment history…</p> : employeeHistoryError ? <p className="form-error">{employeeHistoryError}</p> : !["OWNER","ADMIN","HR_MANAGER"].includes(activeOrganization?.role ?? "") ? <p>Employment history is available to HR and workspace administrators.</p> : employeeHistory.length === 0 ? <p>No employment history has been recorded yet.</p> :
          <ol className="employee-history-list">{employeeHistory.map(item => <li key={item.id}><strong>{item.summary}</strong><small>{new Date(item.effectiveDate).toLocaleDateString()} · {item.changeType.replaceAll("_"," ").toLowerCase()}</small>{typeof item.details?.reason === "string" && item.details.reason ? <p>{item.details.reason}</p> : null}</li>)}</ol>}
      </section>
      <button className="btn primary submit" onClick={()=>{const person=viewingEmployee;setViewingEmployee(null);openEmployeeEditor(person)}}>Edit employee details</button></section></div>}
    {editingEmployee&&<div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget&&!employeeSaving)setEditingEmployee(null)}}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="edit-employee-title"><button className="modal-close icon-btn" onClick={()=>setEditingEmployee(null)} aria-label="Close" disabled={employeeSaving}><X size={18}/></button><span className="modal-kicker">EMPLOYEE DIRECTORY</span><h2 id="edit-employee-title">Edit employee</h2><p>Update this employee's details and employment status in the current workspace.</p><form onSubmit={saveEmployee}><label>Full name<input required minLength={2} maxLength={120} value={editName} onChange={e=>setEditName(e.target.value)}/></label><label>Work email<input required type="email" maxLength={254} value={editEmail} onChange={e=>setEditEmail(e.target.value)}/></label><label>Job title<input required minLength={2} maxLength={120} value={editRole} onChange={e=>setEditRole(e.target.value)}/></label><label>Department<input required maxLength={100} value={editTeam} onChange={e=>setEditTeam(e.target.value)}/></label><label>Reports to<select value={editManagerId} onChange={e=>setEditManagerId(e.target.value)}><option value="">No direct manager</option>{customPeople.filter(person=>person.id&&person.id!==editingEmployee?.id&&person.status!=="Terminated").map(person=><option key={person.id} value={person.id}>{person.name} — {person.role}</option>)}</select></label><label>Phone number<input type="tel" maxLength={40} value={editPhone} onChange={e=>setEditPhone(e.target.value)}/></label><label>Work location<input maxLength={120} value={editLocation} onChange={e=>setEditLocation(e.target.value)}/></label><label>Employment type<select value={editEmploymentType} onChange={e=>setEditEmploymentType(e.target.value)}><option value="FULL_TIME">Full-time</option><option value="PART_TIME">Part-time</option><option value="CONTRACT">Contract</option><option value="TEMPORARY">Temporary</option><option value="INTERN">Intern</option><option value="CASUAL">Casual</option></select></label><label>Employment start date<input type="date" value={editStartDate} onChange={e=>setEditStartDate(e.target.value)}/></label><label>Contract end date<input type="date" value={editContractEndDate} onChange={e=>setEditContractEndDate(e.target.value)}/></label><label>Probation end date<input type="date" value={editProbationEndDate} onChange={e=>setEditProbationEndDate(e.target.value)}/></label><label>Employment status<select value={editStatus} onChange={e=>setEditStatus(e.target.value)}><option value="ACTIVE">Active</option><option value="ON_LEAVE">On leave</option><option value="INACTIVE">Inactive</option><option value="TERMINATED">Terminated</option></select></label><button className="btn primary submit" type="submit" disabled={employeeSaving}>{employeeSaving?"Saving…":"Save changes"}</button></form><small className="demo-note"><ShieldCheck size={13}/> Changes are recorded in the organization audit log.</small></section></div>}
    {showProfile&&<div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget&&!profileSaving)setShowProfile(false)}}><section className="modal profile-editor-modal" role="dialog" aria-modal="true" aria-labelledby="profile-title" aria-describedby="profile-description"><button className="modal-close icon-btn" onClick={()=>setShowProfile(false)} aria-label="Close" disabled={profileSaving}><X size={18}/></button><span className="modal-kicker">YOUR NEXORA ACCOUNT</span><h2 id="profile-title">Your profile</h2><p id="profile-description">Keep your account details and profile photo up to date.</p><div className="profile-photo-editor"><div className="profile-photo-preview">{profileImageData?<img src={profileImageData} alt="Profile preview"/>:<span>{profileName.split(/\s+/).filter(Boolean).slice(0,2).map(part=>part[0]??"").join("").toUpperCase()||"NX"}</span>}</div><div className="profile-photo-actions"><strong>Profile photo</strong><small>Square image · JPG, PNG or WebP · up to 8 MB</small><label className="profile-photo-upload"><Camera size={14}/> {profileImageData?"Change photo":"Upload photo"}<input type="file" accept="image/jpeg,image/png,image/webp" disabled={profileSaving} onChange={event=>{const file=event.target.files?.[0];event.target.value="";void handleProfilePhoto(file)}}/></label>{profileImageData&&<button type="button" className="profile-photo-remove" onClick={()=>setProfileImageData(null)} disabled={profileSaving}>Remove photo</button>}</div></div><form onSubmit={saveProfile}><label>Full name<input required minLength={2} maxLength={100} value={profileName} onChange={e=>setProfileName(e.target.value)} placeholder="Your full name"/></label><label>Email address<input required type="email" maxLength={254} value={profileEmail} onChange={e=>setProfileEmail(e.target.value)} placeholder="you@company.com"/></label><button className="btn primary submit" type="submit" disabled={profileSaving}>{profileSaving?"Saving…":"Save profile"}</button></form><small className="demo-note"><ShieldCheck size={13}/> Your photo and account details are securely saved to your Nexora account.</small><div className="modal-divider"/><h3>Change password</h3><p>Use at least 10 characters. Other active sessions will be revoked.</p><form onSubmit={savePassword}><label>Current password<input type="password" autoComplete="current-password" required value={currentPassword} onChange={e=>setCurrentPassword(e.target.value)}/></label><label>New password<input type="password" autoComplete="new-password" minLength={10} maxLength={128} required value={newPassword} onChange={e=>setNewPassword(e.target.value)}/></label><label>Confirm new password<input type="password" autoComplete="new-password" minLength={10} maxLength={128} required value={confirmPassword} onChange={e=>setConfirmPassword(e.target.value)}/></label><button className="btn secondary submit" type="submit" disabled={passwordSaving}>{passwordSaving?"Updating…":"Update password"}</button></form></section></div>}
    {invitationLink && <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)setInvitationLink("")}}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="invite-link-title"><button className="modal-close icon-btn" onClick={()=>setInvitationLink("")} aria-label="Close"><X size={18}/></button><span className="modal-kicker">EMPLOYEE ACCOUNT INVITATION</span><h2 id="invite-link-title">Share the secure invite</h2><p>This one-time link expires in 7 days. The employee must use the email address on their employee record.</p><label>Invitation link<input readOnly value={invitationLink} onFocus={e=>e.currentTarget.select()}/></label><button className="btn primary submit" onClick={()=>{void navigator.clipboard?.writeText(invitationLink).then(()=>setNotice("Invitation link copied."),()=>setNotice("Select the link above and copy it manually."))}}>Copy invitation link</button><small className="demo-note"><ShieldCheck size={13}/> The invitation token is single-use and stored as a hash.</small></section></div>}
    {showAdd&&<div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget&&!addEmployeeSaving){setShowAdd(false);setAddEmployeeError("")}}}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="add-title" aria-describedby="add-description"><button className="modal-close icon-btn" onClick={()=>{setShowAdd(false);setAddEmployeeError("")}} aria-label="Close" disabled={addEmployeeSaving}><X size={18}/></button><span className="modal-kicker">YOUR PEOPLE, IN ONE PLACE</span><h2 id="add-title">Add a team member</h2><p id="add-description">This employee will be saved to your organization’s secure workspace.</p>{addEmployeeError&&<div className="platform-error" role="alert" aria-live="polite">{addEmployeeError}</div>}<form onSubmit={addPerson}><label>Full name<input required minLength={2} value={name} onChange={e=>{setName(e.target.value);setAddEmployeeError("")}} placeholder="e.g. Maya Chen"/></label><label>Work email<input required type="email" maxLength={254} value={email} onChange={e=>{setEmail(e.target.value);setAddEmployeeError("")}} placeholder="maya@company.com"/></label><label>Job title<input required minLength={2} value={role} onChange={e=>{setRole(e.target.value);setAddEmployeeError("")}} placeholder="e.g. Product Designer"/></label><label>Department<input required maxLength={100} value={team} onChange={e=>{setTeam(e.target.value);setAddEmployeeError("")}} placeholder="e.g. Engineering"/></label><label>Reports to <span className="muted">(optional)</span><select value={employeeManagerId} onChange={e=>setEmployeeManagerId(e.target.value)}><option value="">No direct manager</option>{customPeople.filter(person=>person.id&&person.status!=="Terminated").map(person=><option key={person.id} value={person.id}>{person.name} — {person.role}</option>)}</select></label><label>Phone number <span className="muted">(optional)</span><input type="tel" maxLength={40} value={employeePhone} onChange={e=>setEmployeePhone(e.target.value)} placeholder="+254 7xx xxx xxx"/></label><label>Work location <span className="muted">(optional)</span><input maxLength={120} value={employeeLocation} onChange={e=>setEmployeeLocation(e.target.value)} placeholder="e.g. Nairobi office / Remote"/></label><label>Employment type<select value={employeeType} onChange={e=>setEmployeeType(e.target.value)}><option value="FULL_TIME">Full-time</option><option value="PART_TIME">Part-time</option><option value="CONTRACT">Contract</option><option value="TEMPORARY">Temporary</option><option value="INTERN">Intern</option><option value="CASUAL">Casual</option></select></label><label>Employment start date <span className="muted">(optional)</span><input type="date" value={employmentStartDate} onChange={e=>setEmploymentStartDate(e.target.value)}/></label><label>Contract end date <span className="muted">(optional)</span><input type="date" value={contractEndDate} onChange={e=>setContractEndDate(e.target.value)}/></label><label>Probation end date <span className="muted">(optional)</span><input type="date" value={probationEndDate} onChange={e=>setProbationEndDate(e.target.value)}/></label><button className="btn primary submit" type="submit" disabled={addEmployeeSaving}>{addEmployeeSaving?"Saving…":<>Add employee <Plus size={16}/></>}</button></form><small className="demo-note"><ShieldCheck size={13}/> Saved securely to your organization.</small></section></div>}
    {renewalAlertId && (() => { const notification = notifications.find(item => item.id === renewalAlertId); if (!notification) return null; return <div className="modal-backdrop renewal-reminder-backdrop"><section className="modal renewal-reminder-card" role="dialog" aria-modal="true" aria-labelledby="renewal-reminder-title"><button className="modal-close icon-btn" onClick={() => { setDismissedRenewalIds(ids => [...ids, notification.id]); setRenewalAlertId(null); }} aria-label="Dismiss renewal reminder"><X size={18}/></button><span className="modal-kicker">SUBSCRIPTION REMINDER</span><h2 id="renewal-reminder-title">{notification.title}</h2><p>{notification.message}</p><div className="modal-actions"><button type="button" className="btn secondary" onClick={() => { setDismissedRenewalIds(ids => [...ids, notification.id]); setRenewalAlertId(null); }}>Remind me later</button><button type="button" className="btn primary" onClick={() => { setRenewalAlertId(null); void markNotificationRead(notification); setActive("Subscription"); }}>Review subscription</button></div></section></div>; })()}
  </div>;
}

// Super Admin console visual refresh.
