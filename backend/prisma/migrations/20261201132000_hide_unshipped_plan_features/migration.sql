-- Do not advertise future capabilities as active subscription entitlements.
-- These features can be enabled in a later migration when their customer-facing modules and enforcement ship.
UPDATE "SubscriptionPlan"
SET "features" = COALESCE("features", '{}'::jsonb) || '{
  "benefits": false,
  "salaryAdvances": false,
  "training": false,
  "engagement": false,
  "workflowBuilder": false,
  "approvalAutomation": false,
  "aiAssistant": false,
  "advancedAnalytics": false,
  "scheduledReports": false,
  "automatedAlerts": false,
  "mfa": false,
  "granularPermissions": false,
  "securityMonitoring": false,
  "dataExports": false,
  "apiAccess": false,
  "webhooks": false,
  "integrations": false,
  "dataRetentionControls": false,
  "disasterRecoveryOptions": false,
  "multiCurrency": false,
  "localization": false,
  "prioritySupport": false
}'::jsonb,
"updatedAt" = CURRENT_TIMESTAMP;
