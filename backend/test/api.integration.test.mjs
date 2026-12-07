import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createHmac } from "node:crypto";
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
  assert.equal(expiredWorkspaceWrite.response.status, 402);
  assert.equal(expiredWorkspaceWrite.data.code, "SUBSCRIPTION_READ_ONLY");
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
  assert.equal(overdueWorkspaceWrite.response.status, 402);
  assert.equal(overdueWorkspaceWrite.data.code, "SUBSCRIPTION_READ_ONLY");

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

  const priorIntasendKey = process.env.INTASEND_SECRET_KEY;
  const priorWebhookChallenge = process.env.INTASEND_WEBHOOK_CHALLENGE;
  const webhookChallenge = "ci-webhook-challenge-that-is-long-enough-2026";
  process.env.INTASEND_SECRET_KEY = "ISSecretKey_test_ci_only";
  process.env.INTASEND_WEBHOOK_CHALLENGE = webhookChallenge;
  const failedProviderInvoiceId = "CI-INTASEND-FAILED-001";
  const failedApiRef = `NEXORA-${billingInvoiceId}-ci-failed-001`;
  const pendingProviderPayment = await prisma.paymentRecord.create({
    data: {
      organizationId: tenantA.organizationId,
      invoiceId: billingInvoiceId,
      provider: "MPESA",
      status: "PENDING",
      amount: 2499,
      currency: "KES",
      providerReference: failedProviderInvoiceId,
      metadata: { api_ref: failedApiRef, provider_state: "PENDING", phone_last4: "0001" },
    },
  });

  const duplicateStkAttempt = await api(`/api/billing/invoices/${billingInvoiceId}/pay/mpesa`, {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: { phoneNumber: "254700000001" },
  });
  assert.equal(duplicateStkAttempt.response.status, 409);
  assert.equal(duplicateStkAttempt.data.code, "PAYMENT_ALREADY_PENDING",
    "A second STK prompt must be blocked while a previous payment remains pending.");

  const invalidChallengeWebhook = await api("/api/webhooks/intasend", {
    method: "POST",
    body: {
      challenge: "incorrect-webhook-challenge-that-is-long-enough-2026",
      topic: "collection_event",
      invoice_id: failedProviderInvoiceId,
      api_ref: failedApiRef,
      state: "FAILED",
      currency: "KES",
      value: "2499",
    },
  });
  assert.equal(invalidChallengeWebhook.response.status, 401,
    "Webhook challenge validation must reject unauthenticated provider events.");

  const failedWebhook = await api("/api/webhooks/intasend", {
    method: "POST",
    body: {
      challenge: webhookChallenge,
      topic: "collection_event",
      invoice_id: failedProviderInvoiceId,
      api_ref: failedApiRef,
      state: "FAILED",
      currency: "KES",
      value: "2499",
      failed_reason: "CI simulated timeout",
    },
  });
  assert.equal(failedWebhook.response.status, 200, JSON.stringify(failedWebhook.data));
  const failedPaymentState = await prisma.paymentRecord.findUnique({ where: { id: pendingProviderPayment.id } });
  assert.equal(failedPaymentState.status, "FAILED");
  const invoiceAfterFailedWebhook = await prisma.invoice.findUnique({ where: { id: billingInvoiceId } });
  assert.equal(invoiceAfterFailedWebhook.status, "OPEN",
    "A failed IntaSend event must never mark an invoice paid.");

  const repeatedFailedWebhook = await api("/api/webhooks/intasend", {
    method: "POST",
    body: {
      challenge: webhookChallenge,
      topic: "collection_event",
      invoice_id: failedProviderInvoiceId,
      api_ref: failedApiRef,
      state: "FAILED",
      currency: "KES",
      value: "2499",
    },
  });
  assert.equal(repeatedFailedWebhook.response.status, 200,
    "Repeated failure events must be acknowledged idempotently.");
  const tenantBSubscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: tenantB.organizationId },
  });
  const successPeriodStart = new Date("2027-01-01T00:00:00.000Z");
  const successPeriodEnd = new Date("2027-01-31T00:00:00.000Z");
  const successInvoice = await prisma.invoice.create({
    data: {
      organizationId: tenantB.organizationId,
      subscriptionId: tenantBSubscription.id,
      planId: starterPlan.id,
      billingInterval: "MONTHLY",
      invoiceNumber: "CI-WEBHOOK-SUCCESS-001",
      status: "OPEN",
      currency: "KES",
      subtotal: 2499,
      taxAmount: 0,
      total: 2499,
      description: "CI verified IntaSend Starter subscription",
      lineItems: [{ description: "Starter monthly subscription", amount: 2499 }],
      billingSnapshot: { planCode: "starter", interval: "MONTHLY" },
      periodStart: successPeriodStart,
      periodEnd: successPeriodEnd,
      dueDate: new Date("2027-01-08T00:00:00.000Z"),
    },
  });
  const successProviderInvoiceId = "CI-INTASEND-COMPLETE-001";
  const successApiRef = `NEXORA-${successInvoice.id}-ci-success-001`;
  const successPayment = await prisma.paymentRecord.create({
    data: {
      organizationId: tenantB.organizationId,
      invoiceId: successInvoice.id,
      provider: "MPESA",
      status: "PENDING",
      amount: 2499,
      currency: "KES",
      providerReference: successProviderInvoiceId,
      metadata: { api_ref: successApiRef, provider_state: "PENDING", phone_last4: "0002" },
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes("/api/v1/payment/status/")) {
      return new Response(JSON.stringify({
        invoice: {
          invoice_id: successProviderInvoiceId,
          api_ref: successApiRef,
          state: "COMPLETE",
          currency: "KES",
          value: "2499",
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return originalFetch(input, init);
  };
  let successfulWebhook;
  try {
    successfulWebhook = await api("/api/webhooks/intasend", {
      method: "POST",
      body: {
        challenge: webhookChallenge,
        topic: "collection_event",
        invoice_id: successProviderInvoiceId,
        api_ref: successApiRef,
        state: "COMPLETE",
        currency: "KES",
        value: "2499",
      },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(successfulWebhook.response.status, 200, JSON.stringify(successfulWebhook.data));
  const confirmedPayment = await prisma.paymentRecord.findUnique({ where: { id: successPayment.id } });
  assert.equal(confirmedPayment.status, "SUCCEEDED");
  assert.equal(confirmedPayment.providerReference, successProviderInvoiceId);
  const confirmedInvoice = await prisma.invoice.findUnique({ where: { id: successInvoice.id } });
  assert.equal(confirmedInvoice.status, "PAID");
  const activatedSubscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: tenantB.organizationId },
  });
  assert.equal(activatedSubscription.status, "ACTIVE");
  assert.equal(activatedSubscription.planId, starterPlan.id);
  assert.equal(activatedSubscription.currentPeriodEnd.toISOString(), successPeriodEnd.toISOString());

  const repeatedSuccessWebhook = await api("/api/webhooks/intasend", {
    method: "POST",
    body: {
      challenge: webhookChallenge,
      topic: "collection_event",
      invoice_id: successProviderInvoiceId,
      api_ref: successApiRef,
      state: "COMPLETE",
      currency: "KES",
      value: "2499",
    },
  });
  assert.equal(repeatedSuccessWebhook.response.status, 200);
  assert.equal(repeatedSuccessWebhook.data.duplicate, true,
    "Repeated successful webhook delivery must not re-apply a subscription period.");

  const lateFailureWebhook = await api("/api/webhooks/intasend", {
    method: "POST",
    body: {
      challenge: webhookChallenge,
      topic: "collection_event",
      invoice_id: successProviderInvoiceId,
      api_ref: successApiRef,
      state: "FAILED",
      currency: "KES",
      value: "2499",
    },
  });
  assert.equal(lateFailureWebhook.response.status, 200);
  const paymentAfterLateFailure = await prisma.paymentRecord.findUnique({ where: { id: successPayment.id } });
  assert.equal(paymentAfterLateFailure.status, "SUCCEEDED",
    "A late failure event must never downgrade an already confirmed payment.");
  const invoiceAfterLateFailure = await prisma.invoice.findUnique({ where: { id: successInvoice.id } });
  assert.equal(invoiceAfterLateFailure.status, "PAID");


  // Exercise the real STK initiation route with a mocked provider response.
  // This never contacts IntaSend or sends a phone prompt from CI.
  const stkInvoice = await prisma.invoice.create({
    data: {
      organizationId: tenantB.organizationId,
      subscriptionId: tenantBSubscription.id,
      planId: starterPlan.id,
      billingInterval: "MONTHLY",
      invoiceNumber: "CI-STK-ACCEPTED-001",
      status: "OPEN",
      currency: "KES",
      subtotal: 2499,
      taxAmount: 0,
      total: 2499,
      description: "CI mocked STK initiation",
      lineItems: [{ description: "Starter monthly subscription", amount: 2499 }],
      billingSnapshot: { planCode: "starter", interval: "MONTHLY" },
      periodStart: new Date("2027-02-01T00:00:00.000Z"),
      periodEnd: new Date("2027-02-28T23:59:59.999Z"),
      dueDate: new Date("2027-01-08T00:00:00.000Z"),
    },
  });
  const originalStkFetch = globalThis.fetch;
  let stkProviderCalls = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes("/api/v1/payment/mpesa-stk-push/")) {
      stkProviderCalls += 1;
      return new Response(JSON.stringify({
        invoice: { invoice_id: "CI-INTASEND-STK-ACCEPTED-001", state: "PENDING" },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return originalStkFetch(input, init);
  };
  let stkAccepted;
  try {
    stkAccepted = await api(`/api/billing/invoices/${stkInvoice.id}/pay/mpesa`, {
      token: tenantB.token,
      organizationId: tenantB.organizationId,
      method: "POST",
      body: { phoneNumber: "254700000002" },
    });
  } finally {
    globalThis.fetch = originalStkFetch;
  }
  assert.equal(stkAccepted.response.status, 201, JSON.stringify(stkAccepted.data));
  assert.equal(stkAccepted.data.payment.status, "PENDING");
  assert.equal(stkProviderCalls, 1, "A fresh invoice should create exactly one mocked STK request.");
  const acceptedStkPayment = await prisma.paymentRecord.findFirst({
    where: { invoiceId: stkInvoice.id, provider: "MPESA" },
  });
  assert.equal(acceptedStkPayment.status, "PENDING");
  assert.equal(acceptedStkPayment.providerReference, "CI-INTASEND-STK-ACCEPTED-001");

  const duplicateAcceptedStk = await api(`/api/billing/invoices/${stkInvoice.id}/pay/mpesa`, {
    token: tenantB.token,
    organizationId: tenantB.organizationId,
    method: "POST",
    body: { phoneNumber: "254700000002" },
  });
  assert.equal(duplicateAcceptedStk.response.status, 409);
  assert.equal(duplicateAcceptedStk.data.code, "PAYMENT_ALREADY_PENDING");
  assert.equal(stkProviderCalls, 1, "Duplicate requests must not contact IntaSend again.");

  // A lost provider response is ambiguous: retain the reservation and block
  // retries rather than risking a second STK prompt or duplicate debit.
  const unknownStkInvoice = await prisma.invoice.create({
    data: {
      organizationId: tenantB.organizationId,
      subscriptionId: tenantBSubscription.id,
      planId: starterPlan.id,
      billingInterval: "MONTHLY",
      invoiceNumber: "CI-STK-UNKNOWN-001",
      status: "OPEN",
      currency: "KES",
      subtotal: 2499,
      taxAmount: 0,
      total: 2499,
      description: "CI ambiguous STK response",
      lineItems: [{ description: "Starter monthly subscription", amount: 2499 }],
      billingSnapshot: { planCode: "starter", interval: "MONTHLY" },
      periodStart: new Date("2027-03-01T00:00:00.000Z"),
      periodEnd: new Date("2027-03-31T23:59:59.999Z"),
      dueDate: new Date("2027-01-08T00:00:00.000Z"),
    },
  });
  let unknownStkCalls = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes("/api/v1/payment/mpesa-stk-push/")) {
      unknownStkCalls += 1;
      throw new Error("Simulated network timeout after request transmission.");
    }
    return originalStkFetch(input, init);
  };
  let unknownStkResult;
  try {
    unknownStkResult = await api(`/api/billing/invoices/${unknownStkInvoice.id}/pay/mpesa`, {
      token: tenantB.token,
      organizationId: tenantB.organizationId,
      method: "POST",
      body: { phoneNumber: "254700000002" },
    });
  } finally {
    globalThis.fetch = originalStkFetch;
  }
  assert.equal(unknownStkResult.response.status, 503);
  assert.equal(unknownStkResult.data.code, "PAYMENT_STATUS_UNKNOWN");
  assert.equal(unknownStkCalls, 1);
  const unknownStkPayment = await prisma.paymentRecord.findFirst({
    where: { invoiceId: unknownStkInvoice.id, provider: "MPESA" },
  });
  assert.equal(unknownStkPayment.status, "PENDING",
    "An ambiguous provider response must keep its reservation pending for reconciliation.");
  const blockedUnknownRetry = await api(`/api/billing/invoices/${unknownStkInvoice.id}/pay/mpesa`, {
    token: tenantB.token,
    organizationId: tenantB.organizationId,
    method: "POST",
    body: { phoneNumber: "254700000002" },
  });
  assert.equal(blockedUnknownRetry.response.status, 409);
  assert.equal(blockedUnknownRetry.data.code, "PAYMENT_ALREADY_PENDING");


  if (priorIntasendKey === undefined) delete process.env.INTASEND_SECRET_KEY;
  else process.env.INTASEND_SECRET_KEY = priorIntasendKey;
  if (priorWebhookChallenge === undefined) delete process.env.INTASEND_WEBHOOK_CHALLENGE;
  else process.env.INTASEND_WEBHOOK_CHALLENGE = priorWebhookChallenge;

  const recordedPayment = await api(`/api/platform/billing/invoices/${billingInvoiceId}/record-payment`, {
    token: tenantA.token, method: "POST",
    body: { providerReference: "CI-MPESA-TEST-REF-001", amount: 2499, notes: "Verified CI test payment" },
  });
  assert.equal(recordedPayment.response.status, 201, JSON.stringify(recordedPayment.data));
  const paidInvoices = await api("/api/billing/invoices", { token: tenantA.token, organizationId: tenantA.organizationId });
  assert.equal(paidInvoices.data.invoices[0].status, "PAID");
  assert.equal(paidInvoices.data.invoices[0].payments.length, 2,
    "The failed provider attempt and subsequent manual settlement must both remain auditable.");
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
  assert.equal(updatedUsage.data.usage.employees, 1, "Subscription usage must reflect newly added employees.");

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
    ["/api/departments", "department directory"],
  ]) {
    const denied = await api(path, {
      token: acceptedInvitation.data.accessToken,
      organizationId: tenantA.organizationId,
    });
    assert.equal(denied.response.status, 403, `An employee must not access ${label}.`);
  }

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
  assert.equal(adminCannotDemoteHr.response.status, 403, "Administrators cannot change HR manager memberships.");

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
  const checkIn = await api("/api/attendance/check-in", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, note: "CI attendance check-in" },
  });
  assert.equal(checkIn.response.status, 201, JSON.stringify(checkIn.data));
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

  const checkOut = await api("/api/attendance/check-out", {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { employeeId: attendanceEmployee.id, note: "CI attendance check-out" },
  });
  assert.equal(checkOut.response.status, 200, JSON.stringify(checkOut.data));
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

  const job = await api("/api/recruitment/jobs", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { title: "CI Test Engineer", department: "Engineering", employmentType: "FULL_TIME", location: "Remote", description: "Build and maintain reliable workforce software for our team.", requirements: "TypeScript and API experience." } });
  assert.equal(job.response.status, 201, JSON.stringify(job.data));
  const openJob = await api(`/api/recruitment/jobs/${job.data.job.id}/status`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { status: "OPEN" } });
  assert.equal(openJob.response.status, 200);
  const applicant = await api("/api/recruitment/applications", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { jobId: job.data.job.id, fullName: "CI Applicant", email: "CI.APPLICANT@NEXORA.TEST" } });
  assert.equal(applicant.response.status, 201, JSON.stringify(applicant.data));
  assert.equal(applicant.data.application.email, "ci.applicant@nexora.test");
  const duplicateApplicant = await api("/api/recruitment/applications", { token: tenantA.token, organizationId: tenantA.organizationId, method: "POST", body: { jobId: job.data.job.id, fullName: "Duplicate Applicant", email: "ci.applicant@nexora.test" } });
  assert.equal(duplicateApplicant.response.status, 409);
  const applicationUpdate = await api(`/api/recruitment/applications/${applicant.data.application.id}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "PATCH", body: { stage: "INTERVIEW", notes: "Interview scheduled" } });
  assert.equal(applicationUpdate.data.application.stage, "INTERVIEW");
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
  const ownerDeletesTask = await api(`/api/onboarding-tasks/${onboardingTask.data.task.id}`, { token: tenantA.token, organizationId: tenantA.organizationId, method: "DELETE" });
  assert.equal(ownerDeletesTask.response.status, 200);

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
  const paymentAttemptDenied = await api(`/api/billing/invoices/${invoiceRequest.data.invoice.id}/pay/mpesa`, {
    token: acceptedInvitation.data.accessToken, organizationId: tenantA.organizationId, method: "POST",
    body: { phoneNumber: "0712345678" },
  });
  assert.equal(paymentAttemptDenied.response.status, 403,
    "Employee accounts cannot initiate subscription payments.");
  const invalidPhonePayment = await api(`/api/billing/invoices/${invoiceRequest.data.invoice.id}/pay/mpesa`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { phoneNumber: "not-a-phone" },
  });
  assert.equal(invalidPhonePayment.response.status, 400,
    "Invalid phone numbers must be rejected before any payment provider request.");

  const previousPaystackKey = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = "sk_test_nexora_ci_only";
  const originalPaystackFetch = globalThis.fetch;
  let paystackChargeCalls = 0;
  let paystackRequestBody;
  globalThis.fetch = async (input, init) => {
    if (String(input) === "https://api.paystack.co/charge") {
      paystackChargeCalls += 1;
      paystackRequestBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({
        status: true,
        message: "Charge attempted",
        data: {
          reference: paystackRequestBody.reference,
          status: "pay_offline",
          display_text: "Please check your phone to authorize the M-Pesa payment.",
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return originalPaystackFetch(input, init);
  };
  let paystackInitiation;
  try {
    paystackInitiation = await api(`/api/billing/invoices/${invoiceRequest.data.invoice.id}/pay/paystack/mpesa`, {
      token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
      body: { phoneNumber: "0712345678" },
    });
  } finally {
    globalThis.fetch = originalPaystackFetch;
  }
  assert.equal(paystackInitiation.response.status, 201, JSON.stringify(paystackInitiation.data));
  assert.equal(paystackChargeCalls, 1, "Paystack must receive exactly one charge request.");
  assert.equal(paystackRequestBody.currency, "KES");
  assert.equal(paystackRequestBody.amount, 249900, "Paystack amounts must be sent in minor units.");
  assert.equal(paystackRequestBody.mobile_money.provider, "mpesa");
  assert.equal(paystackRequestBody.mobile_money.phone, "254712345678");
  assert.equal(paystackRequestBody.email, "billing@nexora.test");
  const paystackPayment = await prisma.paymentRecord.findFirst({
    where: { invoiceId: invoiceRequest.data.invoice.id, provider: "PAYSTACK", status: "PENDING" },
  });
  assert.equal(paystackPayment.providerReference, paystackRequestBody.reference);
  assert.equal(paystackPayment.metadata.provider, "PAYSTACK");
  const duplicatePaystackAttempt = await api(`/api/billing/invoices/${invoiceRequest.data.invoice.id}/pay/paystack/mpesa`, {
    token: tenantA.token, organizationId: tenantA.organizationId, method: "POST",
    body: { phoneNumber: "0712345678" },
  });
  assert.equal(duplicatePaystackAttempt.response.status, 409);
  assert.equal(duplicatePaystackAttempt.data.code, "PAYMENT_ALREADY_PENDING");
  assert.equal(paystackChargeCalls, 1, "A duplicate attempt must not contact Paystack again.");
  const unsignedPaystackWebhook = await api("/api/webhooks/paystack", {
    method: "POST",
    body: { event: "charge.success", data: { reference: paystackPayment.providerReference } },
  });
  assert.equal(unsignedPaystackWebhook.response.status, 401,
    "Paystack webhooks without a valid signature must be rejected.");
  const previousPaystackWebhookSecret = process.env.PAYSTACK_WEBHOOK_SECRET;
  process.env.PAYSTACK_WEBHOOK_SECRET = "whsec_nexora_ci_webhook_secret";
  const signedWebhookPayload = { event: "charge.success", data: { reference: "NEXORA-WEBHOOK-SIGNATURE-TEST" } };
  const signedWebhookBody = JSON.stringify(signedWebhookPayload);
  const signedWebhookTimestamp = Math.floor(Date.now() / 1000);
  const signedWebhookDigest = createHmac("sha512", process.env.PAYSTACK_WEBHOOK_SECRET)
    .update(String(signedWebhookTimestamp) + ".")
    .update(Buffer.from(signedWebhookBody))
    .digest("hex");
  const signedPaystackWebhook = await fetch(baseUrl + "/api/webhooks/paystack", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "paystack-signature": `t=${signedWebhookTimestamp},v1=whk_ci:${signedWebhookDigest}`,
    },
    body: signedWebhookBody,
  });
  assert.equal(signedPaystackWebhook.status, 503,
    "A valid timestamped Paystack signature must pass authentication before an unknown reference is reconciled.");
  // Verify the actual Paystack payment reference before settling the invoice.
  const successfulPaystackEvent = { event: "charge.success", data: { reference: paystackPayment.providerReference } };
  const successfulWebhookTimestamp = Math.floor(Date.now() / 1000);
  const successfulWebhookBody = JSON.stringify(successfulPaystackEvent);
  const successfulWebhookDigest = createHmac("sha512", process.env.PAYSTACK_WEBHOOK_SECRET)
    .update(String(successfulWebhookTimestamp) + ".")
    .update(Buffer.from(successfulWebhookBody))
    .digest("hex");
  const originalVerifyFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("https://api.paystack.co/transaction/verify/")) {
      const reference = decodeURIComponent(String(input).split("/").pop());
      return new Response(JSON.stringify({
        status: true,
        data: { reference, amount: 249900, currency: "KES", status: "success", paid_at: "2026-12-06T10:00:00.000Z" },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return originalVerifyFetch(input, init);
  };
  let settledPaystackWebhook;
  try {
    settledPaystackWebhook = await api("/api/webhooks/paystack", {
      method: "POST",
      body: successfulPaystackEvent,
      headers: { "paystack-signature": `t=${successfulWebhookTimestamp},v1=whk_ci:${successfulWebhookDigest}` },
    });
  } finally {
    globalThis.fetch = originalVerifyFetch;
  }
  assert.equal(settledPaystackWebhook.response.status, 200, JSON.stringify(settledPaystackWebhook.data));
  assert.equal(settledPaystackWebhook.data.confirmed, true);
  const confirmedPaystackPayment = await prisma.paymentRecord.findUnique({ where: { id: paystackPayment.id } });
  assert.equal(confirmedPaystackPayment.status, "SUCCEEDED");
  assert.equal(confirmedPaystackPayment.provider, "PAYSTACK");
  const confirmedPaystackInvoice = await prisma.invoice.findUnique({ where: { id: invoiceRequest.data.invoice.id } });
  assert.equal(confirmedPaystackInvoice.status, "PAID");
  const confirmedPaystackSubscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: tenantA.organizationId },
  });
  assert.equal(confirmedPaystackSubscription.status, "ACTIVE");
  assert.equal(confirmedPaystackSubscription.planId, starterPlan.id);
  const repeatedSuccessfulPaystackWebhook = await api("/api/webhooks/paystack", {
    method: "POST",
    body: successfulPaystackEvent,
    headers: { "paystack-signature": `t=${successfulWebhookTimestamp},v1=whk_ci:${successfulWebhookDigest}` },
  });
  assert.equal(repeatedSuccessfulPaystackWebhook.response.status, 200);
  assert.equal(repeatedSuccessfulPaystackWebhook.data.duplicate, true,
    "A repeated successful Paystack webhook must not settle the invoice twice.");

  // Verify a paid Starter workspace can upgrade to Professional only after
  // the new invoice is successfully settled through Paystack.
  const professionalUpgradeInvoice = await api("/api/billing/invoices", {
    token: tenantA.token,
    organizationId: tenantA.organizationId,
    method: "POST",
    body: { planId: professionalPlanForBilling.id, billingInterval: "MONTHLY" },
  });
  assert.equal(professionalUpgradeInvoice.response.status, 201, JSON.stringify(professionalUpgradeInvoice.data));
  assert.equal(Number(professionalUpgradeInvoice.data.invoice.total), 7999);
  assert.equal(professionalUpgradeInvoice.data.invoice.status, "OPEN");
  const upgradeInvoiceId = professionalUpgradeInvoice.data.invoice.id;
  const originalUpgradeFetch = globalThis.fetch;
  let upgradeChargeBody;
  globalThis.fetch = async (input, init) => {
    if (String(input) === "https://api.paystack.co/charge") {
      upgradeChargeBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({
        status: true,
        message: "Charge attempted",
        data: { reference: upgradeChargeBody.reference, status: "pay_offline" },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (String(input).startsWith("https://api.paystack.co/transaction/verify/")) {
      const reference = decodeURIComponent(String(input).split("/").pop());
      return new Response(JSON.stringify({
        status: true,
        data: { reference, amount: 799900, currency: "KES", status: "success", paid_at: new Date().toISOString() },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return originalUpgradeFetch(input, init);
  };
  let upgradeInitiation;
  try {
    upgradeInitiation = await api(`/api/billing/invoices/${upgradeInvoiceId}/pay/paystack/mpesa`, {
      token: tenantA.token,
      organizationId: tenantA.organizationId,
      method: "POST",
      body: { phoneNumber: "0712345678" },
    });
  } finally {
    globalThis.fetch = originalUpgradeFetch;
  }
  assert.equal(upgradeInitiation.response.status, 201, JSON.stringify(upgradeInitiation.data));
  assert.equal(upgradeChargeBody.amount, 799900);
  const upgradePayment = await prisma.paymentRecord.findFirst({
    where: { invoiceId: upgradeInvoiceId, provider: "PAYSTACK", status: "PENDING" },
  });
  assert.ok(upgradePayment);
  const upgradeEvent = { event: "charge.success", data: { reference: upgradePayment.providerReference } };
  const upgradeTimestamp = Math.floor(Date.now() / 1000);
  const upgradeBody = JSON.stringify(upgradeEvent);
  const upgradeDigest = createHmac("sha512", process.env.PAYSTACK_WEBHOOK_SECRET)
    .update(String(upgradeTimestamp) + ".")
    .update(Buffer.from(upgradeBody))
    .digest("hex");
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("https://api.paystack.co/transaction/verify/")) {
      const reference = decodeURIComponent(String(input).split("/").pop());
      return new Response(JSON.stringify({
        status: true,
        data: { reference, amount: 799900, currency: "KES", status: "success", paid_at: new Date().toISOString() },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return originalUpgradeFetch(input, init);
  };
  let upgradeWebhook;
  try {
    upgradeWebhook = await fetch(baseUrl + "/api/webhooks/paystack", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "paystack-signature": `t=${upgradeTimestamp},v1=whk_ci:${upgradeDigest}`,
      },
      body: upgradeBody,
    });
  } finally {
    globalThis.fetch = originalUpgradeFetch;
  }
  assert.equal(upgradeWebhook.status, 200, await upgradeWebhook.text());
  const upgradedInvoice = await prisma.invoice.findUnique({ where: { id: upgradeInvoiceId } });
  assert.equal(upgradedInvoice.status, "PAID");
  const upgradedSubscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: tenantA.organizationId },
  });
  assert.equal(upgradedSubscription.status, "ACTIVE");
  assert.equal(upgradedSubscription.planId, professionalPlanForBilling.id,
    "A successful Professional upgrade payment must activate the Professional plan.");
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

  if (previousPaystackWebhookSecret === undefined) delete process.env.PAYSTACK_WEBHOOK_SECRET;
  else process.env.PAYSTACK_WEBHOOK_SECRET = previousPaystackWebhookSecret;
  if (previousPaystackKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
  else process.env.PAYSTACK_SECRET_KEY = previousPaystackKey;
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
