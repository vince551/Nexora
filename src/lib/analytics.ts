import { httpsCallable } from "firebase/functions";
import { firebaseConfigured, functions } from "./firebase";

export interface WorkforceAnalytics {
  employeeCount: number;
  attendanceRecordsToday: number;
  lateAttendanceToday: number;
  lateRatePercent: number;
  pendingLeaveRequests: number;
  departmentCounts: Record<string, number>;
  subscription: {
    planId: string;
    status: string;
    currentPeriodEnd: string | null;
  } | null;
  calculatedAt: string;
}

export async function fetchWorkforceAnalytics(): Promise<WorkforceAnalytics> {
  if (!firebaseConfigured) {
    throw new Error("Connect Firebase before loading live workforce analytics.");
  }
  const callable = httpsCallable<Record<string, never>, WorkforceAnalytics>(
    functions,
    "getWorkforceAnalytics",
  );
  const result = await callable({});
  return result.data;
}
