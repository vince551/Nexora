import { randomUUID, timingSafeEqual } from "node:crypto";
import { initializeApp } from "firebase-admin/app";
import { FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { logger } from "firebase-functions";

initializeApp();
const db = getFirestore();
const intasendPublishableKey = defineSecret("INTASEND_PUBLISHABLE_KEY");
const intasendSecretKey = defineSecret("INTASEND_SECRET_KEY");
const intasendWebhookChallenge = defineSecret("INTASEND_WEBHOOK_CHALLENGE");
const BILLING_CYCLES = new Set(["weekly", "monthly", "yearly"]);
const PERIOD_DAYS: Record<string, number> = { weekly: 7, monthly: 30, yearly: 365 };
const PRICE_ENV: Record<string, string> = {
  weekly: "NEXORA_PRICE_WEEKLY_KES",
  monthly: "NEXORA_PRICE_MONTHLY_KES",
  yearly: "NEXORA_PRICE_YEARLY_KES"
};
const INTASEND_API = "https://api.intasend.com/api/v1/";

function configuredPrice(cycle: string): number {
  const raw = process.env[PRICE_ENV[cycle]];
  if (!raw || !/^\d+(\.\d{1,2})?$/.test(raw) || Number(raw) <= 0) {
    throw new HttpsError("failed-precondition", `Pricing for the ${cycle} plan is not configured. No payment was started.`);
  }
  return Number(raw);
}

function cents(value: unknown): number | null {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) : null;
}

function safeEqual(left: unknown, right: unknown): boolean {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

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
    trialUsedAt: now,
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


/** Creates a hosted IntaSend checkout; only the verified webhook activates a paid plan. */
export const createSubscriptionCheckout = onCall({
  maxInstances: 10,
  secrets: [intasendPublishableKey]
}, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in before starting checkout.");
  const uid = request.auth.uid;
  const cycle = typeof request.data?.billingCycle === "string" ? request.data.billingCycle.toLowerCase() : "";
  if (!BILLING_CYCLES.has(cycle)) throw new HttpsError("invalid-argument", "Choose weekly, monthly or yearly billing.");
  const price = configuredPrice(cycle);
  const userSnapshot = await db.collection("users").doc(uid).get();
  const organizationId = userSnapshot.get("organizationId");
  if (typeof organizationId !== "string" || !organizationId) {
    throw new HttpsError("failed-precondition", "Create or join an organization before checkout.");
  }
  const organizationRef = db.doc(`organizations/${organizationId}`);
  const [organization, billing] = await Promise.all([
    organizationRef.get(),
    organizationRef.collection("billing").doc("current").get()
  ]);
  if (!organization.exists || organization.get("ownerUid") !== uid) {
    throw new HttpsError("permission-denied", "Only the organization owner can manage billing.");
  }
  const appBaseUrl = process.env.NEXORA_APP_BASE_URL;
  if (!appBaseUrl) throw new HttpsError("failed-precondition", "NEXORA_APP_BASE_URL is not configured.");
  const apiRef = `nexora-${organizationId.slice(0, 24)}-${randomUUID()}`;
  const redirectUrl = new URL("/?billing=return", appBaseUrl).toString();
  const response = await fetch(INTASEND_API + "checkout/", {
    method: "POST",
    headers: {
      "X-IntaSend-Public-API-Key": intasendPublishableKey.value(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      amount: price,
      currency: "KES",
      email: request.auth.token.email,
      api_ref: apiRef,
      unique_api_ref: true,
      redirect_url: redirectUrl,
      host: appBaseUrl
    })
  });
  const providerResult: any = await response.json().catch(() => ({}));
  if (!response.ok || !providerResult.url || !providerResult.id) {
    logger.error("Nexora IntaSend checkout creation failed", { status: response.status });
    throw new HttpsError("unavailable", "Checkout could not be created. No subscription was activated.");
  }
  const paymentRef = db.doc(`subscriptionPayments/${apiRef}`);
  const now = FieldValue.serverTimestamp();
  await db.runTransaction(async (transaction) => {
    transaction.create(paymentRef, {
      apiRef,
      provider: "intasend",
      providerCheckoutId: providerResult.id,
      organizationId,
      ownerUid: uid,
      billingCycle: cycle,
      amount: price,
      currency: "KES",
      status: "pending",
      createdAt: now,
      updatedAt: now
    });
    transaction.set(organizationRef.collection("billing").doc("current"), {
      organizationId,
      ownerUid: uid,
      planId: billing.get("planId") || "trial",
      status: billing.get("status") === "trialing" ? "trialing" : "awaiting_payment",
      paymentStatus: "pending",
      requestedBillingCycle: cycle,
      pendingPaymentRef: apiRef,
      provider: "intasend",
      updatedAt: now
    }, { merge: true });
  });
  return { checkoutUrl: providerResult.url, apiRef, message: "Checkout created. Paid access activates only after provider verification." };
});

