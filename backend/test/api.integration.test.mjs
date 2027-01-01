import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { app, prisma } from "../dist/index.js";


let server;
let baseUrl;
let billingInvoiceId = null;

async function api(path, { token, organizationId, cookie, method = "GET", body, headers: extraHeaders = {} } = {}) {
  const response = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(organizationId ? { "x-organization-id": organizationId } : {}),
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  return { response, data };
}

const platformOwnerEmail = ["oyugi", "gmail.com"].join("@");

async function register(suffix) {
  const { response, data } = await api("/api/auth/register", {
    method: "POST",
    body: {
      name: `CI User ${suffix}`,
      email: suffix === "tenant-a" ? platformOwnerEmail : `ci-${suffix}@nexora.test`,
      password: "Nexora-CI-Password-123!",
      organizationName: `CI Workspace ${suffix}`,
    },
  });
  assert.equal(response.status, 201, JSON.stringify(data));
  return { token: data.accessToken, organizationId: data.organization.id, userId: data.user.id };
}

before(async () => {
  server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  const ciUsers = await prisma.user.findMany({ where: { OR: [{ email: { startsWith: "ci-" } }, { email: platformOwnerEmail }] }, select: { id: true } });
  await prisma.platformAdmin.deleteMany({ where: { userId: { in: ciUsers.map(user => user.id) } } });
  await prisma.organization.deleteMany({ where: { name: { startsWith: "CI Workspace " } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: "ci-" } } });
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await prisma.$disconnect();
});

