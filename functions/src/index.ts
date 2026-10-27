import { initializeApp } from "firebase-admin/app";
import { FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { logger } from "firebase-functions";

initializeApp();
const db = getFirestore();

function slugify(value: string) {
  return value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
}

/**
 * Creates an organization and its first owner using the trusted Admin SDK.
 * The caller must already be authenticated with Firebase Auth. Role and tenant
 * identifiers are assigned server-side, never accepted from the client.
 */
export const createOrganization = onCall({ enforceAppCheck: false, maxInstances: 10 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in before creating an organization.");
  const uid = request.auth.uid;
  const organizationName = typeof request.data?.organizationName === "string" ? request.data.organizationName.trim() : "";
  const ownerName = typeof request.data?.ownerName === "string" ? request.data.ownerName.trim() : "";
  if (organizationName.length < 2 || organizationName.length > 100) {
    throw new HttpsError("invalid-argument", "Organization name must be between 2 and 100 characters.");
  }
  if (ownerName.length < 2 || ownerName.length > 100) {
    throw new HttpsError("invalid-argument", "Your name must be between 2 and 100 characters.");
  }

  const userRef = db.collection("users").doc(uid);
  const existing = await userRef.get();
  if (existing.exists && existing.get("organizationId")) {
    throw new HttpsError("already-exists", "This account already belongs to an organization.");
  }

  const baseSlug = slugify(organizationName) || "organization";
  const orgRef = db.collection("organizations").doc();
  const memberRef = orgRef.collection("members").doc(uid);
  const billingRef = orgRef.collection("billing").doc("current");
  const now = FieldValue.serverTimestamp();
  const batch = db.batch();
  batch.create(orgRef, {
    name: organizationName,
    slug: baseSlug,
    ownerUid: uid,
    status: "active",
    plan: "free",
    createdAt: now,
    updatedAt: now
  });
  batch.set(memberRef, {
    uid,
    displayName: ownerName,
    email: request.auth.token.email ?? null,
    role: "OWNER",
    status: "active",
    createdAt: now
  });
  batch.create(billingRef, {
    organizationId: orgRef.id,
    ownerUid: uid,
    planId: "trial",
    status: "trialing",
    billingCycle: "trial",
    amountMinor: 0,
    currency: "KES",
    provider: "none",
    trialStartedAt: now,
    currentPeriodEnd: Timestamp.fromDate(new Date(Date.now() + 14 * 24 * 60 * 60 * 1000)),
    createdAt: now,
    updatedAt: now,
    schemaVersion: 1
  });
  batch.set(userRef, {
    uid,
    displayName: ownerName,
    email: request.auth.token.email ?? null,
    organizationId: orgRef.id,
    organizationName,
    role: "OWNER",
    createdAt: now,
    updatedAt: now
  });
  try {
    await batch.commit();
  } catch (error) {
    logger.error("Organization creation failed", { uid, error });
    throw new HttpsError("internal", "We could not create your organization. Please try again.");
  }
  return { organizationId: orgRef.id, organizationName, role: "OWNER" };
});

/** Invite acceptance should be implemented with short-lived, server-issued invitation tokens. */
export const health = onCall(() => ({ status: "ok", service: "nexora-functions" }));

/**
 * Tenant-scoped, read-only analytics for the signed-in organization's managers.
 * Monetary/payroll figures are deliberately excluded until payroll rules are verified.
 */
export const getWorkforceAnalytics = onCall({ maxInstances: 10 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to view analytics.");
  const uid = request.auth.uid;
  const userSnapshot = await db.collection("users").doc(uid).get();
  if (!userSnapshot.exists) throw new HttpsError("failed-precondition", "Complete organization setup first.");
  const user = userSnapshot.data()!;
  const organizationId = typeof user.organizationId === "string" ? user.organizationId : "";
  if (!organizationId) throw new HttpsError("failed-precondition", "This account is not linked to an organization.");
  if (!["OWNER", "ADMIN", "HR_MANAGER"].includes(String(user.role))) {
    throw new HttpsError("permission-denied", "Only organization managers can view workforce analytics.");
  }

  const [employeeSnapshot, attendanceSnapshot, leaveSnapshot, billingSnapshot] = await Promise.all([
    db.collection("employees").where("organizationId", "==", organizationId).get(),
    db.collection("attendance").where("organizationId", "==", organizationId).get(),
    db.collection("leaveRequests").where("organizationId", "==", organizationId).get(),
    db.doc(`organizations/${organizationId}/billing/current`).get()
  ]);
  const employees = employeeSnapshot.docs.map((doc) => doc.data());
  const attendance = attendanceSnapshot.docs.map((doc) => doc.data());
  const leaveRequests = leaveSnapshot.docs.map((doc) => doc.data());
  const today = new Date().toISOString().slice(0, 10);
  const todayAttendance = attendance.filter((record) => {
    if (typeof record.date === "string") return record.date.slice(0, 10) === today;
    const stamp = record.checkInAt ?? record.checkedInAt ?? record.createdAt;
    if (stamp && typeof stamp.toDate === "function") return stamp.toDate().toISOString().slice(0, 10) === today;
    return false;
  });
  const lateCount = todayAttendance.filter((record) => ["late", "LATE"].includes(String(record.status))).length;
  const pendingLeaveRequests = leaveRequests.filter((record) => ["pending", "PENDING"].includes(String(record.status))).length;
  const departmentCounts: Record<string, number> = {};
  for (const employee of employees) {
    const department = typeof employee.department === "string" && employee.department.trim()
      ? employee.department.trim()
      : "Unassigned";
    departmentCounts[department] = (departmentCounts[department] || 0) + 1;
  }
  const percentage = (numerator: number, denominator: number) => denominator > 0
    ? Math.round((numerator / denominator) * 10000) / 100
    : 0;

  return {
    employeeCount: employees.length,
    attendanceRecordsToday: todayAttendance.length,
    lateAttendanceToday: lateCount,
    lateRatePercent: percentage(lateCount, todayAttendance.length),
    pendingLeaveRequests,
    departmentCounts,
    subscription: billingSnapshot.exists ? {
      planId: billingSnapshot.get("planId") || "unknown",
      status: billingSnapshot.get("status") || "unknown",
      currentPeriodEnd: billingSnapshot.get("currentPeriodEnd")?.toDate?.().toISOString() || null
    } : null,
    calculatedAt: new Date().toISOString()
  };
});