/** IntaSend collection webhook. Never trust the redirect or webhook body alone. */
export const intasendSubscriptionWebhook = onRequest({
  secrets: [intasendSecretKey, intasendWebhookChallenge],
  maxInstances: 10
}, async (request, response) => {
  if (request.method !== "POST") {
    response.set("Allow", "POST").status(405).json({ error: "Method not allowed." });
    return;
  }
  const expectedChallenge = intasendWebhookChallenge.value();
  const secretKey = intasendSecretKey.value();
  if (!expectedChallenge || !secretKey) {
    response.status(503).json({ error: "Payment webhook is not configured." });
    return;
  }
  const event = request.body && typeof request.body === "object" ? request.body : {};
  if (!safeEqual(event.challenge, expectedChallenge)) {
    response.status(401).json({ error: "Invalid webhook challenge." });
    return;
  }
  if (event.topic !== "collection_event") {
    response.status(200).json({ received: true, ignored: true });
    return;
  }
  if (event.state !== "COMPLETE") {
    response.status(200).json({ received: true, ignored: true });
    return;
  }
  const invoiceId = typeof event.invoice_id === "string" ? event.invoice_id : "";
  const apiRef = typeof event.api_ref === "string" ? event.api_ref : "";
  if (!invoiceId || !apiRef) {
    response.status(400).json({ error: "Missing invoice or payment reference." });
    return;
  }
  try {
    const verifyResponse = await fetch(INTASEND_API + "payment/status/", {
      method: "POST",
      headers: { Authorization: "Bearer " + secretKey, "Content-Type": "application/json" },
      body: JSON.stringify({ invoice_id: invoiceId })
    });
    const verifyBody: any = await verifyResponse.json().catch(() => ({}));
    const invoice = verifyBody.invoice || verifyBody;
    if (!verifyResponse.ok || invoice.state !== "COMPLETE" || invoice.invoice_id !== invoiceId || invoice.api_ref !== apiRef) {
      response.status(400).json({ error: "IntaSend could not verify this completed payment." });
      return;
    }
    const paymentRef = db.doc(`subscriptionPayments/${apiRef}`);
    const paymentSnapshot = await paymentRef.get();
    if (!paymentSnapshot.exists) {
      response.status(404).json({ error: "Payment reference was not found." });
      return;
    }
    const payment = paymentSnapshot.data()!;
    if (payment.provider !== "intasend" || payment.apiRef !== apiRef) {
      response.status(400).json({ error: "Payment reference mismatch." });
      return;
    }
    if (invoice.currency !== payment.currency || cents(invoice.value) !== cents(payment.amount)) {
      response.status(400).json({ error: "Verified payment amount or currency does not match the pending payment." });
      return;
    }
    const organizationId = payment.organizationId;
    const billingRef = db.doc(`organizations/${organizationId}/billing/current`);
    const now = Timestamp.now();
    const periodDays = PERIOD_DAYS[payment.billingCycle];
    if (!periodDays) {
      response.status(400).json({ error: "Unsupported billing cycle." });
      return;
    }
    const periodEnd = Timestamp.fromMillis(now.toMillis() + periodDays * 24 * 60 * 60 * 1000);
    await db.runTransaction(async (transaction) => {
      const [freshPayment, freshBilling] = await Promise.all([transaction.get(paymentRef), transaction.get(billingRef)]);
      const latest = freshPayment.data();
      if (latest?.status === "paid" && latest.invoiceId === invoiceId) return;
      if (latest?.status !== "pending" || latest.organizationId !== organizationId || latest.ownerUid !== payment.ownerUid) {
        throw new Error("Payment is not pending or ownership does not match.");
      }
      transaction.set(paymentRef, {
        status: "paid",
        invoiceId,
        providerReference: invoice.provider_ref || invoice.mpesa_reference || null,
        verifiedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      transaction.set(billingRef, {
        organizationId,
        ownerUid: payment.ownerUid,
        planId: payment.billingCycle,
        status: "active",
        paymentStatus: "paid",
        provider: "intasend",
        billingCycle: payment.billingCycle,
        amount: payment.amount,
        currency: payment.currency,
        lastPaymentRef: apiRef,
        lastInvoiceId: invoiceId,
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    });
    response.status(200).json({ received: true, verified: true });
  } catch (error) {
    logger.error("Nexora IntaSend webhook processing failed", { error });
    response.status(500).json({ error: "Payment verification could not be completed; retry delivery." });
  }
});



/** One-time trial migration for existing organizations created before billing was added. */
export const startOrganizationTrial = onCall({ maxInstances: 10 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in before starting a trial.");
  const uid = request.auth.uid;
  const userRef = db.doc(`users/${uid}`);
  const userSnapshot = await userRef.get();
  const organizationId = userSnapshot.get("organizationId");
  if (typeof organizationId !== "string" || !organizationId) {
    throw new HttpsError("failed-precondition", "This account is not linked to an organization.");
  }
  const organizationRef = db.doc(`organizations/${organizationId}`);
  const billingRef = organizationRef.collection("billing").doc("current");
  const [organization, billing] = await Promise.all([organizationRef.get(), billingRef.get()]);
  if (!organization.exists || organization.get("ownerUid") !== uid) {
    throw new HttpsError("permission-denied", "Only the organization owner can start the trial.");
  }
  if (billing.exists) throw new HttpsError("already-exists", "This organization already has a billing record.");
  if (userSnapshot.get("trialUsedAt")) {
    throw new HttpsError("failed-precondition", "This owner account has already used its free trial.");
  }
  const now = Timestamp.now();
  const trialEnd = Timestamp.fromMillis(now.toMillis() + 14 * 24 * 60 * 60 * 1000);
  await db.runTransaction(async (transaction) => {
    const [freshUser, freshBilling] = await Promise.all([transaction.get(userRef), transaction.get(billingRef)]);
    if (freshBilling.exists || freshUser.get("trialUsedAt")) {
      throw new HttpsError("already-exists", "A trial has already been started for this owner or organization.");
    }
    transaction.set(userRef, { trialUsedAt: now, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    transaction.create(billingRef, {
      organizationId,
      ownerUid: uid,
      planId: "trial",
      status: "trialing",
      billingCycle: "trial",
      amountMinor: 0,
      currency: "KES",
      provider: "none",
      trialStartedAt: now,
      trialUsedAt: now,
      currentPeriodStart: now,
      currentPeriodEnd: trialEnd,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      schemaVersion: 1
    });
  });
  return { planId: "trial", status: "trialing", currentPeriodEnd: trialEnd.toDate().toISOString() };
});