test("health check, request protections, tenant isolation, asset custody and role permissions", async () => {
  const malformedJson = await fetch(baseUrl + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(malformedJson.status, 400, "Malformed JSON is a client error, not an internal server error.");

  const oversizedBody = await fetch(baseUrl + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "a".repeat(7_000_000) }),
  });
  assert.equal(oversizedBody.status, 413, "Oversized request bodies are rejected explicitly.");

  const rejectedOrigin = await fetch(baseUrl + "/api/auth/logout", {
    method: "POST",
    headers: { origin: "https://untrusted.example" },
  });
  assert.equal(rejectedOrigin.status, 403, "Untrusted browser origins are rejected.");

  const health = await api("/health");
  assert.equal(health.response.status, 200);
  assert.equal(health.data.database, "connected");

  const tenantA = await register("tenant-a");
  const tenantB = await register("tenant-b");

  const initialWorkspaceSettings = await api("/api/settings", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(initialWorkspaceSettings.response.status, 200, JSON.stringify(initialWorkspaceSettings.data));
  assert.equal(initialWorkspaceSettings.data.settings.inAppNotifications, true);
  assert.equal(initialWorkspaceSettings.data.settings.notifyLeaveUpdates, true);
  const savedWorkspaceSettings = await api("/api/settings", {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "PATCH",
    body: {
      name: initialWorkspaceSettings.data.settings.name,
      timezone: initialWorkspaceSettings.data.settings.timezone,
      currency: initialWorkspaceSettings.data.settings.currency,
      emailNotifications: initialWorkspaceSettings.data.settings.emailNotifications,
      weeklySummary: initialWorkspaceSettings.data.settings.weeklySummary,
      inAppNotifications: true,
      notifyLeaveUpdates: false,
      notifyShiftUpdates: true,
      notifyDocumentUpdates: true,
      notifyPeopleUpdates: true,
      notifyPayrollUpdates: true,
    },
  });
  assert.equal(savedWorkspaceSettings.response.status, 200, JSON.stringify(savedWorkspaceSettings.data));
  await prisma.notification.create({
    data: {
      organizationId: tenantA.organizationId,
      userId: tenantA.userId,
      type: "LEAVE_REQUEST",
      title: "Leave request submitted",
      message: "A test leave request was submitted.",
      href: "Leave",
    },
  });
  const filteredNotifications = await api("/api/notifications", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(filteredNotifications.response.status, 200);
  assert.equal(filteredNotifications.data.notifications.length, 0, "Disabled leave notifications must be excluded from the notification centre.");
  assert.equal(filteredNotifications.data.unreadCount, 0, "Disabled notification categories must not inflate unread counts.");


  const plans = await api("/api/plans");
  assert.equal(plans.response.status, 200, JSON.stringify(plans.data));
  assert.deepEqual(plans.data.plans.map(plan => plan.code), ["free", "starter", "professional", "enterprise"]);
  assert.equal(plans.data.plans[0].monthlyPrice, "0");
  const planByCode = Object.fromEntries(plans.data.plans.map(plan => [plan.code, plan]));
  assert.equal(planByCode.free.maxEmployees, 10);
  assert.equal(planByCode.starter.maxEmployees, 10);
  assert.equal(planByCode.professional.maxEmployees, 20);
  assert.equal(planByCode.enterprise.maxEmployees, null, "Enterprise supports 100+ employees without a fixed seat ceiling.");
  assert.equal(planByCode.starter.monthlyPrice, "2499");
  assert.equal(planByCode.professional.monthlyPrice, "7999");
  assert.equal(planByCode.enterprise.monthlyPrice, "19999");

  const tenantASubscription = await api("/api/subscription", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(tenantASubscription.response.status, 200, JSON.stringify(tenantASubscription.data));
  assert.equal(tenantASubscription.data.subscription.plan.code, "free");
  assert.equal(tenantASubscription.data.subscription.isGrandfathered, false);
  assert.equal(tenantASubscription.data.usage.employeeLimit, 10);
  assert.equal(tenantASubscription.data.usage.employees, 0);

  const freePerformance = await api("/api/performance-goals", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(freePerformance.response.status, 200, "Free includes basic performance goals.");

  const freeShifts = await api("/api/shifts?from=2026-12-01&to=2026-12-31", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(freeShifts.response.status, 200, "Free includes basic shift scheduling.");
  const freeTimesheets = await api("/api/timesheets", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(freeTimesheets.response.status, 403, "Timesheets require Starter or higher.");
  assert.equal(freeTimesheets.data.code, "FEATURE_NOT_AVAILABLE");
  const freeShiftSwaps = await api("/api/shift-swaps", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(freeShiftSwaps.response.status, 403, "Advanced shift swaps require Professional or Enterprise.");
  const freeLeavePolicies = await api("/api/leave-policies", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(freeLeavePolicies.response.status, 403, "Advanced leave policies require a paid plan.");
  assert.ok(Array.isArray(freePerformance.data.goals), "Free exposes the basic performance-goals endpoint.");

  const freePayroll = await api("/api/payroll-runs", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(freePayroll.response.status, 403, "Payroll is a paid-plan feature.");
  assert.equal(freePayroll.data.code, "FEATURE_NOT_AVAILABLE");

  const freeEntitlements = await api("/api/entitlements", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(freeEntitlements.response.status, 200);
  assert.equal(freeEntitlements.data.featureAccess.performance, true);
  assert.equal(freeEntitlements.data.featureAccess.payroll, false);
  assert.equal(freeEntitlements.data.featureAccess.documents, true);
  assert.equal(freeEntitlements.data.featureAccess.employeeSelfService, true);
  assert.equal(freeEntitlements.data.featureAccess.assets, false);

  const starterPlan = await prisma.subscriptionPlan.findUnique({ where: { code: "starter" } });
  assert.ok(starterPlan);
  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { planId: starterPlan.id },
  });

  const billingProfile = await api("/api/billing/profile", {
    token: tenantA.token, organizationId: tenantA.organizationId,
    method: "PUT",
    body: { legalName: "CI Workspace Tenant A Ltd", billingEmail: "accounts-tenant-a@nexora.test", billingPhone: "+254700000001", address: "Nairobi, Kenya", taxPin: "P000000000X", billingContactName: "Finance Test" },
  });
  assert.equal(billingProfile.response.status, 200, JSON.stringify(billingProfile.data));
  assert.equal(billingProfile.data.profile.legalName, "CI Workspace Tenant A Ltd");

  const requestedInvoice = await api("/api/billing/invoices", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
  });
  assert.equal(requestedInvoice.response.status, 201, JSON.stringify(requestedInvoice.data));
  assert.equal(requestedInvoice.data.invoice.status, "OPEN");
  assert.equal(requestedInvoice.data.invoice.currency, "KES");
  assert.equal(Number(requestedInvoice.data.invoice.total), 2499);
  billingInvoiceId = requestedInvoice.data.invoice.id;

  const duplicateInvoice = await api("/api/billing/invoices", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
  });
  assert.equal(duplicateInvoice.response.status, 200);
  assert.equal(duplicateInvoice.data.existing, true);
  assert.equal(duplicateInvoice.data.invoice.id, billingInvoiceId);

  const tenantInvoices = await api("/api/billing/invoices", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(tenantInvoices.response.status, 200);
  assert.equal(tenantInvoices.data.invoices.length, 1);
  assert.equal(tenantInvoices.data.invoices[0].invoiceNumber, requestedInvoice.data.invoice.invoiceNumber);

  const paidPeriodEnd = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
  await prisma.invoice.update({ where: { id: billingInvoiceId }, data: { status: "VOID" } });
  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { status: "ACTIVE", currentPeriodEnd: paidPeriodEnd, cancelAtPeriodEnd: false, pendingPlanId: null },
  });
  const scheduledCancel = await api("/api/subscription/cancel", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {} });
  assert.equal(scheduledCancel.response.status, 200, JSON.stringify(scheduledCancel.data));
  assert.equal(scheduledCancel.data.scheduled, true);
  const cancellationState = await api("/api/subscription", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(cancellationState.data.subscription.cancelAtPeriodEnd, true);
  const resumed = await api("/api/subscription/resume", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {} });
  assert.equal(resumed.response.status, 200, JSON.stringify(resumed.data));
  const cancellationCleared = await api("/api/subscription", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(cancellationCleared.data.subscription.cancelAtPeriodEnd, false);

  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 60_000), cancelAtPeriodEnd: false, canceledAt: null },
  });
  const secondScheduledCancel = await api("/api/subscription/cancel", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {} });
  assert.equal(secondScheduledCancel.response.status, 200, JSON.stringify(secondScheduledCancel.data));
  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { currentPeriodEnd: new Date(Date.now() - 1000) },
  });
  const endedCancellationState = await api("/api/subscription", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(endedCancellationState.response.status, 200, JSON.stringify(endedCancellationState.data));
  assert.equal(endedCancellationState.data.subscription.status, "CANCELED");
  assert.equal(endedCancellationState.data.subscription.cancelAtPeriodEnd, false);
  const lateResume = await api("/api/subscription/resume", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {} });
  assert.equal(lateResume.response.status, 409);
  assert.equal(lateResume.data.code, "CANCELLATION_ALREADY_EFFECTIVE");

  const downgradeSourcePlan = await prisma.subscriptionPlan.findUnique({ where: { code: "professional" } });
  assert.ok(downgradeSourcePlan);
  await prisma.organizationSubscription.update({ where: { organizationId: tenantA.organizationId }, data: { planId: downgradeSourcePlan.id, status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000), canceledAt: null, cancelAtPeriodEnd: false } });
  await prisma.employee.createMany({ data: Array.from({ length: 11 }, (_, index) => ({
    organizationId: tenantA.organizationId, name: `Downgrade Capacity ${index + 1}`,
    email: `downgrade-capacity-${index + 1}@nexora.test`, jobTitle: "Test employee",
  })) });
  const capacityBlockedDowngrade = await api("/api/subscription/downgrade", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { planId: starterPlan.id },
  });
  assert.equal(capacityBlockedDowngrade.response.status, 409);
  assert.equal(capacityBlockedDowngrade.data.code, "PLAN_CAPACITY_TOO_LOW");
  await prisma.employee.deleteMany({ where: { organizationId: tenantA.organizationId, email: { startsWith: "downgrade-capacity-" } } });
  const scheduledDowngrade = await api("/api/subscription/downgrade", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { planId: starterPlan.id },
  });
  assert.equal(scheduledDowngrade.response.status, 200, JSON.stringify(scheduledDowngrade.data));
  assert.equal(scheduledDowngrade.data.scheduled, true);
  const downgradeState = await api("/api/subscription", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(downgradeState.data.subscription.pendingPlan.id, starterPlan.id);
  const earlyDowngradeInvoice = await api("/api/billing/invoices", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {} });
  assert.equal(earlyDowngradeInvoice.response.status, 409);
  assert.equal(earlyDowngradeInvoice.data.code, "DOWNGRADE_RENEWAL_NOT_DUE", "A scheduled downgrade cannot activate before the paid period ends.");
  const renewalBoundary = new Date(Date.now() - 1000);
  await prisma.organizationSubscription.update({ where: { organizationId: tenantA.organizationId }, data: { currentPeriodEnd: renewalBoundary } });
  const downgradeInvoice = await api("/api/billing/invoices", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {} });
  assert.equal(downgradeInvoice.response.status, 201, JSON.stringify(downgradeInvoice.data));
  assert.equal(downgradeInvoice.data.invoice.planId, starterPlan.id, "Renewal invoice honors the scheduled downgrade.");
  assert.ok(new Date(downgradeInvoice.data.invoice.periodStart).getTime() >= renewalBoundary.getTime(), "Scheduled downgrade renewal starts after the paid period boundary.");
  billingInvoiceId = downgradeInvoice.data.invoice.id;
  await prisma.organizationSubscription.update({ where: { organizationId: tenantA.organizationId }, data: { planId: starterPlan.id, pendingPlanId: null, currentPeriodEnd: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) } });

  const starterPerformance = await api("/api/performance-goals", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(starterPerformance.response.status, 200, "Starter unlocks basic performance management.");

  const originalSubscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: tenantA.organizationId },
  });
  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { status: "CANCELED" },
  });
  const canceledWorkspaceRead = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId,
  });
  assert.equal(canceledWorkspaceRead.response.status, 200,
    "Canceled workspaces retain read access to existing data.");
  const canceledWorkspaceWrite = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(canceledWorkspaceWrite.response.status, 402);
  assert.equal(canceledWorkspaceWrite.data.code, "SUBSCRIPTION_READ_ONLY");

  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { status: "ACTIVE", currentPeriodEnd: new Date(Date.now() - 1 * 24 * 60 * 60 * 1000) },
  });
  const expiredWorkspaceRead = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId,
  });
  assert.equal(expiredWorkspaceRead.response.status, 200, "Expired paid workspaces retain read access.");
  const expiredWorkspaceWrite = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(expiredWorkspaceWrite.response.status, 400,
    "Expired paid subscriptions remain writable during the seven-day grace period; this empty employee payload is invalid.");
  const expiredInvoiceRecovery = await api("/api/billing/invoices", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
  });
  assert.equal(expiredInvoiceRecovery.response.status, 200,
    "Expired workspaces can still access invoice generation to renew.");
  assert.equal(expiredInvoiceRecovery.data.invoice.id, billingInvoiceId);
  const expiredBillingProfileRecovery = await api("/api/billing/profile", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PUT",
    body: { legalName: "CI Workspace Tenant A Ltd", billingEmail: "accounts-tenant-a@nexora.test", billingPhone: "+254700000001", address: "Nairobi, Kenya", taxPin: "P000000000X", billingContactName: "Finance Test" },
  });
  assert.equal(expiredBillingProfileRecovery.response.status, 200,
    "Expired workspaces can still update billing details.");

  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 1 * 24 * 60 * 60 * 1000) },
  });
  const currentWorkspaceWrite = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(currentWorkspaceWrite.response.status, 400,
    "An active subscription within its paid period must not be blocked by subscription expiry.");

  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { status: "PAST_DUE", currentPeriodEnd: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000) },
  });
  const gracePeriodWorkspaceWrite = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(gracePeriodWorkspaceWrite.response.status, 400,
    "Past-due workspaces retain write access during the seven-day grace period.");

  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { status: "PAST_DUE", currentPeriodEnd: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) },
  });
  const overdueWorkspaceWrite = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(overdueWorkspaceWrite.response.status, 400,
    "After the grace period, the workspace is automatically downgraded to Free rather than locked.");
  const downgradedSubscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: tenantA.organizationId }, include: { plan: { select: { code: true } } },
  });
  assert.equal(downgradedSubscription?.plan.code, "free",
    "Unrenewed paid subscriptions must automatically return to the Free plan after seven days.");

  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: {
      status: originalSubscription.status,
      currentPeriodEnd: originalSubscription.currentPeriodEnd,
      trialEndsAt: originalSubscription.trialEndsAt,
    },
  });

  const crossTenantSubscription = await api("/api/subscription", { token: tenantA.token, organizationId: tenantB.organizationId });
  assert.equal(crossTenantSubscription.response.status, 403, "Subscription details must remain tenant-isolated.");

  const previousSetupToken = process.env.PLATFORM_ADMIN_SETUP_TOKEN;
  process.env.PLATFORM_ADMIN_SETUP_TOKEN = "ci-platform-setup-token-that-is-long-enough-2026";
  const platformAccessBefore = await api("/api/platform/me", { token: tenantA.token });
  assert.equal(platformAccessBefore.response.status, 200);
  assert.equal(platformAccessBefore.data.isPlatformAdmin, false);
  assert.equal(platformAccessBefore.data.canBootstrap, true);

  const invalidBootstrap = await api("/api/platform/bootstrap", {
    token: tenantA.token, method: "POST", body: { setupToken: "incorrect-platform-setup-token-000000" },
  });
  assert.equal(invalidBootstrap.response.status, 403);

  const bootstrap = await api("/api/platform/bootstrap", {
    token: tenantA.token, method: "POST", body: { setupToken: process.env.PLATFORM_ADMIN_SETUP_TOKEN },
  });
  assert.equal(bootstrap.response.status, 201, JSON.stringify(bootstrap.data));

  const platformAccess = await api("/api/platform/me", { token: tenantA.token });
  assert.equal(platformAccess.data.isPlatformAdmin, true);
  assert.equal(platformAccess.data.canBootstrap, false);

  const platformInvoices = await api("/api/platform/billing/invoices", { token: tenantA.token });
  assert.equal(platformInvoices.response.status, 200, JSON.stringify(platformInvoices.data));
  assert.ok(platformInvoices.data.invoices.some(invoice => invoice.id === billingInvoiceId));

  const previousMpesaReceiveNumber = process.env.NEXORA_MPESA_RECEIVE_NUMBER;
  process.env.NEXORA_MPESA_RECEIVE_NUMBER = "0712345678";
  const paymentInstructions = await api("/api/billing/manual-payment-instructions", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(paymentInstructions.response.status, 200);
  assert.equal(paymentInstructions.data.phoneNumber, "+254712345678");
  const submittedManualPayment = await api(`/api/billing/invoices/${billingInvoiceId}/submit-manual-payment`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { fullMessage: "CIREF00123 Confirmed. Ksh 2,499.00 sent to 0712345678 on 30/12/2026 at 10:00 AM. New M-PESA balance is Ksh 1,000.00." },
  });
  assert.equal(submittedManualPayment.response.status, 201, JSON.stringify(submittedManualPayment.data));
  assert.equal(submittedManualPayment.data.payment.status, "PENDING");
  assert.equal((await prisma.invoice.findUnique({ where: { id: billingInvoiceId } })).status, "OPEN",
    "A customer-submitted M-Pesa code must never activate a subscription before administrator verification.");
  const duplicateManualSubmission = await api(`/api/billing/invoices/${billingInvoiceId}/submit-manual-payment`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { fullMessage: "CIREF00123 Confirmed. Ksh 2,499.00 sent to 0712345678 on 30/12/2026 at 10:00 AM. New M-PESA balance is Ksh 1,000.00." },
  });
  assert.equal(duplicateManualSubmission.response.status, 409);

  const manualSettlementAttempts = await Promise.all([
    api(`/api/platform/billing/invoices/${billingInvoiceId}/record-payment`, {
      token: tenantA.token, method: "POST",
      body: { providerReference: "CIREF00123", amount: 2499, notes: "Verified CI test payment" },
    }),
    api(`/api/platform/billing/invoices/${billingInvoiceId}/record-payment`, {
      token: tenantA.token, method: "POST",
      body: { providerReference: "CIREF00234", amount: 2499, notes: "Concurrent settlement attempt" },
    }),
  ]);
  assert.deepEqual(manualSettlementAttempts.map(result => result.response.status).sort(), [201, 409],
    "Concurrent manual settlement attempts must result in exactly one payment and one conflict.");
  const recordedPayment = manualSettlementAttempts.find(result => result.response.status === 201);
  assert.ok(recordedPayment, "Exactly one manual settlement should succeed.");
  const paidInvoices = await api("/api/billing/invoices", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(paidInvoices.data.invoices[0].status, "PAID");
  assert.equal(paidInvoices.data.invoices[0].payments.length, 1,
    "Only the successful manual settlement should remain in the invoice history.");

  const paidInvoiceForRejectionTest = await prisma.invoice.findUnique({ where: { id: billingInvoiceId } });
  assert.ok(paidInvoiceForRejectionTest);
  const rejectionPeriodStart = new Date(paidInvoiceForRejectionTest.periodEnd.getTime() + 60_000);
  const rejectionPeriodEnd = new Date(rejectionPeriodStart.getTime() + 30 * 24 * 60 * 60 * 1000);
  const rejectionInvoice = await prisma.invoice.create({ data: {
    organizationId: paidInvoiceForRejectionTest.organizationId,
    subscriptionId: paidInvoiceForRejectionTest.subscriptionId,
    planId: paidInvoiceForRejectionTest.planId,
    billingInterval: paidInvoiceForRejectionTest.billingInterval,
    invoiceNumber: "NX-CI-MANUAL-REJECT-" + Date.now(),
    status: "OPEN",
    currency: paidInvoiceForRejectionTest.currency,
    subtotal: paidInvoiceForRejectionTest.subtotal,
    taxAmount: paidInvoiceForRejectionTest.taxAmount,
    total: paidInvoiceForRejectionTest.total,
    description: "CI manual M-Pesa rejection test",
    lineItems: paidInvoiceForRejectionTest.lineItems,
    billingSnapshot: paidInvoiceForRejectionTest.billingSnapshot,
    periodStart: rejectionPeriodStart,
    periodEnd: rejectionPeriodEnd,
    issueDate: new Date(),
    dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  } });
  const rejectionSubmission = await api(`/api/billing/invoices/${rejectionInvoice.id}/submit-manual-payment`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { fullMessage: "CIREJECT001 Confirmed. Ksh 2,499.00 sent to 0712345678 on 30/12/2026 at 10:00 AM. New M-PESA balance is Ksh 1,000.00." },
  });
  assert.equal(rejectionSubmission.response.status, 201, JSON.stringify(rejectionSubmission.data));
  const subscriptionBeforeRejection = await prisma.organizationSubscription.findUnique({
    where: { organizationId: tenantA.organizationId },
  });
  const rejectedManualPayment = await api(`/api/platform/billing/invoices/${rejectionInvoice.id}/reject-payment`, {
    token: tenantA.token, method: "POST",
    body: { providerReference: "CIREJECT001", reason: "Reference not found in the receiving M-Pesa account." },
  });
  assert.equal(rejectedManualPayment.response.status, 200, JSON.stringify(rejectedManualPayment.data));
  const rejectedPaymentRecord = await prisma.paymentRecord.findFirst({
    where: { invoiceId: rejectionInvoice.id, provider: "MANUAL", providerReference: "CIREJECT001" },
  });
  assert.equal(rejectedPaymentRecord.status, "FAILED");
  assert.equal(rejectedPaymentRecord.metadata.verification_state, "REJECTED");
  assert.equal((await prisma.invoice.findUnique({ where: { id: rejectionInvoice.id } })).status, "OPEN",
    "Rejecting a manual M-Pesa submission must leave its invoice unpaid.");
  const subscriptionAfterRejection = await prisma.organizationSubscription.findUnique({
    where: { organizationId: tenantA.organizationId },
  });
  assert.equal(subscriptionAfterRejection.status, subscriptionBeforeRejection.status);
  assert.equal(subscriptionAfterRejection.currentPeriodEnd.toISOString(), subscriptionBeforeRejection.currentPeriodEnd.toISOString(),
    "Rejecting an unverified payment must never extend or otherwise activate a subscription.");
  await prisma.invoice.update({
    where: { id: rejectionInvoice.id },
    data: { status: "VOID" },
  });

  if (previousMpesaReceiveNumber === undefined) delete process.env.NEXORA_MPESA_RECEIVE_NUMBER;
  else process.env.NEXORA_MPESA_RECEIVE_NUMBER = previousMpesaReceiveNumber;
  const sourceInvoice = await prisma.invoice.findUnique({ where: { id: billingInvoiceId } });
  assert.ok(sourceInvoice);
  const legacyPeriodStart = new Date(Date.now() + 60_000);
  const legacyPeriodEnd = new Date(legacyPeriodStart.getTime() + 30 * 24 * 60 * 60 * 1000);
  const legacyInvoice = await prisma.invoice.create({ data: {
    organizationId: sourceInvoice.organizationId, subscriptionId: sourceInvoice.subscriptionId, planId: sourceInvoice.planId,
    billingInterval: sourceInvoice.billingInterval, invoiceNumber: "NX-CI-LEGACY-CLOSE-" + Date.now(), status: "OPEN",
    currency: sourceInvoice.currency, subtotal: sourceInvoice.subtotal, taxAmount: sourceInvoice.taxAmount, total: sourceInvoice.total,
    description: "CI legacy Paystack invoice", lineItems: sourceInvoice.lineItems, billingSnapshot: sourceInvoice.billingSnapshot,
    periodStart: legacyPeriodStart, periodEnd: legacyPeriodEnd, issueDate: new Date(), dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  } });
  const legacyPayment = await prisma.paymentRecord.create({ data: {
    organizationId: tenantA.organizationId, invoiceId: legacyInvoice.id, provider: "CARD", status: "PENDING",
    amount: legacyInvoice.total, currency: legacyInvoice.currency, metadata: { provider: "PAYSTACK", provider_state: "PENDING" },
  } });
  const closedLegacyInvoice = await api(`/api/billing/invoices/${legacyInvoice.id}/close-legacy`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(closedLegacyInvoice.response.status, 200, JSON.stringify(closedLegacyInvoice.data));
  assert.equal((await prisma.invoice.findUnique({ where: { id: legacyInvoice.id } })).status, "VOID");
  assert.equal((await prisma.paymentRecord.findUnique({ where: { id: legacyPayment.id } })).status, "FAILED");
  const paidInvoiceCloseDenied = await api(`/api/billing/invoices/${billingInvoiceId}/close-legacy`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(paidInvoiceCloseDenied.response.status, 409, "Legacy closure must never alter a paid invoice.");

  const renewedSubscription = await prisma.organizationSubscription.findUnique({ where: { organizationId: tenantA.organizationId } });
  assert.equal(renewedSubscription.status, "ACTIVE");
  assert.equal((await prisma.subscriptionPlan.findUnique({ where: { id: renewedSubscription.planId } })).code, "starter", "Payment applies the exact plan captured by the invoice.");
  assert.ok(renewedSubscription.currentPeriodEnd > new Date(), "A verified payment activates the next subscription period.");

  const platformOverview = await api("/api/platform/overview", { token: tenantA.token });
  assert.equal(platformOverview.response.status, 200, JSON.stringify(platformOverview.data));
  assert.ok(platformOverview.data.metrics.organizations >= 2);
  assert.ok(platformOverview.data.plans.some(plan => plan.code === "free"));
  const platformAnalytics = await api("/api/platform/analytics", { token: tenantA.token });
  assert.equal(platformAnalytics.response.status, 200, JSON.stringify(platformAnalytics.data));
  assert.ok(Array.isArray(platformAnalytics.data.revenue.mrrByCurrency));
  assert.ok(Array.isArray(platformAnalytics.data.revenue.arrByCurrency));
  assert.ok(Array.isArray(platformAnalytics.data.revenue.collected30dByCurrency));
  assert.ok(Array.isArray(platformAnalytics.data.revenue.outstandingByCurrency));
  assert.ok(Array.isArray(platformAnalytics.data.revenue.overdueByCurrency));
  const deniedPlatformAnalytics = await api("/api/platform/analytics", { token: tenantB.token });
  assert.equal(deniedPlatformAnalytics.response.status, 403, "Revenue analytics must remain restricted to the platform administrator.");

  const platformOrganizations = await api("/api/platform/organizations?search=CI%20Workspace", { token: tenantA.token });
  assert.equal(platformOrganizations.response.status, 200);
  assert.ok(platformOrganizations.data.organizations.length >= 2);

  const nonAdminPlatformAccess = await api("/api/platform/overview", { token: tenantB.token });
  assert.equal(nonAdminPlatformAccess.response.status, 403, "Ordinary workspace users must not access platform data.");

  const secondBootstrap = await api("/api/platform/bootstrap", {
    token: tenantB.token, method: "POST", body: { setupToken: process.env.PLATFORM_ADMIN_SETUP_TOKEN },
  });
  assert.equal(secondBootstrap.response.status, 403, "Only the designated platform owner can bootstrap platform access.");
  if (previousSetupToken === undefined) delete process.env.PLATFORM_ADMIN_SETUP_TOKEN;
  else process.env.PLATFORM_ADMIN_SETUP_TOKEN = previousSetupToken;

  const badLogin = await api("/api/auth/login", { method: "POST", body: { email: platformOwnerEmail, password: "wrong-password" } });
  assert.equal(badLogin.response.status, 401);
  const login = await api("/api/auth/login", { method: "POST", body: { email: platformOwnerEmail, password: "Nexora-CI-Password-123!" } });
  assert.equal(login.response.status, 200, JSON.stringify(login.data));
  const oldCookie = login.response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(oldCookie);
  const refresh = await api("/api/auth/refresh", { method: "POST", cookie: oldCookie });
  assert.equal(refresh.response.status, 200);
  const newCookie = refresh.response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(newCookie && newCookie !== oldCookie);
  const independentLogin = await api("/api/auth/login", {
    method: "POST",
    body: { email: platformOwnerEmail, password: "Nexora-CI-Password-123!" },
  });
  const independentCookie = independentLogin.response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(independentCookie && independentCookie !== newCookie, "A second device gets an independent refresh-token family.");
  const replay = await api("/api/auth/refresh", { method: "POST", cookie: oldCookie });
  assert.equal(replay.response.status, 401);
  const replayedFamilyRefresh = await api("/api/auth/refresh", { method: "POST", cookie: newCookie });
  assert.equal(replayedFamilyRefresh.response.status, 401,
    "Replaying a revoked refresh token must revoke the active descendant in the same token family.");
  const independentDeviceRefresh = await api("/api/auth/refresh", { method: "POST", cookie: independentCookie });
  assert.equal(independentDeviceRefresh.response.status, 200,
    "Replay detection must not revoke a separate login session on another device.");
  const logout = await api("/api/auth/logout", { method: "POST", cookie: newCookie });
  assert.equal(logout.response.status, 200);
  const loggedOutRefresh = await api("/api/auth/refresh", { method: "POST", cookie: newCookie });
  assert.equal(loggedOutRefresh.response.status, 401);
  const passwordLogin = await api("/api/auth/login", { method: "POST", body: { email: platformOwnerEmail, password: "Nexora-CI-Password-123!" } });
  const passwordCookie = passwordLogin.response.headers.get("set-cookie")?.split(";")[0];
  const changed = await api("/api/auth/password", {
    token: passwordLogin.data.accessToken,
    method: "PATCH",
    body: { currentPassword: "Nexora-CI-Password-123!", newPassword: "Nexora-CI-Password-456!" },
  });
  assert.equal(changed.response.status, 200, JSON.stringify(changed.data));
  const revoked = await api("/api/auth/refresh", { method: "POST", cookie: passwordCookie });
  assert.equal(revoked.response.status, 401);
  const oldPassword = await api("/api/auth/login", { method: "POST", body: { email: platformOwnerEmail, password: "Nexora-CI-Password-123!" } });
  assert.equal(oldPassword.response.status, 401);
  const newPassword = await api("/api/auth/login", { method: "POST", body: { email: platformOwnerEmail, password: "Nexora-CI-Password-456!" } });
  assert.equal(newPassword.response.status, 200);
  const employeeA = await api("/api/employees", {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: { name: "Employee A", email: "employee-a@nexora.test", jobTitle: "Engineer", department: "Engineering" },
  });
  assert.equal(employeeA.response.status, 201, JSON.stringify(employeeA.data));

  const joinEmployee = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { name: "Self Join Employee", email: "ci-self-join@nexora.test", jobTitle: "Analyst", department: "Finance" },
  });
  assert.equal(joinEmployee.response.status, 201, JSON.stringify(joinEmployee.data));
  const rotatedJoinCode = await api("/api/employee-join/settings/rotate-code", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST" });
  assert.equal(rotatedJoinCode.response.status, 200, JSON.stringify(rotatedJoinCode.data));
  assert.match(rotatedJoinCode.data.url, /\/join\?code=/);
  const joinInfo = await api("/api/employee-join/info?code=" + encodeURIComponent(rotatedJoinCode.data.code));
  assert.equal(joinInfo.response.status, 200);
  assert.equal(joinInfo.data.organization.name, "CI Workspace tenant-a");
  const joinRequest = await api("/api/employee-join/request", {
    method: "POST",
    body: { code: rotatedJoinCode.data.code, name: "Self Join Employee", email: "ci-self-join@nexora.test", password: "Nexora-Self-Join-123!" },
  });
  assert.equal(joinRequest.response.status, 201, JSON.stringify(joinRequest.data));
  const savedJoinRequest = await prisma.employeeJoinRequest.findUnique({ where: { id: joinRequest.data.requestId } });
  assert.equal(savedJoinRequest.status, "PENDING_VERIFICATION");
  assert.ok(savedJoinRequest.passwordHash);
  assert.notEqual(savedJoinRequest.passwordHash, "Nexora-Self-Join-123!");
  assert.ok(joinRequest.data.verificationUrl, "Non-production responses expose the verification link for automated tests and local development only.");
  const verificationToken = new URL(joinRequest.data.verificationUrl).searchParams.get("token");
  const verifyJoinEmail = await api("/api/employee-join/verify?token=" + encodeURIComponent(verificationToken));
  assert.equal(verifyJoinEmail.response.status, 200, JSON.stringify(verifyJoinEmail.data));
  assert.match(verifyJoinEmail.data.message, /awaiting approval/i);
  const reusedVerification = await api("/api/employee-join/verify?token=" + encodeURIComponent(verificationToken));
  assert.equal(reusedVerification.response.status, 400);
  const joinQueue = await api("/api/employee-join/requests", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(joinQueue.response.status, 200);
  assert.ok(joinQueue.data.requests.some(item => item.id === savedJoinRequest.id));
  const approveJoin = await api("/api/employee-join/requests/" + savedJoinRequest.id, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { decision: "APPROVE" },
  });
  assert.equal(approveJoin.response.status, 200, JSON.stringify(approveJoin.data));
  const linkedJoinEmployee = await prisma.employee.findUnique({ where: { id: joinEmployee.data.employee.id }, include: { user: true } });
  assert.ok(linkedJoinEmployee.userId);
  assert.equal(linkedJoinEmployee.user.email, "ci-self-join@nexora.test");
  const joinedLogin = await api("/api/auth/login", { method: "POST", body: { email: "ci-self-join@nexora.test", password: "Nexora-Self-Join-123!" } });
  assert.equal(joinedLogin.response.status, 200, JSON.stringify(joinedLogin.data));
  assert.equal(joinedLogin.data.organizations[0].role, "EMPLOYEE");
  const employeeJoinAccess = await api("/api/employee-join/settings", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(employeeJoinAccess.response.status, 200);
  assert.equal(employeeJoinAccess.data.enabled, true);
  const pauseJoin = await api("/api/employee-join/settings", { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { enabled: false } });
  assert.equal(pauseJoin.response.status, 200);
  const pausedJoinInfo = await api("/api/employee-join/info?code=" + encodeURIComponent(rotatedJoinCode.data.code));
  assert.equal(pausedJoinInfo.response.status, 404);


  const reopenJoin = await api("/api/employee-join/settings", { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { enabled: true } });
  assert.equal(reopenJoin.response.status, 200);

  // Unverified applicants must never enter the HR approval queue, and another
  // tenant must not be able to inspect or decide this organization's requests.
  const pendingEmployee = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { name: "Unverified Join Applicant", email: "ci-unverified-join@nexora.test", jobTitle: "Coordinator", department: "People" },
  });
  assert.equal(pendingEmployee.response.status, 201);
  const pendingJoin = await api("/api/employee-join/request", {
    method: "POST",
    body: { code: rotatedJoinCode.data.code, name: "Unverified Join Applicant", email: "ci-unverified-join@nexora.test", password: "Nexora-Unverified-123!" },
  });
  assert.equal(pendingJoin.response.status, 201);
  const pendingJoinRecord = await prisma.employeeJoinRequest.findUnique({ where: { id: pendingJoin.data.requestId } });
  assert.equal(pendingJoinRecord.status, "PENDING_VERIFICATION");
  const unverifiedQueue = await api("/api/employee-join/requests", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(unverifiedQueue.response.status, 200);
  assert.ok(!unverifiedQueue.data.requests.some(item => item.id === pendingJoinRecord.id), "Unverified applicants must not enter the HR queue.");
  const pendingVerificationToken = new URL(pendingJoin.data.verificationUrl).searchParams.get("token");
  const concurrentVerifications = await Promise.all([
    api("/api/employee-join/verify?token=" + encodeURIComponent(pendingVerificationToken)),
    api("/api/employee-join/verify?token=" + encodeURIComponent(pendingVerificationToken)),
  ]);
  assert.deepEqual(concurrentVerifications.map(result => result.response.status).sort(), [200, 409], "Only one concurrent email verification can consume a one-time token.");
  const verifiedQueue = await api("/api/employee-join/requests", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.ok(verifiedQueue.data.requests.some(item => item.id === pendingJoinRecord.id), "A verified applicant becomes visible for HR approval.");
  const crossTenantJoinDecision = await api("/api/employee-join/requests/" + pendingJoinRecord.id, {
    token: tenantB.token, organizationId: tenantB.organizationId, method: "PATCH", body: { decision: "APPROVE" },
  });
  assert.equal(crossTenantJoinDecision.response.status, 404);

  // Rejected requests must discard the stored password hash and never create
  // an account or link the employee record.
  const rejectedEmployee = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { name: "Rejected Join Applicant", email: "ci-rejected-join@nexora.test", jobTitle: "Assistant", department: "Operations" },
  });
  assert.equal(rejectedEmployee.response.status, 201);
  const rejectedJoin = await api("/api/employee-join/request", {
    method: "POST",
    body: { code: rotatedJoinCode.data.code, name: "Rejected Join Applicant", email: "ci-rejected-join@nexora.test", password: "Nexora-Rejected-123!" },
  });
  assert.equal(rejectedJoin.response.status, 201);
  const rejectedToken = new URL(rejectedJoin.data.verificationUrl).searchParams.get("token");
  const rejectedVerified = await api("/api/employee-join/verify?token=" + encodeURIComponent(rejectedToken));
  assert.equal(rejectedVerified.response.status, 200);
  const rejectedRecord = await prisma.employeeJoinRequest.findUnique({ where: { id: rejectedJoin.data.requestId } });
  const rejectDecision = await api("/api/employee-join/requests/" + rejectedRecord.id, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { decision: "REJECT" },
  });
  assert.equal(rejectDecision.response.status, 200);
  const rejectedPersisted = await prisma.employeeJoinRequest.findUnique({ where: { id: rejectedRecord.id } });
  assert.equal(rejectedPersisted.status, "REJECTED");
  assert.equal(rejectedPersisted.passwordHash, null);
  const rejectedUser = await prisma.user.findUnique({ where: { email: "ci-rejected-join@nexora.test" } });
  assert.equal(rejectedUser, null);
  const rejectedEmployeePersisted = await prisma.employee.findUnique({ where: { id: rejectedEmployee.data.employee.id } });
  assert.equal(rejectedEmployeePersisted.userId, null);

  const employeeCountBeforeDuplicate = await prisma.employee.count({ where: { organizationId: tenantA.organizationId } });
  const duplicateEmployee = await api("/api/employees", {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: { name: "Duplicate Employee", email: "EMPLOYEE-A@NEXORA.TEST", jobTitle: "Engineer", department: "Engineering" },
  });
  assert.equal(duplicateEmployee.response.status, 409, JSON.stringify(duplicateEmployee.data));
  assert.match(duplicateEmployee.data.message, /already exists in this workspace/i);
  const employeeCountAfterDuplicate = await prisma.employee.count({ where: { organizationId: tenantA.organizationId } });
  assert.equal(employeeCountAfterDuplicate, employeeCountBeforeDuplicate, "A duplicate employee submission must not create another record.");

  const listedEmployeesA = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId,
  });
  assert.equal(listedEmployeesA.response.status, 200, JSON.stringify(listedEmployeesA.data));
  assert.ok(listedEmployeesA.data.employees.some(employee => employee.id === employeeA.data.employee.id),
    "The employee directory must return persisted records for the active workspace.");
  const listedEmployeesB = await api("/api/employees", {
    token: tenantB.token, organizationId: tenantB.organizationId,
  });
  assert.equal(listedEmployeesB.response.status, 200);
  assert.ok(!listedEmployeesB.data.employees.some(employee => employee.id === employeeA.data.employee.id),
    "Employee records must not appear in another organization's directory.");

  const updatedEmployee = await api(`/api/employees/${employeeA.data.employee.id}`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH",
    body: { jobTitle: "Senior Engineer", department: "Platform" },
  });
  assert.equal(updatedEmployee.response.status, 200, JSON.stringify(updatedEmployee.data));
  assert.equal(updatedEmployee.data.employee.jobTitle, "Senior Engineer");
  assert.equal(updatedEmployee.data.employee.department, "Platform");
  assert.equal(updatedEmployee.data.employee.status, "ACTIVE");
  const persistedEmployeeUpdate = await prisma.employee.findFirst({
    where: { id: employeeA.data.employee.id, organizationId: tenantA.organizationId },
  });
  assert.equal(persistedEmployeeUpdate.jobTitle, "Senior Engineer",
    "Employee edits must persist to the database.");
  assert.equal(persistedEmployeeUpdate.status, "ACTIVE");

  const crossTenantEmployeeUpdate = await api(`/api/employees/${employeeA.data.employee.id}`, {
    token: tenantB.token, organizationId: tenantB.organizationId, method: "PATCH",
    body: { jobTitle: "Unauthorized change" },
  });
  assert.equal(crossTenantEmployeeUpdate.response.status, 404,
    "A different organization must not update an employee by guessing its ID.");

  const temporaryEmployee = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { name: "CI Offboarding Employee", email: "ci-offboarding@nexora.test", jobTitle: "Assistant", department: "Operations" },
  });
  assert.equal(temporaryEmployee.response.status, 201, JSON.stringify(temporaryEmployee.data));
  const terminatedEmployee = await api(`/api/employees/${temporaryEmployee.data.employee.id}`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH",
    body: { status: "TERMINATED" },
  });
  assert.equal(terminatedEmployee.response.status, 200, JSON.stringify(terminatedEmployee.data));
  assert.equal(terminatedEmployee.data.employee.status, "TERMINATED",
    "Employee removal from active workforce is handled through auditable offboarding, not destructive deletion.");
  const offboardingAudit = await prisma.auditLog.findFirst({
    where: { organizationId: tenantA.organizationId, entityType: "Employee", entityId: temporaryEmployee.data.employee.id, action: "EMPLOYEE_UPDATED" },
  });
  assert.ok(offboardingAudit, "Employee status changes must be recorded in the audit log.");

  const professionalPlan = await prisma.subscriptionPlan.findUnique({ where: { code: "professional" } });
  assert.ok(professionalPlan);
  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { planId: professionalPlan.id },
  });
  const monthlyCompensation = await api("/api/compensation", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: employeeA.data.employee.id, amount: 85000, currency: "KES", frequency: "MONTHLY", effectiveFrom: "2026-01-01", notes: "Monthly base salary" },
  });
  assert.equal(monthlyCompensation.response.status, 201, JSON.stringify(monthlyCompensation.data));

  const monthlyPayrollRun = await api("/api/payroll-runs", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { periodStart: "2026-12-01", periodEnd: "2026-12-31", currency: "KES" },
  });
  assert.equal(monthlyPayrollRun.response.status, 201, JSON.stringify(monthlyPayrollRun.data));

  const generatedPayroll = await api(`/api/payroll-runs/${monthlyPayrollRun.data.run.id}/generate-from-compensation`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
  });
  assert.equal(generatedPayroll.response.status, 200, JSON.stringify(generatedPayroll.data));
  assert.equal(generatedPayroll.data.generated, 1);
  const generatedItem = await prisma.payrollItem.findUnique({
    where: { payrollRunId_employeeId: { payrollRunId: monthlyPayrollRun.data.run.id, employeeId: employeeA.data.employee.id } },
  });
  assert.equal(Number(generatedItem.grossPay), 85000);
  assert.equal(Number(generatedItem.deductions), 0, "Automatic generation must not invent statutory deductions.");

  const generatedAgain = await api(`/api/payroll-runs/${monthlyPayrollRun.data.run.id}/generate-from-compensation`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
  });
  assert.equal(generatedAgain.response.status, 200);
  assert.equal(generatedAgain.data.generated, 0);
  assert.equal(generatedAgain.data.skippedExisting, 1, "Repeated generation must preserve the existing payroll item.");


  const crossTenantPayrollGeneration = await api(`/api/payroll-runs/${monthlyPayrollRun.data.run.id}/generate-from-compensation`, {
    token: tenantB.token, organizationId: tenantA.organizationId, method: "POST",
  });
  assert.equal(crossTenantPayrollGeneration.response.status, 403, "Payroll generation must be tenant-isolated.");

  const partialPayrollRun = await api("/api/payroll-runs", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { periodStart: "2026-12-01", periodEnd: "2026-12-15", currency: "KES" },
  });
  assert.equal(partialPayrollRun.response.status, 201);
  const partialGeneration = await api(`/api/payroll-runs/${partialPayrollRun.data.run.id}/generate-from-compensation`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
  });
  assert.equal(partialGeneration.response.status, 400, "Automatic monthly generation must reject partial calendar months.");

  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { planId: "plan_free" },
  });
  const updatedUsage = await api("/api/subscription", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(updatedUsage.data.usage.employees, 4, "Subscription usage must include all manually added and self-joined employee records, including pending and rejected applicants.");

  const employeeB = await api("/api/employees", {
    token: tenantB.token,
    organizationId: tenantB.organizationId,
    method: "POST",
    body: { name: "Employee B", email: "employee-b@nexora.test", jobTitle: "Designer", department: "Design" },
  });
  assert.equal(employeeB.response.status, 201, JSON.stringify(employeeB.data));




  const employeeBEmployeeId = employeeB.data.employee.id;

  const suspendedWorkspaceInvite = await api(`/api/employees/${employeeBEmployeeId}/invite`, {
    token: tenantB.token,
    organizationId: tenantB.organizationId,
    method: "POST",
  });
  assert.equal(suspendedWorkspaceInvite.response.status, 201, JSON.stringify(suspendedWorkspaceInvite.data));
  const suspendedInviteToken = new URL(suspendedWorkspaceInvite.data.invitation.url).searchParams.get("token");
  await prisma.organization.update({ where: { id: tenantB.organizationId }, data: { isSuspended: true } });
  const suspendedWorkspaceAcceptance = await api("/api/auth/accept-invitation", {
    method: "POST",
    body: { token: suspendedInviteToken, name: "Suspended Employee", password: "Nexora-Suspended-Employee-123!" },
  });
  assert.equal(suspendedWorkspaceAcceptance.response.status, 403, "Invitations cannot create employee accounts in suspended workspaces.");
  assert.equal(suspendedWorkspaceAcceptance.data.code, "ORGANIZATION_SUSPENDED");
  await prisma.organization.update({ where: { id: tenantB.organizationId }, data: { isSuspended: false } });
  await prisma.employee.update({ where: { id: employeeBEmployeeId }, data: { status: "TERMINATED" } });
  const terminatedEmployeeInvite = await api(`/api/employees/${employeeBEmployeeId}/invite`, {
    token: tenantB.token,
    organizationId: tenantB.organizationId,
    method: "POST",
  });
  assert.equal(terminatedEmployeeInvite.response.status, 409, "Terminated employees cannot receive new portal invitations.");
  const terminatedEmployeeAcceptance = await api("/api/auth/accept-invitation", {
    method: "POST",
    body: { token: suspendedInviteToken, name: "Former Employee", password: "Nexora-Former-Employee-123!" },
  });
  assert.equal(terminatedEmployeeAcceptance.response.status, 409, "An outstanding invitation cannot create an account after the employee is terminated.");
  assert.equal(await prisma.user.findUnique({ where: { email: "employee-b@nexora.test" } }), null, "A terminated employee must not receive a Nexora user account.");
  await assert.rejects(
    prisma.attendance.create({
      data: { organizationId: tenantA.organizationId, employeeId: employeeBEmployeeId, date: new Date("2026-11-29") },
    }),
    error => error.code === "P2003",
    "The database must reject attendance linked to an employee in another organization.",
  );

  await assert.rejects(
    prisma.department.create({
      data: {
        organizationId: tenantA.organizationId,
        name: "CI Cross-Tenant Department Head",
        headEmployeeId: employeeB.data.employee.id,
      },
    }),
    error => Boolean(error),
    "The database must reject a department head from another organization.",
  );

  const crossTenantDatabaseWrites = [
    ["employee invitations", () => prisma.employeeInvitation.create({
      data: { organizationId: tenantA.organizationId, employeeId: employeeBEmployeeId, email: "employee-b@nexora.test", tokenHash: "ci-cross-tenant-invitation-token", expiresAt: new Date("2026-12-31"), createdById: tenantA.userId },
    })],
    ["leave requests", () => prisma.leaveRequest.create({
      data: { organizationId: tenantA.organizationId, employeeId: employeeBEmployeeId, type: "ANNUAL", startDate: new Date("2026-12-01"), endDate: new Date("2026-12-02") },
    })],
    ["compensation records", () => prisma.compensation.create({
      data: { organizationId: tenantA.organizationId, employeeId: employeeBEmployeeId, amount: 1000, currency: "KES", frequency: "MONTHLY", effectiveFrom: new Date("2026-12-01"), createdById: tenantA.userId },
    })],
    ["employee documents", () => prisma.employeeDocument.create({
      data: { organizationId: tenantA.organizationId, employeeId: employeeBEmployeeId, uploadedById: tenantA.userId, title: "CI test", fileName: "test.txt", mimeType: "text/plain", sizeBytes: 1, content: Buffer.from("x") },
    })],
    ["performance goals", () => prisma.performanceGoal.create({
      data: { organizationId: tenantA.organizationId, employeeId: employeeBEmployeeId, title: "CI tenant boundary", createdById: tenantA.userId },
    })],
    ["performance reviews", () => prisma.performanceReview.create({
      data: { organizationId: tenantA.organizationId, employeeId: employeeBEmployeeId, reviewPeriod: "CI-2026", rating: 4, summary: "Cross-tenant write must fail", createdById: tenantA.userId },
    })],
    ["onboarding tasks", () => prisma.onboardingTask.create({
      data: { organizationId: tenantA.organizationId, employeeId: employeeBEmployeeId, title: "CI tenant boundary", createdById: tenantA.userId },
    })],
    ["offboarding cases", () => prisma.offboardingCase.create({
      data: { organizationId: tenantA.organizationId, employeeId: employeeBEmployeeId, lastWorkingDay: new Date("2026-12-31"), createdById: tenantA.userId },
    })],
  ];
  for (const [label, write] of crossTenantDatabaseWrites) {
    await assert.rejects(write(), error => Boolean(error), `The database must reject cross-tenant ${label}.`);
  }

  const invite = await api(`/api/employees/${employeeA.data.employee.id}/invite`, {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
  });
  assert.equal(invite.response.status, 201, JSON.stringify(invite.data));
  const invitationToken = new URL(invite.data.invitation.url).searchParams.get("token");
  assert.ok(invitationToken, "The invitation URL contains its one-time token.");

  const acceptedInvitation = await api("/api/auth/accept-invitation", {
    method: "POST",
    body: { token: invitationToken, name: "Employee A Account", password: "Nexora-Employee-Password-123!" },
  });
  assert.equal(acceptedInvitation.response.status, 201, JSON.stringify(acceptedInvitation.data));

  const sharedAccountEmployee = await api("/api/employees", {
    token: tenantB.token,
    organizationId: tenantB.organizationId,
    method: "POST",
    body: { name: "Employee A in Tenant B", email: "employee-a@nexora.test", jobTitle: "Analyst", department: "Operations" },
  });
  assert.equal(sharedAccountEmployee.response.status, 201, JSON.stringify(sharedAccountEmployee.data));
  const secondCompanyInvite = await api(`/api/employees/${sharedAccountEmployee.data.employee.id}/invite`, {
    token: tenantB.token,
    organizationId: tenantB.organizationId,
    method: "POST",
  });
  assert.equal(secondCompanyInvite.response.status, 201, JSON.stringify(secondCompanyInvite.data));
  const secondCompanyInviteToken = new URL(secondCompanyInvite.data.invitation.url).searchParams.get("token");
  const existingAccountAcceptance = await api("/api/invitations/accept", {
    token: acceptedInvitation.data.accessToken,
    method: "POST",
    body: { token: secondCompanyInviteToken },
  });
  assert.equal(existingAccountAcceptance.response.status, 200, JSON.stringify(existingAccountAcceptance.data));
  assert.equal(existingAccountAcceptance.data.organization.id, tenantB.organizationId, "The invitation response identifies the company being joined.");
  await prisma.organizationSubscription.update({ where: { organizationId: tenantB.organizationId }, data: { planId: starterPlan.id } });
  const employeeInSecondCompany = await api("/api/my-employee", {
    token: acceptedInvitation.data.accessToken,
    organizationId: tenantB.organizationId,
  });
  assert.equal(employeeInSecondCompany.response.status, 200, JSON.stringify(employeeInSecondCompany.data));
  assert.equal(employeeInSecondCompany.data.employee.email, "employee-a@nexora.test");
  const employeeMemberships = await api("/api/auth/me", { token: acceptedInvitation.data.accessToken });
  assert.deepEqual(
    employeeMemberships.data.organizations.map(org => org.id).sort(),
    [tenantA.organizationId, tenantB.organizationId].sort(),
    "An existing account joins another company only after accepting that company's invitation.",
  );

  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { planId: starterPlan.id },
  });
  const portalDate = new Date().toISOString().slice(0, 10);
  for (const [organizationId, label] of [[tenantA.organizationId, "Company A"], [tenantB.organizationId, "Company B"]]) {
    const checkIn = await api("/api/attendance/check-in", {
      token: acceptedInvitation.data.accessToken,
      organizationId,
      method: "POST",
      body: { note: `Portal isolation check-in for ${label}` },
    });
    assert.equal(checkIn.response.status, 201, JSON.stringify(checkIn.data));
  }
  const attendanceA = await api(`/api/my-attendance-history?from=${portalDate}&to=${portalDate}`, {
    token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId,
  });
  const attendanceB = await api(`/api/my-attendance-history?from=${portalDate}&to=${portalDate}`, {
    token: acceptedInvitation.data.accessToken, organizationId: tenantB.organizationId,
  });
  assert.equal(attendanceA.response.status, 200, JSON.stringify(attendanceA.data));
  assert.equal(attendanceB.response.status, 200, JSON.stringify(attendanceB.data));
  assert.equal(attendanceA.data.records.length, 1, "Company A portal shows only its own attendance record.");
  assert.equal(attendanceB.data.records.length, 1, "Company B portal shows only its own attendance record.");
  assert.notEqual(attendanceA.data.employee.id, attendanceB.data.employee.id,
    "The same login resolves to a distinct employee record in each company.");

  const samplePdf = Buffer.from("%PDF-1.4\\nNexora employee portal isolation test\\n%%EOF").toString("base64");
  const documentA = await api("/api/documents", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: employeeA.data.employee.id, title: "Company A private document", category: "CONTRACT", fileName: "company-a.pdf", mimeType: "application/pdf", fileBase64: samplePdf },
  });
  const documentB = await api("/api/documents", {
    token: tenantB.token, organizationId: tenantB.organizationId, method: "POST",
    body: { employeeId: sharedAccountEmployee.data.employee.id, title: "Company B private document", category: "CONTRACT", fileName: "company-b.pdf", mimeType: "application/pdf", fileBase64: samplePdf },
  });
  assert.equal(documentA.response.status, 201, JSON.stringify(documentA.data));
  assert.equal(documentB.response.status, 201, JSON.stringify(documentB.data));
  const employeeDocumentsA = await api("/api/documents", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId });
  const employeeDocumentsB = await api("/api/documents", { token: acceptedInvitation.data.accessToken, organizationId: tenantB.organizationId });
  assert.equal(employeeDocumentsA.response.status, 200, JSON.stringify(employeeDocumentsA.data));
  assert.equal(employeeDocumentsB.response.status, 200, JSON.stringify(employeeDocumentsB.data));
  assert.deepEqual(employeeDocumentsA.data.documents.map(document => document.id), [documentA.data.document.id],
    "Company A portal must not list Company B documents.");
  assert.deepEqual(employeeDocumentsB.data.documents.map(document => document.id), [documentB.data.document.id],
    "Company B portal must not list Company A documents.");

  const replayedInvitation = await api("/api/auth/accept-invitation", {
    method: "POST",
    body: { token: invitationToken, name: "Replay Attempt", password: "Nexora-Employee-Password-123!" },
  });
  assert.ok([400, 409].includes(replayedInvitation.response.status), "An invitation token cannot be accepted twice.");

  const employeeCannotPromoteSelf = await api(`/api/employees/${employeeA.data.employee.id}/access`, {
    token: acceptedInvitation.data.accessToken,
    organizationId: tenantA.organizationId,
    method: "PATCH",
    body: { role: "ADMIN" },
  });
  assert.equal(employeeCannotPromoteSelf.response.status, 403, "An employee cannot grant themselves administrator access.");

  for (const [path, label] of [
    ["/api/payroll-runs", "payroll runs"],
    ["/api/compensation", "compensation records"],
    ["/api/audit-logs", "workspace audit logs"],
    ["/api/settings", "workspace settings"],
  ]) {
    const denied = await api(path, {
      token: acceptedInvitation.data.accessToken,
      organizationId: tenantA.organizationId,
    });
    assert.equal(denied.response.status, 403, `An employee must not access ${label}.`);
  }

  const employeeDepartments = await api("/api/departments", {
    token: acceptedInvitation.data.accessToken,
    organizationId: tenantA.organizationId,
  });
  assert.equal(employeeDepartments.response.status, 200, JSON.stringify(employeeDepartments.data));
  assert.ok(
    employeeDepartments.data.departments.every(department =>
      department.name.toLowerCase() === updatedEmployee.data.employee.department.toLowerCase()
    ),
    `An employee may view only their own department directory. Employee department: ${employeeA.data.employee.department}; returned departments: ${employeeDepartments.data.departments.map(department => department.name).join(", ") || "(none)"}.`,
  );

  const hrManager = await register("hr-manager");
  await prisma.membership.create({
    data: { userId: hrManager.userId, organizationId: tenantA.organizationId, role: "HR_MANAGER" },
  });
  const hrCannotPromoteToAdmin = await api(`/api/employees/${employeeA.data.employee.id}/access`, {
    token: hrManager.token,
    organizationId: tenantA.organizationId,
    method: "PATCH",
    body: { role: "ADMIN" },
  });
  assert.equal(hrCannotPromoteToAdmin.response.status, 403, "HR managers cannot grant administrator privileges.");
  const hrCannotPromoteToHrManager = await api(`/api/employees/${employeeA.data.employee.id}/access`, {
    token: hrManager.token,
    organizationId: tenantA.organizationId,
    method: "PATCH",
    body: { role: "HR_MANAGER" },
  });
  assert.equal(hrCannotPromoteToHrManager.response.status, 403, "HR managers cannot grant privileged HR roles.");

  const admin = await register("department-admin-appoint-hr");
  await prisma.membership.create({
    data: { userId: admin.userId, organizationId: tenantA.organizationId, role: "ADMIN" },
  });
  const adminAppointsHrManager = await api(`/api/employees/${employeeA.data.employee.id}/access`, {
    token: admin.token,
    organizationId: tenantA.organizationId,
    method: "PATCH",
    body: { role: "HR_MANAGER" },
  });
  assert.equal(adminAppointsHrManager.response.status, 200, "Administrators may appoint HR managers.");
  assert.equal(adminAppointsHrManager.data.role, "HR_MANAGER");
  const adminCannotAppointAdmin = await api(`/api/employees/${employeeA.data.employee.id}/access`, {
    token: admin.token,
    organizationId: tenantA.organizationId,
    method: "PATCH",
    body: { role: "ADMIN" },
  });
  assert.equal(adminCannotAppointAdmin.response.status, 403, "Administrators cannot appoint other administrators.");
  const adminCanReassignHrManager = await api(`/api/employees/${employeeA.data.employee.id}/access`, {
    token: admin.token,
    organizationId: tenantA.organizationId,
    method: "PATCH",
    body: { role: "EMPLOYEE" },
  });
  assert.equal(adminCanReassignHrManager.response.status, 200, "Administrators may remove HR manager access.");

  const managerReviewer = await register("leave-manager-reviewer");
  await prisma.membership.create({
    data: { userId: managerReviewer.userId, organizationId: tenantA.organizationId, role: "MANAGER" },
  });
  const managerReviewerEmployee = await prisma.employee.create({
    data: { organizationId: tenantA.organizationId, name: "Leave Manager Reviewer", email: "leave-manager-reviewer@nexora.test", jobTitle: "Team Manager", department: "Operations", userId: managerReviewer.userId },
  });
  const managersOwnLeave = await prisma.leaveRequest.create({
    data: { organizationId: tenantA.organizationId, employeeId: managerReviewerEmployee.id, type: "PERSONAL", startDate: new Date("2026-12-15"), endDate: new Date("2026-12-16"), reason: "Manager personal leave" },
  });
  const managerSelfReview = await api(`/api/leave-requests/${managersOwnLeave.id}/review`, {
    token: managerReviewer.token,
    organizationId: tenantA.organizationId,
    method: "PATCH",
    body: { status: "APPROVED", reviewNote: "Self approval attempt" },
  });
  assert.equal(managerSelfReview.response.status, 403, "Managers must not approve their own leave requests.");
  assert.equal((await prisma.leaveRequest.findUnique({ where: { id: managersOwnLeave.id } })).status, "PENDING");

  const leaveForReviewRace = await prisma.leaveRequest.create({
    data: {
      organizationId: tenantA.organizationId,
      employeeId: employeeA.data.employee.id,
      type: "PERSONAL",
      startDate: new Date("2026-12-10"),
      endDate: new Date("2026-12-11"),
      reason: "Concurrent review integration test",
    },
  });
  const competingReviews = await Promise.all([
    api(`/api/leave-requests/${leaveForReviewRace.id}/review`, {
      token: tenantA.token,
      organizationId: tenantA.organizationId,
      method: "PATCH",
      body: { status: "APPROVED", reviewNote: "Approved by owner" },
    }),
    api(`/api/leave-requests/${leaveForReviewRace.id}/review`, {
      token: hrManager.token,
      organizationId: tenantA.organizationId,
      method: "PATCH",
      body: { status: "REJECTED", reviewNote: "Rejected by HR" },
    }),
  ]);
  assert.deepEqual(competingReviews.map(result => result.response.status).sort(), [200, 409],
    "Only one concurrent reviewer may process a pending leave request.");
  const leaveReviewAuditCount = await prisma.auditLog.count({
    where: { organizationId: tenantA.organizationId, entityType: "LeaveRequest", entityId: leaveForReviewRace.id, action: { in: ["LEAVE_REQUEST_APPROVED", "LEAVE_REQUEST_REJECTED"] } },
  });
  assert.equal(leaveReviewAuditCount, 1, "A concurrent leave review must create exactly one decision audit entry.");

  const leaveCreateRaceBody = {
    employeeId: employeeA.data.employee.id,
    type: "PERSONAL",
    startDate: "2026-12-20",
    endDate: "2026-12-22",
    reason: "Concurrent overlapping leave request test",
  };
  const competingLeaveCreates = await Promise.all([
    api("/api/leave-requests", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: leaveCreateRaceBody }),
    api("/api/leave-requests", { token: hrManager.token, organizationId: tenantA.organizationId, method: "POST", body: leaveCreateRaceBody }),
  ]);
  assert.deepEqual(competingLeaveCreates.map(result => result.response.status).sort(), [201, 409],
    "Concurrent overlapping leave submissions for one employee must serialize.");

  const firstPendingOverlap = await prisma.leaveRequest.create({
    data: { organizationId: tenantA.organizationId, employeeId: employeeA.data.employee.id, type: "ANNUAL", startDate: new Date("2026-12-25"), endDate: new Date("2026-12-28"), reason: "First overlapping approval test" },
  });
  const secondPendingOverlap = await prisma.leaveRequest.create({
    data: { organizationId: tenantA.organizationId, employeeId: employeeA.data.employee.id, type: "ANNUAL", startDate: new Date("2026-12-27"), endDate: new Date("2026-12-30"), reason: "Second overlapping approval test" },
  });
  const competingApprovals = await Promise.all([
    api(`/api/leave-requests/${firstPendingOverlap.id}/review`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { status: "APPROVED", reviewNote: "Approve first" } }),
    api(`/api/leave-requests/${secondPendingOverlap.id}/review`, { token: hrManager.token, organizationId: tenantA.organizationId, method: "PATCH", body: { status: "APPROVED", reviewNote: "Approve second" } }),
  ]);
  assert.deepEqual(competingApprovals.map(result => result.response.status).sort(), [200, 409],
    "Two overlapping pending leave requests must not both be approved concurrently.");

  const compensationRaceBody = {
    employeeId: employeeA.data.employee.id,
    amount: 45000,
    currency: "KES",
    frequency: "MONTHLY",
    effectiveFrom: "2026-12-01",
    notes: "Concurrent compensation update test",
  };
  const competingCompensationUpdates = await Promise.all([
    api("/api/compensation", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: compensationRaceBody }),
    api("/api/compensation", { token: hrManager.token, organizationId: tenantA.organizationId, method: "POST", body: compensationRaceBody }),
  ]);
  assert.deepEqual(competingCompensationUpdates.map(result => result.response.status).sort(), [201, 409],
    "Concurrent compensation changes cannot create two current records for one employee.");
  const currentCompensationCount = await prisma.compensation.count({
    where: { organizationId: tenantA.organizationId, employeeId: employeeA.data.employee.id, effectiveTo: null },
  });
  assert.equal(currentCompensationCount, 1, "Each employee must have at most one current compensation record.");

  const offboardingForRace = await api("/api/offboarding-cases", {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: {
      employeeId: employeeA.data.employee.id,
      lastWorkingDay: "2026-12-31",
      reason: "Concurrent closure integration test",
      tasks: [{ title: "Complete handover", description: "Finish and document handover." }],
    },
  });
  assert.equal(offboardingForRace.response.status, 201, "Offboarding case should be created for the concurrency test.");
  const pendingClearanceTask = offboardingForRace.data.offboardingCase.tasks[0];
  const competingOffboardingActions = await Promise.all([
    api(`/api/offboarding-cases/${offboardingForRace.data.offboardingCase.id}`, {
      token: tenantA.token,
      organizationId: tenantA.organizationId,
      method: "PATCH",
      body: { status: "COMPLETED" },
    }),
    api(`/api/offboarding-tasks/${pendingClearanceTask.id}`, {
      token: hrManager.token,
      organizationId: tenantA.organizationId,
      method: "PATCH",
      body: { status: "COMPLETED" },
    }),
  ]);
  assert.ok([200, 409].includes(competingOffboardingActions[0].response.status),
    "Closing an offboarding case may succeed only if all tasks are complete.");
  assert.equal(competingOffboardingActions[1].response.status, 200, "The clearance task should be updated successfully.");
  const finalOffboarding = await prisma.offboardingCase.findUnique({
    where: { id: offboardingForRace.data.offboardingCase.id },
    include: { tasks: { select: { status: true } } },
  });
  if (finalOffboarding.status === "COMPLETED") {
    assert.ok(finalOffboarding.tasks.every(task => task.status === "COMPLETED"),
      "An offboarding case must never be closed while a clearance task is incomplete.");
  }

  const adminAccount = await register("tenant-admin-target");
  await prisma.membership.create({
    data: { userId: adminAccount.userId, organizationId: tenantA.organizationId, role: "ADMIN" },
  });
  const adminEmployee = await prisma.employee.create({
    data: { organizationId: tenantA.organizationId, name: "Target Admin", email: "target-admin@nexora.test", jobTitle: "Administrator", department: "Operations", userId: adminAccount.userId },
  });
  const hrEmployee = await prisma.employee.create({
    data: { organizationId: tenantA.organizationId, name: "Target HR Manager", email: "target-hr@nexora.test", jobTitle: "HR Manager", department: "People", userId: hrManager.userId },
  });
  const hrCannotDemoteAdmin = await api(`/api/employees/${adminEmployee.id}/access`, {
    token: hrManager.token,
    organizationId: tenantA.organizationId,
    method: "PATCH",
    body: { role: "EMPLOYEE" },
  });
  assert.equal(hrCannotDemoteAdmin.response.status, 403, "HR managers cannot change administrator memberships.");
  const adminCannotDemoteHr = await api(`/api/employees/${hrEmployee.id}/access`, {
    token: adminAccount.token,
    organizationId: tenantA.organizationId,
    method: "PATCH",
    body: { role: "EMPLOYEE" },
  });
  assert.equal(adminCannotDemoteHr.response.status, 200, "Administrators may appoint or remove HR manager access.");
  assert.equal(adminCannotDemoteHr.data.role, "EMPLOYEE");

  const starterAssets = await api("/api/assets", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(starterAssets.response.status, 403, "Starter does not include asset management.");
  const professionalPlanForAssets = await prisma.subscriptionPlan.findUnique({ where: { code: "professional" } });
  assert.ok(professionalPlanForAssets);
  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { planId: professionalPlanForAssets.id },
  });

  const assetBody = {
    name: "CI Laptop",
    category: "IT Equipment",
    assetTag: "CI-ASSET-001",
    serialNumber: "CI-SERIAL-001",
    condition: "GOOD",
    notes: "Created by automated integration test",
  };
  const createdA = await api("/api/assets", {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: assetBody,
  });
  assert.equal(createdA.response.status, 201, JSON.stringify(createdA.data));
  const assetId = createdA.data.asset.id;
  await assert.rejects(
    prisma.assetAssignment.create({
      data: {
        organizationId: tenantA.organizationId,
        assetId,
        employeeId: employeeBEmployeeId,
        assignedById: tenantA.userId,
      },
    }),
    error => error.code === "P2003",
    "The database must reject an asset assignment to an employee in another organization.",
  );
  const payrollRun = await prisma.payrollRun.create({
    data: {
      organizationId: tenantA.organizationId,
      periodStart: new Date("2026-11-01"),
      periodEnd: new Date("2026-11-30"),
      createdById: tenantA.userId,
    },
  });
  await assert.rejects(
    prisma.payrollItem.create({
      data: {
        payrollRunId: payrollRun.id,
        employeeId: employeeBEmployeeId,
        grossPay: 1000,
        deductions: 100,
        netPay: 900,
      },
    }),
    error => Boolean(error),
    "The database must reject payroll items pairing a tenant's run with another tenant's employee.",
  );

  const validPayrollItem = await prisma.payrollItem.create({
    data: {
      payrollRunId: payrollRun.id,
      employeeId: employeeA.data.employee.id,
      grossPay: 1000,
      deductions: 100,
      netPay: 900,
    },
  });
  await prisma.payrollRun.update({ where: { id: payrollRun.id }, data: { status: "APPROVED", approvedAt: new Date(), approvedById: tenantA.userId } });
  await assert.rejects(
    prisma.payrollItem.update({ where: { id: validPayrollItem.id }, data: { notes: "Attempted post-approval edit" } }),
    error => Boolean(error),
    "The database must reject edits to approved payroll items.",
  );
  await assert.rejects(
    prisma.payrollItem.delete({ where: { id: validPayrollItem.id } }),
    error => Boolean(error),
    "The database must reject deletion of approved payroll items.",
  );
  await assert.rejects(
    prisma.payrollItem.create({
      data: { payrollRunId: payrollRun.id, employeeId: employeeA.data.employee.id, grossPay: 500, deductions: 0, netPay: 500 },
    }),
    error => Boolean(error),
    "The database must reject new items after payroll approval.",
  );

  const professionalPlanForTenantB = await prisma.subscriptionPlan.findUnique({ where: { code: "professional" } });
  assert.ok(professionalPlanForTenantB);
  await prisma.organizationSubscription.update({
    where: { organizationId: tenantB.organizationId },
    data: { planId: professionalPlanForTenantB.id },
  });

  const sameTagInOtherTenant = await api("/api/assets", {
    token: tenantB.token,
    organizationId: tenantB.organizationId,
    method: "POST",
    body: assetBody,
  });
  assert.equal(sameTagInOtherTenant.response.status, 201, "Asset tags are unique per organization, not globally.");

  await assert.rejects(
    prisma.assetAssignment.create({
      data: {
        organizationId: tenantA.organizationId,
        assetId: sameTagInOtherTenant.data.asset.id,
        employeeId: employeeA.data.employee.id,
        assignedById: tenantA.userId,
      },
    }),
    error => Boolean(error),
    "The database must reject an asset from another organization.",
  );

  const listA = await api("/api/assets", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(listA.response.status, 200);
  assert.equal(listA.data.assets.length, 1);
  assert.equal(listA.data.assets[0].id, assetId);

  const foreignWorkspaceHeader = await api("/api/assets", {
    token: tenantA.token,
    organizationId: tenantB.organizationId,
  });
  assert.equal(foreignWorkspaceHeader.response.status, 403, "A user cannot switch into a workspace without membership.");

  const foreignToken = await api("/api/assets", {
    token: tenantB.token,
    organizationId: tenantA.organizationId,
  });
  assert.equal(foreignToken.response.status, 403, "A different tenant cannot read this workspace's assets.");

  const crossTenantAssignment = await api(`/api/assets/${assetId}/assign`, {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: { employeeId: employeeB.data.employee.id, dueBackAt: null },
  });
  assert.equal(crossTenantAssignment.response.status, 404, "An asset cannot be assigned to an employee from another tenant.");

  const assignment = await api(`/api/assets/${assetId}/assign`, {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: { employeeId: employeeA.data.employee.id, dueBackAt: "2026-12-15" },
  });
  assert.equal(assignment.response.status, 201, JSON.stringify(assignment.data));

  const duplicateAssignment = await api(`/api/assets/${assetId}/assign`, {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: { employeeId: employeeA.data.employee.id },
  });
  assert.equal(duplicateAssignment.response.status, 409, "An already assigned asset cannot be assigned twice.");

  const returned = await api(`/api/assets/${assetId}/return`, {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: { returnCondition: "MISSING", notes: "Marked missing in CI test" },
  });
  assert.equal(returned.response.status, 200, JSON.stringify(returned.data));

  const assetAfterReturn = await prisma.asset.findFirst({ where: { id: assetId, organizationId: tenantA.organizationId } });
  assert.equal(assetAfterReturn.status, "LOST");

  const employeeRole = await register("employee-role");
  await prisma.membership.update({
    where: { userId_organizationId: { userId: employeeRole.userId, organizationId: employeeRole.organizationId } },
    data: { role: "EMPLOYEE" },
  });
  const employeeCannotRegisterAsset = await api("/api/assets", {
    token: employeeRole.token,
    organizationId: employeeRole.organizationId,
    method: "POST",
    body: { ...assetBody, assetTag: "CI-EMPLOYEE-001" },
  });
  assert.equal(employeeCannotRegisterAsset.response.status, 403, "Employee role cannot register company assets.");

  const attendanceEmployee = await prisma.employee.create({
    data: {
      organizationId: tenantA.organizationId,
      name: "CI Attendance Employee",
      email: "ci-attendance@nexora.test",
      jobTitle: "Attendance Tester",
      department: "Operations",
    },
  });
  const attendanceDate = new Date().toISOString().slice(0, 10);
  const concurrentCheckIns = await Promise.all([1, 2].map(() => api("/api/attendance/check-in", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, note: "CI attendance check-in" },
  })));
  assert.deepEqual(concurrentCheckIns.map(item => item.response.status).sort(), [201, 409],
    "Only one concurrent check-in may create the day's attendance record.");
  const checkIn = concurrentCheckIns.find(item => item.response.status === 201);
  assert.ok(checkIn);
  assert.ok(checkIn.data.record.checkInAt, "Check-in must record a timestamp.");
  const duplicateCheckIn = await api("/api/attendance/check-in", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id },
  });
  assert.equal(duplicateCheckIn.response.status, 409,
    "An employee cannot check in twice on the same workspace-local day.");

  const attendanceList = await api(`/api/attendance?date=${attendanceDate}`, {
    token: tenantA.token, organizationId: tenantA.organizationId,
  });
  assert.equal(attendanceList.response.status, 200, JSON.stringify(attendanceList.data));
  assert.ok(attendanceList.data.records.some(record => record.employeeId === attendanceEmployee.id),
    "The attendance register must return the saved check-in.");

  const crossTenantCheckIn = await api("/api/attendance/check-in", {
    token: tenantB.token, organizationId: tenantB.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id },
  });
  assert.equal(crossTenantCheckIn.response.status, 404,
    "A workspace cannot record attendance for another organization's employee.");

  const concurrentCheckOuts = await Promise.all([1, 2].map(() => api("/api/attendance/check-out", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, note: "CI attendance check-out" },
  })));
  assert.deepEqual(concurrentCheckOuts.map(item => item.response.status).sort(), [200, 409],
    "Only one concurrent check-out may close the attendance record.");
  const checkOut = concurrentCheckOuts.find(item => item.response.status === 200);
  assert.ok(checkOut);
  assert.ok(checkOut.data.record.checkOutAt, "Check-out must record a timestamp.");
  assert.ok(new Date(checkOut.data.record.checkOutAt) >= new Date(checkIn.data.record.checkInAt),
    "Check-out must not precede check-in.");
  const duplicateCheckOut = await api("/api/attendance/check-out", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id },
  });
  assert.equal(duplicateCheckOut.response.status, 409,
    "An employee cannot check out twice after the day's record is closed.");
  const shiftTemplate = await api("/api/shifts/templates", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { name: "CI Day Shift", startTime: "09:00", endTime: "17:00", breakMinutes: 30, daysOfWeek: [1, 2, 3, 4, 5], color: "#2563eb" },
  });
  assert.equal(shiftTemplate.response.status, 201, JSON.stringify(shiftTemplate.data));
  const duplicateShiftTemplate = await api("/api/shifts/templates", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { name: "CI Day Shift", startTime: "09:00", endTime: "17:00" },
  });
  assert.equal(duplicateShiftTemplate.response.status, 409);
  const invalidShiftTemplate = await api("/api/shifts/templates", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { name: "CI Invalid Shift", startTime: "9am", endTime: "5pm" },
  });
  assert.equal(invalidShiftTemplate.response.status, 400,
    "Shift template time fields must reject invalid clock values.");

  const futureShiftDate = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  const shiftStartAt = new Date(`${futureShiftDate}T09:00:00.000Z`).toISOString();
  const shiftEndAt = new Date(`${futureShiftDate}T17:00:00.000Z`).toISOString();
  const assignedShift = await api("/api/shifts", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, templateId: shiftTemplate.data.template.id, shiftDate: futureShiftDate, startAt: shiftStartAt, endAt: shiftEndAt, breakMinutes: 30 },
  });
  assert.equal(assignedShift.response.status, 201, JSON.stringify(assignedShift.data));
  const invalidShiftDate = await api("/api/shifts", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, shiftDate: "2026-99-99", startAt: shiftStartAt, endAt: shiftEndAt },
  });
  assert.equal(invalidShiftDate.response.status, 400,
    "Shift assignment must reject malformed calendar dates.");
  const overlappingShift = await api("/api/shifts", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, shiftDate: futureShiftDate, startAt: new Date(new Date(shiftStartAt).getTime() + 60 * 60000).toISOString(), endAt: shiftEndAt },
  });
  assert.equal(overlappingShift.response.status, 409,
    "Overlapping assignments for the same employee must be rejected.");
  const shiftsInRange = await api(`/api/shifts?from=${futureShiftDate}&to=${futureShiftDate}`, {
    token: tenantA.token, organizationId: tenantA.organizationId,
  });
  assert.equal(shiftsInRange.response.status, 200, JSON.stringify(shiftsInRange.data));
  assert.ok(shiftsInRange.data.shifts.some(shift => shift.id === assignedShift.data.shift.id));
  const employeeCannotAssignShift = await api("/api/shifts", {
    token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, shiftDate: futureShiftDate, startAt: shiftStartAt, endAt: shiftEndAt },
  });
  assert.equal(employeeCannotAssignShift.response.status, 403,
    "Employees cannot assign shifts to other employees.");
  const completedShift = await api(`/api/shifts/${assignedShift.data.shift.id}/status`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH",
    body: { status: "COMPLETED" },
  });
  assert.equal(completedShift.response.status, 200);
  assert.equal(completedShift.data.shift.status, "COMPLETED");

  const todayForTimesheet = new Date();
  const weekStart = new Date(Date.UTC(
    todayForTimesheet.getUTCFullYear(), todayForTimesheet.getUTCMonth(),
    todayForTimesheet.getUTCDate() - ((todayForTimesheet.getUTCDay() + 6) % 7),
  ));
  await prisma.attendance.update({
    where: { id: checkIn.data.record.id },
    data: {
      checkInAt: new Date(`${attendanceDate}T09:00:00.000Z`),
      checkOutAt: new Date(`${attendanceDate}T17:00:00.000Z`),
    },
  });
  const timesheetPeriodStart = weekStart.toISOString().slice(0, 10);
  const generatedTimesheet = await api("/api/timesheets/generate", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, periodStart: timesheetPeriodStart },
  });
  assert.equal(generatedTimesheet.response.status, 201, JSON.stringify(generatedTimesheet.data));
  assert.equal(generatedTimesheet.data.timesheet.regularMinutes, 480);
  assert.equal(generatedTimesheet.data.timesheet.overtimeMinutes, 0);
  const invalidTimesheetPeriod = await api("/api/timesheets/generate", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, periodStart: "2026-99-99" },
  });
  assert.equal(invalidTimesheetPeriod.response.status, 400,
    "Timesheet generation must reject malformed calendar dates.");
  const regeneratedTimesheet = await api("/api/timesheets/generate", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, periodStart: timesheetPeriodStart },
  });
  assert.equal(regeneratedTimesheet.response.status, 201);
  assert.equal(regeneratedTimesheet.data.timesheet.id, generatedTimesheet.data.timesheet.id,
    "Regenerating a draft timesheet must update the same record rather than duplicate it.");
  const submittedTimesheet = await api(`/api/timesheets/${generatedTimesheet.data.timesheet.id}/submit`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
  });
  assert.equal(submittedTimesheet.response.status, 200);
  assert.equal(submittedTimesheet.data.timesheet.status, "SUBMITTED");
  const approvedTimesheet = await api(`/api/timesheets/${generatedTimesheet.data.timesheet.id}/review`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH",
    body: { status: "APPROVED", reviewNote: "CI verification" },
  });
  assert.equal(approvedTimesheet.response.status, 200);
  assert.equal(approvedTimesheet.data.timesheet.status, "APPROVED");
  const lockedTimesheetRegeneration = await api("/api/timesheets/generate", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, periodStart: timesheetPeriodStart },
  });
  assert.equal(lockedTimesheetRegeneration.response.status, 409,
    "Approved timesheets must not be silently regenerated.");
  const leavePolicy = await api("/api/leave-policies", { token: tenantA.token, organizationId: tenantA.organizationId, method: "PUT", body: { type: "ANNUAL", annualEntitlementDays: 21, carryForwardDays: 5, isPaid: true } });
  assert.equal(leavePolicy.response.status, 200, JSON.stringify(leavePolicy.data));
  const leavePolicyUpdate = await api("/api/leave-policies", { token: tenantA.token, organizationId: tenantA.organizationId, method: "PUT", body: { type: "ANNUAL", annualEntitlementDays: 24, carryForwardDays: 3, isPaid: true } });
  assert.equal(leavePolicyUpdate.data.policy.id, leavePolicy.data.policy.id, "Leave policy updates must upsert the same organization/type record.");
  const employeePolicyDenied = await api("/api/leave-policies", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "PUT", body: { type: "ANNUAL", annualEntitlementDays: 30, carryForwardDays: 0, isPaid: true } });
  assert.equal(employeePolicyDenied.response.status, 403);

  const holidayDate = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const holiday = await api("/api/holidays", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { name: "CI Test Holiday", date: holidayDate } });
  assert.equal(holiday.response.status, 201, JSON.stringify(holiday.data));
  const duplicateHoliday = await api("/api/holidays", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { name: "Duplicate CI Holiday", date: holidayDate } });
  assert.equal(duplicateHoliday.response.status, 409);
  const holidayList = await api(`/api/holidays?year=${holidayDate.slice(0,4)}`, { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.ok(holidayList.data.holidays.some(item => item.id === holiday.data.holiday.id));
  const employeeHolidayDelete = await api(`/api/holidays/${holiday.data.holiday.id}`, { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "DELETE" });
  assert.equal(employeeHolidayDelete.response.status, 403);
  const holidayDelete = await api(`/api/holidays/${holiday.data.holiday.id}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "DELETE" });
  assert.equal(holidayDelete.response.status, 200);

  const job = await api("/api/recruitment/jobs", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { title: "CI Test Engineer", department: "Engineering", employmentType: "FULL_TIME", location: "Nairobi", workArrangement: "REMOTE", salaryMin: 50000, salaryMax: 80000, salaryCurrency: "KES", description: "Build and maintain reliable workforce software for our team.", requirements: "TypeScript and API experience." } });
  assert.equal(job.response.status, 201, JSON.stringify(job.data));
  assert.equal(job.data.job.workArrangement, "REMOTE");
  assert.equal(job.data.job.salaryMin, 50000);
  const invalidSalaryRange = await api("/api/recruitment/jobs", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { title: "Invalid Salary Range", description: "This vacancy has an invalid compensation range for validation.", salaryMin: 90000, salaryMax: 40000 } });
  assert.equal(invalidSalaryRange.response.status, 400, "Minimum salary must not exceed maximum salary.");
  const openJob = await api(`/api/recruitment/jobs/${job.data.job.id}/status`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { status: "OPEN" } });
  assert.equal(openJob.response.status, 200);
  const publicOrg = await prisma.organization.findUnique({ where: { id: tenantA.organizationId }, select: { slug: true } });
  const centralBoard = await api("/api/public/jobs");
  assert.equal(centralBoard.response.status, 200, JSON.stringify(centralBoard.data));
  assert.equal(centralBoard.data.jobs.some(item => item.id === job.data.job.id && item.organization.slug === publicOrg.slug && item.workArrangement === "REMOTE" && item.salaryMin === 50000 && item.salaryMax === 80000), true, "Published vacancies must appear on the central Nexora Job Board with their organisation identity.");
  assert.equal("applications" in centralBoard.data, false, "The public job board must never expose applicant records.");
  const publicJobs = await api("/api/public/careers/" + publicOrg.slug);
  assert.equal(publicJobs.response.status, 200);
  assert.equal(publicJobs.data.jobs.some(item => item.id === job.data.job.id), true);
  assert.equal(publicJobs.data.organization.verificationStatus, "NOT_SUBMITTED");
  assert.equal(publicJobs.data.jobs.find(item => item.id === job.data.job.id).workArrangement, "REMOTE");
  assert.equal("applications" in publicJobs.data, false, "Public careers pages must never expose applicant records.");
  const verificationRequest = await api("/api/organization/verification", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { legalName: "CI Workspace Tenant A Limited", registrationNumber: "CI-REG-2027-001", evidenceUrl: "https://example.com/registration-proof.pdf" },
  });
  assert.equal(verificationRequest.response.status, 202, JSON.stringify(verificationRequest.data));
  const deniedVerificationQueue = await api("/api/platform/organization-verifications", { token: tenantB.token });
  assert.equal(deniedVerificationQueue.response.status, 403, "Only platform administrators can review employer verification requests.");
  const verificationQueue = await api("/api/platform/organization-verifications", { token: tenantA.token });
  assert.equal(verificationQueue.response.status, 200);
  assert.ok(verificationQueue.data.organizations.some(item => item.id === tenantA.organizationId));
  const verificationDecision = await api("/api/platform/organization-verifications/" + tenantA.organizationId, {
    token: tenantA.token, method: "PATCH", body: { decision: "VERIFIED", note: "CI verified the registration details and evidence link." },
  });
  assert.equal(verificationDecision.response.status, 200, JSON.stringify(verificationDecision.data));
  const verifiedCareers = await api("/api/public/careers/" + publicOrg.slug);
  assert.equal(verifiedCareers.data.organization.verificationStatus, "VERIFIED");
  const verifiedBoard = await api("/api/public/jobs");
  assert.equal(verifiedBoard.data.jobs.find(item => item.id === job.data.job.id).organization.verificationStatus, "VERIFIED");

  const publicApplication = await api("/api/public/careers/" + publicOrg.slug + "/jobs/" + job.data.job.id + "/applications", {
    method: "POST", body: { fullName: "Public Candidate", email: "public.candidate@nexora.test", phone: "+254700000000", resumeUrl: "https://example.com/cv.pdf", consent: true },
  });
  assert.equal(publicApplication.response.status, 201, JSON.stringify(publicApplication.data));
  assert.equal(typeof publicApplication.data.trackingToken, "string");
  const trackedApplication = await api("/api/public/applications/track?token=" + encodeURIComponent(publicApplication.data.trackingToken));
  assert.equal(trackedApplication.response.status, 200, JSON.stringify(trackedApplication.data));
  assert.equal(trackedApplication.data.application.stage, "NEW");
  assert.equal(trackedApplication.data.application.jobTitle, "CI Test Engineer");
  const invalidTrackingToken = await api("/api/public/applications/track?token=invalid-token");
  assert.equal(invalidTrackingToken.response.status, 401);
  const legacyBase64Upload = await api("/api/public/careers/" + publicOrg.slug + "/jobs/" + job.data.job.id + "/applications", {
    method: "POST",
    body: { fullName: "Legacy Upload Candidate", email: "legacy.upload@nexora.test", attachments: [{ fileName: "candidate-cv.pdf", mimeType: "application/pdf", fileBase64: "JVBERi0xLjQ=" }], consent: true },
  });
  assert.equal(legacyBase64Upload.response.status, 400, "Applicant documents must use the private presigned-storage flow, not base64 JSON.");

  const publicDuplicate = await api("/api/public/careers/" + publicOrg.slug + "/jobs/" + job.data.job.id + "/applications", {
    method: "POST", body: { fullName: "Public Candidate", email: "PUBLIC.CANDIDATE@NEXORA.TEST", consent: true },
  });
  assert.equal(publicDuplicate.response.status, 409);
  const applicant = await api("/api/recruitment/applications", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { jobId: job.data.job.id, fullName: "CI Applicant", email: "CI.APPLICANT@NEXORA.TEST" } });
  assert.equal(applicant.response.status, 201, JSON.stringify(applicant.data));
  assert.equal(applicant.data.application.email, "ci.applicant@nexora.test");
  const bypassHire = await api(`/api/recruitment/applications/${applicant.data.application.id}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { stage: "HIRED" } });
  assert.equal(bypassHire.response.status, 400);
  const duplicateApplicant = await api("/api/recruitment/applications", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { jobId: job.data.job.id, fullName: "Duplicate Applicant", email: "ci.applicant@nexora.test" } });
  assert.equal(duplicateApplicant.response.status, 409);
  const applicationUpdate = await api(`/api/recruitment/applications/${applicant.data.application.id}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { stage: "INTERVIEW", notes: "Interview scheduled" } });
  assert.equal(applicationUpdate.data.application.stage, "INTERVIEW");
  const offerUpdate = await api(`/api/recruitment/applications/${applicant.data.application.id}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { stage: "OFFER" } });
  assert.equal(offerUpdate.data.application.stage, "OFFER");
  const hiredApplicant = await api(`/api/recruitment/applications/${applicant.data.application.id}/hire`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST" });
  assert.equal(hiredApplicant.response.status, 201, JSON.stringify(hiredApplicant.data));
  assert.equal(hiredApplicant.data.employee.email, "ci.applicant@nexora.test");
  const hiredEmployeeTasks = await prisma.onboardingTask.findMany({ where: { employeeId: hiredApplicant.data.employee.id } });
  assert.equal(hiredEmployeeTasks.length, 4);
  const hireHistory = await prisma.employeeHistory.findFirst({ where: { employeeId: hiredApplicant.data.employee.id, changeType: "HIRED_FROM_RECRUITMENT" } });
  assert.ok(hireHistory);
  const repeatedHire = await api(`/api/recruitment/applications/${applicant.data.application.id}/hire`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST" });
  assert.equal(repeatedHire.response.status, 409);
  const reverseHire = await api(`/api/recruitment/applications/${applicant.data.application.id}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { stage: "INTERVIEW" } });
  assert.equal(reverseHire.response.status, 409);
  const foreignJobApplications = await api(`/api/recruitment/applications?jobId=${job.data.job.id}`, { token: tenantB.token, organizationId: tenantB.organizationId });
  assert.equal(foreignJobApplications.response.status, 404);
  const closeJob = await api(`/api/recruitment/jobs/${job.data.job.id}/status`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { status: "CLOSED" } });
  assert.equal(closeJob.response.status, 200);
  const lateApplicant = await api("/api/recruitment/applications", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { jobId: job.data.job.id, fullName: "Late Applicant", email: "late.applicant@nexora.test" } });
  assert.equal(lateApplicant.response.status, 404);

  const review = await api("/api/performance-reviews", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { employeeId: employeeA.data.employee.id, reviewPeriod: "CI-2026-Q4", rating: 4, summary: "Strong delivery and reliable collaboration throughout the review period.", strengths: "Ownership and communication", improvements: "Improve estimation", nextPeriodGoals: "Lead a small project" } });
  assert.equal(review.response.status, 201, JSON.stringify(review.data));
  const duplicateReview = await api("/api/performance-reviews", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { employeeId: employeeA.data.employee.id, reviewPeriod: "CI-2026-Q4", rating: 5, summary: "Duplicate review should be rejected for this period." } });
  assert.equal(duplicateReview.response.status, 409);
  const employeeReviews = await api("/api/performance-reviews", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId });
  assert.equal(employeeReviews.response.status, 200);
  assert.ok(employeeReviews.data.reviews.every(item => item.employeeId === employeeA.data.employee.id), "Employees must only see their own reviews.");

  await prisma.organizationSubscription.update({ where: { organizationId: tenantA.organizationId }, data: { isGrandfathered: true } });
  const taskDueDate = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
  const onboardingTask = await api("/api/onboarding-tasks", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { employeeId: employeeA.data.employee.id, title: "Complete CI onboarding checklist", description: "Review the employee handbook and workspace tools.", dueDate: taskDueDate } });
  assert.equal(onboardingTask.response.status, 201, JSON.stringify(onboardingTask.data));
  const employeeTasks = await api("/api/onboarding-tasks", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId });
  assert.equal(employeeTasks.response.status, 200);
  assert.ok(employeeTasks.data.tasks.every(task => task.employeeId === employeeA.data.employee.id));
  const employeeTaskProgress = await api(`/api/onboarding-tasks/${onboardingTask.data.task.id}`, { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "PATCH", body: { status: "IN_PROGRESS" } });
  assert.equal(employeeTaskProgress.response.status, 200);
  const employeeTaskEditDenied = await api(`/api/onboarding-tasks/${onboardingTask.data.task.id}`, { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "PATCH", body: { title: "Unauthorized edit" } });
  assert.equal(employeeTaskEditDenied.response.status, 403);
  const ownerCompletesTask = await api(`/api/onboarding-tasks/${onboardingTask.data.task.id}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { status: "COMPLETED" } });
  assert.equal(ownerCompletesTask.response.status, 200);
  assert.ok(ownerCompletesTask.data.task.completedAt);
  const onboardingCompletion = await prisma.employeeHistory.findFirst({ where: { organizationId: tenantA.organizationId, employeeId: employeeA.data.employee.id, changeType: "ONBOARDING_COMPLETED" } });
  assert.ok(onboardingCompletion, "Completing the final onboarding task records the lifecycle milestone in employee history.");
  const onboardingCompletionAudit = await prisma.auditLog.findFirst({ where: { organizationId: tenantA.organizationId, entityType: "Employee", entityId: employeeA.data.employee.id, action: "EMPLOYEE_ONBOARDING_COMPLETED" } });
  assert.ok(onboardingCompletionAudit);
  const ownerDeletesTask = await api(`/api/onboarding-tasks/${onboardingTask.data.task.id}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "DELETE" });
  assert.equal(ownerDeletesTask.response.status, 200);

  const lifecycleEmployee = await api("/api/employees", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { name: "Lifecycle Exit Employee", email: "lifecycle-exit@nexora.test", jobTitle: "Coordinator", department: "Operations" },
  });
  assert.equal(lifecycleEmployee.response.status, 201, JSON.stringify(lifecycleEmployee.data));
  const futureLastDay = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const lifecycleCase = await api("/api/offboarding-cases", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: lifecycleEmployee.data.employee.id, lastWorkingDay: futureLastDay, reason: "Lifecycle integration test", tasks: [{ title: "Return equipment", description: "Return assigned company equipment." }] },
  });
  assert.equal(lifecycleCase.response.status, 201, JSON.stringify(lifecycleCase.data));
  const lifecycleCaseId = lifecycleCase.data.offboardingCase.id;
  const lifecycleTaskId = lifecycleCase.data.offboardingCase.tasks[0].id;
  const finalizeBeforeClearance = await api(`/api/offboarding-cases/${lifecycleCaseId}/finalize`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST" });
  assert.equal(finalizeBeforeClearance.response.status, 409);
  const completeLifecycleTask = await api(`/api/offboarding-tasks/${lifecycleTaskId}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { status: "COMPLETED" } });
  assert.equal(completeLifecycleTask.response.status, 200);
  const closeLifecycleCase = await api(`/api/offboarding-cases/${lifecycleCaseId}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { status: "COMPLETED" } });
  assert.equal(closeLifecycleCase.response.status, 200);
  const earlyFinalize = await api(`/api/offboarding-cases/${lifecycleCaseId}/finalize`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST" });
  assert.equal(earlyFinalize.response.status, 409, "A future-dated employee must retain workspace access until their last working day.");
  const pastLastDay = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const adjustLastDay = await api(`/api/offboarding-cases/${lifecycleCaseId}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { lastWorkingDay: pastLastDay } });
  assert.equal(adjustLastDay.response.status, 200);
  const finalizeLifecycle = await api(`/api/offboarding-cases/${lifecycleCaseId}/finalize`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST" });
  assert.equal(finalizeLifecycle.response.status, 200, JSON.stringify(finalizeLifecycle.data));
  assert.equal(finalizeLifecycle.data.employee.status, "TERMINATED");
  const lifecycleHistory = await prisma.employeeHistory.findFirst({ where: { organizationId: tenantA.organizationId, employeeId: lifecycleEmployee.data.employee.id, changeType: "OFFBOARDING" } });
  assert.ok(lifecycleHistory);
  const lifecycleAudit = await prisma.auditLog.findFirst({ where: { organizationId: tenantA.organizationId, entityType: "Employee", entityId: lifecycleEmployee.data.employee.id, action: "EMPLOYEE_OFFBOARDED" } });
  assert.ok(lifecycleAudit);
  const duplicateFinalize = await api(`/api/offboarding-cases/${lifecycleCaseId}/finalize`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST" });
  assert.equal(duplicateFinalize.response.status, 409);

  const documentId = documentA.data.document.id;
  const ownerDocumentDownload = await api(`/api/documents/${documentId}/download`, { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(ownerDocumentDownload.response.status, 200);
  assert.equal(ownerDocumentDownload.data.fileBase64, samplePdf,
    "Document downloads must return the exact stored file bytes.");
  const employeeDocumentDownload = await api(`/api/documents/${documentId}/download`, { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId });
  assert.equal(employeeDocumentDownload.response.status, 200,
    "An employee can download documents attached to their own employee record.");
  const foreignDocumentDownload = await api(`/api/documents/${documentId}/download`, { token: tenantB.token, organizationId: tenantB.organizationId });
  assert.equal(foreignDocumentDownload.response.status, 404,
    "A different workspace cannot download another organization's document.");
  const documentExpiryDate = new Date(Date.now() + 180 * 86400000).toISOString().slice(0, 10);
  const documentExpiry = await api(`/api/documents/${documentId}/expiry`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { expiresAt: documentExpiryDate } });
  assert.equal(documentExpiry.response.status, 200);
  assert.ok(documentExpiry.data.document.expiresAt);
  const invalidDocumentExpiry = await api(`/api/documents/${documentId}/expiry`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { expiresAt: "2026-99-99" } });
  assert.equal(invalidDocumentExpiry.response.status, 400);
  const employeeDocumentExpiryDenied = await api(`/api/documents/${documentId}/expiry`, { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "PATCH", body: { expiresAt: null } });
  assert.equal(employeeDocumentExpiryDenied.response.status, 403);
  const clearDocumentExpiry = await api(`/api/documents/${documentId}/expiry`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { expiresAt: null } });
  assert.equal(clearDocumentExpiry.response.status, 200);
  const employeeDocumentDeleteDenied = await api(`/api/documents/${documentId}`, { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "DELETE" });
  assert.equal(employeeDocumentDeleteDenied.response.status, 403);
  const documentDelete = await api(`/api/documents/${documentId}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "DELETE" });
  assert.equal(documentDelete.response.status, 200);
  const deletedDocumentDownload = await api(`/api/documents/${documentId}/download`, { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(deletedDocumentDownload.response.status, 404);

  const employeeIdentity = await prisma.employee.findFirst({ where: { id: employeeA.data.employee.id, organizationId: tenantA.organizationId }, select: { userId: true } });
  const documentNotification = await prisma.notification.findFirst({
    where: { organizationId: tenantA.organizationId, userId: employeeIdentity.userId, type: "EMPLOYEE_DOCUMENT" },
    orderBy: { createdAt: "desc" },
  });
  assert.ok(documentNotification, "Sharing a document with an employee must create an in-app notification.");
  const employeeNotifications = await api("/api/notifications", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId });
  assert.equal(employeeNotifications.response.status, 200);
  assert.ok(employeeNotifications.data.notifications.some(item => item.id === documentNotification.id));
  const markNotificationRead = await api(`/api/notifications/${documentNotification.id}/read`, { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "PATCH" });
  assert.equal(markNotificationRead.response.status, 200);
  const markForeignNotificationRead = await api(`/api/notifications/${documentNotification.id}/read`, { token: tenantB.token, organizationId: tenantB.organizationId, method: "PATCH" });
  assert.equal(markForeignNotificationRead.response.status, 404,
    "A notification cannot be marked read by a different workspace or user.");
  const markAllNotificationsRead = await api("/api/notifications/read-all", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "POST" });
  assert.equal(markAllNotificationsRead.response.status, 200);

  const billingProfileBeforeSave = await api("/api/billing/profile", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(billingProfileBeforeSave.response.status, 200);
  const employeeBillingProfileDenied = await api("/api/billing/profile", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "PUT", body: { legalName: "CI Test Company Ltd", billingEmail: "billing@nexora.test" } });
  assert.equal(employeeBillingProfileDenied.response.status, 403);
  const savedBillingProfile = await api("/api/billing/profile", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PUT",
    body: { legalName: "CI Test Company Ltd", billingEmail: "billing@nexora.test", billingPhone: "0712345678", address: "Nairobi, Kenya", taxPin: "P000000000A", billingContactName: "CI Billing Contact" },
  });
  assert.equal(savedBillingProfile.response.status, 200, JSON.stringify(savedBillingProfile.data));
  const invalidBillingProfile = await api("/api/billing/profile", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PUT",
    body: { legalName: "CI Test Company Ltd", billingEmail: "not-an-email" },
  });
  assert.equal(invalidBillingProfile.response.status, 400);

  const freePlanForBilling = await prisma.subscriptionPlan.findUnique({ where: { code: "free" } });
  assert.ok(freePlanForBilling);
  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { planId: freePlanForBilling.id, billingInterval: "MONTHLY" },
  });
  const invoiceRequest = await api("/api/billing/invoices", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { planId: starterPlan.id, billingInterval: "MONTHLY" },
  });
  assert.equal(invoiceRequest.response.status, 201, JSON.stringify(invoiceRequest.data));
  assert.equal(invoiceRequest.data.invoice.billingSnapshot.legalName, "CI Test Company Ltd");
  const duplicateInvoiceRequest = await api("/api/billing/invoices", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { planId: starterPlan.id, billingInterval: "MONTHLY" },
  });
  assert.equal(duplicateInvoiceRequest.response.status, 200);
  assert.equal(duplicateInvoiceRequest.data.invoice.id, invoiceRequest.data.invoice.id,
    "Repeated invoice requests for the same open plan must return the existing invoice.");
  assert.equal(duplicateInvoiceRequest.data.existing, true);

  const failedDarajaInvoice = await prisma.invoice.create({ data: {
    organizationId: sourceInvoice.organizationId, subscriptionId: sourceInvoice.subscriptionId, planId: sourceInvoice.planId,
    billingInterval: sourceInvoice.billingInterval, invoiceNumber: "NX-CI-DARAJA-FAILED-CLOSE-" + Date.now(), status: "OPEN",
    currency: sourceInvoice.currency, subtotal: sourceInvoice.subtotal, taxAmount: sourceInvoice.taxAmount, total: sourceInvoice.total,
    description: "CI failed Daraja invoice", lineItems: sourceInvoice.lineItems, billingSnapshot: sourceInvoice.billingSnapshot,
    periodStart: new Date(Date.now() + 120_000), periodEnd: new Date(Date.now() + 31 * 24 * 60 * 60 * 1000),
    issueDate: new Date(), dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  } });
  const failedDarajaPayment = await prisma.paymentRecord.create({ data: {
    organizationId: tenantA.organizationId, invoiceId: failedDarajaInvoice.id, provider: "MPESA", status: "FAILED",
    amount: failedDarajaInvoice.total, currency: failedDarajaInvoice.currency,
    providerReference: "ws_CO_CI_FAILED_" + Date.now(),
    metadata: { provider: "DARAJA", provider_state: "FAILED", checkout_request_id: "ws_CO_CI_FAILED_" + Date.now() },
    notes: "Safaricom confirmed the STK Push did not complete.",
  } });
  const closedFailedDarajaInvoice = await api(`/api/billing/invoices/${failedDarajaInvoice.id}/close-legacy`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(closedFailedDarajaInvoice.response.status, 200, JSON.stringify(closedFailedDarajaInvoice.data));
  assert.equal((await prisma.invoice.findUnique({ where: { id: failedDarajaInvoice.id } })).status, "VOID");
  assert.equal((await prisma.paymentRecord.findUnique({ where: { id: failedDarajaPayment.id } })).status, "FAILED");
  const pendingDarajaInvoice = await prisma.invoice.create({ data: {
    organizationId: sourceInvoice.organizationId, subscriptionId: sourceInvoice.subscriptionId, planId: sourceInvoice.planId,
    billingInterval: sourceInvoice.billingInterval, invoiceNumber: "NX-CI-DARAJA-PENDING-CLOSE-" + Date.now(), status: "OPEN",
    currency: sourceInvoice.currency, subtotal: sourceInvoice.subtotal, taxAmount: sourceInvoice.taxAmount, total: sourceInvoice.total,
    description: "CI pending Daraja invoice", lineItems: sourceInvoice.lineItems, billingSnapshot: sourceInvoice.billingSnapshot,
    periodStart: new Date(Date.now() + 180_000), periodEnd: new Date(Date.now() + 32 * 24 * 60 * 60 * 1000),
    issueDate: new Date(), dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  } });
  await prisma.paymentRecord.create({ data: {
    organizationId: tenantA.organizationId, invoiceId: pendingDarajaInvoice.id, provider: "MPESA", status: "PENDING",
    amount: pendingDarajaInvoice.total, currency: pendingDarajaInvoice.currency,
    providerReference: "ws_CO_CI_PENDING_" + Date.now(),
    metadata: { provider: "DARAJA", provider_state: "PENDING", checkout_request_id: "ws_CO_CI_PENDING_" + Date.now() },
  } });
  const pendingDarajaCloseDenied = await api(`/api/billing/invoices/${pendingDarajaInvoice.id}/close-legacy`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(pendingDarajaCloseDenied.response.status, 409, "A pending Daraja attempt must never be closed before Safaricom reconciliation.");
  // This synthetic pending invoice has served its closure-guard assertion; void it so it does not block later billing lifecycle tests.
  await prisma.invoice.update({ where: { id: pendingDarajaInvoice.id }, data: { status: "VOID" } });
  const professionalPlanForBilling = await prisma.subscriptionPlan.findUnique({ where: { code: "professional" } });
  assert.ok(professionalPlanForBilling);
  const conflictingInvoiceRequest = await api("/api/billing/invoices", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { planId: professionalPlanForBilling.id, billingInterval: "MONTHLY" },
  });
  assert.equal(conflictingInvoiceRequest.response.status, 409,
    "A workspace cannot create a second open invoice for a different plan.");
  const invoices = await api("/api/billing/invoices", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(invoices.response.status, 200);
  assert.ok(invoices.data.invoices.some(invoice => invoice.id === invoiceRequest.data.invoice.id));
  const employeeInvoicesDenied = await api("/api/billing/invoices", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId });
  assert.equal(employeeInvoicesDenied.response.status, 403);
  const paymentAttemptDenied = await api(`/api/billing/invoices/${invoiceRequest.data.invoice.id}/pay/daraja`, {
    token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "POST",
    body: { phoneNumber: "+254712345678" },
  });
  assert.equal(paymentAttemptDenied.response.status, 403,
    "Employee accounts cannot initiate subscription payments.");
  const pesapalEmployeeDenied = await api(`/api/billing/invoices/${invoiceRequest.data.invoice.id}/pay/pesapal`, {
    token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(pesapalEmployeeDenied.response.status, 403, "Employees cannot initiate Pesapal subscription payments.");
  const pesapalNotConfigured = await api(`/api/billing/invoices/${invoiceRequest.data.invoice.id}/pay/pesapal`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
  });
  assert.equal(pesapalNotConfigured.response.status, 503, "Pesapal must remain disabled until credentials and IPN ID are configured.");

  const invalidPhonePayment = await api(`/api/billing/invoices/${invoiceRequest.data.invoice.id}/pay/daraja`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { phoneNumber: "not-a-phone" },
  });
  assert.equal(invalidPhonePayment.response.status, 400,
    "Invalid phone numbers must be rejected before any payment provider request.");

  const pesapalEnvironment = {
    PESAPAL_ENVIRONMENT: process.env.PESAPAL_ENVIRONMENT,
    PESAPAL_CONSUMER_KEY: process.env.PESAPAL_CONSUMER_KEY,
    PESAPAL_CONSUMER_SECRET: process.env.PESAPAL_CONSUMER_SECRET,
    PESAPAL_IPN_ID: process.env.PESAPAL_IPN_ID,
  };
  process.env.PESAPAL_ENVIRONMENT = "sandbox";
  process.env.PESAPAL_CONSUMER_KEY = "ci-pesapal-consumer-key";
  process.env.PESAPAL_CONSUMER_SECRET = "ci-pesapal-consumer-secret";
  process.env.PESAPAL_IPN_ID = "ci-pesapal-ipn-id";
  const darajaEnvironment = {
    MPESA_ENVIRONMENT: process.env.MPESA_ENVIRONMENT,
    MPESA_CONSUMER_KEY: process.env.MPESA_CONSUMER_KEY,
    MPESA_CONSUMER_SECRET: process.env.MPESA_CONSUMER_SECRET,
    MPESA_BUSINESS_SHORTCODE: process.env.MPESA_BUSINESS_SHORTCODE,
    MPESA_PASSKEY: process.env.MPESA_PASSKEY,
    MPESA_CALLBACK_URL: process.env.MPESA_CALLBACK_URL,
  };
  process.env.MPESA_ENVIRONMENT = "sandbox";
  process.env.MPESA_CONSUMER_KEY = "ci-daraja-consumer-key";
  process.env.MPESA_CONSUMER_SECRET = "ci-daraja-consumer-secret";
  process.env.MPESA_BUSINESS_SHORTCODE = "174379";
  process.env.MPESA_PASSKEY = "ci-daraja-passkey";
  process.env.MPESA_CALLBACK_URL = "https://nexora-api-hs9r.onrender.com/api/webhooks/daraja";
  const originalDarajaFetch = globalThis.fetch;
  let checkoutSequence = 0;
  let latestCheckoutId = "";
  let darajaStkCalls = 0;
  let darajaQueryResultCode = 0;
  let darajaAuthFails = false;
  let pesapalTrackingId = "";
  let pesapalMerchantReference = "";
  let pesapalRedirectUrl = "https://cybqa.pesapal.com/pesapaliframe/PesapalIframe3/Index";
  let pesapalStatusCode = 0;
  let pesapalStatusAmount = 2499;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/Auth/RequestToken")) {
      return new Response(JSON.stringify({ token: "ci-pesapal-token-for-tests-0123456789", status: "200" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/api/Transactions/SubmitOrderRequest")) {
      const order = JSON.parse(String(init?.body ?? "{}"));
      pesapalTrackingId = "ci-pesapal-track-" + Date.now();
      pesapalMerchantReference = order.id;
      pesapalStatusAmount = Number(order.amount);
      return new Response(JSON.stringify({ order_tracking_id: pesapalTrackingId, merchant_reference: order.id, redirect_url: pesapalRedirectUrl + "?OrderTrackingId=" + pesapalTrackingId, error: null, status: "200" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/api/Transactions/GetTransactionStatus")) {
      if (pesapalStatusCode === 0) {
        return new Response(JSON.stringify({ order_tracking_id: pesapalTrackingId, status_code: 0, error: { message: "Pending Payment" }, status: "200" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ order_tracking_id: pesapalTrackingId, merchant_reference: pesapalMerchantReference, amount: pesapalStatusAmount, currency: "KES", status_code: pesapalStatusCode, payment_status_description: pesapalStatusCode === 1 ? "Completed" : pesapalStatusCode === 2 ? "Failed" : "Reversed", payment_method: "M-Pesa", confirmation_code: "CI-PESAPAL-RECEIPT", status: "200" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/oauth/v1/generate?grant_type=client_credentials")) {
      if (darajaAuthFails) return new Response(JSON.stringify({ errorMessage: "Invalid credentials" }), { status: 401, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ access_token: "ci-daraja-token", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/mpesa/stkpush/v1/processrequest")) {
      darajaStkCalls += 1;
      checkoutSequence += 1;
      latestCheckoutId = `ws_CO_CI_${checkoutSequence}`;
      return new Response(JSON.stringify({
        ResponseCode: "0", ResponseDescription: "Success. Request accepted for processing",
        MerchantRequestID: `ci-merchant-${checkoutSequence}`, CheckoutRequestID: latestCheckoutId,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/mpesa/stkpushquery/v1/query")) {
      const query = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({
        ResponseCode: "0", ResultCode: darajaQueryResultCode, ResultDesc: "The service request is processed successfully.",
        CheckoutRequestID: query.CheckoutRequestID,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return originalDarajaFetch(input, init);
  };
  const completeDarajaPayment = async (invoiceId, expectedAmount) => {
    const initiation = await api(`/api/billing/invoices/${invoiceId}/pay/daraja`, {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
      body: { phoneNumber: "0712345678" },
    });
    assert.equal(initiation.response.status, 201, JSON.stringify(initiation.data));
    assert.equal(initiation.data.payment.checkoutRequestId, latestCheckoutId);
    const duplicate = await api(`/api/billing/invoices/${invoiceId}/pay/daraja`, {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
      body: { phoneNumber: "0712345678" },
    });
    assert.equal(duplicate.response.status, 409);
    assert.equal(duplicate.data.code, "PAYMENT_ALREADY_PENDING");
    const callbackPayload = { Body: { stkCallback: {
      MerchantRequestID: `ci-merchant-${checkoutSequence}`,
      CheckoutRequestID: latestCheckoutId, ResultCode: 0,
      ResultDesc: "The service request is processed successfully.",
      CallbackMetadata: { Item: [
        { Name: "Amount", Value: expectedAmount },
        { Name: "MpesaReceiptNumber", Value: `CIReceipt${checkoutSequence}` },
        { Name: "PhoneNumber", Value: 254712345678 },
      ] },
    } } };
    darajaQueryResultCode = 1032;
    const conflictingCallback = await api("/api/webhooks/daraja", { method: "POST", body: callbackPayload });
    assert.equal(conflictingCallback.response.status, 503,
      "A successful callback must not settle a payment when the Daraja transaction query disagrees.");
    const stillPending = await prisma.paymentRecord.findFirst({
      where: { invoiceId, provider: "MPESA" }, orderBy: { createdAt: "desc" },
    });
    assert.equal(stillPending.status, "PENDING");
    darajaQueryResultCode = 0;
    const callback = await api("/api/webhooks/daraja", { method: "POST", body: callbackPayload });
    assert.equal(callback.response.status, 200, JSON.stringify(callback.data));
    assert.equal(callback.data.confirmed, true);
    const payment = await prisma.paymentRecord.findFirst({
      where: { invoiceId, provider: "MPESA" }, orderBy: { createdAt: "desc" },
    });
    assert.equal(payment.status, "SUCCEEDED");
    assert.equal(payment.metadata.provider, "DARAJA");
    const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
    assert.equal(invoice.status, "PAID");
    return invoice;
  };

  try {
    const pesapalInvoice = await prisma.invoice.create({ data: {
      organizationId: tenantA.organizationId, subscriptionId: sourceInvoice.subscriptionId, planId: sourceInvoice.planId,
      billingInterval: sourceInvoice.billingInterval, invoiceNumber: "NX-CI-PESAPAL-" + Date.now(), status: "OPEN",
      currency: "KES", subtotal: 2499, taxAmount: 0, total: 2499, description: "CI Pesapal payment",
      lineItems: sourceInvoice.lineItems, billingSnapshot: sourceInvoice.billingSnapshot,
      periodStart: new Date(Date.now() + 60_000), periodEnd: new Date(Date.now() + 31 * 24 * 60 * 60 * 1000),
      issueDate: new Date(), dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    } });
    const unsafeRedirectInvoice = await prisma.invoice.create({ data: {
      organizationId: tenantA.organizationId, subscriptionId: sourceInvoice.subscriptionId, planId: sourceInvoice.planId,
      billingInterval: sourceInvoice.billingInterval, invoiceNumber: "NX-CI-PESAPAL-UNSAFE-" + Date.now(), status: "OPEN",
      currency: "KES", subtotal: 2499, taxAmount: 0, total: 2499, description: "CI Pesapal unsafe redirect",
      lineItems: sourceInvoice.lineItems, billingSnapshot: sourceInvoice.billingSnapshot,
      periodStart: new Date(Date.now() + 30_000), periodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      issueDate: new Date(), dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    } });
    pesapalRedirectUrl = "https://attacker.example/checkout";
    const unsafeRedirect = await api(`/api/billing/invoices/${unsafeRedirectInvoice.id}/pay/pesapal`, {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
    });
    assert.equal(unsafeRedirect.response.status, 503, "An untrusted Pesapal redirect host must be rejected.");
    const unsafeRedirectPayment = await prisma.paymentRecord.findFirst({ where: { invoiceId: unsafeRedirectInvoice.id, provider: "PESAPAL" } });
    assert.equal(unsafeRedirectPayment.status, "FAILED", "Rejected checkout URLs must not remain payable.");
    await prisma.invoice.update({ where: { id: unsafeRedirectInvoice.id }, data: { status: "VOID" } });
    pesapalRedirectUrl = "https://cybqa.pesapal.com/pesapaliframe/PesapalIframe3/Index";

    const pesapalCheckout = await api(`/api/billing/invoices/${pesapalInvoice.id}/pay/pesapal`, {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
    });
    assert.equal(pesapalCheckout.response.status, 201, JSON.stringify(pesapalCheckout.data));
    assert.match(pesapalCheckout.data.checkoutUrl, /^https:\/\//);
    let pesapalPayment = await prisma.paymentRecord.findFirst({ where: { invoiceId: pesapalInvoice.id, provider: "PESAPAL" } });
    assert.equal(pesapalPayment.status, "PENDING");
    const pesapalIpnPath = `/api/webhooks/pesapal?OrderTrackingId=${encodeURIComponent(pesapalTrackingId)}&OrderMerchantReference=${encodeURIComponent(pesapalMerchantReference)}&OrderNotificationType=IPNCHANGE`;
    const linkedPesapalMetadata = pesapalPayment.metadata;
    const { order_tracking_id: savedTrackingId, ...earlyIpnMetadata } = linkedPesapalMetadata;
    assert.equal(savedTrackingId, pesapalTrackingId);
    await prisma.paymentRecord.update({ where: { id: pesapalPayment.id }, data: { metadata: earlyIpnMetadata } });
    const earlyIpn = await api(pesapalIpnPath);
    assert.equal(earlyIpn.response.status, 500,
      "An IPN received before the checkout tracking ID is persisted must request a provider retry.");
    assert.equal((await prisma.invoice.findUnique({ where: { id: pesapalInvoice.id } })).status, "OPEN",
      "An early IPN must not settle an invoice before its tracking ID is linked.");
    await prisma.paymentRecord.update({ where: { id: pesapalPayment.id }, data: { metadata: linkedPesapalMetadata } });
    const pendingIpn = await api(pesapalIpnPath);
    assert.equal(pendingIpn.response.status, 200);
    assert.equal((await prisma.invoice.findUnique({ where: { id: pesapalInvoice.id } })).status, "OPEN",
      "A pending Pesapal status must never activate a subscription.");
    const pendingReconciliation = await api(`/api/billing/invoices/${pesapalInvoice.id}/reconcile-pesapal`, {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
    });
    assert.equal(pendingReconciliation.response.status, 200);
    assert.equal(pendingReconciliation.data.pending, true,
      "Manual reconciliation must preserve a provider-confirmed pending state.");
    assert.equal((await prisma.invoice.findUnique({ where: { id: pesapalInvoice.id } })).status, "OPEN");
    pesapalStatusCode = 1;
    const successfulReconciliation = await api(`/api/billing/invoices/${pesapalInvoice.id}/reconcile-pesapal`, {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
    });
    assert.equal(successfulReconciliation.response.status, 200);
    assert.equal(successfulReconciliation.data.confirmed, true,
      "Manual reconciliation must settle only after independent provider confirmation.");
    const completedIpn = await api(pesapalIpnPath);
    assert.equal(completedIpn.response.status, 200);
    assert.equal((await prisma.invoice.findUnique({ where: { id: pesapalInvoice.id } })).status, "PAID");
    pesapalPayment = await prisma.paymentRecord.findUnique({ where: { id: pesapalPayment.id } });
    assert.equal(pesapalPayment.status, "SUCCEEDED");
    const duplicatePesapalIpn = await api(pesapalIpnPath);
    assert.equal(duplicatePesapalIpn.response.status, 200);
    assert.equal((await prisma.paymentRecord.findUnique({ where: { id: pesapalPayment.id } })).status, "SUCCEEDED");
    pesapalStatusCode = 3;
    const reversedPesapalIpn = await api(pesapalIpnPath);
    assert.equal(reversedPesapalIpn.response.status, 200);
    assert.equal((await prisma.paymentRecord.findUnique({ where: { id: pesapalPayment.id } })).status, "REFUNDED");
    assert.equal((await prisma.invoice.findUnique({ where: { id: pesapalInvoice.id } })).status, "OPEN",
      "A provider-confirmed reversal must reopen the invoice balance.");
    const duplicateReversedIpn = await api(pesapalIpnPath);
    assert.equal(duplicateReversedIpn.response.status, 200);
    assert.equal((await prisma.paymentRecord.findUnique({ where: { id: pesapalPayment.id } })).status, "REFUNDED");
    await prisma.invoice.update({ where: { id: pesapalInvoice.id }, data: { status: "VOID" } });

    const mismatchInvoice = await prisma.invoice.create({ data: {
      organizationId: tenantA.organizationId, subscriptionId: sourceInvoice.subscriptionId, planId: sourceInvoice.planId,
      billingInterval: sourceInvoice.billingInterval, invoiceNumber: "NX-CI-PESAPAL-MISMATCH-" + Date.now(), status: "OPEN",
      currency: "KES", subtotal: 2499, taxAmount: 0, total: 2499, description: "CI Pesapal mismatch",
      lineItems: sourceInvoice.lineItems, billingSnapshot: sourceInvoice.billingSnapshot,
      periodStart: new Date(Date.now() + 120_000), periodEnd: new Date(Date.now() + 32 * 24 * 60 * 60 * 1000),
      issueDate: new Date(), dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    } });
    const mismatchCheckout = await api(`/api/billing/invoices/${mismatchInvoice.id}/pay/pesapal`, {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
    });
    assert.equal(mismatchCheckout.response.status, 201);
    pesapalStatusAmount = 2500;
    const mismatchIpn = await api(`/api/webhooks/pesapal?OrderTrackingId=${encodeURIComponent(pesapalTrackingId)}&OrderMerchantReference=${encodeURIComponent(pesapalMerchantReference)}&OrderNotificationType=IPNCHANGE`);
    assert.equal(mismatchIpn.response.status, 409, "A provider amount mismatch must never settle an invoice.");
    const mismatchPayment = await prisma.paymentRecord.findFirst({ where: { invoiceId: mismatchInvoice.id, provider: "PESAPAL" } });
    assert.equal(mismatchPayment.status, "PENDING");
    assert.equal((await prisma.invoice.findUnique({ where: { id: mismatchInvoice.id } })).status, "OPEN");
    await prisma.invoice.update({ where: { id: mismatchInvoice.id }, data: { status: "VOID" } });

    const failedInvoice = await prisma.invoice.create({ data: {
      organizationId: tenantA.organizationId, subscriptionId: sourceInvoice.subscriptionId, planId: sourceInvoice.planId,
      billingInterval: sourceInvoice.billingInterval, invoiceNumber: "NX-CI-PESAPAL-FAILED-" + Date.now(), status: "OPEN",
      currency: "KES", subtotal: 2499, taxAmount: 0, total: 2499, description: "CI Pesapal failed",
      lineItems: sourceInvoice.lineItems, billingSnapshot: sourceInvoice.billingSnapshot,
      periodStart: new Date(Date.now() + 180_000), periodEnd: new Date(Date.now() + 33 * 24 * 60 * 60 * 1000),
      issueDate: new Date(), dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    } });
    const failedCheckout = await api(`/api/billing/invoices/${failedInvoice.id}/pay/pesapal`, {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: {},
    });
    assert.equal(failedCheckout.response.status, 201);
    pesapalStatusAmount = 2499;
    pesapalStatusCode = 2;
    const failedIpn = await api(`/api/webhooks/pesapal?OrderTrackingId=${encodeURIComponent(pesapalTrackingId)}&OrderMerchantReference=${encodeURIComponent(pesapalMerchantReference)}&OrderNotificationType=IPNCHANGE`);
    assert.equal(failedIpn.response.status, 200);
    const failedPayment = await prisma.paymentRecord.findFirst({ where: { invoiceId: failedInvoice.id, provider: "PESAPAL" } });
    assert.equal(failedPayment.status, "FAILED");
    assert.equal((await prisma.invoice.findUnique({ where: { id: failedInvoice.id } })).status, "OPEN");
    await prisma.invoice.update({ where: { id: failedInvoice.id }, data: { status: "VOID" } });
  } catch (error) {
    throw error;
  }

  try {
    darajaAuthFails = true;
    const authFailure = await api(`/api/billing/invoices/${invoiceRequest.data.invoice.id}/pay/daraja`, {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
      body: { phoneNumber: "0712345678" },
    });
    assert.equal(authFailure.response.status, 503);
    assert.equal(authFailure.data.code, "DARAJA_AUTH_FAILED");
    const noReservation = await prisma.paymentRecord.count({
      where: { invoiceId: invoiceRequest.data.invoice.id, provider: "MPESA", status: "PENDING" },
    });
    assert.equal(noReservation, 0, "Daraja authentication failure must not reserve a pending payment attempt.");
    darajaAuthFails = false;
    await completeDarajaPayment(invoiceRequest.data.invoice.id, 2499);
    const paidStarterSubscription = await prisma.organizationSubscription.findUnique({
      where: { organizationId: tenantA.organizationId },
    });
    assert.equal(paidStarterSubscription.status, "ACTIVE");
    assert.equal(paidStarterSubscription.planId, starterPlan.id);

    const professionalUpgradeInvoice = await api("/api/billing/invoices", {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
      body: { planId: professionalPlanForBilling.id, billingInterval: "MONTHLY" },
    });
    assert.equal(professionalUpgradeInvoice.response.status, 201, JSON.stringify(professionalUpgradeInvoice.data));
    assert.equal(Number(professionalUpgradeInvoice.data.invoice.total), 7999);
    await completeDarajaPayment(professionalUpgradeInvoice.data.invoice.id, 7999);
    const upgradedSubscription = await prisma.organizationSubscription.findUnique({
      where: { organizationId: tenantA.organizationId },
    });
    assert.equal(upgradedSubscription.status, "ACTIVE");
    assert.equal(upgradedSubscription.planId, professionalPlanForBilling.id,
      "A verified Daraja payment must activate the selected Professional plan.");
    const savedPeriodEnd = upgradedSubscription.currentPeriodEnd;
    await prisma.organizationSubscription.update({
      where: { organizationId: tenantA.organizationId },
      data: { currentPeriodEnd: new Date("2027-01-31T12:00:00.000Z") },
    });
    const calendarMonthInvoice = await api("/api/billing/invoices", {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
      body: { planId: professionalPlanForBilling.id, billingInterval: "MONTHLY" },
    });
    assert.equal(calendarMonthInvoice.response.status, 201, JSON.stringify(calendarMonthInvoice.data));
    assert.equal(new Date(calendarMonthInvoice.data.invoice.periodStart).toISOString(), "2027-01-31T12:00:00.000Z");
    assert.equal(new Date(calendarMonthInvoice.data.invoice.periodEnd).toISOString(), "2027-02-28T12:00:00.000Z",
      "Monthly subscription periods must follow calendar months instead of fixed 30-day windows.");
    await prisma.invoice.delete({ where: { id: calendarMonthInvoice.data.invoice.id } });
    await prisma.organizationSubscription.update({
      where: { organizationId: tenantA.organizationId },
      data: { currentPeriodEnd: savedPeriodEnd },
    });
    assert.equal(darajaStkCalls, 2, "Only one STK Push should be initiated for each invoice.");
  } finally {
    globalThis.fetch = originalDarajaFetch;
    for (const [key, value] of Object.entries(pesapalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const [key, value] of Object.entries(darajaEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  // Enforce Starter's ten-employee ceiling at the API boundary.
  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { planId: starterPlan.id, isGrandfathered: false },
  });
  await prisma.employee.createMany({
    data: Array.from({ length: 10 }, (_, index) => ({
      organizationId: tenantA.organizationId,
      name: `Starter Seat ${index + 1}`,
      email: `starter-seat-${index + 1}@nexora.test`,
      jobTitle: "CI seat-limit test",
    })),
  });
  const overLimitEmployee = await api("/api/employees", {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: { name: "Eleventh Starter Employee", email: "starter-seat-eleventh@nexora.test", jobTitle: "Blocked by plan limit" },
  });
  assert.equal(overLimitEmployee.response.status, 402, JSON.stringify(overLimitEmployee.data));
  assert.equal(overLimitEmployee.data.code, "PLAN_LIMIT_REACHED");
  assert.equal(overLimitEmployee.data.limit, 10);
  await prisma.employee.deleteMany({
    where: { organizationId: tenantA.organizationId, email: { startsWith: "starter-seat-" } },
  });
  await prisma.organizationSubscription.update({
    where: { organizationId: tenantA.organizationId },
    data: { planId: professionalPlanForBilling.id },
  });

  const leaveBalances = await api("/api/leave-balances?year=2026", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(leaveBalances.response.status, 200, JSON.stringify(leaveBalances.data));
  assert.ok(leaveBalances.data.balances.some(item => item.employee.id === employeeA.data.employee.id));
  const employeeLeaveBalances = await api("/api/leave-balances?year=2026", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId });
  assert.equal(employeeLeaveBalances.response.status, 200);
  assert.equal(employeeLeaveBalances.data.balances.length, 1);
  assert.equal(employeeLeaveBalances.data.balances[0].employee.id, employeeA.data.employee.id);
  const invalidLeaveBalanceYear = await api("/api/leave-balances?year=1999", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(invalidLeaveBalanceYear.response.status, 400);

  const professionalPlanForSelfService = await prisma.subscriptionPlan.findUnique({ where: { code: "professional" } });
  assert.ok(professionalPlanForSelfService);
  await prisma.organizationSubscription.update({ where: { organizationId: tenantA.organizationId }, data: { planId: professionalPlanForSelfService.id } });
  const employeePayrollStatements = await api("/api/my-payroll-statements", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId });
  assert.equal(employeePayrollStatements.response.status, 200, JSON.stringify(employeePayrollStatements.data));
  assert.ok(employeePayrollStatements.data.statements.some(item => item.id === validPayrollItem.id),
    "Employees must be able to retrieve their own approved payroll statements.");
  const ownerPayrollStatementsDenied = await api("/api/my-payroll-statements", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(ownerPayrollStatementsDenied.response.status, 403);

  const swapTargetEmployee = await prisma.employee.create({
    data: { organizationId: tenantA.organizationId, name: "CI Swap Target", email: "ci-swap-target@nexora.test", jobTitle: "Operations Associate", department: "Operations" },
  });
  const requesterShift = await api("/api/shifts", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: employeeA.data.employee.id, shiftDate: futureShiftDate, startAt: shiftStartAt, endAt: shiftEndAt },
  });
  assert.equal(requesterShift.response.status, 201, JSON.stringify(requesterShift.data));
  const shiftSwap = await api("/api/shift-swaps", {
    token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "POST",
    body: { shiftId: requesterShift.data.shift.id, note: "Requesting a shift exchange for personal scheduling." },
  });
  assert.equal(shiftSwap.response.status, 201, JSON.stringify(shiftSwap.data));
  const duplicateShiftSwap = await api("/api/shift-swaps", {
    token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "POST",
    body: { shiftId: requesterShift.data.shift.id, note: "Duplicate pending request." },
  });
  assert.equal(duplicateShiftSwap.response.status, 409);
  const employeeShiftSwaps = await api("/api/shift-swaps", { token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId });
  assert.ok(employeeShiftSwaps.data.requests.some(item => item.id === shiftSwap.data.request.id));
  const employeeCannotReviewSwap = await api(`/api/shift-swaps/${shiftSwap.data.request.id}/review`, {
    token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "PATCH",
    body: { status: "APPROVED", targetEmployeeId: swapTargetEmployee.id },
  });
  assert.equal(employeeCannotReviewSwap.response.status, 403);
  const approveShiftSwap = await api(`/api/shift-swaps/${shiftSwap.data.request.id}/review`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH",
    body: { status: "APPROVED", targetEmployeeId: swapTargetEmployee.id, reviewNote: "Approved in CI." },
  });
  assert.equal(approveShiftSwap.response.status, 200, JSON.stringify(approveShiftSwap.data));
  const swappedShift = await prisma.workShift.findFirst({ where: { id: requesterShift.data.shift.id, organizationId: tenantA.organizationId } });
  assert.equal(swappedShift.employeeId, swapTargetEmployee.id);
  const approvedSwapRecord = await prisma.shiftSwapRequest.findFirst({ where: { id: shiftSwap.data.request.id, organizationId: tenantA.organizationId } });
  assert.equal(approvedSwapRecord.status, "APPROVED");

  const secondRequesterShift = await api("/api/shifts", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: employeeA.data.employee.id, shiftDate: futureShiftDate, startAt: new Date(new Date(shiftStartAt).getTime() + 60 * 60000).toISOString(), endAt: new Date(new Date(shiftEndAt).getTime() - 60 * 60000).toISOString() },
  });
  assert.equal(secondRequesterShift.response.status, 201, JSON.stringify(secondRequesterShift.data));
  const secondSwap = await api("/api/shift-swaps", {
    token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "POST",
    body: { shiftId: secondRequesterShift.data.shift.id, note: "Second swap request for overlap validation." },
  });
  assert.equal(secondSwap.response.status, 201);
  const overlappingSwapApproval = await api(`/api/shift-swaps/${secondSwap.data.request.id}/review`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH",
    body: { status: "APPROVED", targetEmployeeId: swapTargetEmployee.id },
  });
  assert.equal(overlappingSwapApproval.response.status, 409,
    "A shift swap cannot assign a shift that overlaps the target employee's existing schedule.");
  const rejectShiftSwap = await api(`/api/shift-swaps/${secondSwap.data.request.id}/review`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH",
    body: { status: "REJECTED", reviewNote: "Rejected in CI." },
  });
  assert.equal(rejectShiftSwap.response.status, 200);

  const pushStatus = await api("/api/push/status", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(pushStatus.response.status, 200);
  assert.equal(pushStatus.data.devices, 0);
  const pushPublicKey = await api("/api/push/public-key", { token: tenantA.token, organizationId: tenantA.organizationId });
  const pushTest = await api("/api/push/test", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST" });
  if (pushStatus.data.configured) {
    assert.equal(pushPublicKey.response.status, 200);
    assert.equal(pushTest.response.status, 404, "A push test without a registered browser subscription must not send anything.");
  } else {
    assert.equal(pushPublicKey.response.status, 503);
    assert.equal(pushTest.response.status, 503);
  }
  const removeUnknownPushSubscription = await api("/api/push/subscribe", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "DELETE",
    body: { endpoint: "https://push.example.test/subscription-ci" },
  });
  assert.equal(removeUnknownPushSubscription.response.status, 200);



});

test("Kenya statutory estimate is workspace-scoped and restricted to HR roles", async () => {
  const payrollOwner = await register("payroll-estimate");
  const unrelatedOwner = await register("payroll-other-workspace");
  const starter = await prisma.subscriptionPlan.findUnique({ where: { code: "starter" }, select: { id: true } });
  assert.ok(starter, "Starter plan must exist for the payroll entitlement test.");
  await prisma.organizationSubscription.update({
    where: { organizationId: payrollOwner.organizationId },
    data: { planId: starter.id },
  });

  const estimate = await api("/api/payroll/kenya/estimate", {
    token: payrollOwner.token,
    organizationId: payrollOwner.organizationId,
    method: "POST",
    body: { payPeriodStart: "2026-02-01", basicSalary: 100000, regularCashAllowances: 0, resident: true },
  });
  assert.equal(estimate.response.status, 200, JSON.stringify(estimate.data));
  assert.equal(estimate.data.estimate.deductions.employeeNssf, 6000);
  assert.equal(estimate.data.estimate.deductions.shif, 2750);
  assert.equal(estimate.data.estimate.deductions.employeeAhl, 1500);
  assert.equal(estimate.data.estimate.taxableEmploymentIncome, 95750);
  assert.equal(estimate.data.estimate.netPay, 68641.67);

  const payrollEmployee = await prisma.employee.create({
    data: { organizationId: payrollOwner.organizationId, name: "Payroll Test Employee", email: "payroll-test-employee@example.test", jobTitle: "Analyst", department: "Finance" },
  });
  const payrollRun = await prisma.payrollRun.create({
    data: { organizationId: payrollOwner.organizationId, periodStart: new Date("2026-02-01T00:00:00.000Z"), periodEnd: new Date("2026-02-28T00:00:00.000Z"), createdById: payrollOwner.userId },
  });
  const payrollApprover = await register("payroll-independent-approver");
  await prisma.membership.create({
    data: { userId: payrollApprover.userId, organizationId: payrollOwner.organizationId, role: "ADMIN" },
  });
  const statutoryBreakdown = { tax: { paye: 1200 }, deductions: { employeeNssf: 6000, shif: 2750, employeeAhl: 1500 }, netPay: 68550 };
  const savedPayrollItem = await api("/api/payroll-runs/" + payrollRun.id + "/items", {
    token: payrollOwner.token,
    organizationId: payrollOwner.organizationId,
    method: "POST",
    body: { employeeId: payrollEmployee.id, grossPay: 100000, deductions: 31500, statutoryBreakdown },
  });
  assert.equal(savedPayrollItem.response.status, 201, JSON.stringify(savedPayrollItem.data));
  const persistedPayrollItem = await prisma.payrollItem.findUnique({ where: { id: savedPayrollItem.data.item.id }, select: { statutoryBreakdown: true } });
  assert.deepEqual(persistedPayrollItem.statutoryBreakdown, statutoryBreakdown, "Itemized statutory breakdown must persist as structured JSON, not only free-text notes.");

  const creatorApprovalDenied = await api(`/api/payroll-runs/${payrollRun.id}/approve`, {
    token: payrollOwner.token, organizationId: payrollOwner.organizationId, method: "PATCH",
  });
  assert.equal(creatorApprovalDenied.response.status, 403, "The payroll preparer must not approve their own payroll run.");
  assert.equal((await prisma.payrollRun.findUnique({ where: { id: payrollRun.id } })).status, "DRAFT");
  const independentApproval = await api(`/api/payroll-runs/${payrollRun.id}/approve`, {
    token: payrollApprover.token, organizationId: payrollOwner.organizationId, method: "PATCH",
  });
  assert.equal(independentApproval.response.status, 200, JSON.stringify(independentApproval.data));
  assert.equal(independentApproval.data.run.status, "APPROVED");
  assert.equal(independentApproval.data.run.approvedById, payrollApprover.userId);


  const excessiveDeductions = await api("/api/payroll/kenya/estimate", {
    token: payrollOwner.token,
    organizationId: payrollOwner.organizationId,
    method: "POST",
    body: { payPeriodStart: "2026-02-01", basicSalary: 10000, registeredPensionContribution: 30000 },
  });
  assert.equal(excessiveDeductions.response.status, 422, "An estimate with employee deductions above gross pay must not be added to payroll.");

  const otherWorkspace = await api("/api/payroll/kenya/estimate", {
    token: payrollOwner.token,
    organizationId: unrelatedOwner.organizationId,
    method: "POST",
    body: { payPeriodStart: "2026-02-01", basicSalary: 100000 },
  });
  assert.equal(otherWorkspace.response.status, 403, "An owner must not calculate payroll in a workspace they do not belong to.");

  await prisma.membership.update({
    where: { userId_organizationId: { userId: payrollOwner.userId, organizationId: payrollOwner.organizationId } },
    data: { role: "EMPLOYEE" },
  });
  const employeeDenied = await api("/api/payroll/kenya/estimate", {
    token: payrollOwner.token,
    organizationId: payrollOwner.organizationId,
    method: "POST",
    body: { payPeriodStart: "2026-02-01", basicSalary: 100000 },
  });
  assert.equal(employeeDenied.response.status, 403, "Employees must not access organization-wide payroll estimates.");
});


test("department managers are restricted to employees in departments they lead", async () => {
  const manager = await register("department-manager");
  await prisma.membership.update({
    where: { userId_organizationId: { userId: manager.userId, organizationId: manager.organizationId } },
    data: { role: "MANAGER" },
  });
  const managerEmployee = await prisma.employee.create({
    data: { organizationId: manager.organizationId, userId: manager.userId, name: "Department Manager", email: "dept-manager@example.test", jobTitle: "Team Lead", department: "Engineering" },
  });
  await prisma.department.create({
    data: { organizationId: manager.organizationId, name: "Engineering", headEmployeeId: managerEmployee.id },
  });
  const teamEmployee = await prisma.employee.create({
    data: { organizationId: manager.organizationId, name: "Team Member", email: "team-member@example.test", jobTitle: "Developer", department: "Engineering" },
  });
  const outsideEmployee = await prisma.employee.create({
    data: { organizationId: manager.organizationId, name: "Finance Member", email: "finance-member@example.test", jobTitle: "Accountant", department: "Finance" },
  });
  const outsideLeave = await prisma.leaveRequest.create({
    data: { organizationId: manager.organizationId, employeeId: outsideEmployee.id, type: "ANNUAL", startDate: new Date("2026-12-10T00:00:00.000Z"), endDate: new Date("2026-12-11T00:00:00.000Z"), reason: "Annual leave" },
  });

  const employees = await api("/api/employees", { token: manager.token, organizationId: manager.organizationId });
  assert.equal(employees.response.status, 200);
  assert.deepEqual(employees.data.employees.map(item => item.id).sort(), [managerEmployee.id, teamEmployee.id].sort());

  const leaveRequests = await api("/api/leave-requests", { token: manager.token, organizationId: manager.organizationId });
  assert.equal(leaveRequests.response.status, 200);
  assert.equal(leaveRequests.data.requests.some(item => item.employeeId === outsideEmployee.id), false);

  const reviewOutsideDepartment = await api("/api/leave-requests/" + outsideLeave.id + "/review", {
    token: manager.token, organizationId: manager.organizationId, method: "PATCH",
    body: { status: "APPROVED", reviewNote: "Approved" },
  });
  assert.equal(reviewOutsideDepartment.response.status, 403, "Managers must not review leave outside departments they lead.");

  const checkInOutsideDepartment = await api("/api/attendance/check-in", {
    token: manager.token, organizationId: manager.organizationId, method: "POST",
    body: { employeeId: outsideEmployee.id, note: "Out-of-scope attendance attempt" },
  });
  assert.equal(checkInOutsideDepartment.response.status, 403, "Managers must not check in employees outside departments they lead.");

  const checkOutOutsideDepartment = await api("/api/attendance/check-out", {
    token: manager.token, organizationId: manager.organizationId, method: "POST",
    body: { employeeId: outsideEmployee.id, note: "Out-of-scope attendance attempt" },
  });
  assert.equal(checkOutOutsideDepartment.response.status, 403, "Managers must not check out employees outside departments they lead.");
});


test("employee profile captures and updates employment details", async () => {
  const owner = await register("employee-profile");
  const created = await api("/api/employees", {
    token: owner.token,
    organizationId: owner.organizationId,
    method: "POST",
    body: {
      name: "Amina Njeri",
      email: "amina.njeri@example.test",
      jobTitle: "People Operations Officer",
      department: "Human Resources",
      phone: "+254700000123",
      workLocation: "Nairobi office",
      employmentType: "FULL_TIME",
      employmentStartDate: "2026-01-15",
      probationEndDate: "2026-04-15",
    },
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.employee.phone, "+254700000123");
  assert.equal(created.data.employee.workLocation, "Nairobi office");
  assert.equal(created.data.employee.employmentType, "FULL_TIME");
  assert.equal(new Date(created.data.employee.employmentStartDate).toISOString().slice(0, 10), "2026-01-15");
  assert.equal(new Date(created.data.employee.probationEndDate).toISOString().slice(0, 10), "2026-04-15");

  const updated = await api("/api/employees/" + created.data.employee.id, {
    token: owner.token,
    organizationId: owner.organizationId,
    method: "PATCH",
    body: {
      phone: "+254711111222",
      workLocation: "Remote",
      employmentType: "CONTRACT",
      contractEndDate: "2027-01-14",
    },
  });
  assert.equal(updated.response.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.employee.phone, "+254711111222");
  assert.equal(updated.data.employee.workLocation, "Remote");
  assert.equal(updated.data.employee.employmentType, "CONTRACT");
  assert.equal(new Date(updated.data.employee.contractEndDate).toISOString().slice(0, 10), "2027-01-14");

  const invalidDate = await api("/api/employees/" + created.data.employee.id, {
    token: owner.token,
    organizationId: owner.organizationId,
    method: "PATCH",
    body: { employmentStartDate: "15-01-2026" },
  });
  assert.equal(invalidDate.response.status, 400, "Employment dates must use YYYY-MM-DD.");
  const impossibleDate = await api("/api/employees/" + created.data.employee.id, {
    token: owner.token,
    organizationId: owner.organizationId,
    method: "PATCH",
    body: { employmentStartDate: "2026-02-30" },
  });
  assert.equal(impossibleDate.response.status, 400, "Employment dates must be real calendar dates.");
});



test("employee reporting lines are tenant-scoped, cycle-safe, and grant managers direct-report access", async () => {
  const manager = await register("reporting-manager");
  const otherWorkspace = await register("reporting-other-workspace");
  await prisma.membership.update({
    where: { userId_organizationId: { userId: manager.userId, organizationId: manager.organizationId } },
    data: { role: "OWNER" },
  });
  const managerEmployee = await prisma.employee.create({
    data: { organizationId: manager.organizationId, userId: manager.userId, name: "Reporting Manager", email: "reporting-manager@example.test", jobTitle: "Team Lead", department: "Engineering" },
  });
  const directReport = await prisma.employee.create({
    data: { organizationId: manager.organizationId, name: "Direct Report", email: "direct-report@example.test", jobTitle: "Engineer", department: "Product", managerEmployeeId: managerEmployee.id },
  });
  const foreignManager = await prisma.employee.create({
    data: { organizationId: otherWorkspace.organizationId, name: "Foreign Manager", email: "foreign-manager@example.test", jobTitle: "Lead" },
  });

  const crossTenantAssignment = await api("/api/employees/" + directReport.id, {
    token: manager.token, organizationId: manager.organizationId, method: "PATCH",
    body: { managerEmployeeId: foreignManager.id },
  });
  assert.equal(crossTenantAssignment.response.status, 400, "A manager from another workspace must not be assignable.");

  const cycleAttempt = await api("/api/employees/" + managerEmployee.id, {
    token: manager.token, organizationId: manager.organizationId, method: "PATCH",
    body: { managerEmployeeId: directReport.id },
  });
  assert.equal(cycleAttempt.response.status, 400, "Reporting assignments must not create circular manager chains.");

  const history = await api("/api/employees/" + directReport.id + "/history", {
    token: manager.token, organizationId: manager.organizationId,
  });
  assert.equal(history.response.status, 200);
  assert.equal(history.data.history.length, 0, "Direct database fixture creation should not create application history.");

  await prisma.membership.update({
    where: { userId_organizationId: { userId: manager.userId, organizationId: manager.organizationId } },
    data: { role: "MANAGER" },
  });
  const scopedEmployees = await api("/api/employees", { token: manager.token, organizationId: manager.organizationId });
  assert.equal(scopedEmployees.response.status, 200, JSON.stringify(scopedEmployees.data));
  assert.ok(scopedEmployees.data.employees.some(item => item.id === directReport.id),
    "Managers must see direct reports even when they lead a different department.");

  const unrelatedEmployee = await prisma.employee.create({
    data: { organizationId: manager.organizationId, name: "Unrelated Finance Employee", email: "unrelated-finance@example.test", jobTitle: "Accountant", department: "Finance" },
  });
  const professionalPlan = await prisma.subscriptionPlan.findUnique({ where: { code: "professional" } });
  assert.ok(professionalPlan);
  await prisma.organizationSubscription.update({
    where: { organizationId: manager.organizationId },
    data: { planId: professionalPlan.id },
  });
  const managerLeaveBalances = await api("/api/leave-balances?year=2026", {
    token: manager.token, organizationId: manager.organizationId,
  });
  assert.equal(managerLeaveBalances.response.status, 200, JSON.stringify(managerLeaveBalances.data));
  const managerBalanceEmployeeIds = managerLeaveBalances.data.balances.map(item => item.employee.id);
  assert.ok(managerBalanceEmployeeIds.includes(directReport.id),
    "Managers must be able to view leave balances for direct reports.");
  assert.ok(!managerBalanceEmployeeIds.includes(unrelatedEmployee.id),
    "Managers must not see leave balances for employees outside their reporting scope.");

  await prisma.membership.update({
    where: { userId_organizationId: { userId: manager.userId, organizationId: manager.organizationId } },
    data: { role: "HR_MANAGER" },
  });
  const terminateManager = await api("/api/employees/" + managerEmployee.id, {
    token: manager.token, organizationId: manager.organizationId, method: "PATCH", body: { status: "TERMINATED" },
  });
  assert.equal(terminateManager.response.status, 200, JSON.stringify(terminateManager.data));
  const detachedReport = await prisma.employee.findUnique({ where: { id: directReport.id }, select: { managerEmployeeId: true } });
  assert.equal(detachedReport.managerEmployeeId, null, "Terminating a manager must detach direct reports from the inactive manager.");
  const detachedHistory = await prisma.employeeHistory.findMany({ where: { organizationId: manager.organizationId, employeeId: directReport.id } });
  assert.equal(detachedHistory.length, 1, "Detaching a direct report must be recorded in that employee's history.");
  assert.equal(detachedHistory[0].changeType, "REPORTING_LINE_UPDATE");
});

test("employee profile updates are retained in tenant-scoped employment history", async () => {
  const owner = await register("employment-history");
  const created = await api("/api/employees", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { name: "History Test Employee", email: "history.employee@example.test", jobTitle: "Assistant", department: "Operations" },
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));

  const update = await api("/api/employees/" + created.data.employee.id, {
    token: owner.token, organizationId: owner.organizationId, method: "PATCH",
    body: { jobTitle: "Senior Assistant", department: "People Operations", employmentType: "CONTRACT" },
  });
  assert.equal(update.response.status, 200, JSON.stringify(update.data));

  const history = await api("/api/employees/" + created.data.employee.id + "/history", {
    token: owner.token, organizationId: owner.organizationId,
  });
  assert.equal(history.response.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.history.length, 1);
  assert.equal(history.data.history[0].changeType, "PROFILE_UPDATE");
  assert.match(history.data.history[0].summary, /Job title updated/);
  assert.deepEqual(history.data.history[0].details, {
    jobTitle: "Senior Assistant", department: "People Operations", employmentType: "CONTRACT",
  });

  const outsider = await register("employment-history-outsider");
  const crossTenant = await api("/api/employees/" + created.data.employee.id + "/history", {
    token: outsider.token, organizationId: outsider.organizationId,
  });
  assert.equal(crossTenant.response.status, 404, "Employment history must not disclose another workspace's employees.");
});


test("probation review queue is tenant-scoped and excludes terminated employees", async () => {
  const owner = await register("probation-queue");
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const date = offset => {
    const value = new Date(today);
    value.setUTCDate(value.getUTCDate() + offset);
    return value;
  };
  const [overdue, dueSoon, terminated] = await Promise.all([
    prisma.employee.create({ data: {
      organizationId: owner.organizationId, name: "Overdue Review", email: "overdue-review@example.test",
      jobTitle: "Assistant", probationEndDate: date(-5),
    } }),
    prisma.employee.create({ data: {
      organizationId: owner.organizationId, name: "Upcoming Review", email: "upcoming-review@example.test",
      jobTitle: "Analyst", probationEndDate: date(10),
    } }),
    prisma.employee.create({ data: {
      organizationId: owner.organizationId, name: "Terminated Review", email: "terminated-review@example.test",
      jobTitle: "Clerk", status: "TERMINATED", probationEndDate: date(2),
    } }),
  ]);
  const result = await api("/api/employees/probation", { token: owner.token, organizationId: owner.organizationId });
  assert.equal(result.response.status, 200, JSON.stringify(result.data));
  assert.deepEqual(result.data.reviews.map(item => item.id), [overdue.id, dueSoon.id]);
  assert.equal(result.data.reviews[0].reviewStatus, "OVERDUE");
  assert.equal(result.data.reviews[0].daysUntilReview, -5);
  assert.equal(result.data.reviews[1].reviewStatus, "DUE_SOON");
  assert.equal(result.data.reviews[1].daysUntilReview, 10);

  const outsider = await register("probation-outsider");
  const isolated = await api("/api/employees/probation", { token: outsider.token, organizationId: outsider.organizationId });
  assert.equal(isolated.response.status, 200);
  assert.equal(isolated.data.reviews.length, 0, "Probation data must never cross workspace boundaries.");

  await prisma.membership.update({
    where: { userId_organizationId: { userId: owner.userId, organizationId: owner.organizationId } },
    data: { role: "EMPLOYEE" },
  });
  const employeeDenied = await api("/api/employees/probation", { token: owner.token, organizationId: owner.organizationId });
  assert.equal(employeeDenied.response.status, 403, "Employees cannot view the organization-wide probation queue.");
});



test("probation outcomes require authorization and record auditable decisions", async () => {
  const owner = await register("probation-decisions-owner");
  const outsider = await register("probation-decisions-outsider");
  const hr = await register("probation-decisions-hr");
  await prisma.membership.create({ data: { userId: hr.userId, organizationId: owner.organizationId, role: "HR_MANAGER" } });
  const employee = await prisma.employee.create({ data: {
    organizationId: owner.organizationId, name: "Probation Candidate", email: "probation-candidate@example.test",
    jobTitle: "Coordinator", probationEndDate: new Date("2026-12-20T00:00:00.000Z"),
  } });
  const foreignEmployee = await prisma.employee.create({ data: {
    organizationId: outsider.organizationId, name: "Foreign Candidate", email: "foreign-candidate@example.test",
    jobTitle: "Assistant", probationEndDate: new Date("2026-12-20T00:00:00.000Z"),
  } });

  const denied = await api("/api/employees/" + employee.id + "/probation-review", {
    token: outsider.token, organizationId: owner.organizationId, method: "POST",
    body: { outcome: "CONFIRMED" },
  });
  assert.equal(denied.response.status, 403, "A user without an authorized HR role must not record decisions.");

  const crossTenant = await api("/api/employees/" + foreignEmployee.id + "/probation-review", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { outcome: "CONFIRMED" },
  });
  assert.equal(crossTenant.response.status, 404, "Employees in another workspace must not be addressable.");

  const invalidExtension = await api("/api/employees/" + employee.id + "/probation-review", {
    token: hr.token, organizationId: owner.organizationId, method: "POST",
    body: { outcome: "EXTENDED", probationEndDate: "2026-02-30", reason: "Needs more time" },
  });
  assert.equal(invalidExtension.response.status, 400, "Impossible extension dates must be rejected.");
  const missingReason = await api("/api/employees/" + employee.id + "/probation-review", {
    token: hr.token, organizationId: owner.organizationId, method: "POST",
    body: { outcome: "UNSUCCESSFUL", reason: "No" },
  });
  assert.equal(missingReason.response.status, 400, "Unsuccessful outcomes require a meaningful documented reason.");

  const extended = await api("/api/employees/" + employee.id + "/probation-review", {
    token: hr.token, organizationId: owner.organizationId, method: "POST",
    body: { outcome: "EXTENDED", probationEndDate: "2027-02-15", reason: "Additional time is required to complete role training." },
  });
  assert.equal(extended.response.status, 200, JSON.stringify(extended.data));
  assert.equal(extended.data.employee.probationOutcome, "EXTENDED");
  assert.equal(new Date(extended.data.employee.probationEndDate).toISOString().slice(0, 10), "2027-02-15");

  const history = await prisma.employeeHistory.findMany({ where: { organizationId: owner.organizationId, employeeId: employee.id } });
  assert.equal(history.length, 1, "A decision must create one employment history entry.");
  assert.equal(history[0].changeType, "PROBATION_REVIEW");
  assert.equal(history[0].details.outcome, "EXTENDED");
  const audit = await prisma.auditLog.count({ where: { organizationId: owner.organizationId, entityType: "Employee", entityId: employee.id, action: "EMPLOYEE_PROBATION_REVIEW_RECORDED" } });
  assert.equal(audit, 1, "A decision must create an audit record.");

  const secondDecision = await api("/api/employees/" + employee.id + "/probation-review", {
    token: hr.token, organizationId: owner.organizationId, method: "POST",
    body: { outcome: "CONFIRMED" },
  });
  assert.equal(secondDecision.response.status, 200, "An extended case may later be confirmed.");
  const queue = await api("/api/employees/probation", { token: owner.token, organizationId: owner.organizationId });
  assert.ok(!queue.data.reviews.some(item => item.id === employee.id), "Confirmed employees must leave the open review queue.");
  assert.equal(await prisma.employeeHistory.count({ where: { organizationId: owner.organizationId, employeeId: employee.id, changeType: "PROBATION_REVIEW" } }), 2);
});

test("probation unsuccessful outcome requires a reason and closes the review queue item", async () => {
  const owner = await register("probation-unsuccessful");
  const employee = await prisma.employee.create({ data: {
    organizationId: owner.organizationId, name: "Unsuccessful Candidate", email: "unsuccessful-candidate@example.test",
    jobTitle: "Trainee", probationEndDate: new Date("2026-12-01T00:00:00.000Z"),
  } });
  const result = await api("/api/employees/" + employee.id + "/probation-review", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { outcome: "UNSUCCESSFUL", reason: "Required performance standards were not met after documented support." },
  });
  assert.equal(result.response.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.employee.probationOutcome, "UNSUCCESSFUL");
  const queue = await api("/api/employees/probation", { token: owner.token, organizationId: owner.organizationId });
  assert.ok(!queue.data.reviews.some(item => item.id === employee.id));
});


test("managers cannot approve their own timesheets and concurrent reviews are single-winner", async () => {
  const manager = await register("timesheet-segregation-manager");
  await prisma.membership.update({
    where: { userId_organizationId: { userId: manager.userId, organizationId: manager.organizationId } },
    data: { role: "MANAGER" },
  });
  const professionalPlan = await prisma.subscriptionPlan.findUnique({ where: { code: "professional" } });
  assert.ok(professionalPlan);
  await prisma.organizationSubscription.update({
    where: { organizationId: manager.organizationId },
    data: { planId: professionalPlan.id },
  });
  const managerEmployee = await prisma.employee.create({
    data: { organizationId: manager.organizationId, userId: manager.userId, name: "Timesheet Manager", email: "timesheet-manager@example.test", jobTitle: "Team Lead", department: "Operations" },
  });
  const directReport = await prisma.employee.create({
    data: { organizationId: manager.organizationId, name: "Timesheet Direct Report", email: "timesheet-report@example.test", jobTitle: "Officer", department: "Operations", managerEmployeeId: managerEmployee.id },
  });
  const ownTimesheet = await prisma.timesheet.create({
    data: { organizationId: manager.organizationId, employeeId: managerEmployee.id, periodStart: new Date("2026-12-07T00:00:00.000Z"), periodEnd: new Date("2026-12-13T00:00:00.000Z"), status: "SUBMITTED", submittedAt: new Date() },
  });
  const selfReview = await api(`/api/timesheets/${ownTimesheet.id}/review`, {
    token: manager.token, organizationId: manager.organizationId, method: "PATCH",
    body: { status: "APPROVED", reviewNote: "" },
  });
  assert.equal(selfReview.response.status, 403, "Managers must not approve their own timesheets.");
  const ownAfterAttempt = await prisma.timesheet.findUnique({ where: { id: ownTimesheet.id }, select: { status: true } });
  assert.equal(ownAfterAttempt.status, "SUBMITTED", "A rejected self-review must leave the timesheet pending review.");

  const reportTimesheet = await prisma.timesheet.create({
    data: { organizationId: manager.organizationId, employeeId: directReport.id, periodStart: new Date("2026-12-14T00:00:00.000Z"), periodEnd: new Date("2026-12-20T00:00:00.000Z"), status: "SUBMITTED", submittedAt: new Date() },
  });
  const reviewAttempts = await Promise.all([
    api(`/api/timesheets/${reportTimesheet.id}/review`, {
      token: manager.token, organizationId: manager.organizationId, method: "PATCH",
      body: { status: "APPROVED", reviewNote: "" },
    }),
    api(`/api/timesheets/${reportTimesheet.id}/review`, {
      token: manager.token, organizationId: manager.organizationId, method: "PATCH",
      body: { status: "REJECTED", reviewNote: "Please correct the recorded hours." },
    }),
  ]);
  assert.deepEqual(reviewAttempts.map(item => item.response.status).sort(), [200, 409],
    "Only one concurrent review may claim a submitted timesheet.");
});


test("payroll payment reconciliation is approved-run-only, tenant-scoped, reference-unique and balance-safe", async () => {
  const owner = await register("payroll-reconcile-owner");
  const starterPlan = await prisma.subscriptionPlan.findUnique({ where: { code: "starter" } });
  assert.ok(starterPlan, "Starter plan must exist for payroll reconciliation tests.");
  await prisma.organizationSubscription.update({ where: { organizationId: owner.organizationId }, data: { planId: starterPlan.id } });
  const approver = await register("payroll-reconcile-approver");
  const employeeUser = await register("payroll-reconcile-employee");
  const outsider = await register("payroll-reconcile-outsider");
  await prisma.organizationSubscription.update({ where: { organizationId: outsider.organizationId }, data: { planId: starterPlan.id } });
  await prisma.membership.createMany({ data: [
    { userId: approver.userId, organizationId: owner.organizationId, role: "ADMIN" },
    { userId: employeeUser.userId, organizationId: owner.organizationId, role: "EMPLOYEE" },
  ] });
  const employee = await prisma.employee.create({ data: {
    organizationId: owner.organizationId, name: "Payroll Reconcile Employee",
    email: "payroll-reconcile@example.test", jobTitle: "Officer",
  } });
  const draft = await api("/api/payroll-runs", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { periodStart: "2026-12-01", periodEnd: "2026-12-31", currency: "KES" },
  });
  assert.equal(draft.response.status, 201, JSON.stringify(draft.data));
  const item = await api("/api/payroll-runs/" + draft.data.run.id + "/items", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { employeeId: employee.id, grossPay: 50000, deductions: 5000, notes: "Test payroll" },
  });
  assert.equal(item.response.status, 201, JSON.stringify(item.data));

  const beforeApproval = await api("/api/payroll-runs/" + draft.data.run.id + "/payments", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { amount: 20000, method: "MPESA", reference: "NXR-PREAPPROVAL-1", paidAt: "2026-12-31" },
  });
  assert.equal(beforeApproval.response.status, 409, "Draft runs must not accept payment reconciliation.");

  const approved = await api("/api/payroll-runs/" + draft.data.run.id + "/approve", {
    token: approver.token, organizationId: owner.organizationId, method: "PATCH",
  });
  assert.equal(approved.response.status, 200, JSON.stringify(approved.data));

  const employeeForbidden = await api("/api/payroll-runs/" + draft.data.run.id + "/payments", {
    token: employeeUser.token, organizationId: owner.organizationId, method: "POST",
    body: { amount: 1, method: "CASH", reference: "NXR-EMPLOYEE-1", paidAt: "2026-12-31" },
  });
  assert.equal(employeeForbidden.response.status, 403);

  const invalidDate = await api("/api/payroll-runs/" + draft.data.run.id + "/payments", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { amount: 1, method: "CASH", reference: "NXR-INVALID-DATE", paidAt: "2026-02-30" },
  });
  assert.equal(invalidDate.response.status, 400);

  const partial = await api("/api/payroll-runs/" + draft.data.run.id + "/payments", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { amount: 20000, method: "MPESA", reference: "NXR-MPESA-001", paidAt: "2026-12-31", note: "First payroll batch" },
  });
  assert.equal(partial.response.status, 201, JSON.stringify(partial.data));
  assert.equal(partial.data.reconciliation.totalDue, 45000);
  assert.equal(partial.data.reconciliation.paidTotal, 20000);
  assert.equal(partial.data.reconciliation.outstanding, 25000);
  assert.equal(partial.data.reconciliation.status, "PARTIALLY_PAID");

  const concurrentPayments = await Promise.all(["NXR-RACE-A", "NXR-RACE-B"].map(reference =>
    api("/api/payroll-runs/" + draft.data.run.id + "/payments", {
      token: owner.token, organizationId: owner.organizationId, method: "POST",
      body: { amount: 20000, method: "BANK_TRANSFER", reference, paidAt: "2026-12-31" },
    })
  ));
  assert.deepEqual(concurrentPayments.map(result => result.response.status).sort(), [201, 422],
    "Concurrent payment entries must serialize and cannot overpay the payroll run.");

  const duplicateReference = await api("/api/payroll-runs/" + draft.data.run.id + "/payments", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { amount: 1000, method: "BANK_TRANSFER", reference: "NXR-MPESA-001", paidAt: "2026-12-31" },
  });
  assert.equal(duplicateReference.response.status, 409);

  const overpayment = await api("/api/payroll-runs/" + draft.data.run.id + "/payments", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { amount: 5001, method: "BANK_TRANSFER", reference: "NXR-BANK-OVER", paidAt: "2026-12-31" },
  });
  assert.equal(overpayment.response.status, 422);

  const finalPayment = await api("/api/payroll-runs/" + draft.data.run.id + "/payments", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { amount: 5000, method: "BANK_TRANSFER", reference: "NXR-BANK-002", paidAt: "2026-12-31" },
  });
  assert.equal(finalPayment.response.status, 201);
  assert.equal(finalPayment.data.reconciliation.status, "PAID");
  assert.equal(finalPayment.data.reconciliation.outstanding, 0);
  const afterFullyPaid = await api("/api/payroll-runs/" + draft.data.run.id + "/payments", {
    token: owner.token, organizationId: owner.organizationId, method: "POST",
    body: { amount: 1, method: "CASH", reference: "NXR-AFTER-PAID", paidAt: "2026-12-31" },
  });
  assert.equal(afterFullyPaid.response.status, 409);

  const refreshedRuns = await api("/api/payroll-runs", {
    token: owner.token, organizationId: owner.organizationId,
  });
  assert.equal(refreshedRuns.response.status, 200);
  const refreshedRun = refreshedRuns.data.runs.find(run => run.id === draft.data.run.id);
  assert.equal(refreshedRun.payments.length, 3, "Payroll run reads must include the reconciliation ledger.");

  const foreignWorkspace = await api("/api/payroll-runs/" + draft.data.run.id + "/payments", {
    token: outsider.token, organizationId: outsider.organizationId, method: "POST",
    body: { amount: 1, method: "CASH", reference: "NXR-FOREIGN-1", paidAt: "2026-12-31" },
  });
  assert.equal(foreignWorkspace.response.status, 404);
  assert.equal(await prisma.payrollPayment.count({ where: { organizationId: owner.organizationId, payrollRunId: draft.data.run.id } }), 3);
  assert.equal(await prisma.auditLog.count({ where: { organizationId: owner.organizationId, entityType: "PayrollRun", entityId: draft.data.run.id, action: "PAYROLL_PAYMENT_RECORDED" } }), 3);
});


test("contract renewal queue is tenant-scoped, date-bounded, and manager-scoped", async () => {
  const owner = await register("contract-renewals-owner");
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const date = offset => {
    const value = new Date(today);
    value.setUTCDate(value.getUTCDate() + offset);
    return value;
  };
  const [overdue, dueSoon, upcoming, outsideHorizon, terminated] = await Promise.all([
    prisma.employee.create({ data: { organizationId: owner.organizationId, name: "Expired Contract", email: "expired-contract@example.test", jobTitle: "Officer", employmentType: "CONTRACT", contractEndDate: date(-4) } }),
    prisma.employee.create({ data: { organizationId: owner.organizationId, name: "Renewal Due Soon", email: "renewal-soon@example.test", jobTitle: "Analyst", employmentType: "CONTRACT", contractEndDate: date(15) } }),
    prisma.employee.create({ data: { organizationId: owner.organizationId, name: "Renewal Upcoming", email: "renewal-upcoming@example.test", jobTitle: "Assistant", employmentType: "TEMPORARY", contractEndDate: date(60) } }),
    prisma.employee.create({ data: { organizationId: owner.organizationId, name: "Renewal Later", email: "renewal-later@example.test", jobTitle: "Clerk", employmentType: "CONTRACT", contractEndDate: date(120) } }),
    prisma.employee.create({ data: { organizationId: owner.organizationId, name: "Terminated Contract", email: "terminated-contract@example.test", jobTitle: "Clerk", status: "TERMINATED", contractEndDate: date(5) } }),
  ]);
  const result = await api("/api/employees/contract-renewals", { token: owner.token, organizationId: owner.organizationId });
  assert.equal(result.response.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.horizonDays, 90);
  assert.deepEqual(result.data.renewals.map(item => item.id), [overdue.id, dueSoon.id, upcoming.id]);
  assert.equal(result.data.renewals[0].renewalStatus, "OVERDUE");
  assert.equal(result.data.renewals[0].daysUntilExpiry, -4);
  assert.equal(result.data.renewals[1].renewalStatus, "DUE_SOON");
  assert.equal(result.data.renewals[2].renewalStatus, "UPCOMING");

  const outsider = await register("contract-renewals-outsider");
  const isolated = await api("/api/employees/contract-renewals", { token: outsider.token, organizationId: outsider.organizationId });
  assert.equal(isolated.response.status, 200);
  assert.equal(isolated.data.renewals.length, 0, "Contract data must never cross workspace boundaries.");

  await prisma.membership.update({
    where: { userId_organizationId: { userId: owner.userId, organizationId: owner.organizationId } },
    data: { role: "EMPLOYEE" },
  });
  const employeeDenied = await api("/api/employees/contract-renewals", { token: owner.token, organizationId: owner.organizationId });
  assert.equal(employeeDenied.response.status, 403, "Employees cannot view the organization-wide contract renewal queue.");
});


test("role promotions and department-head appointments create persistent sign-in acknowledgements", async () => {
  const owner = await register("appointment-notification-owner");
  const appointee = await register("appointment-notification-user");
  await prisma.membership.create({
    data: { userId: appointee.userId, organizationId: owner.organizationId, role: "EMPLOYEE" },
  });
  const employee = await prisma.employee.create({
    data: {
      organizationId: owner.organizationId,
      userId: appointee.userId,
      name: "Appointment Recipient",
      email: "appointment-recipient@example.test",
      jobTitle: "People Officer",
      department: "People",
    },
  });

  const promoted = await api(`/api/employees/${employee.id}/access`, {
    token: owner.token,
    organizationId: owner.organizationId,
    method: "PATCH",
    body: { role: "HR_MANAGER" },
  });
  assert.equal(promoted.response.status, 200, JSON.stringify(promoted.data));

  const department = await api("/api/departments", {
    token: owner.token,
    organizationId: owner.organizationId,
    method: "POST",
    body: { name: "People", description: "People operations", headEmployeeId: employee.id },
  });
  assert.equal(department.response.status, 201, JSON.stringify(department.data));

  const inbox = await api("/api/notifications", {
    token: appointee.token,
    organizationId: owner.organizationId,
  });
  assert.equal(inbox.response.status, 200, JSON.stringify(inbox.data));
  const roleNotice = inbox.data.notifications.find(item => item.type === "ROLE_PROMOTION");
  const headNotice = inbox.data.notifications.find(item => item.type === "DEPARTMENT_HEAD_APPOINTMENT");
  assert.ok(roleNotice, "A role promotion must create a notification that survives until sign-in.");
  assert.match(roleNotice.message, /HR Manager/);
  assert.ok(headNotice, "A department-head appointment must create its own notification.");
  assert.match(headNotice.message, /Head of People/);
  assert.equal(inbox.data.unreadCount, 2);

  const acknowledged = await api(`/api/notifications/${roleNotice.id}/read`, {
    token: appointee.token,
    organizationId: owner.organizationId,
    method: "PATCH",
  });
  assert.equal(acknowledged.response.status, 200, JSON.stringify(acknowledged.data));
  const refreshedInbox = await api("/api/notifications", {
    token: appointee.token,
    organizationId: owner.organizationId,
  });
  assert.equal(refreshedInbox.response.status, 200);
  assert.equal(refreshedInbox.data.notifications.find(item => item.id === roleNotice.id).readAt !== null, true,
    "Acknowledgement must persist across sessions.");
  assert.equal(refreshedInbox.data.notifications.find(item => item.id === headNotice.id).readAt, null,
    "Acknowledging one appointment must not dismiss another.");
  assert.equal(refreshedInbox.data.unreadCount, 1);
});



test("password recovery is non-enumerating, single-use and revokes existing refresh sessions", async () => {
  const owner = await register("password-reset-owner");
  const unknown = await api("/api/auth/password-reset/request", {
    method: "POST",
    body: { email: "missing-password-reset@nexora.test" },
  });
  const requested = await api("/api/auth/password-reset/request", {
    method: "POST",
    body: { email: "ci-password-reset-owner@nexora.test" },
  });
  assert.equal(unknown.response.status, 200);
  assert.equal(requested.response.status, 200);
  assert.equal(unknown.data.message, requested.data.message, "The response must not disclose whether an email is registered.");
  assert.ok(requested.data.resetUrl, "Test mode exposes the reset URL so the flow can be exercised.");
  const resetToken = new URL(requested.data.resetUrl).searchParams.get("token");
  const oldSessions = await prisma.refreshSession.count({ where: { userId: owner.userId, revokedAt: null } });
  assert.ok(oldSessions > 0);
  const changed = await api("/api/auth/password-reset/confirm", {
    method: "POST",
    body: { token: resetToken, password: "Nexora-New-Password-456!" },
  });
  assert.equal(changed.response.status, 200, JSON.stringify(changed.data));
  assert.equal(await prisma.refreshSession.count({ where: { userId: owner.userId, revokedAt: null } }), 0,
    "Password recovery must revoke every active refresh session.");
  const reused = await api("/api/auth/password-reset/confirm", {
    method: "POST",
    body: { token: resetToken, password: "Nexora-Another-Password-789!" },
  });
  assert.equal(reused.response.status, 400);
  const oldPasswordLogin = await api("/api/auth/login", {
    method: "POST",
    body: { email: "ci-password-reset-owner@nexora.test", password: "Nexora-CI-Password-123!" },
  });
  assert.equal(oldPasswordLogin.response.status, 401);
  const newPasswordLogin = await api("/api/auth/login", {
    method: "POST",
    body: { email: "ci-password-reset-owner@nexora.test", password: "Nexora-New-Password-456!" },
  });
  assert.equal(newPasswordLogin.response.status, 200, JSON.stringify(newPasswordLogin.data));
});
