import "dotenv/config";
import { randomBytes, randomUUID, createHash, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import webpush from "web-push";
import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand, PutBucketCorsCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { z } from "zod";
import { Prisma, PrismaClient, MembershipRole } from "@prisma/client";
import { calculateKenyaMonthlyPayroll } from "./payroll/kenya-payroll.js";
import { sendNotificationEmail } from "./notifications/email.js";
import { scanDocumentWithClamAV } from "./security/clamav.js";

const app = express();
const prisma = new PrismaClient();
const recruitmentBucket = process.env.NEXORA_RECRUITMENT_BUCKET || process.env.NEON_STORAGE_BUCKET || "";
const recruitmentStorage = new S3Client({ endpoint: process.env.NEON_STORAGE_ENDPOINT || process.env.AWS_ENDPOINT_URL_S3, region: process.env.NEON_STORAGE_REGION || process.env.AWS_REGION || "us-east-2", forcePathStyle: true, requestChecksumCalculation: "WHEN_REQUIRED", credentials: { accessKeyId: process.env.NEON_STORAGE_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || "", secretAccessKey: process.env.NEON_STORAGE_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || "" } });
const isProduction = process.env.NODE_ENV === "production";
const PORT = Number(process.env.PORT || 4000);
const ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET;

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
if (!ACCESS_TOKEN_SECRET || ACCESS_TOKEN_SECRET.length < 32) {
  throw new Error("ACCESS_TOKEN_SECRET must contain at least 32 characters.");
}

const allowedOrigins = (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || "http://localhost:5173")
  .split(",").map((origin) => origin.trim()).filter(Boolean);

const previewOrigins = (process.env.NEXORA_PREVIEW_ORIGINS || "")
  .split(",").map((origin) => origin.trim()).filter(Boolean);

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: process.env.NODE_ENV === "test" ? 1000 : 300,
  standardHeaders: true,
  legacyHeaders: false,
});

app.set("trust proxy", 1);
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin) || previewOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin is not allowed by CORS."));
  },
  credentials: true,
}));
app.use("/api", apiLimiter);
app.use(express.json({ limit: "6mb", verify: (req, _res, buffer) => { (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer); } }));
app.use(cookieParser());

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: process.env.NODE_ENV === "test" ? 100 : 20, standardHeaders: true, legacyHeaders: false });
const refreshLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false });
const platformSetupLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });
const refreshCookie = "nexora_refresh";
const cookieOptions = {
  httpOnly: true,
  secure: isProduction,
  sameSite: (isProduction ? "none" : "lax") as "none" | "lax",
  path: "/api/auth",
};

type AuthRequest = Request & { userId?: string; organizationId?: string; role?: MembershipRole };
const asyncRoute = (handler: (req: AuthRequest, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    Promise.resolve(handler(req as AuthRequest, res, next)).catch(next);

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
function createAccessToken(userId: string) {
  return jwt.sign({ sub: userId }, ACCESS_TOKEN_SECRET!, { expiresIn: "15m", issuer: "nexora-api", audience: "nexora-web" });
}
function setRefreshCookie(res: Response, token: string) {
  res.cookie(refreshCookie, token, { ...cookieOptions, maxAge: 30 * 24 * 60 * 60 * 1000 });
}
function clearRefreshCookie(res: Response) {
  res.clearCookie(refreshCookie, cookieOptions);
}

const requireAuth = asyncRoute(async (req, res, next) => {
  const header = req.headers.authorization;
  const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ success: false, message: "Authentication required." });
  try {
    const payload = jwt.verify(token, ACCESS_TOKEN_SECRET!, { issuer: "nexora-api", audience: "nexora-web" }) as jwt.JwtPayload;
    if (typeof payload.sub !== "string") return res.status(401).json({ success: false, message: "Invalid access token." });
    const account = await prisma.user.findUnique({ where: { id: payload.sub }, select: { id: true, isSuspended: true } });
    if (!account) return res.status(401).json({ success: false, message: "Account not found. Please sign in again." });
    if (account.isSuspended) return res.status(403).json({ success: false, code: "ACCOUNT_SUSPENDED", message: "This Nexora account has been suspended. Contact platform support." });
    req.userId = payload.sub;
    return next();
  } catch {
    return res.status(401).json({ success: false, message: "Session expired. Please sign in again." });
  }
});

// Nexora has one designated platform owner. A database role alone is not
// sufficient: the authenticated account must also match this allowlisted email.
const PLATFORM_ADMIN_EMAIL = "oyugi@gmail.com";

const requirePlatformAdmin = asyncRoute(async (req, res, next) => {
  const [account, admin] = await Promise.all([
    prisma.user.findUnique({ where: { id: req.userId! }, select: { email: true } }),
    prisma.platformAdmin.findUnique({ where: { userId: req.userId! }, select: { id: true } }),
  ]);
  const email = account?.email.trim().toLowerCase();
  if (email !== PLATFORM_ADMIN_EMAIL || !admin) {
    return res.status(403).json({ success: false, message: "Platform administrator access is restricted to the designated Nexora account." });
  }
  return next();
});

const requireOrganization = asyncRoute(async (req, res, next) => {
  const organizationId = req.header("X-Organization-Id");
  if (!organizationId || !req.userId) return res.status(400).json({ success: false, message: "Select an organization workspace." });
  const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { isSuspended: true } });
  if (!organization) return res.status(404).json({ success: false, message: "Workspace not found." });
  if (organization.isSuspended) return res.status(403).json({ success: false, code: "ORGANIZATION_SUSPENDED", message: "This workspace has been suspended. Contact Nexora support." });
  const membership = await prisma.membership.findUnique({
    where: { userId_organizationId: { userId: req.userId, organizationId } },
    select: { role: true },
  });
  if (!membership) return res.status(403).json({ success: false, message: "You do not have permission to access this resource." });

  // Subscription expiry never deletes or hides tenant data. It switches the workspace
  // to read-only until billing is resolved, while overdue accounts receive a 7-day grace period.
  let subscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId },
    select: { id: true, status: true, currentPeriodEnd: true, trialEndsAt: true, updatedAt: true, cancelAtPeriodEnd: true, pendingPlanId: true, pendingPlan: { select: { monthlyPrice: true, yearlyPrice: true } } },
  });
  const lifecycleNow = new Date();
  if (subscription?.pendingPlanId && subscription.currentPeriodEnd && subscription.currentPeriodEnd <= lifecycleNow &&
      Number(subscription.pendingPlan?.monthlyPrice ?? 0) === 0 && Number(subscription.pendingPlan?.yearlyPrice ?? 0) === 0) {
    await prisma.$transaction(async tx => {
      const applied = await tx.organizationSubscription.updateMany({
        where: { id: subscription!.id, pendingPlanId: subscription!.pendingPlanId, currentPeriodEnd: { lte: lifecycleNow } },
        data: { planId: subscription!.pendingPlanId!, pendingPlanId: null, currentPeriodStart: lifecycleNow, currentPeriodEnd: null, status: "ACTIVE", cancelAtPeriodEnd: false },
      });
      if (applied.count === 1) await tx.auditLog.create({ data: {
        organizationId, action: "FREE_PLAN_DOWNGRADE_APPLIED", entityType: "OrganizationSubscription", entityId: subscription!.id,
        metadata: { planId: subscription!.pendingPlanId, effectiveAt: lifecycleNow.toISOString() },
      } });
    });
    subscription = await prisma.organizationSubscription.findUnique({
      where: { organizationId },
      select: { id: true, status: true, currentPeriodEnd: true, trialEndsAt: true, updatedAt: true, cancelAtPeriodEnd: true, pendingPlanId: true, pendingPlan: { select: { monthlyPrice: true, yearlyPrice: true } } },
    });
  }
  if (subscription?.cancelAtPeriodEnd && subscription.status === "ACTIVE" && subscription.currentPeriodEnd && subscription.currentPeriodEnd <= lifecycleNow) {
    await prisma.$transaction(async tx => {
      const canceled = await tx.organizationSubscription.updateMany({
        where: { id: subscription!.id, status: "ACTIVE", cancelAtPeriodEnd: true, currentPeriodEnd: { lte: lifecycleNow } },
        data: { status: "CANCELED", canceledAt: lifecycleNow, cancelAtPeriodEnd: false, pendingPlanId: null },
      });
      if (canceled.count === 1) await tx.auditLog.create({ data: {
        organizationId, action: "SUBSCRIPTION_CANCELLATION_EFFECTIVE", entityType: "OrganizationSubscription", entityId: subscription!.id,
        metadata: { effectiveAt: lifecycleNow.toISOString() },
      } });
    });
    subscription = await prisma.organizationSubscription.findUnique({
      where: { organizationId },
      select: { id: true, status: true, currentPeriodEnd: true, trialEndsAt: true, updatedAt: true, cancelAtPeriodEnd: true, pendingPlanId: true, pendingPlan: { select: { monthlyPrice: true, yearlyPrice: true } } },
    });
  }
  if (subscription?.status === "ACTIVE" && subscription.currentPeriodEnd && subscription.currentPeriodEnd <= lifecycleNow) {
    await prisma.organizationSubscription.updateMany({ where: { id: subscription.id, status: "ACTIVE", currentPeriodEnd: { lte: lifecycleNow } }, data: { status: "PAST_DUE" } });
    subscription = await prisma.organizationSubscription.findUnique({ where: { organizationId }, select: { id: true, status: true, currentPeriodEnd: true, trialEndsAt: true, updatedAt: true, cancelAtPeriodEnd: true, pendingPlanId: true, pendingPlan: { select: { monthlyPrice: true, yearlyPrice: true } } } });
  }
  if (subscription && (subscription.status === "PAST_DUE" || subscription.status === "CANCELED") && subscription.currentPeriodEnd) {
    const graceEndsAt = new Date(subscription.currentPeriodEnd.getTime() + 7 * 24 * 60 * 60 * 1000);
    if (lifecycleNow > graceEndsAt) {
      const freePlan = await prisma.subscriptionPlan.findUnique({ where: { code: "free" }, select: { id: true } });
      if (freePlan) {
        await prisma.$transaction(async tx => {
          const downgraded = await tx.organizationSubscription.updateMany({
            where: { id: subscription!.id, status: subscription!.status, currentPeriodEnd: { lte: lifecycleNow } },
            data: { planId: freePlan.id, pendingPlanId: null, status: "ACTIVE", currentPeriodStart: lifecycleNow, currentPeriodEnd: null, cancelAtPeriodEnd: false, canceledAt: null },
          });
          if (downgraded.count === 1) await tx.auditLog.create({ data: { organizationId, action: "SUBSCRIPTION_AUTOMATIC_FREE_DOWNGRADE", entityType: "OrganizationSubscription", entityId: subscription!.id, metadata: { previousStatus: subscription!.status, freePlanId: freePlan.id, effectiveAt: lifecycleNow.toISOString(), gracePeriodDays: 7 } } });
        });
        subscription = await prisma.organizationSubscription.findUnique({ where: { organizationId }, select: { id: true, status: true, currentPeriodEnd: true, trialEndsAt: true, updatedAt: true, cancelAtPeriodEnd: true, pendingPlanId: true, pendingPlan: { select: { monthlyPrice: true, yearlyPrice: true } } } });
      }
    }
  }
  const isWriteRequest = !["GET", "HEAD", "OPTIONS"].includes(req.method);
  const isBillingRecoveryRequest =
    (req.method === "POST" && req.path === "/api/billing/invoices") ||
    (req.method === "POST" && req.path === "/api/subscription/resume") ||
    (req.method === "PUT" && req.path === "/api/billing/profile") ||
    (req.method === "POST" && req.path.startsWith("/api/billing/invoices/") && (
      req.path.endsWith("/pay/daraja") || req.path.endsWith("/reconcile") ||
      req.path.endsWith("/submit-manual-payment") || req.path.endsWith("/pay/pesapal") ||
      req.path.endsWith("/reconcile-pesapal")
    ));
  if (isWriteRequest && !isBillingRecoveryRequest) {
    if (!subscription) {
      return res.status(503).json({
        success: false,
        code: "SUBSCRIPTION_UNVERIFIED",
        message: "This workspace subscription could not be verified. Changes are temporarily disabled. Contact support.",
      });
    }

    const now = new Date();
    let readOnlyReason: string | null = null;
    let graceEndsAt: Date | null = null;

    if (subscription.status === "CANCELED" && subscription.currentPeriodEnd && subscription.currentPeriodEnd <= now) {
      graceEndsAt = new Date(subscription.currentPeriodEnd.getTime() + 7 * 24 * 60 * 60 * 1000);
      if (now > graceEndsAt) readOnlyReason = "Your cancellation grace period has ended. Your workspace is being moved to the Free plan.";
    } else if (subscription.status === "CANCELED" || subscription.status === "EXPIRED") {
      readOnlyReason = "This subscription is no longer active. Your workspace data remains available in read-only mode.";
    } else if (subscription.status === "TRIALING" && (!subscription.trialEndsAt || now > subscription.trialEndsAt)) {
      readOnlyReason = "Your trial has ended. Upgrade your plan to resume workspace changes.";
    } else if (subscription.status === "ACTIVE" && subscription.currentPeriodEnd && now > subscription.currentPeriodEnd) {
      readOnlyReason = "Your subscription period has ended. Renew your plan to resume workspace changes.";
    } else if (subscription.status === "PAST_DUE") {
      const graceStart = subscription.currentPeriodEnd ?? subscription.updatedAt;
      graceEndsAt = new Date(graceStart.getTime() + 7 * 24 * 60 * 60 * 1000);
      if (now > graceEndsAt) {
        readOnlyReason = "Your payment is overdue and the 7-day grace period has ended. Update billing to resume workspace changes.";
      }
    }

    if (readOnlyReason) {
      return res.status(402).json({
        success: false,
        code: "SUBSCRIPTION_READ_ONLY",
        message: readOnlyReason,
        readOnly: true,
        subscriptionStatus: subscription.status,
        graceEndsAt: graceEndsAt?.toISOString() ?? null,
      });
    }
  }

  req.organizationId = organizationId;
  req.role = membership.role;
  return next();
});


function featureValueEnabled(value: unknown, minimumLevel?: string) {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return false;
  if (typeof value !== "string") return false;
  const levels: Record<string, number> = { none: 0, basic: 1, basic_manual: 1, selected: 1, advanced: 2 };
  const actual = levels[value];
  if (actual === undefined || actual === 0) return false;
  if (!minimumLevel) return true;
  return actual >= (levels[minimumLevel] ?? 1);
}

const requireFeature = (feature: string, minimumLevel?: string) => asyncRoute(async (req, res, next) => {
  if (!req.organizationId) return res.status(400).json({ success: false, message: "Select an organization workspace." });
  const subscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: req.organizationId },
    include: { plan: { select: { code: true, name: true, features: true } } },
  });
  if (!subscription) {
    return res.status(503).json({ success: false, code: "SUBSCRIPTION_UNVERIFIED", message: "Feature access could not be verified. Changes are temporarily disabled." });
  }
  // Grandfathered workspaces retain access to existing modules while new plans use
  // the centrally managed feature catalogue.
  if (subscription.isGrandfathered) return next();
  const now = new Date();
  const trialExpired = subscription.status === "TRIALING" && !!subscription.trialEndsAt && subscription.trialEndsAt <= now;
  const canceledAndEnded = subscription.status === "CANCELED" && (!subscription.currentPeriodEnd || now > new Date(subscription.currentPeriodEnd.getTime() + 7 * 24 * 60 * 60 * 1000));
  const paidPeriodExpired = subscription.status === "ACTIVE" && !!subscription.currentPeriodEnd && subscription.currentPeriodEnd <= now;
  if (subscription.status === "EXPIRED" || trialExpired || paidPeriodExpired || canceledAndEnded) {
    return res.status(402).json({
      success: false, code: "SUBSCRIPTION_INACTIVE",
      message: "This workspace subscription has expired. Renew the subscription to restore access to this feature.",
    });
  }
  const features = subscription.plan.features as Record<string, unknown>;
  if (!featureValueEnabled(features[feature], minimumLevel)) {
    return res.status(403).json({
      success: false,
      code: "FEATURE_NOT_AVAILABLE",
      feature,
      planCode: subscription.plan.code,
      planName: subscription.plan.name,
      message: `The ${feature} feature is not included in your current plan. Upgrade your Nexora plan to unlock it.`,
    });
  }
  return next();
});

const registerSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  organizationName: z.string().trim().min(2).max(120),
});
const passwordChangeSchema = z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(8).max(128) });
const platformBootstrapSchema = z.object({ setupToken: z.string().min(32).max(256) });
const profileSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254),
  profileImageData: z.string().max(1_400_000).regex(/^data:image\/(?:jpeg|png|webp);base64,/).nullable().optional(),
});
const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(128),
});
const passwordResetRequestSchema = z.object({
  email: z.string().trim().email().max(254),
});
const passwordResetConfirmSchema = z.object({
  token: z.string().trim().min(32).max(200),
  password: z.string().min(8).max(128),
});

const jobOpeningSchema = z.object({
  title: z.string().trim().min(3).max(140),
  department: z.string().trim().min(2).max(100).default("Unassigned"),
  employmentType: z.enum(["FULL_TIME", "PART_TIME", "CONTRACT", "INTERN", "TEMPORARY"]).default("FULL_TIME"),
  location: z.string().trim().max(140).default(""),
  workArrangement: z.enum(["ON_SITE", "HYBRID", "REMOTE"]).default("ON_SITE"),
  salaryMin: z.number().int().min(0).max(100000000).nullable().optional(),
  salaryMax: z.number().int().min(0).max(100000000).nullable().optional(),
  salaryCurrency: z.enum(["KES", "USD", "EUR", "GBP", "UGX", "TZS", "ZAR"]).default("KES"),
  description: z.string().trim().min(20).max(8000),
  requirements: z.string().trim().max(8000).default(""),
  closingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => { const date = new Date(value + "T00:00:00.000Z"); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value; }, "Enter a real calendar date.").nullable().optional(),
}).refine(data => data.salaryMin == null || data.salaryMax == null || data.salaryMin <= data.salaryMax, { message: "Minimum salary cannot exceed maximum salary." });
const jobOpeningStatusSchema = z.object({
  status: z.enum(["DRAFT", "OPEN", "ON_HOLD", "CLOSED"]),
});
const jobApplicationSchema = z.object({
  jobId: z.string().trim().min(1),
  fullName: z.string().trim().min(2).max(140),
  email: z.string().trim().email().max(254),
  phone: z.string().trim().max(40).default(""),
  source: z.enum(["DIRECT", "REFERRAL", "LINKEDIN", "JOB_BOARD", "CAREER_PAGE", "OTHER"]).default("DIRECT"),
  resumeUrl: z.string().trim().max(1000).default(""),
  notes: z.string().trim().max(5000).default(""),
});
const publicJobApplicationSchema = z.object({
  fullName: z.string().trim().min(2).max(140),
  email: z.string().trim().email().max(254),
  phone: z.string().trim().max(40).default(""),
  resumeUrl: z.union([z.literal(""), z.string().trim().url().max(1000).refine(value => value.startsWith("https://"), "Use a secure HTTPS link.")]).default(""),
  attachments: z.array(z.object({ uploadToken: z.string().min(40).max(3000) })).default([]),
  website: z.string().max(300).optional().default(""),
  consent: z.literal(true),
});
const jobApplicationUpdateSchema = z.object({
  stage: z.enum(["NEW", "SCREENING", "INTERVIEW", "OFFER", "REJECTED", "WITHDRAWN"]).optional(),
  notes: z.string().trim().max(5000).optional(),
}).refine(value => value.stage !== undefined || value.notes !== undefined, { message: "Provide a stage or notes update." });

const employeeDocumentSchema = z.object({
  employeeId: z.string().trim().min(1),
  title: z.string().trim().min(2).max(160),
  category: z.enum(["CONTRACT", "APPOINTMENT_LETTER", "ID_DOCUMENT", "CERTIFICATE", "POLICY_ACKNOWLEDGEMENT", "OTHER"]),
  fileName: z.string().trim().min(1).max(180),
  mimeType: z.enum(["application/pdf", "image/jpeg", "image/png", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain"]),
  fileBase64: z.string().min(1).max(5_600_000),
  expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});
const documentExpirySchema = z.object({
  expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
});

const DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;
const documentUploadLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });

const performanceReviewSchema = z.object({
  employeeId: z.string().trim().min(1),
  reviewPeriod: z.string().trim().min(2).max(40),
  rating: z.number().int().min(1).max(5),
  summary: z.string().trim().min(10).max(2000),
  strengths: z.string().trim().max(1500).default(""),
  improvements: z.string().trim().max(1500).default(""),
  nextPeriodGoals: z.string().trim().max(1500).default(""),
});
const performanceGoalSchema = z.object({
  employeeId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(3).max(160),
  description: z.string().trim().max(1500).default(""),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});
const offboardingCaseSchema = z.object({
  employeeId: z.string().trim().min(1),
  lastWorkingDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().max(500).default(""),
  notes: z.string().trim().max(2000).default(""),
  tasks: z.array(z.object({ title: z.string().trim().min(3).max(160), description: z.string().trim().max(1000).default("") })).max(30).default([]),
});
const offboardingCaseUpdateSchema = z.object({
  lastWorkingDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  reason: z.string().trim().max(500).optional(),
  notes: z.string().trim().max(2000).optional(),
  status: z.enum(["OPEN", "IN_PROGRESS", "COMPLETED"]).optional(),
}).refine(data => Object.keys(data).length > 0, { message: "Provide at least one field to update." });
const offboardingTaskUpdateSchema = z.object({
  status: z.enum(["PENDING", "IN_PROGRESS", "COMPLETED"]),
});

const assetCreateSchema = z.object({
  name: z.string().trim().min(2).max(160),
  category: z.string().trim().min(2).max(80),
  assetTag: z.string().trim().min(2).max(80),
  serialNumber: z.string().trim().max(120).default(""),
  manufacturer: z.string().trim().max(100).default(""),
  model: z.string().trim().max(100).default(""),
  purchaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  purchaseCost: z.number().finite().min(0).nullable().optional(),
  condition: z.enum(["NEW", "GOOD", "FAIR", "POOR"]).default("GOOD"),
  notes: z.string().trim().max(2000).default(""),
});
const assetUpdateSchema = assetCreateSchema.partial().extend({
  status: z.enum(["AVAILABLE", "UNDER_MAINTENANCE", "RETIRED", "LOST"]).optional(),
}).refine(data => Object.keys(data).length > 0, { message: "Provide at least one field to update." });
const assetAssignSchema = z.object({
  employeeId: z.string().trim().min(1),
  dueBackAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  notes: z.string().trim().max(1000).default(""),
});
const assetReturnSchema = z.object({
  returnCondition: z.enum(["NEW", "GOOD", "FAIR", "POOR", "DAMAGED", "MISSING"]).default("GOOD"),
  notes: z.string().trim().max(1000).default(""),
});

const onboardingTaskSchema = z.object({
  employeeId: z.string().trim().min(1),
  title: z.string().trim().min(3).max(160),
  description: z.string().trim().max(1500).default(""),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});
const onboardingTaskUpdateSchema = z.object({
  title: z.string().trim().min(3).max(160).optional(),
  description: z.string().trim().max(1500).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  status: z.enum(["PENDING", "IN_PROGRESS", "COMPLETED"]).optional(),
}).refine(data => Object.keys(data).length > 0, { message: "Provide at least one field to update." });
const performanceGoalUpdateSchema = z.object({
  progress: z.number().int().min(0).max(100).optional(),
  status: z.enum(["ACTIVE", "COMPLETED", "CANCELLED"]).optional(),
  title: z.string().trim().min(3).max(160).optional(),
  description: z.string().trim().max(1500).optional(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
}).refine(data => Object.keys(data).length > 0, { message: "Provide at least one field to update." });
const employeeSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(254),
  jobTitle: z.string().trim().min(2).max(120),
  department: z.string().trim().min(1).max(100).default("Unassigned"),
  phone: z.string().trim().max(40).default(""),
  workLocation: z.string().trim().max(120).default(""),
  employmentType: z.enum(["FULL_TIME", "PART_TIME", "CONTRACT", "TEMPORARY", "INTERN", "CASUAL"]).default("FULL_TIME"),
  employmentStartDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => { const date = new Date(value + "T00:00:00.000Z"); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value; }, "Enter a real calendar date.").nullable().optional(),
  contractEndDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => { const date = new Date(value + "T00:00:00.000Z"); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value; }, "Enter a real calendar date.").nullable().optional(),
  probationEndDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => { const date = new Date(value + "T00:00:00.000Z"); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value; }, "Enter a real calendar date.").nullable().optional(),
  managerEmployeeId: z.string().trim().min(1).nullable().optional(),
}).transform(data => ({ ...data,
  employmentStartDate: data.employmentStartDate ? new Date(data.employmentStartDate + "T00:00:00.000Z") : null,
  contractEndDate: data.contractEndDate ? new Date(data.contractEndDate + "T00:00:00.000Z") : null,
  probationEndDate: data.probationEndDate ? new Date(data.probationEndDate + "T00:00:00.000Z") : null,
}));
const departmentSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).default(""),
  profileImageData: z.string().max(1400000).nullable().optional(),
  headEmployeeId: z.string().trim().min(1).nullable().optional(),
});
const departmentUpdateSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  profileImageData: z.string().max(1400000).nullable().optional(),
  headEmployeeId: z.string().trim().min(1).nullable().optional(),
}).refine((data) => Object.keys(data).length > 0, { message: "Provide at least one field to update." });

const leaveRequestSchema = z.object({
  employeeId: z.string().trim().min(1).optional(),
  type: z.enum(["ANNUAL", "SICK", "PERSONAL", "MATERNITY", "PATERNITY", "UNPAID", "OTHER"]),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().max(1000).default(""),
});
const employeeJoinRequestSchema = z.object({
  code: z.string().trim().min(16).max(64),
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128).optional(),
});
const employeeJoinDecisionSchema = z.object({ decision: z.enum(["APPROVE", "REJECT"]) });
const invitationAcceptSchema = z.object({
  token: z.string().trim().min(32).max(200),
  name: z.string().trim().min(2).max(100),
  password: z.string().min(8).max(128),
});
const existingInvitationAcceptSchema = z.object({ token: z.string().trim().min(32).max(200) });
const employeeRoleSchema = z.object({ role: z.enum(["ADMIN", "HR_MANAGER", "MANAGER", "EMPLOYEE"]) });
const payrollRunSchema = z.object({
  periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  currency: z.string().trim().regex(/^[A-Z]{3}$/),
});
const payrollPaymentSchema = z.object({
  amount: z.number().positive().max(999999999.99),
  method: z.enum(["MPESA", "BANK_TRANSFER", "CASH", "CHEQUE", "OTHER"]),
  reference: z.string().trim().min(3).max(100),
  paidAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
    const date = new Date(value + "T00:00:00.000Z");
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Enter a real payment date."),
  note: z.string().trim().max(1000).default(""),
});
const payrollItemSchema = z.object({
  employeeId: z.string().trim().min(1),
  grossPay: z.number().nonnegative().max(999999999.99),
  deductions: z.number().nonnegative().max(999999999.99),
  notes: z.string().trim().max(500).default(""),
  statutoryBreakdown: z.record(z.string(), z.unknown()).optional(),
}).refine(data => data.deductions <= data.grossPay, { message: "Deductions cannot exceed gross pay." });
const compensationSchema = z.object({
  employeeId: z.string().trim().min(1),
  amount: z.number().positive().max(999999999.99),
  currency: z.string().trim().regex(/^[A-Z]{3}$/),
  frequency: z.enum(["MONTHLY", "BIWEEKLY", "WEEKLY", "HOURLY"]),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notes: z.string().trim().max(500).default(""),
});
const workspaceLogoSchema = z.object({ logoData: z.string().max(1400000).nullable() });
const workspaceSettingsSchema = z.object({
  name: z.string().trim().min(2).max(120),
  timezone: z.string().trim().min(1).max(80),
  currency: z.string().trim().regex(/^[A-Z]{3}$/, "Use a three-letter currency code."),
  emailNotifications: z.boolean(),
  weeklySummary: z.boolean(),
  inAppNotifications: z.boolean(),
  notifyLeaveUpdates: z.boolean(),
  notifyShiftUpdates: z.boolean(),
  notifyDocumentUpdates: z.boolean(),
  notifyPeopleUpdates: z.boolean(),
  notifyPayrollUpdates: z.boolean(),
});
const leaveReviewSchema = z.object({
  status: z.enum(["APPROVED", "REJECTED"]),
  reviewNote: z.string().trim().max(500).default(""),
});
const employeeUpdateSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  email: z.string().trim().email().max(254).optional(),
  jobTitle: z.string().trim().min(2).max(120).optional(),
  department: z.string().trim().min(1).max(100).optional(),
  status: z.enum(["ACTIVE", "ON_LEAVE", "INACTIVE", "TERMINATED"]).optional(),
  phone: z.string().trim().max(40).optional(),
  workLocation: z.string().trim().max(120).optional(),
  employmentType: z.enum(["FULL_TIME", "PART_TIME", "CONTRACT", "TEMPORARY", "INTERN", "CASUAL"]).optional(),
  employmentStartDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => { const date = new Date(value + "T00:00:00.000Z"); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value; }, "Enter a real calendar date.").nullable().optional(),
  contractEndDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => { const date = new Date(value + "T00:00:00.000Z"); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value; }, "Enter a real calendar date.").nullable().optional(),
  probationEndDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => { const date = new Date(value + "T00:00:00.000Z"); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value; }, "Enter a real calendar date.").nullable().optional(),
  managerEmployeeId: z.string().trim().min(1).nullable().optional(),
}).transform(data => ({ ...data,
  ...(data.employmentStartDate !== undefined ? { employmentStartDate: data.employmentStartDate ? new Date(data.employmentStartDate + "T00:00:00.000Z") : null } : {}),
  ...(data.contractEndDate !== undefined ? { contractEndDate: data.contractEndDate ? new Date(data.contractEndDate + "T00:00:00.000Z") : null } : {}),
  ...(data.probationEndDate !== undefined ? { probationEndDate: data.probationEndDate ? new Date(data.probationEndDate + "T00:00:00.000Z") : null } : {}),
})).refine((data) => Object.keys(data).length > 0, { message: "Provide at least one field to update." });



app.get("/api/platform/me", requireAuth, asyncRoute(async (req, res) => {
  const [account, admin] = await Promise.all([
    prisma.user.findUnique({ where: { id: req.userId! }, select: { email: true } }),
    prisma.platformAdmin.findUnique({ where: { userId: req.userId! }, select: { id: true, createdAt: true } }),
  ]);
  const isDesignatedAccount = account?.email.trim().toLowerCase() === PLATFORM_ADMIN_EMAIL;
  const adminCount = await prisma.platformAdmin.count();
  return res.json({
    success: true,
    isPlatformAdmin: Boolean(isDesignatedAccount && admin),
    canBootstrap: Boolean(isDesignatedAccount && !admin && adminCount === 0 && process.env.PLATFORM_ADMIN_SETUP_TOKEN),
    platformAdminSince: isDesignatedAccount ? admin?.createdAt ?? null : null,
  });
}));

app.post("/api/platform/bootstrap", requireAuth, platformSetupLimiter, asyncRoute(async (req, res) => {
  const account = await prisma.user.findUnique({ where: { id: req.userId! }, select: { email: true } });
  if (account?.email.trim().toLowerCase() !== PLATFORM_ADMIN_EMAIL) {
    return res.status(403).json({ success: false, message: "Only the designated Nexora platform owner can initialize platform access." });
  }
  const parsed = platformBootstrapSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter the platform setup token provided in the API environment settings." });
  const expected = process.env.PLATFORM_ADMIN_SETUP_TOKEN ?? "";
  const supplied = parsed.data.setupToken;
  if (expected.length < 32 || expected.length !== supplied.length ||
      !timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(supplied, "utf8"))) {
    return res.status(403).json({ success: false, message: "The platform setup token is invalid." });
  }
  try {
    const admin = await prisma.$transaction(async (tx) => {
      if (await tx.platformAdmin.count() > 0) return null;
      return tx.platformAdmin.create({ data: { userId: req.userId! }, select: { id: true, createdAt: true } });
    }, { isolationLevel: "Serializable" });
    if (!admin) return res.status(409).json({ success: false, message: "Platform administration has already been initialized." });
    return res.status(201).json({ success: true, message: "Platform administrator access has been initialized.", platformAdminSince: admin.createdAt });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "Platform administration has already been initialized." });
    }
    throw error;
  }
}));

app.get("/api/platform/overview", requireAuth, requirePlatformAdmin, asyncRoute(async (_req, res) => {
  const [organizations, users, employees, activeSubscriptions, plans] = await Promise.all([
    prisma.organization.count(),
    prisma.user.count(),
    prisma.employee.count(),
    prisma.organizationSubscription.count({ where: { status: "ACTIVE" } }),
    prisma.subscriptionPlan.findMany({
      orderBy: { sortOrder: "asc" },
      select: { id: true, code: true, name: true, monthlyPrice: true, yearlyPrice: true, currency: true, maxEmployees: true, maxStorageMb: true, features: true, isActive: true, _count: { select: { subscriptions: true } } },
    }),
  ]);
  const recentOrganizations = await prisma.organization.findMany({
    orderBy: { createdAt: "desc" },
    take: 8,
    select: {
      id: true, name: true, logoData: true, slug: true, createdAt: true, isSuspended: true, suspendedAt: true, suspensionReason: true,
      _count: { select: { employees: true, memberships: true } },
      subscription: { select: { status: true, plan: { select: { code: true, name: true } } } },
    },
  });
  return res.json({
    success: true,
    metrics: { organizations, users, employees, activeSubscriptions },
    plans: plans.map(plan => ({
      id: plan.id, code: plan.code, name: plan.name, isActive: plan.isActive,
      monthlyPrice: plan.monthlyPrice?.toString() ?? null,
      yearlyPrice: plan.yearlyPrice?.toString() ?? null,
      currency: plan.currency,
      maxEmployees: plan.maxEmployees,
      maxStorageMb: plan.maxStorageMb,
      features: plan.features,
      subscribers: plan._count.subscriptions,
    })),
    recentOrganizations: recentOrganizations.map(org => ({
      id: org.id, name: org.name, logoData: org.logoData, slug: org.slug, createdAt: org.createdAt,
      isSuspended: org.isSuspended, suspendedAt: org.suspendedAt, suspensionReason: org.suspensionReason,
      employees: org._count.employees, members: org._count.memberships,
      plan: org.subscription?.plan.name ?? "Unassigned",
      planCode: org.subscription?.plan.code ?? null,
      subscriptionStatus: org.subscription?.status ?? "MISSING",
    })),
  });
}));

const organizationVerificationRequestSchema = z.object({
  legalName: z.string().trim().min(3).max(180),
  registrationNumber: z.string().trim().min(3).max(100),
  evidenceUrl: z.string().trim().url().refine(value => value.startsWith("https://"), "Use a secure HTTPS evidence link."),
});
const organizationVerificationReviewSchema = z.object({
  decision: z.enum(["VERIFIED", "REJECTED"]),
  note: z.string().trim().min(5).max(1000),
});

app.get("/api/organization/verification", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN"].includes(String(req.role))) return res.status(403).json({ success: false, message: "Only organisation owners and administrators can view verification details." });
  const verification = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: {
    verificationStatus: true, verificationLegalName: true, verificationRegistrationNumber: true,
    verificationEvidenceUrl: true, verificationSubmittedAt: true, verificationReviewedAt: true, verificationReviewNote: true,
  } });
  return res.json({ success: true, verification });
}));

app.post("/api/organization/verification", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN"].includes(String(req.role))) return res.status(403).json({ success: false, message: "Only organisation owners and administrators can request verification." });
  const parsed = organizationVerificationRequestSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide the registered legal name, registration number and a secure evidence link." });
  const organization = await prisma.organization.update({ where: { id: req.organizationId! }, data: {
    verificationStatus: "PENDING", verificationLegalName: parsed.data.legalName,
    verificationRegistrationNumber: parsed.data.registrationNumber, verificationEvidenceUrl: parsed.data.evidenceUrl,
    verificationSubmittedAt: new Date(), verificationReviewedAt: null, verificationReviewedById: null, verificationReviewNote: null,
  }, select: { id: true, verificationStatus: true, verificationSubmittedAt: true } });
  await prisma.platformAuditLog.create({ data: { actorUserId: req.userId!, action: "ORGANIZATION_VERIFICATION_SUBMITTED", entityType: "ORGANIZATION", entityId: organization.id, metadata: { legalName: parsed.data.legalName } } });
  return res.status(202).json({ success: true, verification: organization });
}));

app.get("/api/platform/organization-verifications", requireAuth, requirePlatformAdmin, asyncRoute(async (_req, res) => {
  const organizations = await prisma.organization.findMany({
    where: { verificationStatus: "PENDING" },
    select: { id: true, name: true, slug: true, verificationLegalName: true, verificationRegistrationNumber: true, verificationEvidenceUrl: true, verificationSubmittedAt: true },
    orderBy: { verificationSubmittedAt: "asc" }, take: 100,
  });
  return res.json({ success: true, organizations });
}));

app.patch("/api/platform/organization-verifications/:id", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = organizationVerificationReviewSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a decision and provide a review note." });
  const existing = await prisma.organization.findUnique({ where: { id: req.params.id }, select: { id: true, name: true, verificationStatus: true } });
  if (!existing || existing.verificationStatus !== "PENDING") return res.status(404).json({ success: false, message: "Pending verification request not found." });
  const updated = await prisma.$transaction(async tx => {
    const organization = await tx.organization.update({ where: { id: existing.id }, data: {
      verificationStatus: parsed.data.decision, verificationReviewedAt: new Date(),
      verificationReviewedById: req.userId!, verificationReviewNote: parsed.data.note,
    }, select: { id: true, name: true, verificationStatus: true, verificationReviewedAt: true, verificationReviewNote: true } });
    await tx.platformAuditLog.create({ data: { actorUserId: req.userId!, action: "ORGANIZATION_VERIFICATION_" + parsed.data.decision, entityType: "ORGANIZATION", entityId: existing.id, reason: parsed.data.note, metadata: { organizationName: existing.name } } });
    return organization;
  });
  return res.json({ success: true, organization: updated });
}));

app.get("/api/platform/organizations", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
  const pageValue = Number(req.query.page ?? 1);
  const limitValue = Number(req.query.limit ?? 25);
  const page = Number.isInteger(pageValue) ? Math.max(1, Math.min(pageValue, 10000)) : 1;
  const take = Number.isInteger(limitValue) ? Math.max(1, Math.min(limitValue, 100)) : 25;
  const where = search ? { OR: [
    { name: { contains: search, mode: "insensitive" as const } },
    { slug: { contains: search, mode: "insensitive" as const } },
  ] } : undefined;
  const [total, records] = await Promise.all([
    prisma.organization.count({ where }),
    prisma.organization.findMany({
      where, orderBy: { createdAt: "desc" }, skip: (page - 1) * take, take,
      select: {
        id: true, name: true, logoData: true, slug: true, createdAt: true, isSuspended: true, suspendedAt: true, suspensionReason: true,
        _count: { select: { employees: true, memberships: true } },
        subscription: { select: { status: true, plan: { select: { code: true, name: true } } } },
      },
    }),
  ]);
  return res.json({
    success: true,
    organizations: records.map(org => ({
      id: org.id, name: org.name, logoData: org.logoData, slug: org.slug, createdAt: org.createdAt,
      isSuspended: org.isSuspended, suspendedAt: org.suspendedAt, suspensionReason: org.suspensionReason,
      employees: org._count.employees, members: org._count.memberships,
      plan: org.subscription?.plan.name ?? "Unassigned",
      planCode: org.subscription?.plan.code ?? null,
      subscriptionStatus: org.subscription?.status ?? "MISSING",
    })),
    pagination: { page, limit: take, total, pages: Math.max(1, Math.ceil(total / take)) },
  });
}));

const organizationStatusSchema = z.object({ action: z.enum(["SUSPEND", "REACTIVATE"]), reason: z.string().trim().min(5).max(1000) });

app.get("/api/platform/organizations/:id", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const organization = await prisma.organization.findUnique({ where: { id: req.params.id }, select: {
    id: true, name: true, logoData: true, slug: true, createdAt: true, isSuspended: true, suspendedAt: true, suspensionReason: true,
    _count: { select: { employees: true, memberships: true } },
    memberships: { take: 50, orderBy: { createdAt: "asc" }, select: { role: true, user: { select: { id: true, name: true, email: true } } } },
    subscription: { select: { status: true, plan: { select: { code: true, name: true } } } },
  }});
  if (!organization) return res.status(404).json({ success: false, message: "Organization not found." });
  return res.json({ success: true, organization: { ...organization,
    employees: organization._count.employees, members: organization._count.memberships,
    plan: organization.subscription?.plan.name ?? "Unassigned", subscriptionStatus: organization.subscription?.status ?? "MISSING",
  }});
}));

app.patch("/api/platform/organizations/:id/status", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = organizationStatusSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid action and provide a reason of at least 5 characters." });
  const existing = await prisma.organization.findUnique({ where: { id: req.params.id }, select: { id: true, isSuspended: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Organization not found." });
  const suspend = parsed.data.action === "SUSPEND";
  if (existing.isSuspended === suspend) return res.status(409).json({ success: false, message: suspend ? "Organization is already suspended." : "Organization is not suspended." });
  const updated = await prisma.$transaction(async tx => {
    const org = await tx.organization.update({ where: { id: existing.id }, data: {
      isSuspended: suspend, suspendedAt: suspend ? new Date() : null,
      suspensionReason: suspend ? parsed.data.reason : null, suspendedByAdminId: suspend ? req.userId! : null,
    }, select: { id: true, name: true, isSuspended: true, suspendedAt: true, suspensionReason: true } });
    await tx.platformAuditLog.create({ data: { actorUserId: req.userId!, action: parsed.data.action,
      entityType: "ORGANIZATION", entityId: existing.id, reason: parsed.data.reason,
      metadata: { organizationName: org.name } } });
    return org;
  });
  return res.json({ success: true, organization: updated });
}));


const platformAnnouncementSchema = z.object({
  title: z.string().trim().min(3).max(140),
  message: z.string().trim().min(10).max(5000),
  category: z.enum(["GENERAL", "MAINTENANCE", "BILLING", "SECURITY", "IMPORTANT"]).default("GENERAL"),
  audience: z.enum(["ALL", "ORGANIZATIONS", "USERS"]),
  organizationIds: z.array(z.string().min(1)).max(100).default([]),
  userIds: z.array(z.string().min(1)).max(500).default([]),
  sendInApp: z.boolean().default(true),
  sendEmail: z.boolean().default(true),
});

app.get("/api/platform/announcements", requireAuth, requirePlatformAdmin, asyncRoute(async (_req, res) => {
  const announcements = await prisma.platformAnnouncement.findMany({
    orderBy: { createdAt: "desc" }, take: 50,
    include: { _count: { select: { recipients: true } }, recipients: { select: { emailStatus: true, readAt: true } } },
  });
  return res.json({ success: true, announcements: announcements.map(item => ({
    id: item.id, title: item.title, message: item.message, category: item.category,
    audience: item.audience, channel: item.channel, createdAt: item.createdAt,
    recipientCount: item._count.recipients,
    readCount: item.recipients.filter(recipient => recipient.readAt).length,
    emailSentCount: item.recipients.filter(recipient => recipient.emailStatus === "SENT").length,
    emailFailedCount: item.recipients.filter(recipient => recipient.emailStatus === "FAILED").length,
    emailNotConfiguredCount: item.recipients.filter(recipient => recipient.emailStatus === "NOT_CONFIGURED").length,
  })) });
}));

app.get("/api/platform/announcements/:id/recipients", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const announcement = await prisma.platformAnnouncement.findUnique({ where: { id: req.params.id }, select: { id: true } });
  if (!announcement) return res.status(404).json({ success: false, message: "Announcement not found." });
  const recipients = await prisma.platformAnnouncementRecipient.findMany({
    where: { announcementId: announcement.id }, orderBy: { createdAt: "asc" },
    select: { id: true, nameSnapshot: true, emailSnapshot: true, emailStatus: true, emailError: true, emailSentAt: true, readAt: true },
  });
  return res.json({ success: true, recipients });
}));

app.post("/api/platform/announcements", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = platformAnnouncementSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the announcement title, message, audience and delivery options." });
  const input = parsed.data;
  if (!input.sendInApp && !input.sendEmail) return res.status(400).json({ success: false, message: "Select at least one delivery channel." });
  if (input.audience === "ORGANIZATIONS" && !input.organizationIds.length) return res.status(400).json({ success: false, message: "Select at least one organization." });
  if (input.audience === "USERS" && !input.userIds.length) return res.status(400).json({ success: false, message: "Select at least one user." });

  const recipientWhere = input.audience === "ALL" ? { isSuspended: false } :
    input.audience === "USERS" ? { id: { in: input.userIds }, isSuspended: false } :
    { isSuspended: false, memberships: { some: { organizationId: { in: input.organizationIds } } } };
  const recipients = await prisma.user.findMany({ where: recipientWhere, select: { id: true, name: true, email: true } });
  if (!recipients.length) return res.status(400).json({ success: false, message: "No active registered users match this audience." });
  if (recipients.length > 5000) return res.status(413).json({ success: false, message: "This audience is too large to send in one announcement. Select fewer organizations or users." });

  const announcement = await prisma.platformAnnouncement.create({
    data: {
      title: input.title, message: input.message, category: input.category, audience: input.audience,
      channel: [input.sendInApp ? "IN_APP" : "", input.sendEmail ? "EMAIL" : ""].filter(Boolean).join("+"),
      createdById: req.userId!,
      recipients: { create: recipients.map(user => ({
        userId: user.id, nameSnapshot: user.name, emailSnapshot: user.email,
        emailStatus: input.sendEmail ? "PENDING" : "NOT_REQUESTED",
      })) },
    },
    select: { id: true, title: true, createdAt: true },
  });

  let emailSent = 0, emailFailed = 0, emailNotConfigured = 0;
  if (input.sendEmail) {
    for (let offset = 0; offset < recipients.length; offset += 10) {
      const batch = recipients.slice(offset, offset + 10);
      await Promise.all(batch.map(async user => {
        const result = await sendNotificationEmail({
          to: user.email, recipientName: user.name, organizationName: "Nexora Platform",
          title: input.title, message: input.message, actionUrl: process.env.FRONTEND_URL,
        });
        const emailStatus = result.status === "sent" ? "SENT" : result.status === "not_configured" ? "NOT_CONFIGURED" : "FAILED";
        if (emailStatus === "SENT") emailSent++;
        else if (emailStatus === "FAILED") emailFailed++;
        else emailNotConfigured++;
        await prisma.platformAnnouncementRecipient.update({
          where: { announcementId_userId: { announcementId: announcement.id, userId: user.id } },
          data: { emailStatus, emailError: result.reason ?? null, emailSentAt: emailStatus === "SENT" ? new Date() : null },
        });
      }));
    }
  }
  await prisma.platformAuditLog.create({ data: {
    actorUserId: req.userId!, action: "PLATFORM_ANNOUNCEMENT_SENT", entityType: "PlatformAnnouncement", entityId: announcement.id,
    reason: "Platform announcement delivered to " + recipients.length + " account(s).",
    metadata: { audience: input.audience, category: input.category, sendInApp: input.sendInApp, sendEmail: input.sendEmail, recipientCount: recipients.length, emailSent, emailFailed, emailNotConfigured },
  } });
  return res.status(201).json({ success: true, announcement: { ...announcement, recipientCount: recipients.length, emailSent, emailFailed, emailNotConfigured } });
}));

app.get("/api/platform/announcements/inbox", requireAuth, asyncRoute(async (req, res) => {
  const recipients = await prisma.platformAnnouncementRecipient.findMany({
    where: { userId: req.userId!, announcement: { is: { channel: { contains: "IN_APP" } } } }, orderBy: { createdAt: "desc" }, take: 30,
    include: { announcement: { select: { title: true, message: true, category: true, createdAt: true } } },
  });
  return res.json({ success: true, announcements: recipients.map(item => ({
    id: item.id, type: "PLATFORM_ANNOUNCEMENT", title: item.announcement.title,
    message: item.announcement.message, category: item.announcement.category,
    href: "", readAt: item.readAt, createdAt: item.announcement.createdAt,
  })), unreadCount: recipients.filter(item => !item.readAt).length });
}));

app.post("/api/platform/announcements/inbox/read-all", requireAuth, asyncRoute(async (req, res) => {
  await prisma.platformAnnouncementRecipient.updateMany({ where: { userId: req.userId!, readAt: null }, data: { readAt: new Date() } });
  return res.json({ success: true });
}));

app.patch("/api/platform/announcements/inbox/:recipientId/read", requireAuth, asyncRoute(async (req, res) => {
  const result = await prisma.platformAnnouncementRecipient.updateMany({
    where: { id: req.params.recipientId, userId: req.userId!, readAt: null }, data: { readAt: new Date() },
  });
  if (!result.count) {
    const existing = await prisma.platformAnnouncementRecipient.findFirst({ where: { id: req.params.recipientId, userId: req.userId! }, select: { id: true } });
    if (!existing) return res.status(404).json({ success: false, message: "Announcement notification not found." });
  }
  return res.json({ success: true });
}));


const platformUserStatusSchema = z.object({ action: z.enum(["SUSPEND", "REACTIVATE"]), reason: z.string().trim().min(5).max(1000) });

app.get("/api/platform/users", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
  const pageValue = Number(req.query.page ?? 1);
  const limitValue = Number(req.query.limit ?? 25);
  const page = Number.isInteger(pageValue) ? Math.max(1, Math.min(pageValue, 10000)) : 1;
  const take = Number.isInteger(limitValue) ? Math.max(1, Math.min(limitValue, 100)) : 25;
  const where = search ? { OR: [
    { name: { contains: search, mode: "insensitive" as const } },
    { email: { contains: search, mode: "insensitive" as const } },
    { memberships: { some: { organization: { OR: [
      { name: { contains: search, mode: "insensitive" as const } },
      { slug: { contains: search, mode: "insensitive" as const } },
    ] } } } },
  ] } : undefined;
  const [total, records] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where, orderBy: { createdAt: "desc" }, skip: (page - 1) * take, take,
      select: {
        id: true, name: true, email: true, profileImageData: true, createdAt: true, isSuspended: true, suspendedAt: true, suspensionReason: true,
        platformAdmin: { select: { id: true } },
        _count: { select: { memberships: true, employeeLinks: true } },
        memberships: { select: { role: true, organization: { select: { id: true, name: true, logoData: true, slug: true } } } },
      },
    }),
  ]);
  return res.json({ success: true, users: records.map(user => ({
    id: user.id, name: user.name, email: user.email, profileImageData: user.profileImageData, createdAt: user.createdAt,
    isSuspended: user.isSuspended, suspendedAt: user.suspendedAt, suspensionReason: user.suspensionReason,
    isPlatformAdmin: Boolean(user.platformAdmin), membershipsCount: user._count.memberships,
    employeeLinksCount: user._count.employeeLinks, memberships: user.memberships,
  })), pagination: { page, limit: take, total, pages: Math.max(1, Math.ceil(total / take)) } });
}));

app.get("/api/platform/users/:id", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const user = await prisma.user.findUnique({
    where: { id: req.params.id },
    select: {
      id: true, name: true, email: true, emailVerified: true, createdAt: true, updatedAt: true,
      isSuspended: true, suspendedAt: true, suspensionReason: true,
      platformAdmin: { select: { id: true, createdAt: true } },
      memberships: { orderBy: { createdAt: "asc" }, select: {
        id: true, role: true, createdAt: true,
        organization: { select: { id: true, name: true, logoData: true, slug: true, isSuspended: true } },
      } },
      _count: { select: { employeeLinks: true, refreshSessions: true } },
    },
  });
  if (!user) return res.status(404).json({ success: false, message: "User not found." });
  return res.json({ success: true, user: { ...user, isPlatformAdmin: Boolean(user.platformAdmin), platformAdmin: undefined } });
}));

app.patch("/api/platform/users/:id/status", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = platformUserStatusSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid action and provide a reason of at least 5 characters." });
  if (req.params.id === req.userId) return res.status(400).json({ success: false, message: "You cannot suspend or reactivate your own platform administrator account here." });
  const existing = await prisma.user.findUnique({
    where: { id: req.params.id }, select: { id: true, name: true, email: true, isSuspended: true, platformAdmin: { select: { id: true } } },
  });
  if (!existing) return res.status(404).json({ success: false, message: "User not found." });
  if (existing.platformAdmin) return res.status(403).json({ success: false, message: "Platform administrator accounts are protected from user suspension controls." });
  const suspend = parsed.data.action === "SUSPEND";
  if (existing.isSuspended === suspend) return res.status(409).json({ success: false, message: suspend ? "User is already suspended." : "User is not suspended." });
  const updated = await prisma.$transaction(async tx => {
    const user = await tx.user.update({ where: { id: existing.id }, data: {
      isSuspended: suspend, suspendedAt: suspend ? new Date() : null,
      suspensionReason: suspend ? parsed.data.reason : null, suspendedByAdminId: suspend ? req.userId! : null,
    }, select: { id: true, name: true, email: true, isSuspended: true, suspendedAt: true, suspensionReason: true } });
    if (suspend) await tx.refreshSession.updateMany({ where: { userId: existing.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.platformAuditLog.create({ data: {
      actorUserId: req.userId!, action: parsed.data.action, entityType: "USER", entityId: existing.id,
      reason: parsed.data.reason, metadata: { userName: existing.name, userEmail: existing.email },
    } });
    return user;
  });
  return res.json({ success: true, user: updated });
}));

const platformPlanPricingSchema = z.object({
  monthlyPrice: z.number().finite().min(0).max(100000000).nullable(),
  yearlyPrice: z.number().finite().min(0).max(100000000).nullable(),
  reason: z.string().trim().min(5).max(1000),
});

app.patch("/api/platform/plans/:id", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = platformPlanPricingSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter valid monthly and yearly prices and a reason of at least 5 characters." });
  const existing = await prisma.subscriptionPlan.findUnique({
    where: { id: req.params.id },
    select: { id: true, code: true, name: true, monthlyPrice: true, yearlyPrice: true, currency: true },
  });
  if (!existing) return res.status(404).json({ success: false, message: "Subscription plan not found." });
  const updated = await prisma.$transaction(async tx => {
    const plan = await tx.subscriptionPlan.update({
      where: { id: existing.id },
      data: {
        monthlyPrice: parsed.data.monthlyPrice === null ? null : new Prisma.Decimal(parsed.data.monthlyPrice),
        yearlyPrice: parsed.data.yearlyPrice === null ? null : new Prisma.Decimal(parsed.data.yearlyPrice),
      },
      select: { id: true, code: true, name: true, monthlyPrice: true, yearlyPrice: true, currency: true, updatedAt: true },
    });
    await tx.platformAuditLog.create({ data: {
      actorUserId: req.userId!, action: "PLAN_PRICING_PUBLISHED", entityType: "SUBSCRIPTION_PLAN",
      entityId: existing.id, reason: parsed.data.reason,
      metadata: {
        planCode: existing.code, planName: existing.name, currency: existing.currency,
        before: { monthlyPrice: existing.monthlyPrice?.toString() ?? null, yearlyPrice: existing.yearlyPrice?.toString() ?? null },
        after: { monthlyPrice: plan.monthlyPrice?.toString() ?? null, yearlyPrice: plan.yearlyPrice?.toString() ?? null },
      },
    } });
    return plan;
  });
  return res.json({ success: true, plan: { ...updated, monthlyPrice: updated.monthlyPrice?.toString() ?? null, yearlyPrice: updated.yearlyPrice?.toString() ?? null } });
}));

const platformSubscriptionUpdateSchema = z.object({
  planId: z.string().trim().min(1).optional(),
  status: z.enum(["ACTIVE", "TRIALING", "PAST_DUE", "CANCELED", "EXPIRED"]).optional(),
  billingInterval: z.enum(["MONTHLY", "YEARLY"]).optional(),
  trialEndsAt: z.string().datetime().nullable().optional(),
  reason: z.string().trim().min(5).max(1000),
}).refine(data => Object.keys(data).some(key => key !== "reason"), { message: "Provide at least one subscription field to update." });

app.post("/api/platform/subscriptions/:id/remind", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const subscription = await prisma.organizationSubscription.findUnique({
    where: { id: req.params.id },
    include: { plan: { select: { name: true } }, organization: { include: { billingProfile: true, memberships: { where: { role: { in: ["OWNER", "ADMIN"] } }, include: { user: true } } } } },
  });
  if (!subscription) return res.status(404).json({ success: false, message: "Subscription not found." });
  const phoneNumber = subscription.organization.billingProfile?.billingPhone || "";
  const primary = subscription.organization.memberships[0]?.user;
  const billingEmail = subscription.organization.billingProfile?.billingEmail || primary?.email || "";
  const recipientName = subscription.organization.billingProfile?.billingContactName || primary?.name || "there";
  const endDate = subscription.currentPeriodEnd;
  const title = "Nexora subscription renewal reminder";
  const message = endDate
    ? `Your ${subscription.plan.name} subscription for ${subscription.organization.name} is due to end on ${endDate.toLocaleDateString("en-KE")}. Please renew to keep your paid features. If it expires without renewal, a 7-day grace period applies before your workspace moves to the Free plan. Your data remains preserved.`
    : "Your organization is currently on a plan without a scheduled paid-period expiry.";
  const emailResult = billingEmail ? await sendNotificationEmail({ to: billingEmail, recipientName, organizationName: subscription.organization.name, title, message }) : { status: "failed" as const, reason: "No billing or administrator email is available." };
  await prisma.platformAuditLog.create({ data: { actorUserId: req.userId!, action: "SUBSCRIPTION_RENEWAL_REMINDER_SENT", entityType: "SUBSCRIPTION", entityId: subscription.id, reason: "Manual renewal reminder from platform administration.", metadata: { organizationId: subscription.organizationId, emailStatus: emailResult.status, phoneAvailable: Boolean(phoneNumber) } } });
  return res.json({ success: true, emailStatus: emailResult.status, emailError: emailResult.reason ?? null, phoneNumber, message, organizationName: subscription.organization.name });
}));

app.get("/api/platform/subscriptions", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
  const pageValue = Number(req.query.page ?? 1);
  const limitValue = Number(req.query.limit ?? 25);
  const page = Number.isInteger(pageValue) ? Math.max(1, Math.min(pageValue, 10000)) : 1;
  const take = Number.isInteger(limitValue) ? Math.max(1, Math.min(limitValue, 100)) : 25;
  const where = search ? { organization: { OR: [
    { name: { contains: search, mode: "insensitive" as const } },
    { slug: { contains: search, mode: "insensitive" as const } },
  ] } } : undefined;
  const [total, records] = await Promise.all([
    prisma.organizationSubscription.count({ where }),
    prisma.organizationSubscription.findMany({
      where, orderBy: { updatedAt: "desc" }, skip: (page - 1) * take, take,
      select: {
        id: true, status: true, billingInterval: true, isGrandfathered: true, startedAt: true,
        currentPeriodStart: true, currentPeriodEnd: true, trialEndsAt: true, canceledAt: true, updatedAt: true,
        organization: { select: { id: true, name: true, slug: true, isSuspended: true, billingProfile: { select: { billingEmail: true, billingPhone: true, billingContactName: true } }, memberships: { where: { role: { in: ["OWNER", "ADMIN"] } }, select: { user: { select: { name: true, email: true } } } } } },
        plan: { select: { id: true, code: true, name: true, monthlyPrice: true, yearlyPrice: true, currency: true } },
      },
    }),
  ]);
  return res.json({
    success: true,
    subscriptions: records.map(item => ({
      ...item, plan: { ...item.plan, monthlyPrice: item.plan.monthlyPrice?.toString() ?? null, yearlyPrice: item.plan.yearlyPrice?.toString() ?? null },
    })),
    pagination: { page, limit: take, total, pages: Math.max(1, Math.ceil(total / take)) },
  });
}));

app.patch("/api/platform/subscriptions/:id", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = platformSubscriptionUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide a valid subscription update and a reason of at least 5 characters." });
  const { reason, ...changes } = parsed.data;
  const existing = await prisma.organizationSubscription.findUnique({
    where: { id: req.params.id },
    select: { id: true, organizationId: true, status: true, billingInterval: true, planId: true, trialEndsAt: true, plan: { select: { code: true } }, organization: { select: { name: true } } },
  });
  if (!existing) return res.status(404).json({ success: false, message: "Subscription not found." });
  if (changes.planId) {
    const plan = await prisma.subscriptionPlan.findUnique({ where: { id: changes.planId }, select: { id: true, isActive: true } });
    if (!plan) return res.status(404).json({ success: false, message: "Selected plan was not found." });
    if (!plan.isActive) return res.status(400).json({ success: false, message: "An inactive plan cannot be assigned." });
  }
  const updated = await prisma.$transaction(async tx => {
    const subscription = await tx.organizationSubscription.update({
      where: { id: existing.id },
      data: {
        ...(changes.planId ? { planId: changes.planId } : {}),
        ...(changes.status ? { status: changes.status, canceledAt: changes.status === "CANCELED" ? new Date() : null } : {}),
        ...(changes.billingInterval ? { billingInterval: changes.billingInterval } : {}),
        ...(changes.trialEndsAt !== undefined ? { trialEndsAt: changes.trialEndsAt ? new Date(changes.trialEndsAt) : null } : {}),
      },
      select: { id: true, status: true, billingInterval: true, planId: true, trialEndsAt: true, organization: { select: { name: true } }, plan: { select: { code: true, name: true } } },
    });
    await tx.platformAuditLog.create({ data: {
      actorUserId: req.userId!, action: "SUBSCRIPTION_UPDATED", entityType: "SUBSCRIPTION",
      entityId: existing.id, reason,
      metadata: {
        organizationId: existing.organizationId, organizationName: existing.organization.name,
        before: { status: existing.status, billingInterval: existing.billingInterval, planCode: existing.plan.code, trialEndsAt: existing.trialEndsAt },
        after: { status: subscription.status, billingInterval: subscription.billingInterval, planCode: subscription.plan.code, trialEndsAt: subscription.trialEndsAt },
      },
    } });
    return subscription;
  });
  return res.json({ success: true, subscription: updated });
}));

app.get("/api/platform/analytics", requireAuth, requirePlatformAdmin, asyncRoute(async (_req, res) => {
  const now = new Date();
  const since = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const [organizations, users, employees, suspendedOrganizations, suspendedUsers, newOrganizations, newUsers, subscriptionGroups, planGroups, activeSubscriptions, settledPayments, openInvoices, plans] = await Promise.all([
    prisma.organization.count(), prisma.user.count(), prisma.employee.count(),
    prisma.organization.count({ where: { isSuspended: true } }), prisma.user.count({ where: { isSuspended: true } }),
    prisma.organization.count({ where: { createdAt: { gte: since } } }), prisma.user.count({ where: { createdAt: { gte: since } } }),
    prisma.organizationSubscription.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.organizationSubscription.groupBy({ by: ["planId"], _count: { _all: true } }),
    prisma.organizationSubscription.findMany({ where: { status: "ACTIVE", OR: [{ currentPeriodEnd: null }, { currentPeriodEnd: { gt: now } }] }, include: { plan: { select: { monthlyPrice: true, yearlyPrice: true, currency: true } } } }),
    prisma.paymentRecord.findMany({ where: { status: "SUCCEEDED", createdAt: { gte: since } }, select: { amount: true, currency: true } }),
    prisma.invoice.findMany({ where: { status: "OPEN" }, select: { total: true, currency: true, dueDate: true, payments: { where: { status: "SUCCEEDED" }, select: { amount: true } } } }),
    prisma.subscriptionPlan.findMany({ select: { id: true, code: true, name: true } }),
  ]);
  const sumByCurrency = (rows: Array<{ currency: string; amount: any }>) => {
    const totals = new Map<string, number>();
    for (const row of rows) totals.set(row.currency, (totals.get(row.currency) ?? 0) + Number(row.amount));
    return [...totals.entries()].map(([currency, amount]) => ({ currency, amount: Math.round(amount * 100) / 100 }));
  };
  const mrrRows = activeSubscriptions.map(subscription => ({
    currency: subscription.plan.currency,
    amount: Number(subscription.billingInterval === "YEARLY" ? subscription.plan.yearlyPrice ?? 0 : subscription.plan.monthlyPrice ?? 0) / (subscription.billingInterval === "YEARLY" ? 12 : 1),
  }));
  const mrrByCurrency = sumByCurrency(mrrRows);
  const collected30dByCurrency = sumByCurrency(settledPayments.map(payment => ({ currency: payment.currency, amount: payment.amount })));
  const invoiceBalances = openInvoices.map(invoice => ({ currency: invoice.currency, amount: Math.max(0, Number(invoice.total) - invoice.payments.reduce((sum, payment) => sum + Number(payment.amount), 0)) }));
  const outstandingByCurrency = sumByCurrency(invoiceBalances);
  const overdueByCurrency = sumByCurrency(openInvoices.filter(invoice => invoice.dueDate < now).map(invoice => ({ currency: invoice.currency, amount: Math.max(0, Number(invoice.total) - invoice.payments.reduce((sum, payment) => sum + Number(payment.amount), 0)) })));
  return res.json({ success: true, generatedAt: now, periodDays: 30,
    totals: { organizations, users, employees, suspendedOrganizations, suspendedUsers, newOrganizations, newUsers },
    revenue: {
      mrrByCurrency,
      arrByCurrency: mrrByCurrency.map(item => ({ currency: item.currency, amount: Math.round(item.amount * 1200) / 100 })),
      collected30dByCurrency,
      outstandingByCurrency,
      overdueByCurrency,
    },
    subscriptionsByStatus: subscriptionGroups.map(item => ({ status: item.status, count: item._count._all })),
    subscriptionsByPlan: planGroups.map(item => ({ plan: plans.find(plan => plan.id === item.planId)?.name ?? "Unknown plan", code: plans.find(plan => plan.id === item.planId)?.code ?? "unknown", count: item._count._all })),
  });
}));

app.get("/api/platform/health", requireAuth, requirePlatformAdmin, asyncRoute(async (_req, res) => {
  const checkedAt = new Date();
  let database: "connected" | "unavailable" = "connected";
  try { await prisma.$queryRaw`SELECT 1`; } catch { database = "unavailable"; }
  const healthy = database === "connected";
  return res.status(healthy ? 200 : 503).json({ success: healthy, status: healthy ? "operational" : "degraded",
    checkedAt, uptimeSeconds: Math.floor(process.uptime()), database, api: "online", node: process.version,
  });
}));

app.get("/api/platform/audit-logs", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const entityType = typeof req.query.entityType === "string" ? req.query.entityType.trim().toUpperCase().slice(0, 40) : "";
  const action = typeof req.query.action === "string" ? req.query.action.trim().toUpperCase().slice(0, 60) : "";
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
  const logs = await prisma.platformAuditLog.findMany({
    where: {
      ...(entityType ? { entityType } : {}),
      ...(action ? { action: { contains: action, mode: "insensitive" as const } } : {}),
      ...(search ? { OR: [
        { entityId: { contains: search, mode: "insensitive" as const } },
        { reason: { contains: search, mode: "insensitive" as const } },
        { actorUserId: { contains: search, mode: "insensitive" as const } },
      ] } : {}),
    },
    orderBy: { createdAt: "desc" }, take: 100,
  });
  return res.json({ success: true, logs });
}));


const billingProfileSchema = z.object({
  legalName: z.string().trim().min(2).max(180),
  billingEmail: z.string().trim().email().max(254),
  billingPhone: z.string().trim().max(40).default(""),
  address: z.string().trim().max(500).default(""),
  taxPin: z.string().trim().max(40).default(""),
  billingContactName: z.string().trim().max(180).default(""),
});

const canManageBilling = (role?: MembershipRole) => !!role && (["OWNER", "ADMIN"].includes(role));

app.get("/api/billing/profile", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can view billing details." });
  const profile = await prisma.billingProfile.findUnique({ where: { organizationId: req.organizationId! } });
  return res.json({ success: true, profile });
}));

app.put("/api/billing/profile", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can update billing details." });
  const parsed = billingProfileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter a valid legal name and billing email. Check the remaining billing details." });
  const profile = await prisma.$transaction(async tx => {
    const saved = await tx.billingProfile.upsert({
      where: { organizationId: req.organizationId! },
      create: { organizationId: req.organizationId!, ...parsed.data },
      update: parsed.data,
    });
    await tx.auditLog.create({ data: {
      organizationId: req.organizationId!, userId: req.userId!, action: "BILLING_PROFILE_UPDATED",
      entityType: "BillingProfile", entityId: saved.id,
    } });
    return saved;
  });
  return res.json({ success: true, profile });
}));

app.get("/api/billing/invoices", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can view invoices." });
  const invoices = await prisma.invoice.findMany({
    where: { organizationId: req.organizationId! },
    orderBy: { issueDate: "desc" }, take: 100,
    include: { payments: { orderBy: { createdAt: "desc" }, select: {
      id: true, provider: true, status: true, amount: true, currency: true, providerReference: true, metadata: true, createdAt: true,
    } } },
  });
  return res.json({ success: true, invoices: invoices.map(invoice => ({
    ...invoice, subtotal: invoice.subtotal.toString(), taxAmount: invoice.taxAmount.toString(), total: invoice.total.toString(),
    payments: invoice.payments.map(payment => ({ ...payment, amount: payment.amount.toString() })),
    status: invoice.status === "OPEN" && invoice.dueDate < new Date() ? "OVERDUE" : invoice.status,
  })) });
}));


function pesapalApiBaseUrl() {
  const environment = (process.env.PESAPAL_ENVIRONMENT ?? "sandbox").trim().toLowerCase();
  if (environment !== "sandbox" && environment !== "production") throw new Error("PESAPAL_ENVIRONMENT must be sandbox or production.");
  return environment === "production" ? "https://pay.pesapal.com/v3" : "https://cybqa.pesapal.com/pesapalv3";
}

async function pesapalAccessToken() {
  const consumerKey = process.env.PESAPAL_CONSUMER_KEY ?? "";
  const consumerSecret = process.env.PESAPAL_CONSUMER_SECRET ?? "";
  if (!consumerKey || !consumerSecret) throw new Error("Pesapal credentials are not configured.");
  const response = await fetch(pesapalApiBaseUrl() + "/api/Auth/RequestToken", {
    method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ consumer_key: consumerKey, consumer_secret: consumerSecret }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || typeof body?.token !== "string" || body.token.length < 20) throw new Error("Pesapal authentication failed.");
  return body.token as string;
}

async function pesapalTransactionStatus(trackingId: string) {
  const token = await pesapalAccessToken();
  const url = new URL(pesapalApiBaseUrl() + "/api/Transactions/GetTransactionStatus");
  url.searchParams.set("orderTrackingId", trackingId);
  const response = await fetch(url, { headers: { Authorization: "Bearer " + token, Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || String(body.status ?? "") !== "200") throw new Error("Pesapal transaction status is temporarily unavailable.");
  return body;
}

async function settlePesapalPayment(payment: any, status: any) {
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {};
  const trackingId = String(metadata.order_tracking_id ?? "");
  const expectedReference = String(payment.providerReference ?? "");
  const code = Number(status?.status_code);

  // Pesapal can return status_code 0 with only a Pending Payment error and no amount details.
  // Treat that as an unsettled order, not as a payment-data mismatch.
  if (code === 0 && String(status?.error?.message ?? "").toLowerCase().includes("pending")) {
    return { confirmed: false, pending: true, state: "PENDING" };
  }

  const actualAmount = Number(status?.amount);
  const expectedAmount = Number(payment.amount);
  const sameAmount = Number.isFinite(actualAmount) && Math.round(actualAmount * 100) === Math.round(expectedAmount * 100);
  const sameCurrency = String(status?.currency ?? "").toUpperCase() === String(payment.currency).toUpperCase();
  if (!trackingId || status?.order_tracking_id !== trackingId ||
      status?.merchant_reference !== expectedReference || !sameAmount || !sameCurrency) {
    await prisma.auditLog.create({ data: {
      organizationId: payment.organizationId, action: "PESAPAL_PAYMENT_VALIDATION_FAILED",
      entityType: "PaymentRecord", entityId: payment.id,
      metadata: { reason: "PROVIDER_DETAILS_MISMATCH", trackingIdPresent: Boolean(trackingId), referenceMatched: status?.merchant_reference === expectedReference, amountMatched: sameAmount, currencyMatched: sameCurrency },
    } });
    return { confirmed: false, mismatch: true, state: "REFERENCE_OR_AMOUNT_MISMATCH" };
  }

  if (code === 3) {
    await prisma.$transaction(async tx => {
      const changed = await tx.paymentRecord.updateMany({
        where: { id: payment.id, status: { in: ["PENDING", "SUCCEEDED"] } },
        data: { status: "REFUNDED", notes: "Pesapal independently confirmed that this payment was reversed.", metadata: { ...metadata, provider: "PESAPAL", provider_state: "REVERSED", payment_method: String(status.payment_method ?? "").slice(0, 60), reversed_at: new Date().toISOString() } as any },
      });
      if (changed.count && payment.status === "SUCCEEDED" && payment.invoice) {
        await tx.invoice.updateMany({ where: { id: payment.invoiceId, status: "PAID" }, data: { status: "OPEN", paidAt: null } });
        await tx.organizationSubscription.updateMany({
          where: { id: payment.invoice.subscriptionId, status: "ACTIVE", currentPeriodStart: payment.invoice.periodStart, currentPeriodEnd: payment.invoice.periodEnd },
          data: { status: "PAST_DUE" },
        });
        await tx.auditLog.create({ data: { organizationId: payment.organizationId, action: "PESAPAL_PAYMENT_REVERSED", entityType: "Invoice", entityId: payment.invoiceId, metadata: { paymentId: payment.id, merchantReference: expectedReference, orderTrackingId: trackingId } } });
      }
    });
    return { confirmed: false, failed: true, reversed: true, state: "REVERSED" };
  }

  if (code === 2) {
    await prisma.paymentRecord.updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: { status: "FAILED", notes: "Pesapal confirmed that the transaction failed.", metadata: { ...metadata, provider: "PESAPAL", provider_state: "FAILED", payment_method: String(status.payment_method ?? "").slice(0, 60) } as any },
    });
    return { confirmed: false, failed: true, state: "FAILED" };
  }
  if (code !== 1) return { confirmed: false, pending: true, state: String(status?.payment_status_description ?? "PENDING").toUpperCase() };
  if (payment.status === "SUCCEEDED") return { confirmed: true, duplicate: true, state: "SUCCESS" };
  if (payment.status === "REFUNDED") return { confirmed: false, reversed: true, state: "REVERSED" };

  try {
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${payment.invoiceId})) IS NULL AS locked`;
      const currentInvoice = await tx.invoice.findFirst({ where: { id: payment.invoiceId, organizationId: payment.organizationId, status: "OPEN" } });
      if (!currentInvoice) throw new Error("PESAPAL_INVOICE_NOT_OPEN");
      const claimed = await tx.paymentRecord.updateMany({
        where: { id: payment.id, provider: "PESAPAL", status: "PENDING" },
        data: { status: "SUCCEEDED", notes: "Pesapal transaction status independently verified as completed.", metadata: { ...metadata, provider: "PESAPAL", provider_state: "COMPLETED", confirmation_code: String(status.confirmation_code ?? "").slice(0, 100), payment_method: String(status.payment_method ?? "").slice(0, 60), verified_at: new Date().toISOString() } as any },
      });
      if (claimed.count !== 1) {
        const latest = await tx.paymentRecord.findUnique({ where: { id: payment.id }, select: { status: true } });
        if (latest?.status === "SUCCEEDED") return;
        throw new Error("PESAPAL_PAYMENT_NOT_PENDING");
      }
      const invoiceClaim = await tx.invoice.updateMany({ where: { id: payment.invoiceId, organizationId: payment.organizationId, status: "OPEN" }, data: { status: "PAID", paidAt: new Date() } });
      if (invoiceClaim.count !== 1) throw new Error("PESAPAL_INVOICE_NOT_OPEN");
      await tx.organizationSubscription.update({
        where: { id: currentInvoice.subscriptionId },
        data: { planId: currentInvoice.planId, billingInterval: currentInvoice.billingInterval, status: "ACTIVE", currentPeriodStart: currentInvoice.periodStart, currentPeriodEnd: currentInvoice.periodEnd, canceledAt: null, cancelAtPeriodEnd: false, pendingPlanId: null },
      });
      await tx.auditLog.create({ data: { organizationId: payment.organizationId, action: "PESAPAL_PAYMENT_CONFIRMED", entityType: "Invoice", entityId: payment.invoiceId, metadata: { paymentId: payment.id, merchantReference: expectedReference, orderTrackingId: trackingId, paymentMethod: String(status.payment_method ?? "").slice(0, 60) } } });
    });
  } catch (error) {
    if (error instanceof Error && error.message === "PESAPAL_INVOICE_NOT_OPEN") return { confirmed: false, mismatch: true, state: "INVOICE_NOT_OPEN" };
    throw error;
  }
  return { confirmed: true, state: "SUCCESS" };
}

function darajaApiBaseUrl() {
  const environment = (process.env.MPESA_ENVIRONMENT ?? "sandbox").trim().toLowerCase();
  if (environment !== "sandbox" && environment !== "production") {
    throw new Error("MPESA_ENVIRONMENT must be either sandbox or production.");
  }
  return environment === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";
}

function darajaCallbackUrl() {
  const configured = process.env.MPESA_CALLBACK_URL ??
    `${(process.env.PUBLIC_API_URL ?? "https://nexora-api-hs9r.onrender.com").replace(/\/+$/, "")}/api/webhooks/daraja`;
  const parsed = new URL(configured);
  const callbackPath = parsed.pathname.endsWith("/") ? parsed.pathname.slice(0, -1) : parsed.pathname;
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || callbackPath !== "/api/webhooks/daraja" ||
      ["localhost", "127.0.0.1"].includes(parsed.hostname.toLowerCase())) {
    throw new Error("MPESA_CALLBACK_URL must be a public HTTPS URL ending in /api/webhooks/daraja.");
  }
  return parsed.toString();
}

async function darajaAccessToken() {
  const baseUrl = darajaApiBaseUrl();
  const consumerKey = process.env.MPESA_CONSUMER_KEY ?? "";
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET ?? "";
  if (!consumerKey || !consumerSecret) throw new Error("Daraja consumer credentials are not configured.");
  const credentials = Buffer.from(consumerKey + ":" + consumerSecret).toString("base64");
  const response = await fetch(`${baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: "Basic " + credentials, Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || typeof body?.access_token !== "string") throw new Error("Daraja authentication failed.");
  return body.access_token as string;
}

function darajaTimestamp() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date());
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? "";
  return part("year") + part("month") + part("day") + part("hour") + part("minute") + part("second");
}

function darajaPassword(shortcode: string, passkey: string, timestamp: string) {
  return Buffer.from(shortcode + passkey + timestamp).toString("base64");
}

async function queryDarajaStk(checkoutRequestId: string) {
  const shortcode = process.env.MPESA_BUSINESS_SHORTCODE ?? "";
  const passkey = process.env.MPESA_PASSKEY ?? "";
  if (!shortcode || !passkey) throw new Error("Daraja business shortcode or passkey is not configured.");
  const token = await darajaAccessToken();
  const timestamp = darajaTimestamp();
  const response = await fetch(`${darajaApiBaseUrl()}/mpesa/stkpushquery/v1/query`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: darajaPassword(shortcode, passkey, timestamp),
      Timestamp: timestamp,
      CheckoutRequestID: checkoutRequestId,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => null);
  return { response, body };
}

async function settleDarajaPayment(payment: any, queryBody: any, callbackMeta?: Record<string, unknown>) {
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {};
  const checkoutId = String(metadata.checkout_request_id ?? "");
  if (!checkoutId || queryBody?.CheckoutRequestID !== checkoutId) {
    return { confirmed: false, mismatch: true, state: "REFERENCE_MISMATCH" };
  }
  const resultCode = queryBody?.ResultCode;
  if (String(resultCode) !== "0") {
    if (resultCode !== undefined && resultCode !== null && String(resultCode) !== "") {
      await prisma.paymentRecord.updateMany({
        where: { id: payment.id, status: "PENDING" },
        data: { status: "FAILED", notes: "Safaricom Daraja confirmed that the STK Push did not complete.", metadata: { ...metadata, provider_state: "FAILED", result_code: String(resultCode), result_description: String(queryBody?.ResultDesc ?? "").slice(0, 240) } as any },
      });
      return { confirmed: false, failed: true, state: "FAILED" };
    }
    return { confirmed: false, pending: true, state: "PENDING" };
  }
  const callbackAmount = callbackMeta?.Amount;
  if (callbackAmount !== undefined && Number(callbackAmount) !== Number(payment.amount)) {
    await prisma.auditLog.create({ data: {
      organizationId: payment.organizationId, action: "DARAJA_PAYMENT_VALIDATION_FAILED",
      entityType: "PaymentRecord", entityId: payment.id,
      metadata: { reason: "AMOUNT_MISMATCH", receivedAmount: String(callbackAmount) },
    } });
    return { confirmed: false, mismatch: true, state: "AMOUNT_MISMATCH" };
  }
  const callbackPhone = callbackMeta?.PhoneNumber;
  if (callbackPhone !== undefined && metadata.phone_hash && hashToken(String(callbackPhone)) !== metadata.phone_hash) {
    await prisma.auditLog.create({ data: {
      organizationId: payment.organizationId, action: "DARAJA_PAYMENT_VALIDATION_FAILED",
      entityType: "PaymentRecord", entityId: payment.id,
      metadata: { reason: "PHONE_MISMATCH" },
    } });
    return { confirmed: false, mismatch: true, state: "PHONE_MISMATCH" };
  }
  if (payment.status === "SUCCEEDED") return { confirmed: true, duplicate: true, state: "SUCCESS" };
  const receipt = typeof callbackMeta?.MpesaReceiptNumber === "string" ? callbackMeta.MpesaReceiptNumber : null;
  await prisma.$transaction(async tx => {
    const claimed = await tx.paymentRecord.updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: {
        status: "SUCCEEDED",
        notes: "Safaricom Daraja verified the M-Pesa STK Push payment.",
        metadata: { ...metadata, provider: "DARAJA", provider_state: "SUCCESS", mpesa_receipt: receipt, result_code: "0", result_description: String(queryBody?.ResultDesc ?? "The service request is processed successfully.") } as any,
      },
    });
    if (claimed.count !== 1) return;
    const invoiceClaim = await tx.invoice.updateMany({
      where: { id: payment.invoiceId, status: "OPEN" },
      data: { status: "PAID", paidAt: new Date() },
    });
    if (invoiceClaim.count === 1) {
      await tx.organizationSubscription.update({
        where: { id: payment.invoice.subscriptionId },
        data: {
          planId: payment.invoice.planId,
          billingInterval: payment.invoice.billingInterval,
          status: "ACTIVE",
          currentPeriodStart: payment.invoice.periodStart,
          currentPeriodEnd: payment.invoice.periodEnd,
          canceledAt: null,
          cancelAtPeriodEnd: false,
          pendingPlanId: null,
        },
      });
      await tx.auditLog.create({ data: {
        organizationId: payment.organizationId,
        action: "DARAJA_PAYMENT_CONFIRMED",
        entityType: "Invoice", entityId: payment.invoiceId,
        metadata: { paymentId: payment.id, invoiceNumber: payment.invoice.invoiceNumber, checkoutRequestId: checkoutId, mpesaReceipt: receipt },
      } });
    } else {
      await tx.auditLog.create({ data: {
        organizationId: payment.organizationId,
        action: "DARAJA_PAYMENT_REQUIRES_REVIEW",
        entityType: "Invoice", entityId: payment.invoiceId,
        metadata: { paymentId: payment.id, invoiceNumber: payment.invoice.invoiceNumber, checkoutRequestId: checkoutId },
      } });
    }
  });
  const finalInvoice = await prisma.invoice.findUnique({ where: { id: payment.invoiceId }, select: { status: true } });
  return finalInvoice?.status === "PAID"
    ? { confirmed: true, state: "SUCCESS" }
    : { confirmed: false, mismatch: true, state: "REVIEW_REQUIRED" };
}

app.post("/api/billing/invoices/:id/reconcile", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can reconcile subscription payments." });
  const invoice = await prisma.invoice.findFirst({
    where: { id: req.params.id, organizationId: req.organizationId! },
    include: { payments: { where: { provider: "MPESA", status: "PENDING" }, orderBy: { createdAt: "desc" }, take: 1 } },
  });
  if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found in this workspace." });
  if (invoice.status === "PAID") return res.json({ success: true, state: "SUCCESS", alreadyPaid: true });
  const payment = invoice.payments[0];
  if (!payment) return res.status(404).json({ success: false, message: "There is no pending M-Pesa payment to reconcile." });
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {};

  if (metadata.provider === "DARAJA") {
    const checkoutId = typeof metadata.checkout_request_id === "string" ? metadata.checkout_request_id : "";
    if (!checkoutId) return res.status(409).json({ success: false, code: "DARAJA_REFERENCE_MISSING", message: "Daraja has not returned a checkout reference. Do not retry; support review is required." });
    let query;
    try { query = await queryDarajaStk(checkoutId); }
    catch { return res.status(503).json({ success: false, message: "Safaricom could not be reached. The payment remains pending; do not start another request." }); }
    if (!query.response.ok || !query.body || String(query.body.ResponseCode ?? "") !== "0") {
      return res.status(503).json({ success: false, message: "Safaricom could not confirm this payment yet. The invoice remains pending." });
    }
    const result = await settleDarajaPayment({ ...payment, invoice }, query.body);
    if (result.confirmed) return res.json({ success: true, state: result.state, confirmed: true });
    if (result.failed) return res.json({ success: true, state: result.state, failed: true });
    if (result.mismatch) return res.status(409).json({ success: false, state: result.state, message: "Daraja returned details that do not match this payment. Support review is required." });
    return res.json({ success: true, state: result.state, pending: true });
  }

  return res.status(409).json({
    success: false,
    code: "LEGACY_PROVIDER_RECONCILIATION_REQUIRED",
    message: "This payment belongs to a retired payment integration and cannot be checked through Daraja. Close the unpaid legacy invoice before creating a fresh Daraja invoice.",
  });
}));

app.post("/api/billing/invoices/:id/close-legacy", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can close legacy invoices." });
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${req.params.id})) IS NULL AS locked`;
    const invoice = await tx.invoice.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! }, include: { payments: { orderBy: { createdAt: "desc" } } } });
    if (!invoice) return { error: "NOT_FOUND" as const };
    if (invoice.status === "PAID") return { error: "ALREADY_PAID" as const };
    if (invoice.status === "VOID") return { closed: true as const, alreadyClosed: true };
    if (invoice.payments.some(payment => payment.status === "SUCCEEDED")) return { error: "PAYMENT_SUCCEEDED" as const };
    if (invoice.payments.some(payment => { const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {}; return ["DARAJA", "PESAPAL"].includes(String(metadata.provider ?? "")) && payment.status !== "FAILED"; })) return { error: "DARAJA_ATTEMPT_EXISTS" as const };
    await tx.paymentRecord.updateMany({ where: { invoiceId: invoice.id, status: "PENDING" }, data: { status: "FAILED", notes: "Legacy payment attempt closed by workspace owner before switching to Safaricom Daraja." } });
    await tx.invoice.update({ where: { id: invoice.id }, data: { status: "VOID" } });
    await tx.auditLog.create({ data: { organizationId: invoice.organizationId, userId: req.userId!, action: "LEGACY_INVOICE_CLOSED_FOR_DARAJA", entityType: "Invoice", entityId: invoice.id, metadata: { invoiceNumber: invoice.invoiceNumber, paymentRecordsClosed: invoice.payments.filter(payment => payment.status === "PENDING").length } } });
    return { closed: true as const, alreadyClosed: false };
  });
  if ("error" in result) {
    if (result.error === "NOT_FOUND") return res.status(404).json({ success: false, message: "Invoice not found in this workspace." });
    if (result.error === "ALREADY_PAID" || result.error === "PAYMENT_SUCCEEDED") return res.status(409).json({ success: false, message: "A paid invoice cannot be closed. Its verified payment must be preserved." });
    if (result.error === "DARAJA_ATTEMPT_EXISTS") return res.status(409).json({ success: false, message: "This invoice has a pending provider payment. Reconcile it before taking any other action." });
  }
  return res.json({ success: true, closed: true, alreadyClosed: result.alreadyClosed, message: "The unpaid legacy invoice is closed. You can now issue a fresh invoice and pay through Safaricom Daraja." });
}));
function addBillingPeriod(start: Date, interval: "MONTHLY" | "YEARLY") {
  const end = new Date(start);
  const originalDay = end.getUTCDate();
  end.setUTCDate(1);
  if (interval === "MONTHLY") end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCFullYear(end.getUTCFullYear() + 1);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(originalDay, lastDay));
  return end;
}

app.post("/api/billing/invoices", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can request invoices." });
  const request = z.object({
    planId: z.string().trim().min(1).optional(),
    billingInterval: z.enum(["MONTHLY", "YEARLY"]).optional(),
  }).safeParse(req.body ?? {});
  if (!request.success) return res.status(400).json({ success: false, message: "Choose a valid subscription plan and billing interval." });

  const [subscription, profile] = await Promise.all([
    prisma.organizationSubscription.findUnique({ where: { organizationId: req.organizationId! }, include: { plan: true } }),
    prisma.billingProfile.findUnique({ where: { organizationId: req.organizationId! } }),
  ]);
  if (!subscription) return res.status(503).json({ success: false, message: "A verified subscription is required before an invoice can be issued." });
  if (!profile) return res.status(400).json({ success: false, code: "BILLING_PROFILE_REQUIRED", message: "Save your company billing details before requesting an invoice." });
  // Canceled and expired workspaces may still renew. Billing recovery remains available
  // while workspace writes are restricted by the subscription middleware.

  if (subscription.cancelAtPeriodEnd) return res.status(409).json({ success: false, code: "CANCELLATION_SCHEDULED", message: "Resume your subscription before requesting a renewal invoice." });
  const targetPlan = request.data.planId
    ? await prisma.subscriptionPlan.findFirst({ where: { id: request.data.planId, isActive: true } })
    : subscription.pendingPlanId
      ? await prisma.subscriptionPlan.findUnique({ where: { id: subscription.pendingPlanId } })
      : subscription.plan;
  if (!targetPlan) return res.status(404).json({ success: false, message: "The selected subscription plan is unavailable." });
  const isScheduledDowngrade = targetPlan.id === subscription.pendingPlanId;
  if (isScheduledDowngrade && subscription.currentPeriodEnd && subscription.currentPeriodEnd > new Date()) return res.status(409).json({ success: false, code: "DOWNGRADE_RENEWAL_NOT_DUE", message: "The downgrade renewal invoice becomes available when the current paid period ends. Your existing plan remains active until then." });
  if (targetPlan.sortOrder < subscription.plan.sortOrder && !isScheduledDowngrade) return res.status(409).json({ success: false, code: "DOWNGRADE_REQUIRES_SCHEDULE", message: "Schedule a downgrade from subscription settings so it takes effect at the end of the paid period." });

  const billingInterval = request.data.billingInterval ?? subscription.billingInterval;
  const amount = billingInterval === "YEARLY" ? targetPlan.yearlyPrice : targetPlan.monthlyPrice;
  if (billingInterval === "YEARLY" && targetPlan.yearlyPrice === null) {
    return res.status(400).json({ success: false, message: "Annual billing is not available for this plan. Choose monthly billing." });
  }
  if (!amount || Number(amount) <= 0) return res.status(400).json({ success: false, message: "The selected plan does not require a paid invoice." });

  if (!subscription.isGrandfathered && targetPlan.maxEmployees !== null) {
    const employeeCount = await prisma.employee.count({ where: { organizationId: req.organizationId!, status: { not: "TERMINATED" } } });
    if (employeeCount > targetPlan.maxEmployees) {
      return res.status(409).json({
        success: false, code: "PLAN_CAPACITY_TOO_LOW",
        message: `This workspace has ${employeeCount} employees, which exceeds the selected plan's ${targetPlan.maxEmployees}-employee limit.`,
      });
    }
  }

  const openInvoice = await prisma.invoice.findFirst({
    where: { organizationId: req.organizationId!, status: "OPEN" },
    include: { payments: { orderBy: { createdAt: "desc" } } },
    orderBy: { createdAt: "desc" },
  });
  if (openInvoice) {
    if (openInvoice.planId === targetPlan.id && openInvoice.billingInterval === billingInterval) {
      return res.json({ success: true, invoice: { ...openInvoice, subtotal: openInvoice.subtotal.toString(), taxAmount: openInvoice.taxAmount.toString(), total: openInvoice.total.toString(), payments: openInvoice.payments.map(payment => ({ ...payment, amount: payment.amount.toString() })) }, existing: true });
    }
    return res.status(409).json({ success: false, code: "OPEN_INVOICE_EXISTS", message: "Settle or resolve the existing open invoice before requesting another plan change." });
  }

  const now = new Date();
  const isPlanChange = targetPlan.id !== subscription.planId;
  const periodStart = isPlanChange && !isScheduledDowngrade
    ? now
    : subscription.currentPeriodEnd && subscription.currentPeriodEnd > now
      ? subscription.currentPeriodEnd
      : now;
  const periodEnd = addBillingPeriod(periodStart, billingInterval);
  const existing = await prisma.invoice.findFirst({
    where: { organizationId: req.organizationId!, periodStart, periodEnd, status: { not: "VOID" } },
    include: { payments: true },
  });
  if (existing) return res.json({ success: true, invoice: { ...existing, subtotal: existing.subtotal.toString(), taxAmount: existing.taxAmount.toString(), total: existing.total.toString(), payments: existing.payments.map(payment => ({ ...payment, amount: payment.amount.toString() })) }, existing: true });

  const invoice = await prisma.invoice.create({
    data: {
      organizationId: req.organizationId!, subscriptionId: subscription.id, planId: targetPlan.id, billingInterval,
      invoiceNumber: `NX-${now.toISOString().slice(0,10).replace(/-/g,"")}-${randomUUID().slice(0,8).toUpperCase()}`,
      currency: targetPlan.currency, subtotal: amount, taxAmount: 0, total: amount,
      description: `${targetPlan.name} ${billingInterval.toLowerCase()} subscription${isScheduledDowngrade ? " scheduled downgrade renewal" : isPlanChange ? " upgrade" : " renewal"}`,
      lineItems: [{ description: `${targetPlan.name} plan — ${billingInterval.toLowerCase()}`, quantity: 1, unitPrice: amount.toString(), total: amount.toString() }],
      billingSnapshot: { legalName: profile.legalName, billingEmail: profile.billingEmail, billingPhone: profile.billingPhone, address: profile.address, taxPin: profile.taxPin, billingContactName: profile.billingContactName },
      periodStart, periodEnd, issueDate: now, dueDate: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    },
  });
  await prisma.auditLog.create({ data: {
    organizationId: req.organizationId!, userId: req.userId!, action: isScheduledDowngrade ? "PLAN_DOWNGRADE_RENEWAL_INVOICE_ISSUED" : isPlanChange ? "PLAN_UPGRADE_INVOICE_ISSUED" : "INVOICE_ISSUED",
    entityType: "Invoice", entityId: invoice.id,
    metadata: { invoiceNumber: invoice.invoiceNumber, planCode: targetPlan.code, billingInterval, total: invoice.total.toString(), currency: invoice.currency, scheduledDowngrade: isScheduledDowngrade },
  } });
  return res.status(201).json({ success: true, invoice: { ...invoice, subtotal: invoice.subtotal.toString(), taxAmount: invoice.taxAmount.toString(), total: invoice.total.toString() } });
}));


const kenyanMpesaPhoneSchema = z.object({
  phoneNumber: z.string().trim().regex(/^\+?(?:254[17]\d{8}|0[17]\d{8})$/, "Enter a valid Kenyan M-Pesa number, e.g. 0712345678 or +254712345678."),
});

function normalizeKenyanPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  return digits.startsWith("0") ? "254" + digits.slice(1) : digits;
}


app.post("/api/billing/invoices/:id/pay/pesapal", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can initiate subscription payments." });
  const consumerKey = process.env.PESAPAL_CONSUMER_KEY ?? "";
  const consumerSecret = process.env.PESAPAL_CONSUMER_SECRET ?? "";
  const ipnId = process.env.PESAPAL_IPN_ID ?? "";
  if (!consumerKey || !consumerSecret || !ipnId) return res.status(503).json({ success: false, code: "PESAPAL_NOT_CONFIGURED", message: "Pesapal credentials and the registered IPN ID must be configured on the server." });
  let baseUrl: string;
  let callbackUrl: string;
  let returnUrl: string;
  try {
    baseUrl = pesapalApiBaseUrl();
    callbackUrl = new URL("/api/webhooks/pesapal", process.env.PUBLIC_API_URL ?? "https://nexora-api-hs9r.onrender.com").toString();
    returnUrl = new URL("/", process.env.FRONTEND_URL ?? "https://nexora-8i26.vercel.app").toString();
    if (new URL(callbackUrl).protocol !== "https:") throw new Error("Public Pesapal IPN URL must use HTTPS.");
  } catch {
    return res.status(503).json({ success: false, code: "PESAPAL_CONFIGURATION_INVALID", message: "Pesapal callback URLs are not configured correctly." });
  }
  const invoice = await prisma.invoice.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
  if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found in this workspace." });
  if (invoice.status !== "OPEN") return res.status(409).json({ success: false, message: "Only open invoices can be paid." });
  if (invoice.currency !== "KES" || !Number.isFinite(Number(invoice.total)) || Number(invoice.total) <= 0) return res.status(400).json({ success: false, message: "Pesapal checkout currently requires a positive KES invoice." });

  const reservation = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${invoice.id})) IS NULL AS locked`;
    const current = await tx.invoice.findFirst({ where: { id: invoice.id, organizationId: req.organizationId!, status: "OPEN" }, select: { id: true } });
    if (!current) return { invalid: true as const };
    const pending = await tx.paymentRecord.findFirst({ where: { invoiceId: invoice.id, status: "PENDING" }, select: { id: true } });
    if (pending) return { pending: true as const };
    const merchantReference = "NX-" + randomUUID();
    const payment = await tx.paymentRecord.create({ data: {
      organizationId: invoice.organizationId, invoiceId: invoice.id, provider: "PESAPAL", status: "PENDING",
      amount: invoice.total, currency: invoice.currency, providerReference: merchantReference,
      notes: "Pesapal checkout reserved; awaiting provider order creation and verified payment status.",
      metadata: { provider: "PESAPAL", provider_state: "CREATING_ORDER" },
    } });
    await tx.auditLog.create({ data: { organizationId: invoice.organizationId, userId: req.userId!, action: "PESAPAL_PAYMENT_INITIATED", entityType: "Invoice", entityId: invoice.id, metadata: { invoiceNumber: invoice.invoiceNumber, paymentId: payment.id } } });
    return { payment, merchantReference } as const;
  });
  if ("invalid" in reservation) return res.status(409).json({ success: false, code: "INVOICE_NOT_PAYABLE", message: "This invoice is no longer open." });
  if ("pending" in reservation) return res.status(409).json({ success: false, code: "PAYMENT_ALREADY_PENDING", message: "A payment is already awaiting verification for this invoice. Check its status before trying again." });

  try {
    const token = await pesapalAccessToken();
    const snapshot = invoice.billingSnapshot && typeof invoice.billingSnapshot === "object" ? invoice.billingSnapshot as Record<string, unknown> : {};
    const fullName = String(snapshot.billingContactName ?? snapshot.legalName ?? "Nexora Customer").trim().split(/\s+/);
    const response = await fetch(baseUrl + "/api/Transactions/SubmitOrderRequest", {
      method: "POST", headers: { Authorization: "Bearer " + token, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        id: reservation.merchantReference, currency: invoice.currency, amount: Number(invoice.total),
        description: ("Nexora " + invoice.invoiceNumber).slice(0, 80),
        callback_url: returnUrl, notification_id: ipnId,
        billing_address: { email_address: String(snapshot.billingEmail ?? ""), phone_number: String(snapshot.billingPhone ?? ""), country_code: "KE", first_name: fullName[0] || "Nexora", last_name: fullName.slice(1).join(" ") || "Customer" },
      }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || typeof body?.order_tracking_id !== "string" || typeof body?.redirect_url !== "string" || body?.error) throw new Error("Pesapal did not accept the checkout order.");
    const checkoutUrl = new URL(body.redirect_url);
    const expectedCheckoutHost = (process.env.PESAPAL_ENVIRONMENT ?? "sandbox").trim().toLowerCase() === "production" ? "pay.pesapal.com" : "cybqa.pesapal.com";
    if (checkoutUrl.protocol !== "https:" || checkoutUrl.hostname !== expectedCheckoutHost || (checkoutUrl.port && checkoutUrl.port !== "443") || checkoutUrl.username || checkoutUrl.password) throw new Error("Pesapal returned an unexpected checkout URL.");
    const linked = await prisma.paymentRecord.updateMany({
      where: { id: reservation.payment.id, status: "PENDING", providerReference: reservation.merchantReference },
      data: { notes: "Pesapal checkout created. Awaiting customer payment and independent status verification.", metadata: { provider: "PESAPAL", provider_state: "AWAITING_PAYMENT", order_tracking_id: body.order_tracking_id, redirect_url: body.redirect_url, merchant_reference: reservation.merchantReference } },
    });
    if (linked.count !== 1) throw new Error("Pesapal checkout reference could not be safely linked.");
    return res.status(201).json({ success: true, checkoutUrl: checkoutUrl.toString(), payment: { id: reservation.payment.id, status: "PENDING", provider: "PESAPAL", orderTrackingId: body.order_tracking_id } });
  } catch (error) {
    await prisma.paymentRecord.updateMany({ where: { id: reservation.payment.id, status: "PENDING" }, data: { status: "FAILED", notes: "Pesapal checkout creation failed before a customer payment page was issued.", metadata: { provider: "PESAPAL", provider_state: "ORDER_CREATION_FAILED" } } });
    console.error("PESAPAL_ORDER_CREATION_FAILED", { paymentId: reservation.payment.id, errorName: error instanceof Error ? error.name : "unknown" });
    return res.status(503).json({ success: false, code: "PESAPAL_CHECKOUT_UNAVAILABLE", message: "Pesapal checkout could not be started. No payment was taken; try again later." });
  }
}));

app.post("/api/billing/invoices/:id/reconcile-pesapal", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can check subscription payments." });
  const invoice = await prisma.invoice.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! }, include: { payments: { where: { provider: "PESAPAL", status: "PENDING" }, orderBy: { createdAt: "desc" }, take: 1 } } });
  if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found in this workspace." });
  if (invoice.status === "PAID") return res.json({ success: true, state: "SUCCESS", confirmed: true, alreadyPaid: true });
  const payment = invoice.payments[0];
  const metadata = payment?.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {};
  const trackingId = typeof metadata.order_tracking_id === "string" ? metadata.order_tracking_id : "";
  if (!payment || !trackingId) return res.status(404).json({ success: false, message: "No pending Pesapal checkout is available to reconcile." });
  let status: any;
  try { status = await pesapalTransactionStatus(trackingId); }
  catch { return res.status(503).json({ success: false, message: "Pesapal could not be reached. The payment remains pending." }); }
  const result = await settlePesapalPayment({ ...payment, invoice }, status);
  return res.json({ success: true, ...result });
}));

app.post("/api/billing/invoices/:id/pay/daraja", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can initiate subscription payments." });
  const parsed = kenyanMpesaPhoneSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Enter a valid Kenyan M-Pesa number." });

  const shortcode = process.env.MPESA_BUSINESS_SHORTCODE ?? "";
  const passkey = process.env.MPESA_PASSKEY ?? "";
  let callbackUrl = "";
  try {
    darajaApiBaseUrl();
    callbackUrl = darajaCallbackUrl();
  } catch (error) {
    return res.status(503).json({ success: false, code: "DARAJA_CONFIGURATION_INVALID", message: error instanceof Error ? error.message : "Daraja configuration is invalid." });
  }
  if (!process.env.MPESA_CONSUMER_KEY || !process.env.MPESA_CONSUMER_SECRET || !shortcode || !passkey) {
    return res.status(503).json({ success: false, code: "DARAJA_NOT_CONFIGURED", message: "Safaricom Daraja credentials are incomplete on the server." });
  }
  const invoice = await prisma.invoice.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
  if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found in this workspace." });
  if (invoice.status === "PAID" || invoice.status === "VOID") return res.status(409).json({ success: false, message: "This invoice is already settled or void." });
  if (invoice.currency !== "KES") return res.status(400).json({ success: false, message: "M-Pesa payments are available for KES invoices only." });
  const amount = Number(invoice.total);
  if (!Number.isSafeInteger(amount) || amount < 1) return res.status(400).json({ success: false, message: "Daraja STK Push requires a whole-number KES invoice amount." });

  let accessToken: string;
  try {
    accessToken = await darajaAccessToken();
  } catch {
    return res.status(503).json({ success: false, code: "DARAJA_AUTH_FAILED", message: "Nexora could not authenticate with Safaricom. No payment prompt was sent; try again later or contact support." });
  }

  const phoneNumber = normalizeKenyanPhone(parsed.data.phoneNumber);
  const reservation = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${invoice.id})) IS NULL AS locked`;
    const payableInvoice = await tx.invoice.findFirst({
      where: { id: invoice.id, organizationId: req.organizationId!, status: "OPEN" },
      select: { id: true },
    });
    if (!payableInvoice) return { created: false as const, invalidInvoice: true as const };
    const existing = await tx.paymentRecord.findFirst({
      where: { invoiceId: invoice.id, provider: "MPESA", status: "PENDING" },
      orderBy: { createdAt: "desc" }, select: { id: true },
    });
    if (existing) return { created: false as const, paymentId: existing.id };
    const payment = await tx.paymentRecord.create({ data: {
      organizationId: invoice.organizationId, invoiceId: invoice.id, provider: "MPESA",
      status: "PENDING", amount: invoice.total, currency: invoice.currency,
      notes: "Daraja STK Push reserved; awaiting Safaricom response.",
      metadata: { provider: "DARAJA", provider_state: "INITIATING", phone_last4: phoneNumber.slice(-4), phone_hash: hashToken(phoneNumber) },
    } });
    await tx.auditLog.create({ data: {
      organizationId: invoice.organizationId, userId: req.userId!,
      action: "DARAJA_MPESA_PAYMENT_INITIATING", entityType: "Invoice", entityId: invoice.id,
      metadata: { invoiceNumber: invoice.invoiceNumber, paymentId: payment.id },
    } });
    return { created: true as const, paymentId: payment.id };
  });
  if ("invalidInvoice" in reservation) return res.status(409).json({
    success: false, code: "INVOICE_NOT_PAYABLE",
    message: "This invoice is no longer open. Refresh billing records before starting a payment.",
  });
  if (!reservation.created) return res.status(409).json({
    success: false, code: "PAYMENT_ALREADY_PENDING",
    message: "A M-Pesa payment attempt is already pending for this invoice. Check its status before starting another payment.",
  });

  const timestamp = darajaTimestamp();
  let providerResponse: any;
  try {
    const response = await fetch(`${darajaApiBaseUrl()}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json" },
      body: JSON.stringify({
        BusinessShortCode: shortcode,
        Password: darajaPassword(shortcode, passkey, timestamp),
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: amount,
        PartyA: phoneNumber,
        PartyB: shortcode,
        PhoneNumber: phoneNumber,
        CallBackURL: callbackUrl,
        AccountReference: invoice.invoiceNumber.slice(0, 12),
        TransactionDesc: "Nexora plan",
      }),
      signal: AbortSignal.timeout(20000),
    });
    providerResponse = await response.json().catch(() => null);
    if (response.ok && providerResponse && providerResponse.ResponseCode !== undefined &&
        String(providerResponse.ResponseCode) !== "0") {
      await prisma.paymentRecord.update({
        where: { id: reservation.paymentId },
        data: { status: "FAILED", notes: "Safaricom explicitly rejected the STK Push initiation.", metadata: { provider: "DARAJA", provider_state: "INITIATION_FAILED", response_code: String(providerResponse.ResponseCode), response_description: String(providerResponse.ResponseDescription ?? providerResponse.errorMessage ?? "Request rejected").slice(0, 240), phone_last4: phoneNumber.slice(-4) } },
      });
      return res.status(502).json({ success: false, message: providerResponse.ResponseDescription || providerResponse.errorMessage || "Safaricom rejected the M-Pesa request." });
    }
    if (!response.ok || !providerResponse || String(providerResponse.ResponseCode ?? "") !== "0") {
      await prisma.paymentRecord.update({
        where: { id: reservation.paymentId },
        data: { notes: "Daraja returned an inconclusive response; payment status is unknown and requires reconciliation." },
      });
      return res.status(503).json({ success: false, code: "PAYMENT_STATUS_UNKNOWN", message: "Safaricom did not return a definitive response. Do not retry yet; check the invoice status first." });
    }
    if (typeof providerResponse.CheckoutRequestID !== "string" || !providerResponse.CheckoutRequestID ||
        typeof providerResponse.MerchantRequestID !== "string" || !providerResponse.MerchantRequestID) {
      await prisma.paymentRecord.update({
        where: { id: reservation.paymentId },
        data: { notes: "Daraja accepted the request but returned incomplete references. Payment status is unknown and requires support reconciliation." },
      });
      return res.status(503).json({ success: false, code: "PAYMENT_RECONCILIATION_REQUIRED", message: "Safaricom accepted the request but did not return all payment references. Do not retry; contact support." });
    }
  } catch (error) {
    await prisma.paymentRecord.update({
      where: { id: reservation.paymentId },
      data: { notes: "Daraja did not return a definitive response; payment status is unknown. Reconcile before retrying." },
    });
    console.error("DARAJA_STK_STATUS_UNKNOWN", { paymentId: reservation.paymentId, errorName: error instanceof Error ? error.name : "unknown" });
    return res.status(503).json({ success: false, code: "PAYMENT_STATUS_UNKNOWN", message: "We could not confirm whether Safaricom received the request. Do not retry yet; check the invoice status first." });
  }

  const linked = await prisma.paymentRecord.updateMany({
    where: { id: reservation.paymentId, status: "PENDING", providerReference: null },
    data: {
      providerReference: providerResponse.CheckoutRequestID,
      notes: "Daraja STK Push accepted. Awaiting customer authorization and verified callback.",
      metadata: { provider: "DARAJA", provider_state: "PENDING", checkout_request_id: providerResponse.CheckoutRequestID, merchant_request_id: providerResponse.MerchantRequestID, phone_last4: phoneNumber.slice(-4), phone_hash: hashToken(phoneNumber) },
    },
  });
  if (linked.count !== 1) {
    console.error("DARAJA_PAYMENT_REFERENCE_LINK_FAILED", { paymentId: reservation.paymentId });
    return res.status(503).json({ success: false, code: "PAYMENT_RECONCILIATION_REQUIRED", message: "Safaricom accepted the request but Nexora could not safely link its reference. Do not retry; contact support." });
  }
  return res.status(201).json({
    success: true,
    message: "Safaricom M-Pesa prompt sent. Complete the request on your phone; Nexora will update the invoice after provider confirmation.",
    payment: { id: reservation.paymentId, status: "PENDING", provider: "MPESA", phoneLast4: phoneNumber.slice(-4), checkoutRequestId: providerResponse.CheckoutRequestID },
  });
}));


app.get("/api/webhooks/pesapal", asyncRoute(async (req, res) => {
  const trackingId = typeof req.query.OrderTrackingId === "string" ? req.query.OrderTrackingId : "";
  const merchantReference = typeof req.query.OrderMerchantReference === "string" ? req.query.OrderMerchantReference : "";
  const notificationType = typeof req.query.OrderNotificationType === "string" ? req.query.OrderNotificationType : "";
  if (!trackingId || trackingId.length > 128 || !merchantReference || merchantReference.length > 50 || notificationType !== "IPNCHANGE") {
    return res.status(400).json({ status: 400, message: "Invalid Pesapal IPN notification." });
  }
  const payment = await prisma.paymentRecord.findFirst({ where: { provider: "PESAPAL", providerReference: merchantReference }, include: { invoice: true } });
  if (!payment) return res.status(500).json({ orderNotificationType: notificationType, orderTrackingId: trackingId, orderMerchantReference: merchantReference, status: 500 });
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {};
  if (metadata.provider !== "PESAPAL") {
    return res.status(409).json({ orderNotificationType: notificationType, orderTrackingId: trackingId, orderMerchantReference: merchantReference, status: 409 });
  }
  // Pesapal may deliver the IPN immediately after order creation, before the
  // checkout response has been persisted. Return a retryable error in that
  // narrow window; reject a tracking ID that conflicts with a saved one.
  if (typeof metadata.order_tracking_id !== "string" || !metadata.order_tracking_id) {
    return res.status(500).json({ orderNotificationType: notificationType, orderTrackingId: trackingId, orderMerchantReference: merchantReference, status: 500 });
  }
  if (metadata.order_tracking_id !== trackingId) {
    return res.status(409).json({ orderNotificationType: notificationType, orderTrackingId: trackingId, orderMerchantReference: merchantReference, status: 409 });
  }
  let status: any;
  try { status = await pesapalTransactionStatus(trackingId); }
  catch { return res.status(500).json({ orderNotificationType: notificationType, orderTrackingId: trackingId, orderMerchantReference: merchantReference, status: 500 }); }
  const result = await settlePesapalPayment(payment, status);
  if (result.mismatch) return res.status(409).json({ orderNotificationType: notificationType, orderTrackingId: trackingId, orderMerchantReference: merchantReference, status: 409 });
  return res.status(200).json({ orderNotificationType: notificationType, orderTrackingId: trackingId, orderMerchantReference: merchantReference, status: 200 });
}));

app.post("/api/webhooks/daraja", asyncRoute(async (req, res) => {
  const callback = req.body?.Body?.stkCallback;
  if (!callback || typeof callback.CheckoutRequestID !== "string" ||
      !callback.CheckoutRequestID.trim() || callback.CheckoutRequestID.length > 128 ||
      !Number.isInteger(callback.ResultCode) || callback.ResultCode < 0) {
    return res.status(400).json({ success: false, message: "Invalid Daraja STK callback payload." });
  }
  const checkoutId = callback.CheckoutRequestID.trim();
  const payment = await prisma.paymentRecord.findFirst({
    where: { provider: "MPESA", providerReference: checkoutId },
    include: { invoice: true },
  });
  if (!payment) {
    // Safaricom can callback before the initiating request finishes linking its checkout ID.
    return res.status(503).json({ success: false, message: "Payment reference is still being recorded. Please retry the callback." });
  }
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {};
  if (metadata.provider !== "DARAJA" || metadata.checkout_request_id !== checkoutId) {
    return res.status(409).json({ success: false, message: "Daraja checkout reference does not match the recorded payment." });
  }
  if (payment.status === "SUCCEEDED") return res.status(200).json({ success: true, duplicate: true });

  const resultCode = callback.ResultCode;
  const callbackItems = Array.isArray(callback.CallbackMetadata?.Item) ? callback.CallbackMetadata.Item : [];
  const callbackMeta: Record<string, unknown> = {};
  for (const item of callbackItems) {
    if (typeof item?.Name === "string") callbackMeta[item.Name] = item.Value;
  }
  let query;
  try { query = await queryDarajaStk(checkoutId); }
  catch {
    return res.status(503).json({ success: false, message: "Daraja verification is temporarily unavailable. Please retry this callback." });
  }
  if (!query.response.ok || !query.body || String(query.body.ResponseCode ?? "") !== "0") {
    return res.status(503).json({ success: false, message: "Daraja could not verify this STK request yet. Please retry the callback." });
  }
  if (String(resultCode) === "0" && String(query.body.ResultCode) !== "0") {
    return res.status(503).json({ success: false, message: "Daraja callback reports success but the transaction query does not. Keep this payment pending for reconciliation." });
  }
  if (String(resultCode) !== "0") {
    if (String(query.body.ResultCode) === "0") {
      return res.status(503).json({ success: false, message: "Safaricom callback and transaction query disagree. Keep this payment pending for reconciliation." });
    }
    const result = await settleDarajaPayment(payment, query.body);
    if (result.failed || result.pending) return res.status(200).json({ success: true, state: result.state });
    return res.status(200).json({ success: true, ignored: true });
  }
  if (callbackMeta.Amount === undefined || callbackMeta.PhoneNumber === undefined || typeof callbackMeta.MpesaReceiptNumber !== "string") {
    return res.status(409).json({ success: false, message: "Daraja success callback is missing payment verification details." });
  }
  const result = await settleDarajaPayment(payment, query.body, callbackMeta);
  if (result.confirmed) return res.status(200).json({ success: true, confirmed: true });
  if (result.mismatch) return res.status(409).json({ success: false, message: "Verified Daraja payment details do not match this Nexora invoice." });
  return res.status(200).json({ success: true, pending: true, state: result.state });
}));

app.get("/api/platform/billing/invoices", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status.toUpperCase() : "";
  const statusFilter = status && ["OPEN", "PAID", "VOID"].includes(status) ? { status: status as "OPEN" | "PAID" | "VOID" } : undefined;
  const include = { organization: { select: { id: true, name: true, logoData: true, slug: true } }, payments: { orderBy: { createdAt: "desc" as const } } };
  // Keep pending customer submissions visible even when their invoices are
  // older than the normal recent-invoice window.
  const [recentInvoices, pendingManualPayments] = await Promise.all([
    prisma.invoice.findMany({ where: statusFilter, orderBy: { issueDate: "desc" }, take: 200, include }),
    prisma.paymentRecord.findMany({
      where: { provider: "MANUAL", status: "PENDING" },
      orderBy: { createdAt: "asc" }, take: 200,
      select: { invoiceId: true, metadata: true },
    }),
  ]);
  const pendingInvoiceIds = [...new Set(pendingManualPayments
    .filter(payment => payment.metadata && typeof payment.metadata === "object" && (payment.metadata as Record<string, unknown>).provider === "MANUAL_MPESA")
    .map(payment => payment.invoiceId))];
  const pendingInvoices = pendingInvoiceIds.length ? await prisma.invoice.findMany({
    where: { id: { in: pendingInvoiceIds }, ...statusFilter }, include,
  }) : [];
  const invoiceById = new Map([...pendingInvoices, ...recentInvoices].map(invoice => [invoice.id, invoice]));
  const invoices = [...invoiceById.values()];
  return res.json({ success: true, invoices: invoices.map(invoice => ({
    ...invoice, subtotal: invoice.subtotal.toString(), taxAmount: invoice.taxAmount.toString(), total: invoice.total.toString(),
    payments: invoice.payments.map(payment => ({ ...payment, amount: payment.amount.toString() })),
    status: invoice.status === "OPEN" && invoice.dueDate < new Date() ? "OVERDUE" : invoice.status,
  })) });
}));

const manualMpesaSubmissionSchema = z.object({
  fullMessage: z.string().trim().min(30, "Paste the complete M-Pesa confirmation SMS.").max(2000, "The confirmation message is too long."),
});

app.get("/api/billing/manual-payment-instructions", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can view payment instructions." });
  const configured = (process.env.NEXORA_MPESA_RECEIVE_NUMBER ?? "").trim();
  const valid = /^\+?(?:254[17]\d{8}|0[17]\d{8})$/.test(configured);
  const digits = configured.replace(/\D/g, "");
  const phoneNumber = valid ? (digits.startsWith("0") ? "254" + digits.slice(1) : digits).replace(/^254/, "+254") : null;
  return res.json({ success: true, configured: Boolean(phoneNumber), phoneNumber });
}));

app.post("/api/billing/invoices/:id/submit-manual-payment", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can submit subscription payments." });
  const parsed = manualMpesaSubmissionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Paste the complete M-Pesa confirmation SMS." });
  const fullMessage = parsed.data.fullMessage.replace(/\r/g, "").trim();
  const receiptMatch = fullMessage.match(/^([A-Z0-9]{8,16})\b/i);
  if (!receiptMatch) return res.status(400).json({ success: false, message: "The full SMS must include its M-Pesa transaction code at the beginning." });
  const providerReference = receiptMatch[1].toUpperCase();
  const receiveNumber = (process.env.NEXORA_MPESA_RECEIVE_NUMBER ?? "").trim();
  if (!/^\+?(?:254[17]\d{8}|0[17]\d{8})$/.test(receiveNumber)) {
    return res.status(503).json({ success: false, code: "MANUAL_MPESA_NOT_CONFIGURED", message: "M-Pesa transfer instructions are not configured yet. Contact Nexora support." });
  }
  const invoice = await prisma.invoice.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
  if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found in this workspace." });
  if (invoice.status !== "OPEN") return res.status(409).json({ success: false, message: "Only open invoices can receive a payment submission." });
  if (invoice.currency !== "KES" || !Number.isSafeInteger(Number(invoice.total)) || Number(invoice.total) < 1) {
    return res.status(400).json({ success: false, message: "Manual M-Pesa transfers require a whole-number KES invoice." });
  }
  try {
    const payment = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${invoice.id})) IS NULL AS locked`;
      const current = await tx.invoice.findFirst({ where: { id: invoice.id, organizationId: req.organizationId!, status: "OPEN" }, select: { id: true } });
      if (!current) return { conflict: true as const };
      const pending = await tx.paymentRecord.findFirst({
        where: { invoiceId: invoice.id, status: "PENDING" },
        select: { id: true },
      });
      if (pending) return { pending: true as const };
      const created = await tx.paymentRecord.create({ data: {
        organizationId: invoice.organizationId, invoiceId: invoice.id, provider: "MANUAL",
        status: "PENDING", amount: invoice.total, currency: invoice.currency,
        providerReference,
        notes: "Customer submitted the complete M-Pesa confirmation SMS; awaiting independent administrator verification.",
        metadata: { provider: "MANUAL_MPESA", verification_state: "AWAITING_ADMIN", fullMessage, submittedByUserId: req.userId!, submittedAt: new Date().toISOString() },
      } });
      await tx.auditLog.create({ data: {
        organizationId: invoice.organizationId, userId: req.userId!,
        action: "MANUAL_MPESA_PAYMENT_SUBMITTED", entityType: "Invoice", entityId: invoice.id,
        metadata: { invoiceNumber: invoice.invoiceNumber, paymentId: created.id },
      } });
      return { created } as const;
    });
    if ("conflict" in payment) return res.status(409).json({ success: false, message: "This invoice is no longer open. Refresh billing records." });
    if ("pending" in payment) return res.status(409).json({ success: false, code: "PAYMENT_ALREADY_PENDING", message: "A payment is already awaiting verification for this invoice." });
    return res.status(201).json({ success: true, message: "Your complete M-Pesa confirmation message was submitted. Your subscription will activate only after Nexora independently verifies the transfer.", payment: { ...payment.created, amount: payment.created.amount.toString() } });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && String(error.code) === "P2002") {
      return res.status(409).json({ success: false, code: "PAYMENT_REFERENCE_ALREADY_USED", message: "That M-Pesa confirmation code has already been submitted. Check the code or contact support." });
    }
    throw error;
  }
}));

const recordManualPaymentSchema = z.object({
  providerReference: z.string().trim().min(3).max(120),
  amount: z.number().positive(),
  notes: z.string().trim().max(1000).default(""),
});

app.post("/api/platform/billing/invoices/:id/record-payment", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = recordManualPaymentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter a valid payment reference and amount." });
  const invoice = await prisma.invoice.findUnique({ where: { id: req.params.id } });
  if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found." });
  if (invoice.status === "PAID" || invoice.status === "VOID") return res.status(409).json({ success: false, message: "Only open invoices can receive a payment." });
  if (Math.abs(Number(invoice.total) - parsed.data.amount) > 0.009) return res.status(400).json({ success: false, code: "PAYMENT_AMOUNT_MISMATCH", message: "The recorded amount must exactly match the invoice total." });
  let payment;
  try {
    payment = await prisma.$transaction(async tx => {
      const pendingSubmission = await tx.paymentRecord.findFirst({
        where: { invoiceId: invoice.id, provider: "MANUAL", status: "PENDING" },
      });
      if (pendingSubmission && pendingSubmission.providerReference !== parsed.data.providerReference) {
        return { referenceMismatch: true as const };
      }
      const invoiceClaim = await tx.invoice.updateMany({
        where: { id: invoice.id, status: "OPEN" },
        data: { status: "PAID", paidAt: new Date() },
      });
      if (invoiceClaim.count !== 1) return null;
      const submitted = pendingSubmission;
      const settled = submitted
        ? await tx.paymentRecord.update({ where: { id: submitted.id }, data: {
            status: "SUCCEEDED", recordedByAdminId: req.userId!,
            notes: parsed.data.notes || "M-Pesa transfer independently verified by Nexora platform administrator.",
            metadata: { ...(submitted.metadata && typeof submitted.metadata === "object" ? submitted.metadata as Record<string, unknown> : {}), verification_state: "VERIFIED", verifiedAt: new Date().toISOString(), verifiedBy: req.userId! },
          } })
        : await tx.paymentRecord.create({ data: {
            organizationId: invoice.organizationId, invoiceId: invoice.id, provider: "MANUAL",
            status: "SUCCEEDED", amount: invoice.total, currency: invoice.currency,
            providerReference: parsed.data.providerReference, notes: parsed.data.notes, recordedByAdminId: req.userId!,
          } });
      await tx.organizationSubscription.update({
        where: { id: invoice.subscriptionId },
        data: { planId: invoice.planId, billingInterval: invoice.billingInterval, status: "ACTIVE", currentPeriodStart: invoice.periodStart, currentPeriodEnd: invoice.periodEnd, canceledAt: null, cancelAtPeriodEnd: false, pendingPlanId: null },
      });
      await tx.platformAuditLog.create({ data: {
        actorUserId: req.userId!, action: "MANUAL_PAYMENT_RECORDED", entityType: "INVOICE",
        entityId: invoice.id, reason: parsed.data.notes || "Manual payment verified by platform administrator.",
        metadata: { organizationId: invoice.organizationId, invoiceNumber: invoice.invoiceNumber, amount: invoice.total.toString(), reference: parsed.data.providerReference },
      } });
      return settled;
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && String(error.code) === "P2002") {
      return res.status(409).json({ success: false, code: "PAYMENT_REFERENCE_ALREADY_USED", message: "That payment reference is already recorded against another transaction." });
    }
    throw error;
  }
  if (payment && "referenceMismatch" in payment) return res.status(409).json({ success: false, code: "PAYMENT_REFERENCE_MISMATCH", message: "The submitted M-Pesa code does not match the pending submission. Verify the code before settling this invoice." });
  if (!payment) return res.status(409).json({ success: false, message: "This invoice has already been settled or is being settled. Refresh billing before trying again." });
  return res.status(201).json({ success: true, payment: { ...payment, amount: payment.amount.toString() } });
}));

app.post("/api/platform/billing/invoices/:id/reject-payment", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = z.object({
    providerReference: z.string().trim().min(3).max(120),
    reason: z.string().trim().min(5).max(500),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide the submitted reference and a reason for rejection." });
  const payment = await prisma.paymentRecord.findFirst({
    where: { invoiceId: req.params.id, provider: "MANUAL", status: "PENDING", providerReference: parsed.data.providerReference },
    include: { invoice: { select: { invoiceNumber: true, organizationId: true } } },
  });
  if (!payment) return res.status(404).json({ success: false, message: "Pending payment submission not found." });
  const updated = await prisma.paymentRecord.updateMany({
    where: { id: payment.id, status: "PENDING" },
    data: { status: "FAILED", notes: "Payment submission rejected: " + parsed.data.reason, metadata: { ...(payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {}), verification_state: "REJECTED", rejectedAt: new Date().toISOString(), rejectionReason: parsed.data.reason, rejectedBy: req.userId! } },
  });
  if (updated.count !== 1) return res.status(409).json({ success: false, message: "This submission has already been reviewed." });
  await prisma.platformAuditLog.create({ data: {
    actorUserId: req.userId!, action: "MANUAL_MPESA_PAYMENT_REJECTED", entityType: "INVOICE", entityId: req.params.id,
    reason: parsed.data.reason, metadata: { organizationId: payment.invoice.organizationId, invoiceNumber: payment.invoice.invoiceNumber, reference: parsed.data.providerReference },
  } });
  return res.json({ success: true });
}));

app.get("/api/plans", asyncRoute(async (_req, res) => {
  res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  const plans = await prisma.subscriptionPlan.findMany({
    where: { isActive: true },
    orderBy: { sortOrder: "asc" },
    select: {
      id: true, code: true, name: true, description: true, monthlyPrice: true,
      yearlyPrice: true, currency: true, maxEmployees: true, maxStorageMb: true,
      features: true, sortOrder: true,
    },
  });
  return res.json({
    success: true,
    plans: plans.map(plan => ({
      ...plan,
      monthlyPrice: plan.monthlyPrice?.toString() ?? null,
      yearlyPrice: plan.yearlyPrice?.toString() ?? null,
    })),
  });
}));

app.get("/api/entitlements", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const subscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: req.organizationId! },
    include: { plan: { select: { code: true, name: true, features: true, maxEmployees: true, maxStorageMb: true } } },
  });
  if (!subscription) return res.status(503).json({ success: false, code: "SUBSCRIPTION_UNVERIFIED", message: "This workspace does not have a subscription record." });
  const features = subscription.plan.features as Record<string, unknown>;
  const now = new Date();
  const expired = subscription.status === "EXPIRED" ||
    (subscription.status === "TRIALING" && !!subscription.trialEndsAt && subscription.trialEndsAt <= now) ||
    (subscription.status === "CANCELED" && (!subscription.currentPeriodEnd || now > new Date(subscription.currentPeriodEnd.getTime() + 7 * 24 * 60 * 60 * 1000))) ||
    (subscription.status === "ACTIVE" && !!subscription.currentPeriodEnd && subscription.currentPeriodEnd <= now);
  const featureAccess = Object.fromEntries(Object.entries(features).map(([key, value]) => [key, !expired && (subscription.isGrandfathered || featureValueEnabled(value))]));
  return res.json({ success: true, plan: { code: subscription.plan.code, name: subscription.plan.name }, status: subscription.status, isGrandfathered: subscription.isGrandfathered, features, featureAccess });
}));

app.post("/api/subscription/cancel", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can manage subscription cancellation." });
  const subscription = await prisma.organizationSubscription.findUnique({ where: { organizationId: req.organizationId! } });
  if (!subscription) return res.status(503).json({ success: false, message: "A verified subscription is required." });
  if (subscription.status !== "ACTIVE" || !subscription.currentPeriodEnd || subscription.currentPeriodEnd <= new Date()) return res.status(409).json({ success: false, code: "CANCELLATION_NOT_AVAILABLE", message: "Only an active paid subscription with a future period end can be scheduled for cancellation." });
  if (subscription.cancelAtPeriodEnd) return res.json({ success: true, scheduled: true, currentPeriodEnd: subscription.currentPeriodEnd });
  await prisma.$transaction(async tx => {
    await tx.organizationSubscription.update({ where: { id: subscription.id }, data: { cancelAtPeriodEnd: true, pendingPlanId: null } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "SUBSCRIPTION_CANCELLATION_SCHEDULED", entityType: "OrganizationSubscription", entityId: subscription.id, metadata: { effectiveAt: subscription.currentPeriodEnd!.toISOString() } } });
  });
  return res.json({ success: true, scheduled: true, currentPeriodEnd: subscription.currentPeriodEnd });
}));

app.post("/api/subscription/resume", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can resume a subscription." });
  const subscription = await prisma.organizationSubscription.findUnique({ where: { organizationId: req.organizationId! } });
  if (!subscription) return res.status(503).json({ success: false, message: "A verified subscription is required." });
  if (subscription.status !== "ACTIVE" || !subscription.currentPeriodEnd || subscription.currentPeriodEnd <= new Date()) {
    return res.status(409).json({ success: false, code: "CANCELLATION_ALREADY_EFFECTIVE", message: "The paid period has ended. Start a new subscription to restore paid access." });
  }
  if (!subscription.cancelAtPeriodEnd) return res.json({ success: true, resumed: true, alreadyActive: true });
  await prisma.$transaction(async tx => {
    await tx.organizationSubscription.update({ where: { id: subscription.id }, data: { cancelAtPeriodEnd: false } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "SUBSCRIPTION_CANCELLATION_REVERSED", entityType: "OrganizationSubscription", entityId: subscription.id } });
  });
  return res.json({ success: true, resumed: true });
}));

app.post("/api/subscription/downgrade", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can schedule plan downgrades." });
  const parsed = z.object({ planId: z.string().trim().min(1) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid plan." });
  const subscription = await prisma.organizationSubscription.findUnique({ where: { organizationId: req.organizationId! }, include: { plan: true } });
  if (!subscription) return res.status(503).json({ success: false, message: "A verified subscription is required." });
  if (subscription.status !== "ACTIVE" || !subscription.currentPeriodEnd || subscription.currentPeriodEnd <= new Date()) return res.status(409).json({ success: false, code: "SUBSCRIPTION_NOT_ACTIVE", message: "Plan changes can only be scheduled during an active paid period." });
  if (subscription.cancelAtPeriodEnd) return res.status(409).json({ success: false, code: "CANCELLATION_SCHEDULED", message: "Resume the scheduled cancellation before changing plans." });
  const targetPlan = await prisma.subscriptionPlan.findFirst({ where: { id: parsed.data.planId, isActive: true } });
  if (!targetPlan) return res.status(404).json({ success: false, message: "The selected plan is unavailable." });
  if (targetPlan.sortOrder >= subscription.plan.sortOrder) return res.status(400).json({ success: false, code: "NOT_A_DOWNGRADE", message: "Choose a lower-tier plan. Upgrades are requested through a new invoice." });
  const employees = await prisma.employee.count({ where: { organizationId: req.organizationId!, status: { not: "TERMINATED" } } });
  if (!subscription.isGrandfathered && targetPlan.maxEmployees !== null && employees > targetPlan.maxEmployees) return res.status(409).json({ success: false, code: "PLAN_CAPACITY_TOO_LOW", employees, employeeLimit: targetPlan.maxEmployees, message: `This workspace has ${employees} employees. Reduce the active employee count to ${targetPlan.maxEmployees} or fewer before scheduling this downgrade.` });
  await prisma.$transaction(async tx => {
    await tx.organizationSubscription.update({ where: { id: subscription.id }, data: { pendingPlanId: targetPlan.id } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "SUBSCRIPTION_DOWNGRADE_SCHEDULED", entityType: "OrganizationSubscription", entityId: subscription.id, metadata: { fromPlan: subscription.plan.code, toPlan: targetPlan.code, effectiveAt: subscription.currentPeriodEnd!.toISOString(), employees, employeeLimit: targetPlan.maxEmployees } } });
  });
  return res.json({ success: true, scheduled: true, effectiveAt: subscription.currentPeriodEnd, plan: { id: targetPlan.id, code: targetPlan.code, name: targetPlan.name, maxEmployees: targetPlan.maxEmployees } });
}));

app.get("/api/subscription", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "Only workspace owners and administrators can view subscription and usage details." });
  }
  const subscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: req.organizationId! },
    include: { plan: true, pendingPlan: true },
  });
  if (!subscription) return res.status(503).json({ success: false, message: "This workspace does not have a subscription record. Contact support." });
  const [employees, documentUsage] = await Promise.all([
    prisma.employee.count({ where: { organizationId: req.organizationId!, status: { not: "TERMINATED" } } }),
    prisma.employeeDocument.aggregate({ where: { organizationId: req.organizationId! }, _sum: { sizeBytes: true } }),
  ]);
  const storageBytes = documentUsage._sum.sizeBytes ?? 0;
  return res.json({
    success: true,
    subscription: {
      id: subscription.id,
      status: subscription.status,
      billingInterval: subscription.billingInterval,
      isGrandfathered: subscription.isGrandfathered,
      startedAt: subscription.startedAt,
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: subscription.currentPeriodEnd,
      trialEndsAt: subscription.trialEndsAt,
      canceledAt: subscription.canceledAt,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      pendingPlan: subscription.pendingPlan ? { id: subscription.pendingPlan.id, code: subscription.pendingPlan.code, name: subscription.pendingPlan.name, maxEmployees: subscription.pendingPlan.maxEmployees, monthlyPrice: subscription.pendingPlan.monthlyPrice?.toString() ?? null, yearlyPrice: subscription.pendingPlan.yearlyPrice?.toString() ?? null } : null,
      plan: {
        id: subscription.plan.id,
        code: subscription.plan.code,
        name: subscription.plan.name,
        description: subscription.plan.description,
        monthlyPrice: subscription.plan.monthlyPrice?.toString() ?? null,
        yearlyPrice: subscription.plan.yearlyPrice?.toString() ?? null,
        currency: subscription.plan.currency,
        maxEmployees: subscription.plan.maxEmployees,
        maxStorageMb: subscription.plan.maxStorageMb,
        features: subscription.plan.features,
      },
    },
    usage: {
      employees,
      employeeLimit: subscription.plan.maxEmployees,
      storageBytes,
      storageLimitBytes: subscription.plan.maxStorageMb === null ? null : subscription.plan.maxStorageMb * 1024 * 1024,
    },
  });
}));

app.get("/api/notifications", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const preferences = await prisma.organization.findUnique({
    where: { id: req.organizationId! },
    select: { inAppNotifications: true, notifyLeaveUpdates: true, notifyShiftUpdates: true, notifyDocumentUpdates: true, notifyPeopleUpdates: true, notifyPayrollUpdates: true },
  });
  if (!preferences) return res.json({ success: true, notifications: [], unreadCount: 0 });
  const enabledTypes = [
    "SUBSCRIPTION_RENEWAL_7D", "SUBSCRIPTION_RENEWAL_5D", "SUBSCRIPTION_RENEWAL_3D",
    "SUBSCRIPTION_RENEWAL_1D", "SUBSCRIPTION_RENEWAL_TODAY", "SUBSCRIPTION_RENEWAL_OVERDUE",
    ...(preferences.inAppNotifications && preferences.notifyLeaveUpdates ? ["LEAVE_REQUEST", "LEAVE_REVIEW"] : []),
    ...(preferences.inAppNotifications && preferences.notifyShiftUpdates ? ["SHIFT_SWAP_REQUEST", "SHIFT_SWAP_REVIEW", "SHIFT_ASSIGNED"] : []),
    ...(preferences.inAppNotifications && preferences.notifyDocumentUpdates ? ["EMPLOYEE_DOCUMENT"] : []),
    ...(preferences.inAppNotifications && preferences.notifyPeopleUpdates ? ["PERFORMANCE_REVIEW", "ONBOARDING_TASK"] : []),
    ...(preferences.inAppNotifications && preferences.notifyPayrollUpdates ? ["PAYROLL_STATEMENT"] : []),
    "ROLE_PROMOTION", "DEPARTMENT_HEAD_APPOINTMENT", "SUPPORT_REPLY",
  ];
  if (!enabledTypes.length) return res.json({ success: true, notifications: [], unreadCount: 0 });
  const where = { organizationId: req.organizationId!, userId: req.userId!, type: { in: enabledTypes } };
  const [notifications, unreadCount] = await Promise.all([
    prisma.notification.findMany({ where, orderBy: { createdAt: "desc" }, take: 30 }),
    prisma.notification.count({ where: { ...where, readAt: null } }),
  ]);
  return res.json({ success: true, notifications, unreadCount });
}));

app.patch("/api/notifications/:notificationId/read", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const result = await prisma.notification.updateMany({
    where: { id: req.params.notificationId, organizationId: req.organizationId!, userId: req.userId!, readAt: null },
    data: { readAt: new Date() },
  });
  if (result.count === 0) {
    const exists = await prisma.notification.findFirst({ where: { id: req.params.notificationId, organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } });
    if (!exists) return res.status(404).json({ success: false, message: "Notification not found." });
  }
  return res.json({ success: true });
}));

app.post("/api/notifications/read-all", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  await prisma.notification.updateMany({
    where: { organizationId: req.organizationId!, userId: req.userId!, readAt: null },
    data: { readAt: new Date() },
  });
  return res.json({ success: true });
}));

app.patch("/api/settings/logo", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can update the company logo." });
  const parsed = workspaceLogoSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Logo must be a PNG, JPEG or WebP image no larger than 1 MB." });
  const data = parsed.data.logoData;
  if (data !== null) {
    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(data);
    if (!match) return res.status(400).json({ success: false, message: "Use a PNG, JPEG or WebP image." });
    const bytes = Buffer.from(match[2], "base64");
    const valid = match[1] === "png" ? bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : match[1] === "jpeg" ? bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff : bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
    if (!valid || bytes.length > 1024 * 1024) return res.status(400).json({ success: false, message: "The image is invalid or exceeds the 1 MB limit." });
  }
  const organization = await prisma.$transaction(async (tx) => {
    const updated = await tx.organization.update({ where: { id: req.organizationId! }, data: { logoData: data }, select: { id: true, logoData: true } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: data ? "WORKSPACE_LOGO_UPDATED" : "WORKSPACE_LOGO_REMOVED", entityType: "Organization", entityId: updated.id, metadata: {} } });
    return updated;
  });
  return res.json({ success: true, logoData: organization.logoData });
}));

app.get("/api/settings", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "Only workspace owners and administrators can view workspace settings." });
  }
  const organization = await prisma.organization.findUnique({
    where: { id: req.organizationId! },
    select: { id: true, name: true, timezone: true, currency: true, emailNotifications: true, weeklySummary: true, inAppNotifications: true, notifyLeaveUpdates: true, notifyShiftUpdates: true, notifyDocumentUpdates: true, notifyPeopleUpdates: true, notifyPayrollUpdates: true, logoData: true },
  });
  if (!organization) return res.status(404).json({ success: false, message: "Workspace not found." });
  return res.json({ success: true, settings: organization });
}));

app.patch("/api/settings", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "Only workspace owners and administrators can update workspace settings." });
  }
  const parsed = workspaceSettingsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the workspace settings. Currency must be a three-letter code." });
  try { new Intl.DateTimeFormat("en-US", { timeZone: parsed.data.timezone }); }
  catch { return res.status(400).json({ success: false, message: "Enter a valid IANA timezone, for example Africa/Nairobi." }); }
  const updated = await prisma.$transaction(async (tx) => {
    const organization = await tx.organization.update({
      where: { id: req.organizationId! },
      data: { ...parsed.data, currency: parsed.data.currency.toUpperCase() },
      select: { id: true, name: true, timezone: true, currency: true, emailNotifications: true, weeklySummary: true, inAppNotifications: true, notifyLeaveUpdates: true, notifyShiftUpdates: true, notifyDocumentUpdates: true, notifyPeopleUpdates: true, notifyPayrollUpdates: true },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "WORKSPACE_SETTINGS_UPDATED", entityType: "Organization", entityId: organization.id, metadata: { timezone: organization.timezone, currency: organization.currency } } });
    return organization;
  });
  return res.json({ success: true, settings: updated });
}));


const pushSubscriptionSchema = z.object({
  endpoint: z.string().url().max(4096).refine((value) => value.startsWith("https://"), "A secure push endpoint is required."),
  keys: z.object({ p256dh: z.string().min(20).max(512), auth: z.string().min(10).max(256) }),
});
const pushEndpointSchema = z.object({ endpoint: z.string().url().max(4096) });
const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
const vapidSubject = process.env.VAPID_SUBJECT || "mailto:support@nexora.app";
const pushConfigured = Boolean(vapidPublicKey && vapidPrivateKey);
if (pushConfigured) webpush.setVapidDetails(vapidSubject, vapidPublicKey!, vapidPrivateKey!);

type PushEvent = { organizationId: string; userId: string; type: string; title: string; message: string; href?: string | null };

async function sendPushToUser(event: PushEvent): Promise<void> {
  try {
    const [preferences, recipient] = await Promise.all([
      prisma.organization.findUnique({ where: { id: event.organizationId }, select: { name: true, emailNotifications: true, inAppNotifications: true, notifyLeaveUpdates: true, notifyShiftUpdates: true, notifyDocumentUpdates: true, notifyPeopleUpdates: true, notifyPayrollUpdates: true } }),
      prisma.user.findUnique({ where: { id: event.userId }, select: { name: true, email: true } }),
    ]);
    if (!preferences || !recipient) return;
    const categoryEnabled =
      (["LEAVE_REQUEST", "LEAVE_REVIEW"].includes(event.type) && preferences.notifyLeaveUpdates) ||
      (["SHIFT_SWAP_REQUEST", "SHIFT_SWAP_REVIEW", "SHIFT_ASSIGNED", "TIMESHEET_REVIEW", "TIMESHEET_REOPENED"].includes(event.type) && preferences.notifyShiftUpdates) ||
      (event.type === "EMPLOYEE_DOCUMENT" && preferences.notifyDocumentUpdates) ||
      (["PERFORMANCE_REVIEW", "ONBOARDING_TASK", "OFFBOARDING_TASK"].includes(event.type) && preferences.notifyPeopleUpdates) ||
      (event.type === "PAYROLL_STATEMENT" && preferences.notifyPayrollUpdates) ||
      event.type === "SUPPORT_REPLY";

    if (preferences.emailNotifications && categoryEnabled) {
      const emailResult = await sendNotificationEmail({
        to: recipient.email,
        recipientName: recipient.name,
        organizationName: preferences.name,
        title: event.title,
        message: event.message,
      });
      if (emailResult.status === "failed") console.error("Workspace email delivery failed:", emailResult.reason);
    }

    if (!pushConfigured || !preferences.inAppNotifications || !categoryEnabled) return;
    const subscriptions = await prisma.pushSubscription.findMany({ where: { organizationId: event.organizationId, userId: event.userId } });
    const payload = JSON.stringify({ title: event.title, body: event.message, url: "/", tag: "nexora-" + event.type.toLowerCase() });
    await Promise.all(subscriptions.map(async (subscription) => {
      try {
        await webpush.sendNotification({ endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } }, payload);
      } catch (error) {
        const statusCode = typeof error === "object" && error !== null && "statusCode" in error ? Number(error.statusCode) : 0;
        if (statusCode === 404 || statusCode === 410) await prisma.pushSubscription.deleteMany({ where: { id: subscription.id, organizationId: event.organizationId, userId: event.userId } });
        else console.error("Workspace push delivery failed:", statusCode || error);
      }
    }));
  } catch (error) { console.error("Could not dispatch workspace notification:", error); }
}

app.get("/api/push/public-key", requireAuth, requireOrganization, asyncRoute(async (_req, res) => {
  if (!pushConfigured) return res.status(503).json({ success: false, code: "PUSH_NOT_CONFIGURED", message: "Browser push is not configured yet." });
  return res.json({ success: true, publicKey: vapidPublicKey });
}));

app.get("/api/push/status", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const count = await prisma.pushSubscription.count({ where: { organizationId: req.organizationId!, userId: req.userId! } });
  return res.json({ success: true, configured: pushConfigured, subscribed: count > 0, devices: count });
}));

app.post("/api/push/subscribe", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!pushConfigured) return res.status(503).json({ success: false, code: "PUSH_NOT_CONFIGURED", message: "Browser push is not configured yet." });
  const parsed = pushSubscriptionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "The browser push subscription is invalid." });
  const subscription = parsed.data;
  await prisma.pushSubscription.upsert({
    where: { endpoint: subscription.endpoint },
    create: {
      organizationId: req.organizationId!, userId: req.userId!, endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh, auth: subscription.keys.auth,
      userAgent: String(req.headers["user-agent"] || "").slice(0, 1000) || null,
    },
    update: {
      organizationId: req.organizationId!, userId: req.userId!,
      p256dh: subscription.keys.p256dh, auth: subscription.keys.auth,
      userAgent: String(req.headers["user-agent"] || "").slice(0, 1000) || null,
    },
  });
  return res.status(201).json({ success: true, message: "This browser is now subscribed to Nexora push notifications." });
}));

app.delete("/api/push/subscribe", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const parsed = pushEndpointSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "A valid push endpoint is required." });
  await prisma.pushSubscription.deleteMany({
    where: { endpoint: parsed.data.endpoint, organizationId: req.organizationId!, userId: req.userId! },
  });
  return res.json({ success: true, message: "Browser push notifications have been disabled for this device." });
}));

app.post("/api/push/test", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!pushConfigured) return res.status(503).json({ success: false, code: "PUSH_NOT_CONFIGURED", message: "Browser push is not configured yet." });
  const subscriptions = await prisma.pushSubscription.findMany({ where: { organizationId: req.organizationId!, userId: req.userId! } });
  if (!subscriptions.length) return res.status(404).json({ success: false, message: "This browser has not enabled push notifications." });
  const payload = JSON.stringify({ title: "Nexora notifications are working", body: "You will receive important workspace updates on this device.", url: "/" });
  let sent = 0;
  for (const subscription of subscriptions) {
    try {
      await webpush.sendNotification({ endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } }, payload);
      sent += 1;
    } catch (error) {
      const statusCode = typeof error === "object" && error !== null && "statusCode" in error ? Number(error.statusCode) : 0;
      if (statusCode === 404 || statusCode === 410) await prisma.pushSubscription.deleteMany({ where: { id: subscription.id } });
      else console.error("Push delivery failed:", statusCode || error);
    }
  }
  return res.json({ success: true, sent, message: sent ? "Test push notification sent." : "No active browser subscriptions could be reached." });
}));

app.get("/health/live", (_req, res) => {
  return res.json({ success: true, service: "nexora-api", status: "alive" });
});

app.get("/health/ready", asyncRoute(async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  return res.json({ success: true, service: "nexora-api", status: "ready", database: "connected" });
}));

app.get("/health", asyncRoute(async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  return res.json({ success: true, service: "nexora-api", status: "ok", database: "connected" });
}));

app.post("/api/auth/register", authLimiter, asyncRoute(async (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check your registration details.", errors: parsed.error.flatten() });
  const name = parsed.data.name;
  const email = parsed.data.email.toLowerCase();
  const organizationName = parsed.data.organizationName;
  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) return res.status(409).json({ success: false, message: "An account with this email already exists." });

  const baseSlug = organizationName.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "workspace";
  const slug = baseSlug + "-" + randomBytes(3).toString("hex");
  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  const result = await prisma.$transaction(async (tx) => {
    const organization = await tx.organization.create({ data: { name: organizationName, slug } });
    const freePlan = await tx.subscriptionPlan.findUnique({ where: { code: "free" }, select: { id: true } });
    if (!freePlan) throw new Error("The Free subscription plan has not been seeded.");
    await tx.organizationSubscription.create({ data: { organizationId: organization.id, planId: freePlan.id } });
    const user = await tx.user.create({ data: { name, email, passwordHash } });
    await tx.membership.create({ data: { userId: user.id, organizationId: organization.id, role: "OWNER" } });
    await tx.auditLog.create({ data: { organizationId: organization.id, userId: user.id, action: "ORGANIZATION_CREATED", entityType: "Organization", entityId: organization.id } });
    return { user, organization };
  });

  const refreshToken = randomBytes(48).toString("base64url");
  await prisma.refreshSession.create({
    data: { userId: result.user.id, tokenHash: hashToken(refreshToken), familyId: randomUUID(), expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) },
  });
  setRefreshCookie(res, refreshToken);
  return res.status(201).json({
    success: true,
    accessToken: createAccessToken(result.user.id),
    user: { id: result.user.id, name: result.user.name, email: result.user.email, profileImageData: result.user.profileImageData },
    organization: { id: result.organization.id, name: result.organization.name, slug: result.organization.slug, role: "OWNER" },
  });
}));

app.post("/api/auth/password-reset/request", authLimiter, asyncRoute(async (req, res) => {
  const parsed = passwordResetRequestSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter a valid email address." });
  const genericMessage = "If an account exists for that email, a password reset link will be sent shortly.";
  const user = await prisma.user.findUnique({ where: { email: parsed.data.email.toLowerCase() }, select: { id: true, name: true, email: true, isSuspended: true } });
  if (!user || user.isSuspended) return res.json({ success: true, message: genericMessage });
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  await prisma.$transaction(async tx => {
    await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: now } });
    await tx.passwordResetToken.create({ data: { userId: user.id, tokenHash: hashToken(token), expiresAt: new Date(now.getTime() + 60 * 60 * 1000) } });
  });
  const frontend = (process.env.FRONTEND_URL || allowedOrigins[0] || "").replace(/\/$/, "");
  const resetUrl = frontend ? `${frontend}/reset-password?token=${token}` : null;
  if (resetUrl) {
    const delivery = await sendNotificationEmail({
      to: user.email,
      recipientName: user.name,
      organizationName: "Nexora",
      title: "Reset your Nexora password",
      message: "A password reset was requested for your account. This secure link expires in one hour and can only be used once. If you did not request this, you can ignore this email.",
      actionUrl: resetUrl,
    });
    if (delivery.status !== "sent") console.error("Password reset email delivery failed:", delivery.reason ?? delivery.status);
  }
  return res.json({
    success: true,
    message: genericMessage,
    ...(process.env.NODE_ENV !== "production" && resetUrl ? { resetUrl } : {}),
  });
}));

app.post("/api/auth/password-reset/confirm", authLimiter, asyncRoute(async (req, res) => {
  const parsed = passwordResetConfirmSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Use a valid reset link and a password of at least 8 characters." });
  const tokenHash = hashToken(parsed.data.token);
  const reset = await prisma.passwordResetToken.findUnique({ where: { tokenHash }, select: { id: true, userId: true, expiresAt: true, usedAt: true } });
  if (!reset || reset.usedAt || reset.expiresAt <= new Date()) return res.status(400).json({ success: false, message: "This password reset link is invalid, expired or already used. Request a new link." });
  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  const now = new Date();
  const completed = await prisma.$transaction(async tx => {
    const claimed = await tx.passwordResetToken.updateMany({
      where: { id: reset.id, tokenHash, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) return false;
    await tx.user.update({ where: { id: reset.userId }, data: { passwordHash } });
    await tx.refreshSession.updateMany({ where: { userId: reset.userId, revokedAt: null }, data: { revokedAt: now } });
    await tx.passwordResetToken.updateMany({ where: { userId: reset.userId, usedAt: null }, data: { usedAt: now } });
    return true;
  });
  if (!completed) return res.status(409).json({ success: false, message: "This password reset link has already been used. Request a new link." });
  return res.json({ success: true, message: "Your password has been changed. Sign in again using your new password." });
}));

app.post("/api/auth/login", authLimiter, asyncRoute(async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter a valid email and password." });
  const user = await prisma.user.findUnique({ where: { email: parsed.data.email.toLowerCase() } });
  if (!user || !(await bcrypt.compare(parsed.data.password, user.passwordHash))) {
    return res.status(401).json({ success: false, message: "Invalid email or password." });
  }
  if (user.isSuspended) return res.status(403).json({ success: false, code: "ACCOUNT_SUSPENDED", message: "This Nexora account has been suspended. Contact platform support." });
  const memberships = await prisma.membership.findMany({
    where: { userId: user.id }, include: { organization: { select: { id: true, name: true, slug: true, logoData: true } } },
  });
  const refreshToken = randomBytes(48).toString("base64url");
  await prisma.refreshSession.create({
    data: { userId: user.id, tokenHash: hashToken(refreshToken), familyId: randomUUID(), expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) },
  });
  setRefreshCookie(res, refreshToken);
  return res.json({
    success: true, accessToken: createAccessToken(user.id),
    user: { id: user.id, name: user.name, email: user.email, profileImageData: user.profileImageData },
    organizations: memberships.map((m) => ({ ...m.organization, role: m.role })),
  });
}));

app.post("/api/auth/refresh", refreshLimiter, asyncRoute(async (req, res) => {
  const token = req.cookies?.[refreshCookie];
  if (!token) return res.status(401).json({ success: false, message: "Authentication required." });
  const session = await prisma.refreshSession.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!session || session.expiresAt <= new Date()) {
    clearRefreshCookie(res);
    return res.status(401).json({ success: false, message: "Session expired. Please sign in again." });
  }
  if (session.revokedAt) {
    // A revoked token presented again is evidence that a rotated token may
    // have been copied. Revoke every active descendant in this token family.
    await prisma.refreshSession.updateMany({
      where: { familyId: session.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    clearRefreshCookie(res);
    return res.status(401).json({ success: false, message: "This session was revoked after token reuse was detected. Please sign in again." });
  }
  const account = await prisma.user.findUnique({ where: { id: session.userId }, select: { isSuspended: true } });
  if (!account || account.isSuspended) {
    await prisma.refreshSession.updateMany({ where: { userId: session.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    clearRefreshCookie(res);
    return res.status(403).json({ success: false, code: "ACCOUNT_SUSPENDED", message: "This Nexora account has been suspended. Contact platform support." });
  }
  const nextToken = randomBytes(48).toString("base64url");
  const rotated = await prisma.$transaction(async (tx) => {
    const revoked = await tx.refreshSession.updateMany({
      where: { id: session.id, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { revokedAt: new Date() },
    });
    if (revoked.count !== 1) return false;
    await tx.refreshSession.create({
      data: { userId: session.userId, tokenHash: hashToken(nextToken), familyId: session.familyId, expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) },
    });
    return true;
  });
  if (!rotated) {
    clearRefreshCookie(res);
    return res.status(401).json({ success: false, message: "Session expired. Please sign in again." });
  }
  setRefreshCookie(res, nextToken);
  return res.json({ success: true, accessToken: createAccessToken(session.userId) });
}));

app.post("/api/auth/logout", asyncRoute(async (req, res) => {
  const token = req.cookies?.[refreshCookie];
  if (token) await prisma.refreshSession.updateMany({ where: { tokenHash: hashToken(token), revokedAt: null }, data: { revokedAt: new Date() } });
  clearRefreshCookie(res);
  return res.json({ success: true, message: "Signed out." });
}));

app.get("/api/auth/me", requireAuth, asyncRoute(async (req, res) => {
  const user = await prisma.user.findUnique({
    where: { id: req.userId! },
    select: { id: true, name: true, email: true, profileImageData: true, memberships: { include: { organization: { select: { id: true, name: true, slug: true, logoData: true } } } } },
  });
  if (!user) return res.status(404).json({ success: false, message: "Account not found." });
  return res.json({
    success: true,
    user: { id: user.id, name: user.name, email: user.email, profileImageData: user.profileImageData },
    organizations: user.memberships.map((m) => ({ ...m.organization, role: m.role })),
  });
}));


app.patch("/api/auth/password", requireAuth, asyncRoute(async (req, res) => {
  const parsed = passwordChangeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "The new password must be at least 8 characters." });
  const user = await prisma.user.findUnique({ where: { id: req.userId! }, select: { id: true, passwordHash: true } });
  if (!user || !(await bcrypt.compare(parsed.data.currentPassword, user.passwordHash))) {
    return res.status(400).json({ success: false, message: "Your current password is incorrect." });
  }
  if (parsed.data.currentPassword === parsed.data.newPassword) {
    return res.status(400).json({ success: false, message: "Choose a new password that is different from your current password." });
  }
  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
    await tx.refreshSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await tx.auditLog.createMany({
      data: (await tx.membership.findMany({ where: { userId: user.id }, select: { organizationId: true } }))
        .map(membership => ({ organizationId: membership.organizationId, userId: user.id, action: "ACCOUNT_PASSWORD_CHANGED", entityType: "User", entityId: user.id })),
    });
  });
  clearRefreshCookie(res);
  return res.json({ success: true, message: "Password changed. Sign in again on your devices." });
}));

app.patch("/api/auth/profile", requireAuth, asyncRoute(async (req, res) => {
  const parsed = profileSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please enter a valid name and email address." });
  const email = parsed.data.email.toLowerCase();
  try {
    const updated = await prisma.$transaction(async (tx) => {
      const user = await tx.user.update({
        where: { id: req.userId! },
        data: { name: parsed.data.name, email, ...(parsed.data.profileImageData !== undefined ? { profileImageData: parsed.data.profileImageData } : {}) },
        select: { id: true, name: true, email: true, profileImageData: true },
      });
      await tx.employee.updateMany({
        where: { userId: req.userId! },
        data: { name: parsed.data.name, email },
      });
      return user;
    });
    return res.json({ success: true, user: updated });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "That email address is already used by another account." });
    }
    throw error;
  }
}));

app.get("/api/my-employee", requireAuth, requireOrganization, requireFeature("employeeSelfService"), asyncRoute(async (req, res) => {
  if (req.role !== "EMPLOYEE") {
    return res.status(403).json({ success: false, message: "This endpoint is for employee self-service accounts." });
  }
  const employee = await prisma.employee.findFirst({
    where: { organizationId: req.organizationId!, userId: req.userId! },
    select: {
      id: true,
      name: true,
      email: true,
      jobTitle: true,
      department: true,
      status: true,
      createdAt: true,
      user: { select: { id: true, email: true } },
      organization: { select: { id: true, name: true, timezone: true, currency: true } },
    },
  });
  if (!employee) {
    return res.status(404).json({ success: false, message: "Your employee record is not linked to this account. Ask your HR administrator to send you an invitation." });
  }
  return res.json({
    success: true,
    employee: {
      id: employee.id,
      name: employee.name,
      email: employee.email,
      jobTitle: employee.jobTitle,
      department: employee.department,
      status: employee.status,
      recordCreatedAt: employee.createdAt,
      accountLinked: Boolean(employee.user),
      accountEmail: employee.user?.email ?? null,
    },
    organization: employee.organization,
  });
}));

app.get("/api/performance-reviews", requireAuth, requireOrganization, requireFeature("performance", "basic"), asyncRoute(async (req, res) => {
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const reviews = await prisma.performanceReview.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}), ...(req.role === "MANAGER" ? { employeeId: { in: managerEmployeeIds ?? [] } } : {}) },
    include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    orderBy: [{ publishedAt: "desc" }],
  });
  return res.json({ success: true, reviews });
}));

app.post("/api/performance-reviews", requireAuth, requireOrganization, requireFeature("performance", "basic"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "Only managers and HR can publish performance reviews." });
  }
  const parsed = performanceReviewSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the performance review details.", errors: parsed.error.flatten() });
  const employee = await prisma.employee.findFirst({
    where: { id: parsed.data.employeeId, organizationId: req.organizationId!, status: { not: "TERMINATED" } },
    select: { id: true, userId: true, name: true },
  });
  if (!employee) return res.status(404).json({ success: false, message: "Active employee not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, employee.id))) return res.status(403).json({ success: false, message: "You can only publish reviews for employees in your department." });
  try {
    const review = await prisma.$transaction(async tx => {
      const created = await tx.performanceReview.create({
        data: { ...parsed.data, organizationId: req.organizationId!, createdById: req.userId! },
        include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
      });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "PERFORMANCE_REVIEW_PUBLISHED", entityType: "PerformanceReview", entityId: created.id, metadata: { employeeId: employee.id, reviewPeriod: created.reviewPeriod, rating: created.rating } } });
      if (employee.userId) await tx.notification.create({
        data: { organizationId: req.organizationId!, userId: employee.userId, type: "PERFORMANCE_REVIEW", title: "Performance review published", message: `Your performance review for ${created.reviewPeriod} is available in your Performance workspace.`, href: "Performance" },
      });
      return created;
    });
    if (employee.userId) await sendPushToUser({ organizationId: req.organizationId!, userId: employee.userId, type: "PERFORMANCE_REVIEW", title: "Performance review published", message: "Your performance review for " + review.reviewPeriod + " is available in your Performance workspace.", href: "Performance" });
    return res.status(201).json({ success: true, review });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "A review for this employee and period already exists." });
    }
    throw error;
  }
}));


app.get("/api/assets", requireAuth, requireOrganization, requireFeature("assets"), asyncRoute(async (req, res) => {
  if (!canManageEmployeeDocuments(req.role)) {
    return res.status(403).json({ success: false, message: "Only HR, administrators and owners can view company assets." });
  }
  const assets = await prisma.asset.findMany({
    where: { organizationId: req.organizationId! },
    include: { assignments: { orderBy: { assignedAt: "desc" }, take: 10, include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } } } },
    orderBy: [{ status: "asc" }, { name: "asc" }],
  });
  return res.json({ success: true, assets });
}));

app.post("/api/assets", requireAuth, requireOrganization, requireFeature("assets"), asyncRoute(async (req, res) => {
  if (!canManageEmployeeDocuments(req.role)) return res.status(403).json({ success: false, message: "Only HR, administrators and owners can register assets." });
  const parsed = assetCreateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the asset details and try again." });
  const purchaseDate = parsed.data.purchaseDate ? parseAttendanceDate(parsed.data.purchaseDate) : null;
  if (parsed.data.purchaseDate && !purchaseDate) return res.status(400).json({ success: false, message: "Enter a valid purchase date." });
  try {
    const asset = await prisma.$transaction(async tx => {
      const created = await tx.asset.create({ data: { ...parsed.data, purchaseDate, organizationId: req.organizationId! } });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ASSET_CREATED", entityType: "Asset", entityId: created.id, metadata: { assetTag: created.assetTag, name: created.name } } });
      return created;
    });
    return res.status(201).json({ success: true, asset });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return res.status(409).json({ success: false, message: "That asset tag is already in use in this workspace." });
    throw error;
  }
}));

app.patch("/api/assets/:assetId", requireAuth, requireOrganization, requireFeature("assets"), asyncRoute(async (req, res) => {
  if (!canManageEmployeeDocuments(req.role)) return res.status(403).json({ success: false, message: "Only HR, administrators and owners can update assets." });
  const parsed = assetUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the asset update." });
  const existing = await prisma.asset.findFirst({ where: { id: req.params.assetId, organizationId: req.organizationId! } });
  if (!existing) return res.status(404).json({ success: false, message: "Asset not found." });
  if (existing.status === "ASSIGNED" && parsed.data.status !== undefined) return res.status(409).json({ success: false, message: "Return the asset before changing its status." });
  const purchaseDate = parsed.data.purchaseDate === undefined ? undefined : parsed.data.purchaseDate ? parseAttendanceDate(parsed.data.purchaseDate) : null;
  if (parsed.data.purchaseDate && !purchaseDate) return res.status(400).json({ success: false, message: "Enter a valid purchase date." });
  try {
    const updated = await prisma.$transaction(async tx => {
      const changed = await tx.asset.updateMany({
        where: { id: existing.id, organizationId: req.organizationId!, ...(parsed.data.status !== undefined ? { status: { not: "ASSIGNED" } } : {}) },
        data: { ...parsed.data, ...(parsed.data.purchaseDate !== undefined ? { purchaseDate: purchaseDate! } : {}) },
      });
      if (changed.count !== 1) return null;
      const record = await tx.asset.findFirst({ where: { id: existing.id, organizationId: req.organizationId! } });
      if (!record) return null;
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ASSET_UPDATED", entityType: "Asset", entityId: record.id, metadata: { previousStatus: existing.status, status: record.status } } });
      return record;
    });
    if (!updated) return res.status(409).json({ success: false, message: "The asset was assigned or changed while you were editing it. Refresh the register and try again." });
    return res.json({ success: true, asset: updated });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return res.status(409).json({ success: false, message: "That asset tag is already in use in this workspace." });
    throw error;
  }
}));

app.post("/api/assets/:assetId/assign", requireAuth, requireOrganization, requireFeature("assets"), asyncRoute(async (req, res) => {
  if (!canManageEmployeeDocuments(req.role)) return res.status(403).json({ success: false, message: "Only HR, administrators and owners can assign company assets." });
  const parsed = assetAssignSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose an employee and check the assignment details." });
  const dueBackAt = parsed.data.dueBackAt ? parseAttendanceDate(parsed.data.dueBackAt) : null;
  if (parsed.data.dueBackAt && !dueBackAt) return res.status(400).json({ success: false, message: "Enter a valid expected return date." });
  const employee = await prisma.employee.findFirst({ where: { id: parsed.data.employeeId, organizationId: req.organizationId!, status: { not: "TERMINATED" } }, select: { id: true, name: true } });
  if (!employee) return res.status(404).json({ success: false, message: "Active employee not found in this workspace." });
  const result = await prisma.$transaction(async tx => {
    const claimed = await tx.asset.updateMany({ where: { id: req.params.assetId, organizationId: req.organizationId!, status: "AVAILABLE" }, data: { status: "ASSIGNED" } });
    if (claimed.count !== 1) return null;
    const assignment = await tx.assetAssignment.create({
      data: { organizationId: req.organizationId!, assetId: req.params.assetId, employeeId: employee.id, assignedById: req.userId!, dueBackAt, notes: parsed.data.notes },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ASSET_ASSIGNED", entityType: "AssetAssignment", entityId: assignment.id, metadata: { assetId: req.params.assetId, employeeId: employee.id } } });
    return assignment;
  });
  if (!result) return res.status(409).json({ success: false, message: "Asset is not available for assignment. Refresh the register." });
  return res.status(201).json({ success: true, assignment: result });
}));

app.post("/api/assets/:assetId/return", requireAuth, requireOrganization, requireFeature("assets"), asyncRoute(async (req, res) => {
  if (!canManageEmployeeDocuments(req.role)) return res.status(403).json({ success: false, message: "Only HR, administrators and owners can record asset returns." });
  const parsed = assetReturnSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the return condition." });
  const assignment = await prisma.assetAssignment.findFirst({ where: { assetId: req.params.assetId, organizationId: req.organizationId!, returnedAt: null }, orderBy: { assignedAt: "desc" } });
  if (!assignment) return res.status(404).json({ success: false, message: "No active assignment was found for this asset." });
  const returned = await prisma.$transaction(async tx => {
    const changed = await tx.assetAssignment.updateMany({
      where: { id: assignment.id, organizationId: req.organizationId!, returnedAt: null },
      data: { returnedAt: new Date(), returnCondition: parsed.data.returnCondition, notes: parsed.data.notes ? [assignment.notes, parsed.data.notes].filter(Boolean).join("\n") : assignment.notes },
    });
    if (changed.count !== 1) return null;
    const record = await tx.assetAssignment.findUnique({ where: { id: assignment.id } });
    await tx.asset.updateMany({
      where: { id: req.params.assetId, organizationId: req.organizationId!, status: "ASSIGNED" },
      data: {
        status: parsed.data.returnCondition === "MISSING" ? "LOST" : parsed.data.returnCondition === "DAMAGED" ? "UNDER_MAINTENANCE" : "AVAILABLE",
        condition: parsed.data.returnCondition === "MISSING" || parsed.data.returnCondition === "DAMAGED" ? "POOR" : parsed.data.returnCondition,
      },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ASSET_RETURNED", entityType: "AssetAssignment", entityId: assignment.id, metadata: { assetId: req.params.assetId, returnCondition: parsed.data.returnCondition } } });
    return record;
  });
  if (!returned) return res.status(409).json({ success: false, message: "This asset return has already been recorded. Refresh the register." });
  return res.json({ success: true, assignment: returned });
}));

app.get("/api/offboarding-cases", requireAuth, requireOrganization, requireFeature("offboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "Only HR and managers can view offboarding cases." });
  }
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const cases = await prisma.offboardingCase.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "MANAGER" ? { employeeId: { in: managerEmployeeIds ?? [] } } : {}) },
    include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true , user: { select: { profileImageData: true } } } }, tasks: { orderBy: { createdAt: "asc" } } },
    orderBy: [{ status: "asc" }, { lastWorkingDay: "asc" }],
  });
  return res.json({ success: true, cases });
}));

app.post("/api/offboarding-cases", requireAuth, requireOrganization, requireFeature("offboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER"].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "Only HR, administrators and owners can start offboarding." });
  }
  const parsed = offboardingCaseSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the offboarding details and checklist." });
  const lastWorkingDay = parseAttendanceDate(parsed.data.lastWorkingDay);
  if (!lastWorkingDay) return res.status(400).json({ success: false, message: "Enter a valid last working day." });
  const employee = await prisma.employee.findFirst({ where: { id: parsed.data.employeeId, organizationId: req.organizationId!, status: { not: "TERMINATED" } }, select: { id: true, name: true } });
  if (!employee) return res.status(404).json({ success: false, message: "Active employee not found in this workspace." });
  try {
    const record = await prisma.$transaction(async tx => {
      const created = await tx.offboardingCase.create({
        data: { organizationId: req.organizationId!, employeeId: employee.id, lastWorkingDay, reason: parsed.data.reason, notes: parsed.data.notes, createdById: req.userId!, tasks: { create: parsed.data.tasks.map(task => ({ title: task.title, description: task.description })) } },
        include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true , user: { select: { profileImageData: true } } } }, tasks: true },
      });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "OFFBOARDING_STARTED", entityType: "OffboardingCase", entityId: created.id, metadata: { employeeId: employee.id, lastWorkingDay: parsed.data.lastWorkingDay } } });
      return created;
    });
    return res.status(201).json({ success: true, offboardingCase: record });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return res.status(409).json({ success: false, message: "An offboarding case already exists for this employee." });
    throw error;
  }
}));

app.patch("/api/offboarding-cases/:caseId", requireAuth, requireOrganization, requireFeature("offboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER"].includes(req.role ?? "")) return res.status(403).json({ success: false, message: "Only HR can update offboarding cases." });
  const parsed = offboardingCaseUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the offboarding update." });
  const existing = await prisma.offboardingCase.findFirst({ where: { id: req.params.caseId, organizationId: req.organizationId! }, select: { id: true, status: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Offboarding case not found." });
  const lastWorkingDay = parsed.data.lastWorkingDay === undefined ? undefined : parseAttendanceDate(parsed.data.lastWorkingDay);
  if (parsed.data.lastWorkingDay && !lastWorkingDay) return res.status(400).json({ success: false, message: "Enter a valid last working day." });
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "OffboardingCase" WHERE "id" = ${existing.id} AND "organizationId" = ${req.organizationId!} FOR UPDATE`;
    const current = await tx.offboardingCase.findFirst({
      where: { id: existing.id, organizationId: req.organizationId! },
      include: { tasks: { select: { status: true } } },
    });
    if (!current) return { kind: "missing" as const };
    if (parsed.data.status === "COMPLETED" && current.tasks.some(task => task.status !== "COMPLETED")) return { kind: "tasks_pending" as const };
    const record = await tx.offboardingCase.update({
      where: { id: current.id },
      data: { ...parsed.data, ...(parsed.data.lastWorkingDay !== undefined ? { lastWorkingDay: lastWorkingDay! } : {}), ...(parsed.data.status !== undefined ? { completedAt: parsed.data.status === "COMPLETED" ? new Date() : null } : {}) },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true , user: { select: { profileImageData: true } } } }, tasks: { orderBy: { createdAt: "asc" } } },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "OFFBOARDING_UPDATED", entityType: "OffboardingCase", entityId: record.id, metadata: { previousStatus: current.status, status: record.status } } });
    return { kind: "updated" as const, record };
  });
  if (outcome.kind === "missing") return res.status(404).json({ success: false, message: "Offboarding case not found." });
  if (outcome.kind === "tasks_pending") return res.status(409).json({ success: false, message: "Complete every clearance task before closing this offboarding case." });
  return res.json({ success: true, offboardingCase: outcome.record });
}));

app.post("/api/offboarding-cases/:caseId/finalize", requireAuth, requireOrganization, requireFeature("offboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER"].includes(req.role ?? "")) return res.status(403).json({ success: false, message: "Only HR, administrators and owners can finalize an employee exit." });
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "OffboardingCase" WHERE "id" = ${req.params.caseId} AND "organizationId" = ${req.organizationId!} FOR UPDATE`;
    const record = await tx.offboardingCase.findFirst({
      where: { id: req.params.caseId, organizationId: req.organizationId! },
      include: { employee: { select: { id: true, name: true, status: true, userId: true } }, tasks: { select: { status: true } } },
    });
    if (!record) return { kind: "missing" as const };
    if (record.status !== "COMPLETED" || record.tasks.some(task => task.status !== "COMPLETED")) return { kind: "clearance" as const };
    const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
    if (record.lastWorkingDay > today) return { kind: "early" as const, lastWorkingDay: record.lastWorkingDay };
    if (record.employee.status === "TERMINATED") return { kind: "already" as const };
    if (record.employee.userId) {
      const membership = await tx.membership.findUnique({ where: { userId_organizationId: { userId: record.employee.userId, organizationId: req.organizationId! } }, select: { role: true } });
      if (membership?.role === "OWNER") return { kind: "owner" as const };
    }
    const terminated = await tx.employee.update({ where: { id: record.employee.id }, data: { status: "TERMINATED", ...(record.employee.userId ? { userId: null } : {}) } });
    const reports = await tx.employee.findMany({ where: { organizationId: req.organizationId!, managerEmployeeId: record.employee.id }, select: { id: true } });
    if (reports.length) {
      await tx.employee.updateMany({ where: { organizationId: req.organizationId!, managerEmployeeId: record.employee.id }, data: { managerEmployeeId: null } });
      await tx.employeeHistory.createMany({ data: reports.map(report => ({
        organizationId: req.organizationId!, employeeId: report.id, changeType: "REPORTING_LINE_UPDATE",
        summary: "Reporting manager removed because the manager was offboarded",
        details: { previousManagerEmployeeId: record.employee.id, managerEmployeeId: null },
        effectiveDate: record.lastWorkingDay, createdById: req.userId!,
      })) });
    }
    if (record.employee.userId) await tx.membership.deleteMany({ where: { userId: record.employee.userId, organizationId: req.organizationId! } });
    await tx.employeeHistory.create({ data: {
      organizationId: req.organizationId!, employeeId: record.employee.id, changeType: "OFFBOARDING",
      summary: "Employee exit finalized and workspace access revoked",
      details: { offboardingCaseId: record.id, lastWorkingDay: record.lastWorkingDay.toISOString().slice(0, 10), reason: record.reason },
      effectiveDate: record.lastWorkingDay, createdById: req.userId!,
    } });
    await tx.auditLog.create({ data: {
      organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_OFFBOARDED",
      entityType: "Employee", entityId: record.employee.id,
      metadata: { offboardingCaseId: record.id, workspaceAccessRevoked: Boolean(record.employee.userId), lastWorkingDay: record.lastWorkingDay.toISOString().slice(0, 10) },
    } });
    return { kind: "finalized" as const, employee: terminated };
  });
  if (outcome.kind === "missing") return res.status(404).json({ success: false, message: "Offboarding case not found." });
  if (outcome.kind === "clearance") return res.status(409).json({ success: false, message: "Complete and close every clearance task before finalizing this exit." });
  if (outcome.kind === "early") return res.status(409).json({ success: false, message: "The employee's last working day has not arrived yet.", lastWorkingDay: outcome.lastWorkingDay.toISOString().slice(0, 10) });
  if (outcome.kind === "already") return res.status(409).json({ success: false, message: "This employee has already been terminated." });
  if (outcome.kind === "owner") return res.status(409).json({ success: false, message: "Transfer workspace ownership before finalizing this employee's exit." });
  return res.json({ success: true, employee: outcome.employee, message: "Employee exit finalized and workspace access revoked." });
}));

app.patch("/api/offboarding-tasks/:taskId", requireAuth, requireOrganization, requireFeature("offboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(req.role ?? "")) return res.status(403).json({ success: false, message: "Only HR and managers can update clearance tasks." });
  const parsed = offboardingTaskUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Select a valid task status." });
  const task = await prisma.offboardingTask.findFirst({ where: { id: req.params.taskId, offboardingCase: { organizationId: req.organizationId! } }, select: { id: true, caseId: true, status: true, offboardingCase: { select: { employeeId: true } } } });
  if (!task) return res.status(404).json({ success: false, message: "Clearance task not found." });
  if (!(await managerCanAccessEmployee(req, task.offboardingCase.employeeId))) return res.status(403).json({ success: false, message: "You can only update clearance tasks for employees in your department." });
  const outcome = await prisma.$transaction(async tx => {
    await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "OffboardingCase" WHERE "id" = ${task.caseId} AND "organizationId" = ${req.organizationId!} FOR UPDATE`;
    const currentCase = await tx.offboardingCase.findFirst({ where: { id: task.caseId, organizationId: req.organizationId! }, select: { status: true } });
    if (!currentCase) return { kind: "missing" as const };
    if (currentCase.status === "COMPLETED") return { kind: "closed" as const };
    const currentTask = await tx.offboardingTask.findFirst({ where: { id: task.id, caseId: task.caseId }, select: { status: true } });
    if (!currentTask) return { kind: "missing" as const };
    const item = await tx.offboardingTask.update({ where: { id: task.id }, data: { status: parsed.data.status, completedAt: parsed.data.status === "COMPLETED" ? new Date() : null } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "OFFBOARDING_TASK_UPDATED", entityType: "OffboardingTask", entityId: item.id, metadata: { caseId: task.caseId, previousStatus: currentTask.status, status: item.status } } });
    const counts = await tx.offboardingTask.groupBy({ by: ["status"], where: { caseId: task.caseId }, _count: { _all: true } });
    const total = counts.reduce((sum, row) => sum + row._count._all, 0);
    if (total > 0) await tx.offboardingCase.updateMany({ where: { id: task.caseId, status: { not: "COMPLETED" } }, data: { status: "IN_PROGRESS" } });
    return { kind: "updated" as const, item };
  });
  if (outcome.kind === "missing") return res.status(404).json({ success: false, message: "Clearance task not found." });
  if (outcome.kind === "closed") return res.status(409).json({ success: false, message: "This offboarding case is closed." });
  return res.json({ success: true, task: outcome.item });
}));

app.get("/api/onboarding-tasks", requireAuth, requireOrganization, requireFeature("onboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER", "MANAGER", "EMPLOYEE"].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "You do not have permission to view onboarding tasks." });
  }
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const tasks = await prisma.onboardingTask.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}), ...(req.role === "MANAGER" ? { employeeId: { in: managerEmployeeIds ?? [] } } : {}) },
    include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    orderBy: [{ status: "asc" }, { dueDate: "asc" }, { createdAt: "desc" }],
  });
  return res.json({ success: true, tasks });
}));

app.post("/api/onboarding-tasks", requireAuth, requireOrganization, requireFeature("onboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "Only HR and managers can assign onboarding tasks." });
  }
  const parsed = onboardingTaskSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the onboarding task details." });
  const dueDate = parsed.data.dueDate ? parseAttendanceDate(parsed.data.dueDate) : null;
  if (parsed.data.dueDate && !dueDate) return res.status(400).json({ success: false, message: "Enter a valid task due date." });
  const employee = await prisma.employee.findFirst({
    where: { id: parsed.data.employeeId, organizationId: req.organizationId!, status: { not: "TERMINATED" } },
    select: { id: true, name: true, userId: true },
  });
  if (!employee) return res.status(404).json({ success: false, message: "Employee not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, employee.id))) return res.status(403).json({ success: false, message: "You can only assign onboarding tasks to employees in your department." });
  const task = await prisma.$transaction(async tx => {
    const created = await tx.onboardingTask.create({
      data: { organizationId: req.organizationId!, employeeId: employee.id, title: parsed.data.title, description: parsed.data.description, dueDate, createdById: req.userId! },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ONBOARDING_TASK_CREATED", entityType: "OnboardingTask", entityId: created.id, metadata: { employeeId: employee.id, title: created.title } } });
    if (employee.userId) await tx.notification.create({ data: { organizationId: req.organizationId!, userId: employee.userId, type: "ONBOARDING_TASK", title: "New onboarding task", message: `You have a new onboarding task: ${created.title}.`, href: "Onboarding" } });
    return created;
  });
  if (employee.userId) await sendPushToUser({ organizationId: req.organizationId!, userId: employee.userId, type: "ONBOARDING_TASK", title: "New onboarding task", message: "You have a new onboarding task: " + task.title + ".", href: "Onboarding" });
  return res.status(201).json({ success: true, task });
}));

app.patch("/api/onboarding-tasks/:taskId", requireAuth, requireOrganization, requireFeature("onboarding"), asyncRoute(async (req, res) => {
  const parsed = onboardingTaskUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the onboarding task update." });
  const isEmployee = req.role === "EMPLOYEE";
  const existing = await prisma.onboardingTask.findFirst({
    where: { id: req.params.taskId, organizationId: req.organizationId!, ...(isEmployee ? { employee: { userId: req.userId! } } : {}) },
    select: { id: true, status: true, employeeId: true },
  });
  if (!existing) return res.status(404).json({ success: false, message: "Onboarding task not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, existing.employeeId))) return res.status(403).json({ success: false, message: "You can only update onboarding tasks for employees in your department." });
  if (isEmployee && Object.keys(parsed.data).some(key => key !== "status")) {
    return res.status(403).json({ success: false, message: "Employees can only update the status of their own onboarding tasks." });
  }
  if (!isEmployee && !["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "You do not have permission to update onboarding tasks." });
  }
  const dueDate = parsed.data.dueDate === undefined ? undefined : parsed.data.dueDate ? parseAttendanceDate(parsed.data.dueDate) : null;
  if (parsed.data.dueDate && !dueDate) return res.status(400).json({ success: false, message: "Enter a valid task due date." });
  const updated = await prisma.$transaction(async tx => {
    const task = await tx.onboardingTask.update({
      where: { id: existing.id },
      data: { ...parsed.data, ...(parsed.data.dueDate !== undefined ? { dueDate } : {}), ...(parsed.data.status !== undefined ? { completedAt: parsed.data.status === "COMPLETED" ? new Date() : null } : {}) },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ONBOARDING_TASK_UPDATED", entityType: "OnboardingTask", entityId: task.id, metadata: { previousStatus: existing.status, status: task.status } } });
    const progress = await tx.onboardingTask.groupBy({ by: ["status"], where: { organizationId: req.organizationId!, employeeId: task.employeeId }, _count: { _all: true } });
    const totalTasks = progress.reduce((sum, row) => sum + row._count._all, 0);
    const incompleteTasks = progress.filter(row => row.status !== "COMPLETED").reduce((sum, row) => sum + row._count._all, 0);
    if (totalTasks > 0 && incompleteTasks === 0) {
      const priorCompletion = await tx.employeeHistory.findFirst({ where: { organizationId: req.organizationId!, employeeId: task.employeeId, changeType: "ONBOARDING_COMPLETED" }, select: { id: true } });
      if (!priorCompletion) {
        await tx.employeeHistory.create({ data: {
          organizationId: req.organizationId!, employeeId: task.employeeId, changeType: "ONBOARDING_COMPLETED",
          summary: "Employee completed all assigned onboarding tasks",
          details: { completedTaskCount: totalTasks },
          effectiveDate: new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z"), createdById: req.userId!,
        } });
        await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_ONBOARDING_COMPLETED", entityType: "Employee", entityId: task.employeeId, metadata: { completedTaskCount: totalTasks } } });
      }
    }
    return task;
  });
  return res.json({ success: true, task: updated });
}));

app.delete("/api/onboarding-tasks/:taskId", requireAuth, requireOrganization, requireFeature("onboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "Only HR and managers can remove onboarding tasks." });
  }
  const task = await prisma.onboardingTask.findFirst({ where: { id: req.params.taskId, organizationId: req.organizationId! }, select: { id: true, title: true, employeeId: true } });
  if (!task) return res.status(404).json({ success: false, message: "Onboarding task not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, task.employeeId))) return res.status(403).json({ success: false, message: "You can only remove onboarding tasks for employees in your department." });
  await prisma.$transaction(async tx => {
    await tx.onboardingTask.delete({ where: { id: task.id } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ONBOARDING_TASK_DELETED", entityType: "OnboardingTask", entityId: task.id, metadata: { title: task.title } } });
  });
  return res.json({ success: true });
}));

app.get("/api/performance-goals", requireAuth, requireOrganization, requireFeature("performance", "basic"), asyncRoute(async (req, res) => {
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const goals = await prisma.performanceGoal.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}), ...(req.role === "MANAGER" ? { employeeId: { in: managerEmployeeIds ?? [] } } : {}) },
    include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    orderBy: [{ status: "asc" }, { dueDate: "asc" }, { createdAt: "desc" }],
  });
  return res.json({ success: true, goals });
}));

app.post("/api/performance-goals", requireAuth, requireOrganization, requireFeature("performance", "basic"), asyncRoute(async (req, res) => {
  const parsed = performanceGoalSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the goal details.", errors: parsed.error.flatten() });
  const canAssign = ["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(req.role ?? "");
  let employeeId = parsed.data.employeeId;
  if (req.role === "EMPLOYEE") {
    const ownEmployee = await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } });
    if (!ownEmployee) return res.status(404).json({ success: false, message: "Your employee record is not linked to this account." });
    employeeId = ownEmployee.id;
  } else if (!canAssign || !employeeId) {
    return res.status(403).json({ success: false, message: "You do not have permission to assign goals." });
  }
  const employee = await prisma.employee.findFirst({ where: { id: employeeId!, organizationId: req.organizationId! }, select: { id: true, status: true } });
  if (!employee || employee.status === "TERMINATED") return res.status(404).json({ success: false, message: "Active employee not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, employee.id))) return res.status(403).json({ success: false, message: "You can only assign goals to employees in your department." });
  const dueDate = parsed.data.dueDate ? parseAttendanceDate(parsed.data.dueDate) : null;
  if (parsed.data.dueDate && !dueDate) return res.status(400).json({ success: false, message: "Enter a valid goal due date." });
  const goal = await prisma.$transaction(async tx => {
    const created = await tx.performanceGoal.create({
      data: { organizationId: req.organizationId!, employeeId: employee.id, title: parsed.data.title, description: parsed.data.description, dueDate, createdById: req.userId! },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "PERFORMANCE_GOAL_CREATED", entityType: "PerformanceGoal", entityId: created.id, metadata: { employeeId: employee.id, title: created.title } } });
    return created;
  });
  return res.status(201).json({ success: true, goal });
}));

app.patch("/api/performance-goals/:goalId", requireAuth, requireOrganization, requireFeature("performance", "basic"), asyncRoute(async (req, res) => {
  const parsed = performanceGoalUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the goal update.", errors: parsed.error.flatten() });
  const existing = await prisma.performanceGoal.findFirst({
    where: { id: req.params.goalId, organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}) },
    select: { id: true, employeeId: true, title: true, progress: true, status: true },
  });
  if (!existing) return res.status(404).json({ success: false, message: "Goal not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, existing.employeeId))) return res.status(403).json({ success: false, message: "You can only manage goals for employees in your department." });
  const dueDate = parsed.data.dueDate ? parseAttendanceDate(parsed.data.dueDate) : null;
  if (parsed.data.dueDate && !dueDate) return res.status(400).json({ success: false, message: "Enter a valid goal due date." });
  if (req.role === "EMPLOYEE" && (parsed.data.status !== undefined || parsed.data.title !== undefined || parsed.data.description !== undefined || parsed.data.dueDate !== undefined)) {
    if (Object.keys(parsed.data).some(key => key !== "progress")) return res.status(403).json({ success: false, message: "Employees can update progress on their own goals only." });
  } else if (!["OWNER", "ADMIN", "HR_MANAGER", "MANAGER", "EMPLOYEE"].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "You do not have permission to update this goal." });
  }
  const goal = await prisma.$transaction(async tx => {
    const updated = await tx.performanceGoal.update({
      where: { id: existing.id },
      data: { ...parsed.data, ...(parsed.data.progress !== undefined ? { status: parsed.data.progress === 100 ? "COMPLETED" : existing.status === "COMPLETED" ? "ACTIVE" : existing.status } : {}), ...(parsed.data.dueDate !== undefined ? { dueDate } : {}) },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "PERFORMANCE_GOAL_UPDATED", entityType: "PerformanceGoal", entityId: existing.id, metadata: { previousProgress: existing.progress, progress: updated.progress, previousStatus: existing.status, status: updated.status } } });
    return updated;
  });
  return res.json({ success: true, goal });
}));

app.get("/api/documents", requireAuth, requireOrganization, requireFeature("documents"), asyncRoute(async (req, res) => {
  if (req.role !== "EMPLOYEE" && !canManageEmployeeDocuments(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to access employee documents." });
  }
  const documents = await prisma.employeeDocument.findMany({
    where: {
      organizationId: req.organizationId!,
      ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}),
    },
    select: {
      id: true, employeeId: true, title: true, fileName: true, mimeType: true,
      sizeBytes: true, category: true, createdAt: true,
      employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } },
    },
    orderBy: { createdAt: "desc" },
  });
  return res.json({ success: true, documents });
}));

app.post("/api/documents", requireAuth, requireOrganization, requireFeature("documents"), documentUploadLimiter, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "Only HR, administrators and owners can upload employee documents." });
  }
  const parsed = employeeDocumentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the document details and choose a supported file." });
  const { employeeId, title, category, fileName, mimeType, fileBase64, expiresAt } = parsed.data;
  const expiryDate = expiresAt ? parseAttendanceDate(expiresAt) : null;
  if (expiresAt && !expiryDate) return res.status(400).json({ success: false, message: "Enter a valid document expiry date." });
  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, organizationId: req.organizationId! },
    select: { id: true, name: true, userId: true },
  });
  if (!employee) return res.status(404).json({ success: false, message: "Employee not found in this workspace." });
  const normalizedBase64 = fileBase64.replace(/^data:[^,]+,/, "");
  const content = Buffer.from(normalizedBase64, "base64");
  if (!content.length || content.length > DOCUMENT_MAX_BYTES || content.toString("base64").replace(/=+$/, "") !== normalizedBase64.replace(/=+$/, "")) {
    return res.status(400).json({ success: false, message: "The file is empty, invalid, or larger than 4 MB." });
  }
  const signatureValid =
    (mimeType === "application/pdf" && content.subarray(0, 5).toString("ascii") === "%PDF-") ||
    (mimeType === "image/jpeg" && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) ||
    (mimeType === "image/png" && content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
    (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" && content.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) ||
    (mimeType === "text/plain" && !content.includes(0));
  if (!signatureValid) return res.status(400).json({ success: false, message: "The file contents do not match the selected file type." });
  const malwareScan = await scanDocumentWithClamAV(content);
  if (malwareScan.status === "infected") {
    await prisma.auditLog.create({
      data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_DOCUMENT_UPLOAD_BLOCKED_MALWARE", entityType: "EmployeeDocument", metadata: { employeeId, fileName, signature: malwareScan.signature } },
    });
    return res.status(400).json({ success: false, code: "DOCUMENT_MALWARE_DETECTED", message: "This document was blocked because the malware scanner detected a threat." });
  }
  if (malwareScan.status === "unavailable" || (malwareScan.status === "not_configured" && process.env.REQUIRE_DOCUMENT_MALWARE_SCAN === "true")) {
    console.error("Document malware scanning unavailable:", malwareScan.status === "unavailable" ? malwareScan.reason : "Scanner is required but not configured.");
    return res.status(503).json({ success: false, code: "DOCUMENT_SCAN_UNAVAILABLE", message: "Document scanning is temporarily unavailable. Please try again later." });
  }
  const subscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: req.organizationId! },
    include: { plan: { select: { maxStorageMb: true } } },
  });
  if (!subscription) return res.status(503).json({ success: false, message: "Workspace subscription could not be verified. Please contact support." });
  if (!subscription.isGrandfathered && subscription.plan.maxStorageMb !== null) {
    const existingUsage = await prisma.employeeDocument.aggregate({
      where: { organizationId: req.organizationId! }, _sum: { sizeBytes: true },
    });
    const usedBytes = existingUsage._sum.sizeBytes ?? 0;
    const storageLimitBytes = subscription.plan.maxStorageMb * 1024 * 1024;
    if (usedBytes + content.length > storageLimitBytes) {
      return res.status(402).json({
        success: false, code: "PLAN_STORAGE_LIMIT_REACHED",
        message: "Your plan has reached its document storage limit. Upgrade your subscription to upload more files.",
        limitBytes: storageLimitBytes, usedBytes,
      });
    }
  }
  const safeFileName = fileName.replaceAll("/", "_").replaceAll("\\", "_").replace(/[\x00-\x1f\x7f]/g, "_").slice(0, 180);
  const document = await prisma.$transaction(async (tx) => {
    const created = await tx.employeeDocument.create({
      data: {
        organizationId: req.organizationId!, employeeId, uploadedById: req.userId!,
        title, category, fileName: safeFileName, mimeType, sizeBytes: content.length, content, expiresAt: expiryDate,
      },
      select: { id: true, employeeId: true, title: true, fileName: true, mimeType: true, sizeBytes: true, category: true, createdAt: true },
    });
    await tx.auditLog.create({
      data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_DOCUMENT_UPLOADED", entityType: "EmployeeDocument", entityId: created.id, metadata: { employeeId, employeeName: employee.name, title, category, fileName: safeFileName, sizeBytes: content.length } },
    });
    if (employee.userId) {
      await tx.notification.create({ data: {
        organizationId: req.organizationId!, userId: employee.userId, type: "EMPLOYEE_DOCUMENT",
        title: "A new document was shared with you",
        message: "Your HR team added a document: " + created.title + ".",
        href: "Documents",
      } });
    }
    return created;
  });
  if (employee.userId) await sendPushToUser({ organizationId: req.organizationId!, userId: employee.userId, type: "EMPLOYEE_DOCUMENT", title: "A new document was shared with you", message: "Your HR team added a document: " + document.title + ".", href: "Documents" });
  return res.status(201).json({ success: true, document });
}));

app.patch("/api/documents/:documentId/expiry", requireAuth, requireOrganization, requireFeature("documents"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "Only HR, administrators and owners can update document expiry dates." });
  }
  const parsed = documentExpirySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter a valid expiry date or clear the date." });
  const document = await prisma.employeeDocument.findFirst({
    where: { id: req.params.documentId, organizationId: req.organizationId! },
    select: { id: true, employeeId: true, title: true, expiresAt: true },
  });
  if (!document) return res.status(404).json({ success: false, message: "Document not found in this workspace." });
  const nextExpiry = parsed.data.expiresAt ? parseAttendanceDate(parsed.data.expiresAt) : null;
  if (parsed.data.expiresAt && !nextExpiry) return res.status(400).json({ success: false, message: "Enter a valid document expiry date." });
  const updated = await prisma.$transaction(async (tx) => {
    const saved = await tx.employeeDocument.update({
      where: { id: document.id },
      data: { expiresAt: nextExpiry },
      select: { id: true, expiresAt: true },
    });
    await tx.auditLog.create({
      data: {
        organizationId: req.organizationId!, userId: req.userId!,
        action: "EMPLOYEE_DOCUMENT_EXPIRY_UPDATED", entityType: "EmployeeDocument", entityId: document.id,
        metadata: { employeeId: document.employeeId, title: document.title, previousExpiresAt: document.expiresAt?.toISOString() ?? null, expiresAt: nextExpiry?.toISOString() ?? null },
      },
    });
    return saved;
  });
  return res.json({ success: true, document: updated });
}));

app.get("/api/documents/:documentId/download", requireAuth, requireOrganization, requireFeature("documents"), asyncRoute(async (req, res) => {
  if (req.role !== "EMPLOYEE" && !canManageEmployeeDocuments(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to access employee documents." });
  }
  const document = await prisma.employeeDocument.findFirst({
    where: {
      id: req.params.documentId,
      organizationId: req.organizationId!,
      ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}),
    },
  });
  if (!document) return res.status(404).json({ success: false, message: "Document not found or you do not have access to it." });
  await prisma.auditLog.create({
    data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_DOCUMENT_DOWNLOADED", entityType: "EmployeeDocument", entityId: document.id, metadata: { employeeId: document.employeeId, title: document.title } },
  });
  return res.json({
    success: true,
    fileName: document.fileName,
    mimeType: document.mimeType,
    fileBase64: Buffer.from(document.content).toString("base64"),
  });
}));

app.delete("/api/documents/:documentId", requireAuth, requireOrganization, requireFeature("documents"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "Only HR, administrators and owners can delete employee documents." });
  }
  const document = await prisma.employeeDocument.findFirst({
    where: { id: req.params.documentId, organizationId: req.organizationId! },
    select: { id: true, employeeId: true, title: true, fileName: true },
  });
  if (!document) return res.status(404).json({ success: false, message: "Document not found in this workspace." });
  await prisma.$transaction(async (tx) => {
    await tx.employeeDocument.delete({ where: { id: document.id } });
    await tx.auditLog.create({
      data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_DOCUMENT_DELETED", entityType: "EmployeeDocument", entityId: document.id, metadata: { employeeId: document.employeeId, title: document.title, fileName: document.fileName } },
    });
  });
  return res.json({ success: true });
}));

app.get("/api/employees", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const employees = await prisma.employee.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { userId: req.userId! } : {}), ...(req.role === "MANAGER" ? { id: { in: managerEmployeeIds ?? [] } } : {}) },
    include: { manager: { select: { id: true, name: true, jobTitle: true } }, user: { select: { id: true, profileImageData: true, memberships: { where: { organizationId: req.organizationId! }, select: { role: true } } } } },
    orderBy: { name: "asc" },
  });
  return res.json({ success: true, employees });
}));

app.post("/api/employees", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to add employees." });
  }
  const parsed = employeeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the employee details.", errors: parsed.error.flatten() });
  const managerError = await validateReportingManager(req.organizationId!, parsed.data.managerEmployeeId);
  if (managerError) return res.status(400).json({ success: false, message: managerError });
  const normalizedEmail = parsed.data.email.toLowerCase();
  const existingEmployee = await prisma.employee.findUnique({
    where: { organizationId_email: { organizationId: req.organizationId!, email: normalizedEmail } },
    select: { id: true },
  });
  if (existingEmployee) {
    return res.status(409).json({ success: false, message: "An employee with this email already exists in this workspace." });
  }
  const subscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: req.organizationId! },
    include: { plan: { select: { maxEmployees: true } } },
  });
  if (!subscription) return res.status(503).json({ success: false, message: "Workspace subscription could not be verified. Please contact support." });
  if (!subscription.isGrandfathered && subscription.plan.maxEmployees !== null) {
    const employeeCount = await prisma.employee.count({ where: { organizationId: req.organizationId!, status: { not: "TERMINATED" } } });
    if (employeeCount >= subscription.plan.maxEmployees) {
      return res.status(402).json({
        success: false, code: "PLAN_LIMIT_REACHED",
        message: "Your plan has reached its active employee limit. Upgrade your subscription to add more employees.",
        limit: subscription.plan.maxEmployees, used: employeeCount,
      });
    }
  }
  try {
    const outcome = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${req.organizationId! + ":employee-cap"})) IS NULL AS locked`;
      const lockedSubscription = await tx.organizationSubscription.findUnique({ where: { organizationId: req.organizationId! }, include: { plan: { select: { maxEmployees: true } } } });
      if (!lockedSubscription) throw new Error("SUBSCRIPTION_UNVERIFIED");
      if (!lockedSubscription.isGrandfathered && lockedSubscription.plan.maxEmployees !== null) {
        const used = await tx.employee.count({ where: { organizationId: req.organizationId!, status: { not: "TERMINATED" } } });
        if (used >= lockedSubscription.plan.maxEmployees) {
          return { employee: null, capacity: { limit: lockedSubscription.plan.maxEmployees, used } };
        }
      }
      const created = await tx.employee.create({
        data: { ...parsed.data, email: normalizedEmail, organizationId: req.organizationId! },
      });
      await tx.department.upsert({
        where: { organizationId_name: { organizationId: req.organizationId!, name: created.department } },
        create: { organizationId: req.organizationId!, name: created.department },
        update: {},
      });
      await tx.auditLog.create({
        data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_CREATED", entityType: "Employee", entityId: created.id },
      });
      return { employee: created, capacity: null };
    });
    if (!outcome.employee && outcome.capacity) return res.status(402).json({ success: false, code: "PLAN_LIMIT_REACHED", message: "Your plan has reached its active employee limit. Upgrade your subscription to add employees.", limit: outcome.capacity.limit, used: outcome.capacity.used });
    if (!outcome.employee) return res.status(503).json({ success: false, code: "SUBSCRIPTION_UNVERIFIED", message: "Workspace subscription could not be verified. Please contact support." });
    return res.status(201).json({ success: true, employee: outcome.employee });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "An employee with this email already exists in this workspace." });
    }
    throw error;
  }
}));

app.patch("/api/employees/:employeeId", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to update employees." });
  }
  const parsed = employeeUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the employee details.", errors: parsed.error.flatten() });
  const existing = await prisma.employee.findFirst({
    where: { id: req.params.employeeId, organizationId: req.organizationId! },
    select: { id: true, userId: true, status: true },
  });
  if (!existing) return res.status(404).json({ success: false, message: "Employee not found in this workspace." });
  const managerError = await validateReportingManager(req.organizationId!, parsed.data.managerEmployeeId, existing.id);
  if (managerError) return res.status(400).json({ success: false, message: managerError });
  if (existing.status === "TERMINATED" && parsed.data.status && parsed.data.status !== "TERMINATED") {
    const subscription = await prisma.organizationSubscription.findUnique({
      where: { organizationId: req.organizationId! },
      include: { plan: { select: { maxEmployees: true } } },
    });
    if (!subscription) return res.status(503).json({ success: false, message: "Workspace subscription could not be verified. Please contact support." });
    if (!subscription.isGrandfathered && subscription.plan.maxEmployees !== null) {
      const employeeCount = await prisma.employee.count({ where: { organizationId: req.organizationId!, status: { not: "TERMINATED" } } });
      if (employeeCount >= subscription.plan.maxEmployees) {
        return res.status(402).json({
          success: false, code: "PLAN_LIMIT_REACHED",
          message: "This workspace has reached its employee limit. Upgrade the subscription before reactivating this employee.",
          limit: subscription.plan.maxEmployees, used: employeeCount,
        });
      }
    }
  }
  if (parsed.data.status === "TERMINATED" && existing.userId) {
    const linkedMembership = await prisma.membership.findUnique({
      where: { userId_organizationId: { userId: existing.userId, organizationId: req.organizationId! } },
      select: { role: true },
    });
    if (linkedMembership?.role === "OWNER") {
      return res.status(409).json({ success: false, message: "The workspace owner cannot be terminated from the employee directory. Transfer workspace ownership first." });
    }
  }
  try {
    const outcome = await prisma.$transaction(async (tx) => {
      if (existing.status === "TERMINATED" && parsed.data.status && parsed.data.status !== "TERMINATED") {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${req.organizationId! + ":employee-cap"})) IS NULL AS locked`;
        const lockedSubscription = await tx.organizationSubscription.findUnique({ where: { organizationId: req.organizationId! }, include: { plan: { select: { maxEmployees: true } } } });
        if (!lockedSubscription) return { employee: null, capacity: null, unverified: true };
        if (!lockedSubscription.isGrandfathered && lockedSubscription.plan.maxEmployees !== null) {
          const used = await tx.employee.count({ where: { organizationId: req.organizationId!, status: { not: "TERMINATED" } } });
          if (used >= lockedSubscription.plan.maxEmployees) return { employee: null, capacity: { limit: lockedSubscription.plan.maxEmployees, used }, unverified: false };
        }
      }
      const terminating = parsed.data.status === "TERMINATED";
      const offboarding = terminating && !!existing.userId;
      const updated = await tx.employee.update({
        where: { id: existing.id },
        data: {
          ...parsed.data,
          ...(parsed.data.email ? { email: parsed.data.email.toLowerCase() } : {}),
          ...(offboarding ? { userId: null } : {}),
        },
      });
      if (terminating) {
        const detachedReports = await tx.employee.findMany({
          where: { organizationId: req.organizationId!, managerEmployeeId: existing.id },
          select: { id: true },
        });
        if (detachedReports.length) {
          await tx.employee.updateMany({
            where: { organizationId: req.organizationId!, managerEmployeeId: existing.id },
            data: { managerEmployeeId: null },
          });
          const effectiveDate = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
          await tx.employeeHistory.createMany({
            data: detachedReports.map(report => ({
              organizationId: req.organizationId!, employeeId: report.id,
              changeType: "REPORTING_LINE_UPDATE",
              summary: "Reporting manager removed because the manager was terminated",
              details: { previousManagerEmployeeId: existing.id, managerEmployeeId: null },
              effectiveDate, createdById: req.userId!,
            })),
          });
        }
      }
      const historyFields = Object.keys(parsed.data);
      if (historyFields.length > 0) {
        const labels: Record<string, string> = {
          jobTitle: "Job title updated", department: "Department updated",
          status: "Employment status updated", employmentType: "Employment type updated",
          employmentStartDate: "Employment start date updated", contractEndDate: "Contract end date updated",
          probationEndDate: "Probation date updated", workLocation: "Work location updated",
          managerEmployeeId: "Reporting manager updated",
          name: "Employee name updated", email: "Employee email updated", phone: "Phone number updated",
        };
        await tx.employeeHistory.create({
          data: {
            organizationId: req.organizationId!,
            employeeId: updated.id,
            changeType: offboarding ? "OFFBOARDING" : "PROFILE_UPDATE",
            summary: offboarding ? "Employee offboarded and workspace access revoked" :
              historyFields.map(field => labels[field] ?? "Employment details updated").join("; "),
            details: JSON.parse(JSON.stringify(parsed.data)),
            effectiveDate: new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z"),
            createdById: req.userId!,
          },
        });
      }
      if (offboarding) {
        await tx.membership.deleteMany({
          where: { userId: existing.userId!, organizationId: req.organizationId! },
        });
      }
      if (parsed.data.department) {
        await tx.department.upsert({
          where: { organizationId_name: { organizationId: req.organizationId!, name: updated.department } },
          create: { organizationId: req.organizationId!, name: updated.department },
          update: {},
        });
      }
      await tx.auditLog.create({
        data: {
          organizationId: req.organizationId!,
          userId: req.userId!,
          action: offboarding ? "EMPLOYEE_OFFBOARDED" : "EMPLOYEE_UPDATED",
          entityType: "Employee",
          entityId: updated.id,
          metadata: { ...parsed.data, ...(offboarding ? { workspaceAccessRevoked: true } : {}) },
        },
      });
      return { employee: updated, capacity: null, unverified: false };
    });
    if (!outcome.employee && outcome.capacity) return res.status(402).json({ success: false, code: "PLAN_LIMIT_REACHED", message: "This workspace has reached its employee limit. Upgrade the subscription before reactivating this employee.", limit: outcome.capacity.limit, used: outcome.capacity.used });
    if (!outcome.employee) return res.status(503).json({ success: false, message: "Workspace subscription could not be verified. Please contact support." });
    return res.json({ success: true, employee: outcome.employee });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "An employee with this email already exists in this workspace." });
    }
    throw error;
  }
}));




// Contract lifecycle queue: expose upcoming and overdue end dates without
// allowing managers to inspect employees outside their reporting scope.
app.get("/api/employees/contract-renewals", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to view contract renewals." });
  }
  const managerEmployeeIds = req.role === "MANAGER" ? await getManagerEmployeeIds(req) : null;
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const horizon = new Date(today);
  horizon.setUTCDate(horizon.getUTCDate() + 90);
  const employees = await prisma.employee.findMany({
    where: {
      organizationId: req.organizationId!,
      status: { not: "TERMINATED" },
      contractEndDate: { not: null, lte: horizon },
      ...(req.role === "MANAGER" ? { id: { in: managerEmployeeIds ?? [] } } : {}),
    },
    select: {
      id: true, name: true, email: true, jobTitle: true, department: true,
      employmentType: true, employmentStartDate: true, contractEndDate: true,
      manager: { select: { id: true, name: true } },
    },
    orderBy: [{ contractEndDate: "asc" }, { name: "asc" }],
    take: 200,
  });
  const renewals = employees.map(employee => {
    const daysUntilExpiry = Math.round((employee.contractEndDate!.getTime() - today.getTime()) / 86400000);
    return {
      ...employee,
      daysUntilExpiry,
      renewalStatus: daysUntilExpiry < 0 ? "OVERDUE" : daysUntilExpiry <= 30 ? "DUE_SOON" : "UPCOMING",
    };
  });
  return res.json({ success: true, renewals, horizonDays: 90 });
}));

const probationDecisionSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("CONFIRMED"), reason: z.string().trim().max(1000).optional().default("") }),
  z.object({ outcome: z.literal("EXTENDED"), probationEndDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => { const date = new Date(value + "T00:00:00.000Z"); return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value; }, "Enter a real calendar date."), reason: z.string().trim().min(5).max(1000) }),
  z.object({ outcome: z.literal("UNSUCCESSFUL"), reason: z.string().trim().min(10).max(1000) }),
]);

app.get("/api/employees/probation", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to view probation reviews." });
  const managerEmployeeIds = req.role === "MANAGER" ? await getManagerEmployeeIds(req) : null;
  const employees = await prisma.employee.findMany({
    where: { organizationId: req.organizationId!, status: { not: "TERMINATED" }, probationEndDate: { not: null }, probationOutcome: { in: ["PENDING", "EXTENDED"] }, ...(req.role === "MANAGER" ? { id: { in: managerEmployeeIds ?? [] } } : {}) },
    select: { id: true, name: true, email: true, jobTitle: true, department: true, employmentStartDate: true, probationEndDate: true, probationOutcome: true, status: true, manager: { select: { id: true, name: true } } },
    orderBy: [{ probationEndDate: "asc" }, { name: "asc" }], take: 200,
  });
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const reviews = employees.map(employee => {
    const daysUntilReview = Math.round((employee.probationEndDate!.getTime() - today.getTime()) / 86400000);
    return { ...employee, daysUntilReview, reviewStatus: daysUntilReview < 0 ? "OVERDUE" : daysUntilReview <= 30 ? "DUE_SOON" : "UPCOMING" };
  });
  return res.json({ success: true, reviews });
}));

app.post("/api/employees/:employeeId/probation-review", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "Only HR and workspace administrators can record probation outcomes." });
  const parsed = probationDecisionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please provide a valid probation decision and supporting reason.", errors: parsed.error.flatten() });
  const employee = await prisma.employee.findFirst({ where: { id: req.params.employeeId, organizationId: req.organizationId!, status: { not: "TERMINATED" } } });
  if (!employee) return res.status(404).json({ success: false, message: "Employee not found in this workspace." });
  if (!employee.probationEndDate || !["PENDING", "EXTENDED"].includes(employee.probationOutcome)) return res.status(409).json({ success: false, message: "This employee does not have an open probation review." });
  const decision = parsed.data;
  if (decision.outcome === "EXTENDED" && decision.probationEndDate <= new Date().toISOString().slice(0, 10)) return res.status(400).json({ success: false, message: "The extended probation date must be in the future." });
  const effectiveDate = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
  const updated = await prisma.$transaction(async tx => {
    const claimed = await tx.employee.updateMany({
      where: { id: employee.id, organizationId: req.organizationId!, status: { not: "TERMINATED" }, probationOutcome: { in: ["PENDING", "EXTENDED"] } },
      data: { probationOutcome: decision.outcome, ...(decision.outcome === "EXTENDED" ? { probationEndDate: new Date(decision.probationEndDate + "T00:00:00.000Z") } : {}) },
    });
    if (claimed.count !== 1) return null;
    await tx.employeeHistory.create({ data: { organizationId: req.organizationId!, employeeId: employee.id, changeType: "PROBATION_REVIEW", summary: decision.outcome === "CONFIRMED" ? "Employee confirmed after probation" : decision.outcome === "EXTENDED" ? "Probation period extended" : "Probation outcome unsuccessful", details: { previousOutcome: employee.probationOutcome, outcome: decision.outcome, previousEndDate: employee.probationEndDate!.toISOString().slice(0, 10), newEndDate: decision.outcome === "EXTENDED" ? decision.probationEndDate : null, reason: decision.reason }, effectiveDate, createdById: req.userId! } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_PROBATION_REVIEW_RECORDED", entityType: "Employee", entityId: employee.id, metadata: { outcome: decision.outcome, reason: decision.reason, previousEndDate: employee.probationEndDate!.toISOString().slice(0, 10), newEndDate: decision.outcome === "EXTENDED" ? decision.probationEndDate : null } } });
    return tx.employee.findUnique({ where: { id: employee.id } });
  });
  if (!updated) return res.status(409).json({ success: false, message: "This probation review has already been processed. Refresh the queue." });
  return res.json({ success: true, employee: updated });
}));

app.get("/api/employees/:employeeId/history", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to view employment history." });
  }
  const employee = await prisma.employee.findFirst({
    where: { id: req.params.employeeId, organizationId: req.organizationId! },
    select: { id: true },
  });
  if (!employee) return res.status(404).json({ success: false, message: "Employee not found in this workspace." });
  const history = await prisma.employeeHistory.findMany({
    where: { organizationId: req.organizationId!, employeeId: employee.id },
    orderBy: [{ effectiveDate: "desc" }, { createdAt: "desc" }],
  });
  return res.json({ success: true, history });
}));

const attendanceActionSchema = z.object({
  employeeId: z.string().trim().min(1).optional(),
  note: z.string().trim().max(500).optional().default(""),
});
function parseAttendanceDate(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}
function currentDateInTimezone(timezone: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return parseAttendanceDate(`${values.year}-${values.month}-${values.day}`)!;
}
const canManageEmployeeDocuments = (role?: MembershipRole) =>
  !!role && (["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(role);

const canManageAttendance = (role?: MembershipRole) =>
  !!role && (["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"] as MembershipRole[]).includes(role);

async function getManagerEmployeeIds(req: AuthRequest): Promise<string[] | null> {
  if (req.role !== "MANAGER") return null;
  const ownEmployee = await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } });
  const directReports = ownEmployee ? await prisma.employee.findMany({ where: { organizationId: req.organizationId!, managerEmployeeId: ownEmployee.id }, select: { id: true } }) : [];
  const departments = await prisma.department.findMany({
    where: { organizationId: req.organizationId!, headEmployee: { userId: req.userId! } },
    select: { name: true },
  });
  const employees = departments.length ? await prisma.employee.findMany({
    where: { organizationId: req.organizationId!, department: { in: departments.map(item => item.name) } },
    select: { id: true },
  }) : [];
  return [...new Set([...(ownEmployee ? [ownEmployee.id] : []), ...directReports.map(employee => employee.id), ...employees.map(employee => employee.id)])];
}

async function managerCanAccessEmployee(req: AuthRequest, employeeId: string) {
  if (req.role !== "MANAGER") return true;
  const scopedIds = await getManagerEmployeeIds(req);
  return !!scopedIds?.includes(employeeId);
}

async function validateReportingManager(organizationId: string, managerEmployeeId: string | null | undefined, employeeId?: string): Promise<string | null> {
  if (managerEmployeeId === undefined || managerEmployeeId === null) return null;
  let currentId: string | null = managerEmployeeId;
  const visited = new Set<string>();
  while (currentId) {
    if (currentId === employeeId) return "An employee cannot report to themselves or to one of their own reports.";
    if (visited.has(currentId)) return "The reporting structure contains a cycle. Correct the existing reporting chain first.";
    visited.add(currentId);
    const managerRecord: { id: string; managerEmployeeId: string | null } | null = await prisma.employee.findFirst({
      where: { id: currentId, organizationId, status: { not: "TERMINATED" } },
      select: { id: true, managerEmployeeId: true },
    });
    if (!managerRecord) return "Select an active manager from this organization.";
    currentId = managerRecord.managerEmployeeId;
  }
  return null;
}


app.get("/api/leave-requests", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const ownEmployee = req.role === "EMPLOYEE"
    ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } })
    : null;
  if (!canManageAttendance(req.role) && req.role !== "EMPLOYEE") return res.status(403).json({ success: false, message: "You do not have permission to view leave requests." });
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const requests = await prisma.leaveRequest.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__no_employee_link__" } : {}), ...(req.role === "MANAGER" ? { employeeId: { in: managerEmployeeIds ?? [] } } : {}) },
    include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    orderBy: [{ status: "asc" }, { startDate: "asc" }, { createdAt: "desc" }],
  });
  return res.json({ success: true, requests });
}));

app.post("/api/leave-requests", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageAttendance(req.role) && req.role !== "EMPLOYEE") return res.status(403).json({ success: false, message: "You do not have permission to create leave requests." });
  const parsed = leaveRequestSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the leave request details." });
  const startDate = parseAttendanceDate(parsed.data.startDate);
  const endDate = parseAttendanceDate(parsed.data.endDate);
  if (!startDate || !endDate || endDate < startDate) return res.status(400).json({ success: false, message: "The leave end date must be on or after the start date." });
  const ownEmployee = req.role === "EMPLOYEE"
    ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId!, status: "ACTIVE" }, select: { id: true } })
    : null;
  const targetEmployeeId = req.role === "EMPLOYEE" ? ownEmployee?.id : parsed.data.employeeId;
  if (!targetEmployeeId) return res.status(404).json({ success: false, message: "Your active employee record could not be found in this workspace." });
  const employee = await prisma.employee.findFirst({ where: { id: targetEmployeeId, organizationId: req.organizationId!, status: "ACTIVE" }, select: { id: true } });
  if (!employee) return res.status(404).json({ success: false, message: "Active employee not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, employee.id))) return res.status(403).json({ success: false, message: "You can only create leave requests for employees in your department." });
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Employee" WHERE "id" = ${employee.id} AND "organizationId" = ${req.organizationId!} FOR UPDATE`;
    const overlap = await tx.leaveRequest.findFirst({
      where: { organizationId: req.organizationId!, employeeId: employee.id, status: { in: ["PENDING", "APPROVED"] }, startDate: { lte: endDate }, endDate: { gte: startDate } },
      select: { id: true },
    });
    if (overlap) return { kind: "overlap" as const };
    const created = await tx.leaveRequest.create({
      data: { organizationId: req.organizationId!, employeeId: employee.id, type: parsed.data.type, startDate, endDate, reason: parsed.data.reason },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "LEAVE_REQUEST_CREATED", entityType: "LeaveRequest", entityId: created.id } });
    const recipients = await tx.membership.findMany({
      where: { organizationId: req.organizationId!, role: { in: ["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"] } },
      select: { userId: true },
    });
    const notificationData = recipients.filter(recipient => recipient.userId !== req.userId).map(recipient => ({
      organizationId: req.organizationId!, userId: recipient.userId, type: "LEAVE_REQUEST",
      title: "New leave request", message: `${created.employee.name} submitted a ${created.type.toLowerCase()} leave request.`,
      href: "Leave management",
    }));
    if (notificationData.length) await tx.notification.createMany({ data: notificationData });
    return { kind: "created" as const, request: created, notifications: notificationData };
  });
  if (outcome.kind === "overlap") return res.status(409).json({ success: false, message: "This employee already has a pending or approved request that overlaps those dates." });
  await Promise.all(outcome.notifications.map((notification) => sendPushToUser(notification)));
  return res.status(201).json({ success: true, request: outcome.request });
}));

app.patch("/api/leave-requests/:requestId/cancel", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (req.role !== "EMPLOYEE") return res.status(403).json({ success: false, message: "Only employees can cancel their own requests here." });
  const employee = await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } });
  if (!employee) return res.status(404).json({ success: false, message: "Your employee record could not be found." });
  const existing = await prisma.leaveRequest.findFirst({ where: { id: req.params.requestId, organizationId: req.organizationId!, employeeId: employee.id }, select: { id: true, status: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Leave request not found." });
  if (existing.status !== "PENDING") return res.status(409).json({ success: false, message: "Only pending leave requests can be cancelled." });
  const outcome = await prisma.$transaction(async (tx) => {
    const claimed = await tx.leaveRequest.updateMany({
      where: { id: existing.id, organizationId: req.organizationId!, employeeId: employee.id, status: "PENDING" },
      data: { status: "CANCELLED" },
    });
    if (claimed.count !== 1) return null;
    const request = await tx.leaveRequest.findFirst({
      where: { id: existing.id, organizationId: req.organizationId!, employeeId: employee.id },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    });
    if (!request) throw new Error("LEAVE_REQUEST_DISAPPEARED_AFTER_CLAIM");
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "LEAVE_REQUEST_CANCELLED", entityType: "LeaveRequest", entityId: request.id } });
    return request;
  });
  if (!outcome) return res.status(409).json({ success: false, message: "This leave request was already processed and can no longer be cancelled." });
  return res.json({ success: true, request: outcome });
}));

app.patch("/api/leave-requests/:requestId/review", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageAttendance(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to review leave requests." });
  const parsed = leaveReviewSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose approve or reject and check the review note." });
  const existing = await prisma.leaveRequest.findFirst({ where: { id: req.params.requestId, organizationId: req.organizationId! }, select: { id: true, status: true, employeeId: true, employee: { select: { userId: true , user: { select: { profileImageData: true } } } } } });
  if (!existing) return res.status(404).json({ success: false, message: "Leave request not found in this workspace." });
  if (req.role === "MANAGER" && existing.employee.userId === req.userId) return res.status(403).json({ success: false, message: "Managers cannot approve or reject their own leave requests." });
  if (!(await managerCanAccessEmployee(req, existing.employeeId))) return res.status(403).json({ success: false, message: "You can only review leave requests for employees in your department." });
  if (existing.status !== "PENDING") return res.status(409).json({ success: false, message: "Only pending leave requests can be reviewed." });
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Employee" WHERE "id" = ${existing.employeeId} AND "organizationId" = ${req.organizationId!} FOR UPDATE`;
    if (parsed.data.status === "APPROVED") {
      const requestDates = await tx.leaveRequest.findUniqueOrThrow({
        where: { id: existing.id },
        select: { startDate: true, endDate: true },
      });
      const overlap = await tx.leaveRequest.findFirst({
        where: {
          organizationId: req.organizationId!,
          employeeId: existing.employeeId,
          id: { not: existing.id },
          status: "APPROVED",
          startDate: { lte: requestDates.endDate },
          endDate: { gte: requestDates.startDate },
        },
        select: { id: true },
      });
      if (overlap) return { kind: "overlap" as const };
    }
    const claimed = await tx.leaveRequest.updateMany({
      where: { id: existing.id, organizationId: req.organizationId!, status: "PENDING" },
      data: { status: parsed.data.status, reviewNote: parsed.data.reviewNote, reviewedById: req.userId!, reviewedAt: new Date() },
    });
    if (claimed.count !== 1) return null;
    const updated = await tx.leaveRequest.findFirst({
      where: { id: existing.id, organizationId: req.organizationId! },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    });
    if (!updated) throw new Error("LEAVE_REQUEST_DISAPPEARED_AFTER_REVIEW");
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: parsed.data.status === "APPROVED" ? "LEAVE_REQUEST_APPROVED" : "LEAVE_REQUEST_REJECTED", entityType: "LeaveRequest", entityId: updated.id, metadata: { reviewNote: parsed.data.reviewNote } } });
    if (existing.employee.userId) {
      await tx.notification.create({ data: {
        organizationId: req.organizationId!, userId: existing.employee.userId, type: "LEAVE_REVIEW",
        title: parsed.data.status === "APPROVED" ? "Leave request approved" : "Leave request declined",
        message: `Your ${updated.type.toLowerCase()} leave request was ${parsed.data.status.toLowerCase()}.`,
        href: "Leave management",
      } });
    }
    return { kind: "reviewed" as const, request: updated };
  });
  if (!outcome) return res.status(409).json({ success: false, message: "This leave request has already been reviewed." });
  if (outcome.kind === "overlap") return res.status(409).json({ success: false, message: "This approval would overlap another approved leave request for the same employee." });
  if (existing.employee.userId) await sendPushToUser({ organizationId: req.organizationId!, userId: existing.employee.userId, type: "LEAVE_REVIEW", title: parsed.data.status === "APPROVED" ? "Leave request approved" : "Leave request declined", message: "Your leave request was " + parsed.data.status.toLowerCase() + ".", href: "Leave management" });
  return res.json({ success: true, request: outcome.request });
}));

app.get("/api/attendance", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const ownEmployee = req.role === "EMPLOYEE"
    ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } })
    : null;
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const organization = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { timezone: true } });
  const today = currentDateInTimezone(organization?.timezone ?? "UTC");
  const date = req.query.date === undefined ? today : parseAttendanceDate(req.query.date);
  if (!date) return res.status(400).json({ success: false, message: "Date must use YYYY-MM-DD format." });
  const records = await prisma.attendance.findMany({
    where: { organizationId: req.organizationId!, date, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__no_employee_link__" } : {}), ...(req.role === "MANAGER" ? { employeeId: { in: managerEmployeeIds ?? [] } } : {}) },
    include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true , user: { select: { profileImageData: true } } } } },
    orderBy: [{ checkInAt: "asc" }, { createdAt: "asc" }],
  });
  const totalEmployees = req.role === "EMPLOYEE" ? (ownEmployee ? 1 : 0) : await prisma.employee.count({ where: { organizationId: req.organizationId!, status: "ACTIVE", ...(req.role === "MANAGER" ? { id: { in: managerEmployeeIds ?? [] } } : {}) } });
  return res.json({ success: true, date: date.toISOString().slice(0, 10), today: today.toISOString().slice(0, 10), totalEmployees, records });
}));

app.get("/api/my-attendance-history", requireAuth, requireOrganization, requireFeature("employeeSelfService"), asyncRoute(async (req, res) => {
  if (req.role !== "EMPLOYEE") return res.status(403).json({ success: false, message: "This endpoint is for employee self-service accounts." });
  const employee = await prisma.employee.findFirst({
    where: { organizationId: req.organizationId!, userId: req.userId! },
    select: { id: true, name: true, jobTitle: true, department: true },
  });
  if (!employee) return res.status(404).json({ success: false, message: "Your employee record is not linked to this account." });
  const from = parseAttendanceDate(req.query.from);
  const to = parseAttendanceDate(req.query.to);
  if (!from || !to || to < from) return res.status(400).json({ success: false, message: "Choose a valid attendance date range." });
  const days = Math.floor((to.getTime() - from.getTime()) / 86400000);
  if (days > 366) return res.status(400).json({ success: false, message: "Attendance history range cannot exceed 367 days." });
  const records = await prisma.attendance.findMany({
    where: { organizationId: req.organizationId!, employeeId: employee.id, date: { gte: from, lte: to } },
    orderBy: { date: "desc" },
    select: { id: true, date: true, checkInAt: true, checkOutAt: true, note: true },
  });
  return res.json({ success: true, employee, from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10), records });
}));

app.post("/api/attendance/check-in", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageAttendance(req.role) && req.role !== "EMPLOYEE") return res.status(403).json({ success: false, message: "You do not have permission to record attendance." });
  const parsed = attendanceActionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Select a valid employee." });
  const ownEmployee = req.role === "EMPLOYEE"
    ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId!, status: "ACTIVE" }, select: { id: true } })
    : null;
  const targetEmployeeId = req.role === "EMPLOYEE" ? ownEmployee?.id : parsed.data.employeeId;
  if (!targetEmployeeId) return res.status(404).json({ success: false, message: "Your active employee record could not be found." });
  const employee = await prisma.employee.findFirst({ where: { id: targetEmployeeId, organizationId: req.organizationId!, status: "ACTIVE" }, select: { id: true } });
  if (!employee) return res.status(404).json({ success: false, message: "Active employee not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, employee.id))) return res.status(403).json({ success: false, message: "You can only record attendance for employees in your department." });
  const now = new Date();
  const organization = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { timezone: true } });
  const date = currentDateInTimezone(organization?.timezone ?? "UTC");
  const assignedShift = await prisma.workShift.findFirst({ where: { organizationId: req.organizationId!, employeeId: employee.id, shiftDate: date, status: "SCHEDULED" }, orderBy: { startAt: "asc" }, select: { id: true, startAt: true } });
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Employee" WHERE "id" = ${employee.id} AND "organizationId" = ${req.organizationId!} FOR UPDATE`;
    const existing = await tx.attendance.findUnique({ where: { employeeId_date: { employeeId: employee.id, date } } });
    if (existing?.checkInAt) return { kind: "already_checked_in" as const };
    const record = existing
      ? await tx.attendance.update({ where: { id: existing.id }, data: { checkInAt: now, note: parsed.data.note, workShiftId: assignedShift?.id ?? null } })
      : await tx.attendance.create({ data: { organizationId: req.organizationId!, employeeId: employee.id, date, checkInAt: now, note: parsed.data.note, workShiftId: assignedShift?.id ?? null } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ATTENDANCE_CHECKED_IN", entityType: "Attendance", entityId: record.id, metadata: { employeeId: employee.id, workShiftId: assignedShift?.id ?? null } } });
    return { kind: "checked_in" as const, record };
  });
  if (outcome.kind === "already_checked_in") return res.status(409).json({ success: false, message: "This employee has already been checked in today." });
  return res.status(201).json({ success: true, record: outcome.record, assignedShiftId: assignedShift?.id ?? null, scheduledStartAt: assignedShift?.startAt ?? null });
}));

app.post("/api/attendance/check-out", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageAttendance(req.role) && req.role !== "EMPLOYEE") return res.status(403).json({ success: false, message: "You do not have permission to record attendance." });
  const parsed = attendanceActionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Select a valid employee." });
  const ownEmployee = req.role === "EMPLOYEE"
    ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } })
    : null;
  const targetEmployeeId = req.role === "EMPLOYEE" ? ownEmployee?.id : parsed.data.employeeId;
  if (!targetEmployeeId) return res.status(404).json({ success: false, message: "Your employee record could not be found." });
  const employee = await prisma.employee.findFirst({ where: { id: targetEmployeeId, organizationId: req.organizationId! }, select: { id: true } });
  if (!employee) return res.status(404).json({ success: false, message: "Employee not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, employee.id))) return res.status(403).json({ success: false, message: "You can only record attendance for employees in your department." });
  const organization = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { timezone: true } });
  const date = currentDateInTimezone(organization?.timezone ?? "UTC");
  const now = new Date();
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Employee" WHERE "id" = ${employee.id} AND "organizationId" = ${req.organizationId!} FOR UPDATE`;
    const existing = await tx.attendance.findUnique({ where: { employeeId_date: { employeeId: employee.id, date } } });
    if (!existing?.checkInAt) return { kind: "not_checked_in" as const };
    if (existing.checkOutAt) return { kind: "already_checked_out" as const };
    const claimed = await tx.attendance.updateMany({
      where: { id: existing.id, organizationId: req.organizationId!, employeeId: employee.id, checkOutAt: null },
      data: { checkOutAt: now, ...(parsed.data.note ? { note: parsed.data.note } : {}) },
    });
    if (claimed.count !== 1) return { kind: "already_checked_out" as const };
    const record = await tx.attendance.findUniqueOrThrow({ where: { id: existing.id } });
    if (existing.workShiftId) await tx.workShift.updateMany({ where: { id: existing.workShiftId, organizationId: req.organizationId!, status: "SCHEDULED" }, data: { status: "COMPLETED" } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ATTENDANCE_CHECKED_OUT", entityType: "Attendance", entityId: record.id, metadata: { employeeId: employee.id } } });
    return { kind: "checked_out" as const, record };
  });
  if (outcome.kind === "not_checked_in") return res.status(409).json({ success: false, message: "This employee has not been checked in today." });
  if (outcome.kind === "already_checked_out") return res.status(409).json({ success: false, message: "This employee has already been checked out today." });
  return res.json({ success: true, record: outcome.record });
}));

app.patch("/api/attendance/:attendanceId", requireAuth, requireOrganization, requireFeature("advancedAttendance"), asyncRoute(async (req, res) => {
  if (!canManageAttendance(req.role)) return res.status(403).json({ success: false, message: "Only HR and managers can correct attendance records." });
  const parsed = z.object({
    checkInAt: z.string().datetime().nullable(),
    checkOutAt: z.string().datetime().nullable(),
    note: z.string().trim().max(500).default(""),
  }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter valid check-in and check-out times and a note of at most 500 characters." });
  const { checkInAt, checkOutAt, note } = parsed.data;
  if (checkOutAt && !checkInAt) return res.status(400).json({ success: false, message: "A check-out time requires a check-in time." });
  if (checkInAt && checkOutAt && new Date(checkOutAt) < new Date(checkInAt)) {
    return res.status(400).json({ success: false, message: "Check-out time cannot be earlier than check-in time." });
  }
  const existing = await prisma.attendance.findFirst({
    where: { id: req.params.attendanceId, organizationId: req.organizationId! },
    include: { employee: { select: { id: true, name: true , user: { select: { profileImageData: true } } } } },
  });
  if (!existing) return res.status(404).json({ success: false, message: "Attendance record not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, existing.employee.id))) return res.status(403).json({ success: false, message: "You can only correct attendance for employees in your department." });
  const updated = await prisma.$transaction(async (tx) => {
    const record = await tx.attendance.update({
      where: { id: existing.id },
      data: { checkInAt: checkInAt ? new Date(checkInAt) : null, checkOutAt: checkOutAt ? new Date(checkOutAt) : null, note },
    });
    await tx.auditLog.create({
      data: {
        organizationId: req.organizationId!,
        userId: req.userId!,
        action: "ATTENDANCE_CORRECTED",
        entityType: "Attendance",
        entityId: record.id,
        metadata: {
          employeeId: existing.employee.id,
          employeeName: existing.employee.name,
          date: existing.date.toISOString().slice(0, 10),
          before: { checkInAt: existing.checkInAt?.toISOString() ?? null, checkOutAt: existing.checkOutAt?.toISOString() ?? null, note: existing.note },
          after: { checkInAt: record.checkInAt?.toISOString() ?? null, checkOutAt: record.checkOutAt?.toISOString() ?? null, note: record.note },
        },
      },
    });
    return record;
  });
  return res.json({ success: true, record: updated });
}));

app.get("/api/departments", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const isHr = !!req.role && (["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role);
  const employee = req.role === "EMPLOYEE" || req.role === "MANAGER"
    ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true, department: true } })
    : null;
  if (!isHr && !employee) return res.status(403).json({ success: false, message: "Department access is not available to this account." });
  const departments = await prisma.department.findMany({
    where: { organizationId: req.organizationId!, archivedAt: null, ...(isHr ? {} : { name: employee!.department }) },
    include: {
      headEmployee: { select: { id: true, name: true, jobTitle: true, email: true, user: { select: { profileImageData: true } } } },
      announcements: { orderBy: { createdAt: "desc" }, take: 30, include: { author: { select: { name: true, profileImageData: true } } } },
    },
    orderBy: { name: "asc" },
  });
  const employees = await prisma.employee.findMany({
    where: { organizationId: req.organizationId!, ...(isHr ? {} : { department: employee!.department }) },
    select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true, user: { select: { profileImageData: true } } },
    orderBy: { name: "asc" },
  });
  return res.json({ success: true, departments: departments.map((department) => {
    const members = employees.filter(person => person.department.toLowerCase() === department.name.toLowerCase());
    return { ...department, employees: members, employeeCount: members.length };
  }) });
}));

app.post("/api/departments", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "Only HR can create departments." });
  const parsed = departmentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the department details." });
  if (parsed.data.headEmployeeId) {
    const head = await prisma.employee.findFirst({ where: { id: parsed.data.headEmployeeId, organizationId: req.organizationId! }, select: { id: true, department: true } });
    if (!head || head.department.toLowerCase() !== parsed.data.name.toLowerCase()) return res.status(400).json({ success: false, message: "Assign the selected head to this department first." });
  }
  try {
    const department = await prisma.$transaction(async tx => {
      const archived = await tx.department.findFirst({ where: { organizationId: req.organizationId!, name: parsed.data.name, archivedAt: { not: null } } });
      const created = archived
        ? await tx.department.update({ where: { id: archived.id }, data: { ...parsed.data, archivedAt: null, headEmployeeId: parsed.data.headEmployeeId ?? null } })
        : await tx.department.create({ data: { ...parsed.data, organizationId: req.organizationId!, headEmployeeId: parsed.data.headEmployeeId ?? null } });
      if (created.headEmployeeId) {
        const [appointedHead, actor] = await Promise.all([
          tx.employee.findFirst({ where: { id: created.headEmployeeId, organizationId: req.organizationId! }, select: { userId: true } }),
          tx.user.findUnique({ where: { id: req.userId! }, select: { name: true } }),
        ]);
        if (appointedHead?.userId) await tx.notification.create({ data: {
          organizationId: req.organizationId!, userId: appointedHead.userId, type: "DEPARTMENT_HEAD_APPOINTMENT",
          title: "Congratulations on your appointment!",
          message: `You have been appointed Head of ${created.name} by ${actor?.name ?? "your workspace administrator"}.`,
          href: "Departments",
        } });
      }
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: archived ? "DEPARTMENT_RESTORED" : "DEPARTMENT_CREATED", entityType: "Department", entityId: created.id } });
      return created;
    });
    return res.status(201).json({ success: true, department });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return res.status(409).json({ success: false, message: "A department with this name already exists." });
    throw error;
  }
}));

app.patch("/api/departments/:departmentId", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const isHr = !!req.role && (["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role);
  const existing = await prisma.department.findFirst({ where: { id: req.params.departmentId, organizationId: req.organizationId!, archivedAt: null } });
  if (!existing) return res.status(404).json({ success: false, message: "Department not found." });
  const isHead = existing.headEmployeeId ? !!(await prisma.employee.findFirst({ where: { id: existing.headEmployeeId, organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } })) : false;
  if (!isHr && !isHead) return res.status(403).json({ success: false, message: "Only this department's head or HR can edit department information." });
  const parsed = departmentUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the department details." });
  if (!isHr && parsed.data.headEmployeeId !== undefined) return res.status(403).json({ success: false, message: "Only HR can appoint or remove a department head." });
  if (parsed.data.headEmployeeId) {
    const head = await prisma.employee.findFirst({ where: { id: parsed.data.headEmployeeId, organizationId: req.organizationId! }, select: { id: true, department: true } });
    const nextName = parsed.data.name ?? existing.name;
    if (!head || (head.department.toLowerCase() !== nextName.toLowerCase() && head.department.toLowerCase() !== existing.name.toLowerCase())) return res.status(400).json({ success: false, message: "The selected head must be assigned to this department." });
  }
  try {
    const department = await prisma.$transaction(async tx => {
      const nextName = parsed.data.name;
      if (nextName && nextName.toLowerCase() !== existing.name.toLowerCase()) {
        await tx.employee.updateMany({ where: { organizationId: req.organizationId!, department: existing.name }, data: { department: nextName } });
      }
      const updated = await tx.department.update({ where: { id: existing.id }, data: parsed.data });
      if (parsed.data.headEmployeeId !== undefined && parsed.data.headEmployeeId !== existing.headEmployeeId && parsed.data.headEmployeeId) {
        const [appointedHead, actor] = await Promise.all([
          tx.employee.findFirst({ where: { id: parsed.data.headEmployeeId, organizationId: req.organizationId! }, select: { userId: true, name: true } }),
          tx.user.findUnique({ where: { id: req.userId! }, select: { name: true } }),
        ]);
        if (appointedHead?.userId) {
          await tx.notification.create({ data: {
            organizationId: req.organizationId!, userId: appointedHead.userId, type: "DEPARTMENT_HEAD_APPOINTMENT",
            title: "Congratulations on your appointment!",
            message: `You have been appointed Head of ${updated.name} by ${actor?.name ?? "your workspace administrator"}.`,
            href: "Departments",
          } });
        }
      }
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "DEPARTMENT_UPDATED", entityType: "Department", entityId: updated.id, metadata: { name: parsed.data.name, description: parsed.data.description, profileImageUpdated: parsed.data.profileImageData !== undefined, headEmployeeId: parsed.data.headEmployeeId } } });
      return updated;
    });
    return res.json({ success: true, department });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return res.status(409).json({ success: false, message: "A department with this name already exists." });
    throw error;
  }
}));

app.post("/api/departments/:departmentId/announcements", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const parsed = z.object({ title: z.string().trim().min(3).max(120), message: z.string().trim().min(3).max(5000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter an announcement title and message." });
  const department = await prisma.department.findFirst({ where: { id: req.params.departmentId, organizationId: req.organizationId!, archivedAt: null } });
  if (!department) return res.status(404).json({ success: false, message: "Department not found." });
  const isHr = !!req.role && (["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role);
  const isHead = department.headEmployeeId ? !!(await prisma.employee.findFirst({ where: { id: department.headEmployeeId, organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } })) : false;
  if (!isHr && !isHead) return res.status(403).json({ success: false, message: "Only the department head or HR can publish announcements." });
  const announcement = await prisma.$transaction(async tx => {
    const created = await tx.departmentAnnouncement.create({ data: { organizationId: req.organizationId!, departmentId: department.id, authorUserId: req.userId!, ...parsed.data }, include: { author: { select: { name: true, profileImageData: true } } } });
    const recipients = await tx.employee.findMany({ where: { organizationId: req.organizationId!, department: department.name, userId: { not: null } }, select: { userId: true } });
    const recipientIds = [...new Set(recipients.map(person => person.userId).filter((id): id is string => !!id && id !== req.userId))];
    if (recipientIds.length) await tx.notification.createMany({ data: recipientIds.map(userId => ({ organizationId: req.organizationId!, userId, type: "DEPARTMENT_ANNOUNCEMENT", title: parsed.data.title, message: parsed.data.message.slice(0, 500), href: "Departments" })) });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "DEPARTMENT_ANNOUNCEMENT_PUBLISHED", entityType: "Department", entityId: department.id, metadata: { announcementId: created.id, title: created.title, recipients: recipientIds.length } } });
    return created;
  });
  return res.status(201).json({ success: true, announcement });
}));

app.delete("/api/departments/:departmentId", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "Only HR can dismiss a department." });
  const department = await prisma.department.findFirst({ where: { id: req.params.departmentId, organizationId: req.organizationId! } });
  if (!department) return res.status(404).json({ success: false, message: "Department not found." });
  await prisma.$transaction(async tx => {
    await tx.employee.updateMany({ where: { organizationId: req.organizationId!, department: department.name }, data: { department: "Unassigned" } });
    await tx.department.update({ where: { id: department.id }, data: { archivedAt: new Date(), headEmployeeId: null } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "DEPARTMENT_DISMISSED", entityType: "Department", entityId: department.id, metadata: { name: department.name, headEmployeeId: department.headEmployeeId } } });
  });
  return res.json({ success: true });
}));

app.post("/api/departments/:departmentId/transfer", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "Only HR can transfer employees between departments." });
  const parsed = z.object({ employeeId: z.string().min(1), targetDepartmentId: z.string().min(1) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Select an employee and destination department." });
  const [source, target, employee] = await Promise.all([
    prisma.department.findFirst({ where: { id: req.params.departmentId, organizationId: req.organizationId!, archivedAt: null } }),
    prisma.department.findFirst({ where: { id: parsed.data.targetDepartmentId, organizationId: req.organizationId!, archivedAt: null } }),
    prisma.employee.findFirst({ where: { id: parsed.data.employeeId, organizationId: req.organizationId! } }),
  ]);
  if (!source || !target || !employee || employee.department.toLowerCase() !== source.name.toLowerCase()) return res.status(404).json({ success: false, message: "The employee or department could not be found." });
  await prisma.$transaction(async tx => {
    await tx.employee.update({ where: { id: employee.id }, data: { department: target.name } });
    if (source.headEmployeeId === employee.id) await tx.department.update({ where: { id: source.id }, data: { headEmployeeId: null } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_TRANSFERRED", entityType: "Employee", entityId: employee.id, metadata: { fromDepartment: source.name, toDepartment: target.name } } });
  });
  return res.json({ success: true });
}));

app.patch("/api/departments/:departmentId/employees/:employeeId", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const department = await prisma.department.findFirst({ where: { id: req.params.departmentId, organizationId: req.organizationId! } });
  if (!department) return res.status(404).json({ success: false, message: "Department not found." });
  const isHr = !!req.role && (["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role);
  const isHead = department.headEmployeeId ? !!(await prisma.employee.findFirst({ where: { id: department.headEmployeeId, organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } })) : false;
  if (!isHr && !isHead) return res.status(403).json({ success: false, message: "Only the department head or HR can edit department members." });
  const parsed = z.object({ name: z.string().trim().min(2).max(120).optional(), email: z.string().trim().email().max(254).optional(), jobTitle: z.string().trim().min(2).max(120).optional() }).refine(data => Object.keys(data).length > 0).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the employee details." });
  const member = await prisma.employee.findFirst({ where: { id: req.params.employeeId, organizationId: req.organizationId!, department: department.name } });
  if (!member) return res.status(404).json({ success: false, message: "This employee is not a member of the department." });
  if (!isHr && parsed.data.email !== undefined) return res.status(403).json({ success: false, message: "Only HR can change employee work email addresses." });
  const updated = await prisma.employee.update({ where: { id: member.id }, data: parsed.data });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "DEPARTMENT_MEMBER_UPDATED", entityType: "Employee", entityId: member.id, metadata: parsed.data } });
  return res.json({ success: true, employee: updated });
}));

// Retire the legacy public join-code API. Employee access is invitation-only.
app.use("/api/employee-join", (_req, res) => res.status(410).json({ success: false, code: "EMPLOYEE_INVITATIONS_ONLY", message: "Employee access is invitation-only. Ask your HR team to send you a Nexora invitation." }));

app.get("/api/employee-join/info", asyncRoute(async (req, res) => {
  const code = typeof req.query.code === "string" ? req.query.code.trim() : "";
  if (code.length < 16 || code.length > 64) return res.status(404).json({ success: false, message: "This organisation join link is invalid or unavailable." });
  const organization = await prisma.organization.findUnique({ where: { employeeJoinCodeHash: hashToken(code) }, select: { id: true, name: true, logoData: true, employeeJoinEnabled: true, isSuspended: true, verificationStatus: true } });
  if (!organization || !organization.employeeJoinEnabled || organization.isSuspended) return res.status(404).json({ success: false, message: "This organisation join link is invalid or unavailable." });
  return res.json({ success: true, organization: { name: organization.name, logoData: organization.logoData, verificationStatus: organization.verificationStatus } });
}));

app.post("/api/employee-join/request", authLimiter, asyncRoute(async (req, res) => {
  const parsed = employeeJoinRequestSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter your full name, work email, join code and a password of at least 8 characters if you are creating a new Nexora account." });
  const email = parsed.data.email.toLowerCase();
  const organization = await prisma.organization.findUnique({ where: { employeeJoinCodeHash: hashToken(parsed.data.code) }, select: { id: true, name: true, employeeJoinEnabled: true, isSuspended: true } });
  if (!organization || !organization.employeeJoinEnabled || organization.isSuspended) return res.status(404).json({ success: false, message: "This organisation join link is invalid or unavailable." });
  const employee = await prisma.employee.findFirst({ where: { organizationId: organization.id, email, status: { in: ["ACTIVE", "ON_LEAVE"] } }, select: { id: true, userId: true, name: true } });
  if (!employee || employee.userId) return res.status(400).json({ success: false, message: "We could not match this email to an available employee record. Please contact your HR team." });
  const existingUser = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (!existingUser && !parsed.data.password) return res.status(400).json({ success: false, message: "Create a password for your new Nexora account." });
  const passwordHash = !existingUser && parsed.data.password ? await bcrypt.hash(parsed.data.password, 12) : null;
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const prior = await prisma.employeeJoinRequest.findUnique({ where: { organizationId_email: { organizationId: organization.id, email } } });
  if (prior?.status === "APPROVED") return res.status(409).json({ success: false, message: "An access request for this employee has already been approved. Please sign in." });
  if (prior?.status === "PENDING_APPROVAL" && prior.emailVerifiedAt) return res.status(409).json({ success: false, message: "Your email is verified and your request is already awaiting HR approval." });
  const joinRequest = await prisma.employeeJoinRequest.upsert({
    where: { organizationId_email: { organizationId: organization.id, email } },
    create: { organizationId: organization.id, employeeId: employee.id, name: parsed.data.name, email, passwordHash, verificationTokenHash: hashToken(token), verificationExpiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000), status: "PENDING_VERIFICATION" },
    update: { employeeId: employee.id, name: parsed.data.name, passwordHash, verificationTokenHash: hashToken(token), verificationExpiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000), emailVerifiedAt: null, status: "PENDING_VERIFICATION", reviewedAt: null, reviewedById: null },
  });
  const frontend = (process.env.FRONTEND_URL || allowedOrigins[0] || "").replace(/\/$/, "");
  const verificationUrl = frontend ? `${frontend}/join/verify?token=${token}` : null;
  const delivery = verificationUrl ? await sendNotificationEmail({ to: email, recipientName: parsed.data.name, organizationName: organization.name, title: "Verify your Nexora employee access", message: "Verify your work email to submit your employee portal access request. HR must approve the request before your account is activated.", actionUrl: verificationUrl }) : { status: "not_configured" as const };
  if (delivery.status === "failed") console.error("Employee join verification email failed:", delivery.reason);
  if (isProduction && delivery.status !== "sent") {
    await prisma.employeeJoinRequest.delete({ where: { id: joinRequest.id } });
    return res.status(503).json({ success: false, message: "Nexora could not send the verification email. Please contact HR or try again later." });
  }
  return res.status(201).json({
    success: true,
    message: "Check your work email for a verification link. HR approval is required before you can sign in.",
    emailDelivery: delivery.status,
    requestId: joinRequest.id,
    ...(process.env.NODE_ENV !== "production" && verificationUrl ? { verificationUrl } : {}),
  });
}));

app.get("/api/employee-join/verify", asyncRoute(async (req, res) => {
  const token = typeof req.query.token === "string" ? req.query.token : "";
  if (token.length < 32 || token.length > 200) return res.status(400).json({ success: false, message: "This verification link is invalid or expired." });
  const request = await prisma.employeeJoinRequest.findUnique({ where: { verificationTokenHash: hashToken(token) }, include: { organization: { select: { name: true, isSuspended: true } } } });
  if (!request || request.verificationExpiresAt <= new Date() || request.organization.isSuspended || request.status !== "PENDING_VERIFICATION") return res.status(400).json({ success: false, message: "This verification link is invalid, expired or already used." });
  const verified = await prisma.employeeJoinRequest.updateMany({
    where: {
      id: request.id,
      verificationTokenHash: hashToken(token),
      status: "PENDING_VERIFICATION",
      emailVerifiedAt: null,
      verificationExpiresAt: { gt: new Date() },
    },
    data: {
      emailVerifiedAt: new Date(),
      status: "PENDING_APPROVAL",
      verificationTokenHash: hashToken(randomBytes(32).toString("hex")),
    },
  });
  if (verified.count !== 1) return res.status(409).json({ success: false, message: "This verification link has already been used. Check your request status or contact HR." });
  return res.json({ success: true, message: `Your email is verified. Your request is now awaiting approval from ${request.organization.name} HR.` });
}));

app.get("/api/employee-join/requests", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "HR access is required." });
  const requests = await prisma.employeeJoinRequest.findMany({ where: { organizationId: req.organizationId!, status: "PENDING_APPROVAL", emailVerifiedAt: { not: null } }, include: { employee: { select: { id: true, name: true, jobTitle: true, department: true, email: true } } }, orderBy: { createdAt: "asc" } });
  return res.json({ success: true, requests });
}));

app.patch("/api/employee-join/requests/:requestId", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "HR access is required." });
  const parsed = employeeJoinDecisionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose approve or reject." });
  const request = await prisma.employeeJoinRequest.findFirst({ where: { id: req.params.requestId, organizationId: req.organizationId!, status: "PENDING_APPROVAL", emailVerifiedAt: { not: null } }, include: { employee: true } });
  if (!request) return res.status(404).json({ success: false, message: "Verified pending request not found." });
  if (parsed.data.decision === "REJECT") {
    const rejected = await prisma.$transaction(async tx => {
      const claimed = await tx.employeeJoinRequest.updateMany({
        where: { id: request.id, organizationId: req.organizationId!, status: "PENDING_APPROVAL", emailVerifiedAt: { not: null } },
        data: { status: "REJECTED", passwordHash: null, reviewedAt: new Date(), reviewedById: req.userId },
      });
      if (claimed.count !== 1) return false;
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_JOIN_REQUEST_REJECTED", entityType: "EmployeeJoinRequest", entityId: request.id } });
      return true;
    });
    if (!rejected) return res.status(409).json({ success: false, message: "This request was already processed. Refresh the approval queue." });
    return res.json({ success: true, status: "REJECTED" });
  }
  if (request.employee.userId) return res.status(409).json({ success: false, message: "This employee record is already linked to an account." });
  if (request.employee.email.toLowerCase() !== request.email.toLowerCase() || ["TERMINATED", "INACTIVE"].includes(request.employee.status)) return res.status(409).json({ success: false, message: "The employee record has changed since this request was submitted. Ask HR to review the employee record and try again." });
  const existingUser = await prisma.user.findUnique({ where: { email: request.email }, select: { id: true, name: true } });
  if (!existingUser && !request.passwordHash) return res.status(409).json({ success: false, message: "No account credentials were supplied. Ask the employee to submit a new request." });
  try {
    await prisma.$transaction(async tx => {
      const claimed = await tx.employeeJoinRequest.updateMany({ where: { id: request.id, status: "PENDING_APPROVAL", emailVerifiedAt: { not: null } }, data: { status: "APPROVED", reviewedAt: new Date(), reviewedById: req.userId } });
      if (claimed.count !== 1) throw new Error("JOIN_REQUEST_CLAIM_FAILED");
      const user = existingUser ?? await tx.user.create({ data: { name: request.employee.name, email: request.email, passwordHash: request.passwordHash!, emailVerified: request.emailVerifiedAt } });
      const linked = await tx.employee.updateMany({ where: { id: request.employeeId, organizationId: req.organizationId!, email: request.email, userId: null, status: { in: ["ACTIVE", "ON_LEAVE"] } }, data: { userId: user.id } });
      if (linked.count !== 1) throw new Error("JOIN_EMPLOYEE_LINK_FAILED");
      await tx.employeeJoinRequest.update({ where: { id: request.id }, data: { passwordHash: null } });
      await tx.membership.upsert({ where: { userId_organizationId: { userId: user.id, organizationId: req.organizationId! } }, create: { userId: user.id, organizationId: req.organizationId!, role: "EMPLOYEE" }, update: {} });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_JOIN_REQUEST_APPROVED", entityType: "Employee", entityId: request.employeeId, metadata: { requestId: request.id, userId: user.id } } });
    });
  } catch (error) {
    if (error instanceof Error && ["JOIN_REQUEST_CLAIM_FAILED", "JOIN_EMPLOYEE_LINK_FAILED"].includes(error.message)) return res.status(409).json({ success: false, message: "This request was already processed or the employee record is no longer available." });
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return res.status(409).json({ success: false, message: "This email is already linked to another account." });
    throw error;
  }
  return res.json({ success: true, status: "APPROVED", message: "Employee access approved. They can now sign in with their email and password." });
}));

app.get("/api/employee-join/settings", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "HR access is required." });
  const organization = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { name: true, employeeJoinEnabled: true, employeeJoinCodeHash: true } });
  return res.json({ success: true, enabled: organization?.employeeJoinEnabled ?? false, configured: !!organization?.employeeJoinCodeHash });
}));

app.post("/api/employee-join/settings/rotate-code", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "HR access is required." });
  const code = randomBytes(16).toString("hex");
  await prisma.organization.update({ where: { id: req.organizationId! }, data: { employeeJoinCodeHash: hashToken(code), employeeJoinEnabled: true } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_JOIN_CODE_ROTATED", entityType: "Organization", entityId: req.organizationId! } });
  const frontend = (process.env.FRONTEND_URL || allowedOrigins[0] || "").replace(/\/$/, "");
  return res.json({ success: true, code, url: `${frontend}/join?code=${code}`, enabled: true });
}));

app.patch("/api/employee-join/settings", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) return res.status(403).json({ success: false, message: "HR access is required." });
  if (typeof req.body?.enabled !== "boolean") return res.status(400).json({ success: false, message: "Provide an enabled setting." });
  await prisma.organization.update({ where: { id: req.organizationId! }, data: { employeeJoinEnabled: req.body.enabled } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: req.body.enabled ? "EMPLOYEE_JOIN_ENABLED" : "EMPLOYEE_JOIN_DISABLED", entityType: "Organization", entityId: req.organizationId! } });
  return res.json({ success: true, enabled: req.body.enabled });
}));

app.post("/api/employees/:employeeId/invite", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to invite employees." });
  }
  const employee = await prisma.employee.findFirst({
    where: { id: req.params.employeeId, organizationId: req.organizationId! },
    include: { user: { select: { id: true } } },
  });
  if (!employee) return res.status(404).json({ success: false, message: "Employee not found in this workspace." });
  if (["TERMINATED", "INACTIVE"].includes(employee.status)) return res.status(409).json({ success: false, message: "Only active employees can be invited to join the workspace." });
  if (employee.userId) return res.status(409).json({ success: false, message: "This employee already has an account." });
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  await prisma.employeeInvitation.updateMany({
    where: { employeeId: employee.id, acceptedAt: null, expiresAt: { gt: now } },
    data: { expiresAt: now },
  });
  const invitation = await prisma.employeeInvitation.create({
    data: {
      organizationId: req.organizationId!, employeeId: employee.id, email: employee.email.toLowerCase(),
      tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), createdById: req.userId!,
    },
  });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_INVITED", entityType: "Employee", entityId: employee.id } });
  const frontend = (process.env.FRONTEND_URL || allowedOrigins[0] || "").replace(/\/$/, "");
  const invitationUrl = frontend ? `${frontend}/accept-invitation?token=${token}` : null;
  const emailDelivery = invitationUrl ? await sendNotificationEmail({
    to: employee.email,
    recipientName: employee.name,
    organizationName: (await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { name: true } }))?.name ?? "Your organization",
    title: "You're invited to join Nexora",
    message: "Your organization has invited you to activate your employee account. This secure invitation link expires in seven days.",
    actionUrl: invitationUrl,
  }) : { status: "not_configured" as const };
  if (emailDelivery.status === "failed") console.error("Employee invitation email delivery failed:", emailDelivery.reason);
  return res.status(201).json({
    success: true,
    invitation: { id: invitation.id, email: invitation.email, expiresAt: invitation.expiresAt, url: invitationUrl },
    emailDelivery: emailDelivery.status,
  });
}));

app.post("/api/auth/accept-invitation", authLimiter, asyncRoute(async (req, res) => {
  const parsed = invitationAcceptSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the invitation details and password. Passwords must be at least 8 characters." });
  const invitation = await prisma.employeeInvitation.findUnique({ where: { tokenHash: hashToken(parsed.data.token) }, include: { employee: true, organization: true } });
  if (!invitation || invitation.acceptedAt || invitation.expiresAt <= new Date()) return res.status(400).json({ success: false, message: "This invitation is invalid, expired, or already used." });
  if (invitation.organization.isSuspended) return res.status(403).json({ success: false, code: "ORGANIZATION_SUSPENDED", message: "This workspace has been suspended. Contact Nexora support." });
  if (invitation.employee.email.toLowerCase() !== invitation.email.toLowerCase()) return res.status(400).json({ success: false, message: "The employee email has changed. Ask an administrator to issue a new invitation." });
  if (["TERMINATED", "INACTIVE"].includes(invitation.employee.status)) return res.status(409).json({ success: false, message: "This employee is no longer active. The invitation cannot be accepted." });
  if (invitation.employee.userId) return res.status(409).json({ success: false, message: "This employee record is already linked to an account." });
  const email = invitation.email.toLowerCase();
  if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
    return res.status(409).json({ success: false, message: "An account with this email already exists. Sign in first, then accept the invitation." });
  }
  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  let result;
  try {
    result = await prisma.$transaction(async (tx) => {
      const claimed = await tx.employeeInvitation.updateMany({
        where: { id: invitation.id, acceptedAt: null, expiresAt: { gt: new Date() } },
        data: { acceptedAt: new Date() },
      });
      if (claimed.count !== 1) throw new Error("INVITATION_CLAIM_FAILED");
      const user = await tx.user.create({ data: { name: parsed.data.name, email, passwordHash } });
      const linked = await tx.employee.updateMany({
        where: { id: invitation.employeeId, organizationId: invitation.organizationId, userId: null, status: { in: ["ACTIVE", "ON_LEAVE"] } },
        data: { userId: user.id },
      });
      if (linked.count !== 1) throw new Error("INVITATION_CLAIM_FAILED");
      await tx.membership.create({ data: { userId: user.id, organizationId: invitation.organizationId, role: "EMPLOYEE" } });
      await tx.auditLog.create({ data: { organizationId: invitation.organizationId, userId: user.id, action: "EMPLOYEE_ACCOUNT_LINKED", entityType: "Employee", entityId: invitation.employeeId } });
      return user;
    });
  } catch (error) {
    if (error instanceof Error && error.message === "INVITATION_CLAIM_FAILED") {
      return res.status(409).json({ success: false, message: "This invitation has already been used or the employee account was linked." });
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "An account with this email already exists. Sign in first, then accept the invitation." });
    }
    throw error;
  }
  const refreshToken = randomBytes(48).toString("base64url");
  await prisma.refreshSession.create({ data: { userId: result.id, tokenHash: hashToken(refreshToken), familyId: randomUUID(), expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) } });
  setRefreshCookie(res, refreshToken);
  return res.status(201).json({
    success: true, accessToken: createAccessToken(result.id),
    user: { id: result.id, name: result.name, email: result.email },
    organization: { id: invitation.organization.id, name: invitation.organization.name, slug: invitation.organization.slug, role: "EMPLOYEE" },
  });
}));

app.post("/api/invitations/accept", requireAuth, asyncRoute(async (req, res) => {
  const parsed = existingInvitationAcceptSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide a valid invitation token." });
  const invitation = await prisma.employeeInvitation.findUnique({ where: { tokenHash: hashToken(parsed.data.token) }, include: { employee: true, organization: true } });
  if (!invitation || invitation.acceptedAt || invitation.expiresAt <= new Date()) return res.status(400).json({ success: false, message: "This invitation is invalid, expired, or already used." });
  if (invitation.organization.isSuspended) return res.status(403).json({ success: false, code: "ORGANIZATION_SUSPENDED", message: "This workspace has been suspended. Contact Nexora support." });
  if (invitation.employee.email.toLowerCase() !== invitation.email.toLowerCase()) return res.status(400).json({ success: false, message: "The employee email has changed. Ask an administrator to issue a new invitation." });
  if (["TERMINATED", "INACTIVE"].includes(invitation.employee.status)) return res.status(409).json({ success: false, message: "This employee is no longer active. The invitation cannot be accepted." });
  const user = await prisma.user.findUnique({ where: { id: req.userId! }, select: { id: true, name: true, email: true } });
  if (!user || user.email.toLowerCase() !== invitation.email.toLowerCase()) return res.status(403).json({ success: false, message: "Sign in with the email address this invitation was sent to." });
  if (invitation.employee.userId && invitation.employee.userId !== user.id) return res.status(409).json({ success: false, message: "This employee record is already linked to another account." });
  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.employeeInvitation.updateMany({
        where: { id: invitation.id, acceptedAt: null, expiresAt: { gt: new Date() } },
        data: { acceptedAt: new Date() },
      });
      if (claimed.count !== 1) throw new Error("INVITATION_CLAIM_FAILED");
      const linked = await tx.employee.updateMany({
        where: { id: invitation.employeeId, organizationId: invitation.organizationId, userId: null, status: { in: ["ACTIVE", "ON_LEAVE"] } },
        data: { userId: user.id },
      });
      if (linked.count !== 1) throw new Error("INVITATION_CLAIM_FAILED");
      await tx.membership.upsert({
        where: { userId_organizationId: { userId: user.id, organizationId: invitation.organizationId } },
        create: { userId: user.id, organizationId: invitation.organizationId, role: "EMPLOYEE" },
        update: {},
      });
      await tx.auditLog.create({ data: { organizationId: invitation.organizationId, userId: user.id, action: "EMPLOYEE_ACCOUNT_LINKED", entityType: "Employee", entityId: invitation.employeeId } });
    });
  } catch (error) {
    if (error instanceof Error && error.message === "INVITATION_CLAIM_FAILED") {
      return res.status(409).json({ success: false, message: "This invitation has already been used or the employee account was linked." });
    }
    throw error;
  }
  return res.json({ success: true, message: "Your employee account is now linked to this workspace.", organization: { id: invitation.organization.id, name: invitation.organization.name, slug: invitation.organization.slug, role: "EMPLOYEE" } });
}));

app.patch("/api/employees/:employeeId/access", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to manage employee access." });
  }
  const parsed = employeeRoleSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid employee role." });
  if (req.role !== "OWNER" && parsed.data.role === "ADMIN") {
    return res.status(403).json({ success: false, message: "Only the workspace owner can assign administrator access." });
  }
  if (req.role === "HR_MANAGER" && parsed.data.role === "HR_MANAGER") {
    return res.status(403).json({ success: false, message: "Only the workspace owner or an administrator can appoint HR managers." });
  }
  const employee = await prisma.employee.findFirst({
    where: { id: req.params.employeeId, organizationId: req.organizationId! },
    select: { id: true, userId: true },
  });
  if (!employee) return res.status(404).json({ success: false, message: "Employee not found in this workspace." });
  if (!employee.userId) return res.status(409).json({ success: false, message: "Invite this employee and link an account before changing their role." });
  const currentMembership = await prisma.membership.findUnique({
    where: { userId_organizationId: { userId: employee.userId, organizationId: req.organizationId! } },
    select: { role: true },
  });
  if (!currentMembership) return res.status(404).json({ success: false, message: "Employee workspace membership was not found." });
  if (currentMembership.role === "OWNER") return res.status(409).json({ success: false, message: "The workspace owner role cannot be changed from the employee directory." });
  if (req.role !== "OWNER" && currentMembership.role === "ADMIN") {
    return res.status(403).json({ success: false, message: "Only the workspace owner can change administrator accounts." });
  }
  if (req.role === "HR_MANAGER" && currentMembership.role === "HR_MANAGER") {
    return res.status(403).json({ success: false, message: "Only the workspace owner or an administrator can change HR manager accounts." });
  }
  await prisma.$transaction(async (tx) => {
    await tx.membership.update({
      where: { userId_organizationId: { userId: employee.userId!, organizationId: req.organizationId! } },
      data: { role: parsed.data.role },
    });
    await tx.auditLog.create({
      data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_ROLE_UPDATED", entityType: "Employee", entityId: employee.id, metadata: { role: parsed.data.role } },
    });
    if (currentMembership.role !== parsed.data.role) {
      const [recipient, organization, actor] = await Promise.all([
        tx.user.findUnique({ where: { id: employee.userId! }, select: { id: true } }),
        tx.organization.findUnique({ where: { id: req.organizationId! }, select: { name: true } }),
        tx.user.findUnique({ where: { id: req.userId! }, select: { name: true } }),
      ]);
      if (recipient) {
        const roleNames: Record<string, string> = { OWNER: "Workspace Owner", ADMIN: "Administrator", HR_MANAGER: "HR Manager", MANAGER: "Manager", EMPLOYEE: "Employee" };
        const roleName = roleNames[parsed.data.role] ?? parsed.data.role;
        await tx.notification.create({ data: {
          organizationId: req.organizationId!, userId: recipient.id, type: "ROLE_PROMOTION",
          title: parsed.data.role === "EMPLOYEE" ? "Your workspace role has changed" : "Congratulations on your new role!",
          message: `You have been appointed as ${roleName} at ${organization?.name ?? "your workspace"} by ${actor?.name ?? "your workspace administrator"}.`,
          href: "Overview",
        } });
      }
    }
  });
  return res.json({ success: true, role: parsed.data.role });
}));




const leavePolicySchema = z.object({
  type: z.enum(["ANNUAL", "SICK", "PERSONAL", "MATERNITY", "PATERNITY", "UNPAID", "OTHER"]),
  annualEntitlementDays: z.number().min(0).max(365),
  carryForwardDays: z.number().min(0).max(365).default(0),
  isPaid: z.boolean().default(true),
});
const publicHolidaySchema = z.object({
  name: z.string().trim().min(2).max(120),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
function countLeaveWorkingDays(start: Date, end: Date, holidayKeys: Set<string>) {
  let count = 0;
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  while (cursor <= last) {
    const weekday = cursor.getUTCDay();
    const key = cursor.toISOString().slice(0, 10);
    if (weekday !== 0 && weekday !== 6 && !holidayKeys.has(key)) count += 1;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return count;
}
const canManageLeavePolicy = (role?: MembershipRole) => !!role && (["OWNER", "ADMIN", "HR_MANAGER"].includes(role));

app.get("/api/leave-policies", requireAuth, requireOrganization, requireFeature("advancedLeave"), asyncRoute(async (req, res) => {
  const policies = await prisma.leavePolicy.findMany({ where: { organizationId: req.organizationId! }, orderBy: { type: "asc" } });
  return res.json({ success: true, policies });
}));

app.put("/api/leave-policies", requireAuth, requireOrganization, requireFeature("advancedLeave"), asyncRoute(async (req, res) => {
  if (!canManageLeavePolicy(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners, administrators, and HR managers can update leave policies." });
  const parsed = leavePolicySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the leave type, entitlement, carry-forward days, and paid status." });
  const policy = await prisma.$transaction(async (tx) => {
    const saved = await tx.leavePolicy.upsert({
      where: { organizationId_type: { organizationId: req.organizationId!, type: parsed.data.type } },
      create: { organizationId: req.organizationId!, ...parsed.data },
      update: { annualEntitlementDays: parsed.data.annualEntitlementDays, carryForwardDays: parsed.data.carryForwardDays, isPaid: parsed.data.isPaid },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "LEAVE_POLICY_UPDATED", entityType: "LeavePolicy", entityId: saved.id, metadata: parsed.data } });
    return saved;
  });
  return res.json({ success: true, policy });
}));

app.get("/api/holidays", requireAuth, requireOrganization, requireFeature("advancedLeave"), asyncRoute(async (req, res) => {
  const year = Number(req.query.year ?? new Date().getUTCFullYear());
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ success: false, message: "Enter a valid holiday year." });
  const holidays = await prisma.publicHoliday.findMany({
    where: { organizationId: req.organizationId!, date: { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) } },
    orderBy: { date: "asc" },
  });
  return res.json({ success: true, holidays });
}));

app.post("/api/holidays", requireAuth, requireOrganization, requireFeature("advancedLeave"), asyncRoute(async (req, res) => {
  if (!canManageLeavePolicy(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners, administrators, and HR managers can manage holidays." });
  const parsed = publicHolidaySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter a holiday name and valid date." });
  const date = parseAttendanceDate(parsed.data.date);
  if (!date) return res.status(400).json({ success: false, message: "Enter a valid holiday date." });
  try {
    const holiday = await prisma.$transaction(async (tx) => {
      const created = await tx.publicHoliday.create({ data: { organizationId: req.organizationId!, name: parsed.data.name, date } });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "PUBLIC_HOLIDAY_CREATED", entityType: "PublicHoliday", entityId: created.id, metadata: parsed.data } });
      return created;
    });
    return res.status(201).json({ success: true, holiday });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") return res.status(409).json({ success: false, message: "A holiday is already registered for that date." });
    throw error;
  }
}));

app.delete("/api/holidays/:holidayId", requireAuth, requireOrganization, requireFeature("advancedLeave"), asyncRoute(async (req, res) => {
  if (!canManageLeavePolicy(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners, administrators, and HR managers can remove holidays." });
  const existing = await prisma.publicHoliday.findFirst({ where: { id: req.params.holidayId, organizationId: req.organizationId! }, select: { id: true, name: true, date: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Holiday not found in this workspace." });
  await prisma.$transaction(async (tx) => {
    await tx.publicHoliday.delete({ where: { id: existing.id } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "PUBLIC_HOLIDAY_DELETED", entityType: "PublicHoliday", entityId: existing.id, metadata: { name: existing.name, date: existing.date.toISOString().slice(0, 10) } } });
  });
  return res.json({ success: true });
}));

app.get("/api/leave-balances", requireAuth, requireOrganization, requireFeature("advancedLeave"), asyncRoute(async (req, res) => {
  const year = Number(req.query.year ?? new Date().getUTCFullYear());
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ success: false, message: "Enter a valid leave year." });
  const ownEmployee = req.role === "EMPLOYEE"
    ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId!, status: "ACTIVE" }, select: { id: true } })
    : null;
  if (req.role === "EMPLOYEE" && !ownEmployee) return res.status(404).json({ success: false, message: "Your active employee record could not be found." });
  if (req.role !== "EMPLOYEE" && !canManageAttendance(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to view leave balances." });
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const employeeScope = req.role === "EMPLOYEE"
    ? { id: ownEmployee!.id }
    : req.role === "MANAGER"
      ? { id: { in: managerEmployeeIds ?? [] } }
      : {};
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const yearEnd = new Date(Date.UTC(year + 1, 0, 1));
  const [employees, policies, holidays, approved, pending] = await Promise.all([
    prisma.employee.findMany({ where: { organizationId: req.organizationId!, status: "ACTIVE", ...employeeScope }, select: { id: true, name: true, email: true, jobTitle: true, department: true } }),
    prisma.leavePolicy.findMany({ where: { organizationId: req.organizationId! }, orderBy: { type: "asc" } }),
    prisma.publicHoliday.findMany({ where: { organizationId: req.organizationId!, date: { gte: yearStart, lt: yearEnd } }, select: { date: true } }),
    prisma.leaveRequest.findMany({ where: { organizationId: req.organizationId!, status: "APPROVED", startDate: { lt: yearEnd }, endDate: { gte: yearStart }, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee!.id } : req.role === "MANAGER" ? { employeeId: { in: managerEmployeeIds ?? [] } } : {}) }, select: { employeeId: true, type: true, startDate: true, endDate: true } }),
    prisma.leaveRequest.findMany({ where: { organizationId: req.organizationId!, status: "PENDING", startDate: { lt: yearEnd }, endDate: { gte: yearStart }, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee!.id } : req.role === "MANAGER" ? { employeeId: { in: managerEmployeeIds ?? [] } } : {}) }, select: { employeeId: true, type: true, startDate: true, endDate: true } }),
  ]);
  const holidayKeys = new Set(holidays.map(item => item.date.toISOString().slice(0, 10)));
  const totals = (items: typeof approved) => {
    const map = new Map<string, number>();
    for (const item of items) {
      const start = item.startDate < yearStart ? yearStart : item.startDate;
      const lastDay = new Date(yearEnd.getTime() - 86400000);
      const end = item.endDate >= yearEnd ? lastDay : item.endDate;
      const key = item.employeeId + ":" + item.type;
      map.set(key, (map.get(key) ?? 0) + countLeaveWorkingDays(start, end, holidayKeys));
    }
    return map;
  };
  const used = totals(approved);
  const awaiting = totals(pending);
  const balances = employees.map(employee => ({
    employee,
    leaveTypes: policies.map(policy => {
      const key = employee.id + ":" + policy.type;
      const entitlement = Number(policy.annualEntitlementDays) + Number(policy.carryForwardDays);
      const usedDays = used.get(key) ?? 0;
      return { type: policy.type, entitlement, carryForwardDays: Number(policy.carryForwardDays), usedDays, pendingDays: awaiting.get(key) ?? 0, remainingDays: entitlement - usedDays, isPaid: policy.isPaid };
    }),
  }));
  return res.json({ success: true, year, workingDaysExcludeWeekendsAndHolidays: true, balances });
}));


app.get("/api/my-payroll-statements", requireAuth, requireOrganization, requireFeature("employeeSelfService"), requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (req.role !== "EMPLOYEE") return res.status(403).json({ success: false, message: "This endpoint is for employee self-service accounts." });
  const employee = await prisma.employee.findFirst({
    where: { organizationId: req.organizationId!, userId: req.userId! },
    select: { id: true },
  });
  if (!employee) return res.status(404).json({ success: false, message: "Your employee record is not linked to this account." });
  const runs = await prisma.payrollRun.findMany({
    where: { organizationId: req.organizationId!, status: "APPROVED", items: { some: { employeeId: employee.id } } },
    include: {
      items: {
        where: { employeeId: employee.id },
        include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
      },
    },
    orderBy: { periodStart: "desc" },
  });
  const statements = runs.flatMap(run => run.items.map(item => ({
    ...item,
    run: { id: run.id, periodStart: run.periodStart, periodEnd: run.periodEnd, currency: run.currency, status: run.status, approvedAt: run.approvedAt },
  })));
  return res.json({ success: true, statements });
}));

const kenyaPayrollEstimateSchema = z.object({
  payPeriodStart: z.string().regex(/^2026-(0[2-9]|1[0-2])-01$/),
  basicSalary: z.number().nonnegative().max(999999999.99),
  regularCashAllowances: z.number().nonnegative().max(999999999.99).optional(),
  bonusAndIrregularCashPay: z.number().nonnegative().max(999999999.99).optional(),
  taxableNonCashBenefits: z.number().nonnegative().max(999999999.99).optional(),
  pensionablePay: z.number().nonnegative().max(999999999.99).optional(),
  registeredPensionContribution: z.number().nonnegative().max(999999999.99).optional(),
  postRetirementMedicalContribution: z.number().nonnegative().max(999999999.99).optional(),
  mortgageInterest: z.number().nonnegative().max(999999999.99).optional(),
  insurancePremiums: z.number().nonnegative().max(999999999.99).optional(),
  resident: z.boolean().optional(),
});

app.post("/api/payroll/kenya/estimate", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to calculate payroll." });
  }
  const parsed = kenyaPayrollEstimateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide a valid monthly payroll period from February to December 2026 and non-negative pay amounts." });
  const estimate = calculateKenyaMonthlyPayroll(parsed.data);
  if (estimate.deductions.total > estimate.grossCashPay) return res.status(422).json({ success: false, message: "Calculated employee deductions exceed gross cash pay. Review the salary and declared deductions." });
  return res.json({ success: true, estimate });
}));

app.get("/api/payroll-runs", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to view payroll runs." });
  }
  const runs = await prisma.payrollRun.findMany({
    where: { organizationId: req.organizationId! },
    include: { payments: { orderBy: { paidAt: "desc" } }, items: { include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } }, orderBy: { employee: { name: "asc" } } } },
    orderBy: { periodStart: "desc" },
  });
  return res.json({ success: true, runs });
}));

app.post("/api/payroll-runs", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to create payroll runs." });
  }
  const parsed = payrollRunSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the payroll period and currency." });
  const periodStart = parseAttendanceDate(parsed.data.periodStart);
  const periodEnd = parseAttendanceDate(parsed.data.periodEnd);
  if (!periodStart || !periodEnd || periodEnd < periodStart) return res.status(400).json({ success: false, message: "The payroll period end must be on or after the start date." });
  try {
    const run = await prisma.$transaction(async (tx) => {
      const created = await tx.payrollRun.create({
        data: { organizationId: req.organizationId!, periodStart, periodEnd, currency: parsed.data.currency, createdById: req.userId! },
        include: { items: true },
      });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "PAYROLL_RUN_CREATED", entityType: "PayrollRun", entityId: created.id } });
      return created;
    });
    return res.status(201).json({ success: true, run });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "A payroll run already exists for that exact period." });
    }
    throw error;
  }
}));

app.post("/api/payroll-runs/:runId/generate-from-compensation", requireAuth, requireOrganization, requireFeature("payroll", "advanced"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to generate payroll." });
  }

  const outcome = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "PayrollRun"
      WHERE "id" = ${req.params.runId} AND "organizationId" = ${req.organizationId!}
      FOR UPDATE
    `;
    if (!locked.length) return { kind: "run_missing" as const };

    const run = await tx.payrollRun.findUnique({
      where: { id: req.params.runId },
      select: { id: true, organizationId: true, periodStart: true, periodEnd: true, currency: true, status: true },
    });
    if (!run || run.organizationId !== req.organizationId) return { kind: "run_missing" as const };
    if (run.status !== "DRAFT") return { kind: "run_locked" as const };

    const start = new Date(Date.UTC(run.periodStart.getUTCFullYear(), run.periodStart.getUTCMonth(), run.periodStart.getUTCDate()));
    const end = new Date(Date.UTC(run.periodEnd.getUTCFullYear(), run.periodEnd.getUTCMonth(), run.periodEnd.getUTCDate()));
    const calendarStart = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
    const calendarEnd = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
    if (start.getTime() !== calendarStart.getTime() || end.getTime() !== calendarEnd.getTime()) {
      return { kind: "full_month_required" as const };
    }

    const records = await tx.compensation.findMany({
      where: {
        organizationId: req.organizationId!,
        effectiveFrom: { lte: end },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: start } }],
        employee: { organizationId: req.organizationId!, status: "ACTIVE" },
      },
      include: { employee: { select: { id: true, name: true, status: true , user: { select: { profileImageData: true } } } } },
      orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
    });

    const latestByEmployee = new Map<string, typeof records[number]>();
    for (const record of records) {
      if (!latestByEmployee.has(record.employeeId)) latestByEmployee.set(record.employeeId, record);
    }

    let generated = 0;
    let skippedExisting = 0;
    let skippedFrequency = 0;
    let skippedCurrency = 0;
    let skippedNoCompensation = 0;
    const candidates = await tx.employee.findMany({
      where: { organizationId: req.organizationId!, status: "ACTIVE" },
      select: { id: true },
    });

    for (const employee of candidates) {
      const existing = await tx.payrollItem.findUnique({
        where: { payrollRunId_employeeId: { payrollRunId: run.id, employeeId: employee.id } },
        select: { id: true },
      });
      if (existing) {
        skippedExisting++;
        continue;
      }
      const compensation = latestByEmployee.get(employee.id);
      if (!compensation) {
        skippedNoCompensation++;
        continue;
      }
      if (compensation.frequency !== "MONTHLY") {
        skippedFrequency++;
        continue;
      }
      if (compensation.currency !== run.currency) {
        skippedCurrency++;
        continue;
      }

      const grossPay = Number(compensation.amount);
      const netPay = Math.round(grossPay * 100) / 100;
      await tx.payrollItem.create({
        data: {
          payrollRunId: run.id,
          employeeId: employee.id,
          grossPay,
          deductions: 0,
          netPay,
          notes: `Generated from monthly compensation record ${compensation.id}. No statutory deductions have been calculated.`,
        },
      });
      generated++;
    }

    await tx.auditLog.create({
      data: {
        organizationId: req.organizationId!,
        userId: req.userId!,
        action: "PAYROLL_ITEMS_GENERATED_FROM_COMPENSATION",
        entityType: "PayrollRun",
        entityId: run.id,
        metadata: { generated, skippedExisting, skippedFrequency, skippedCurrency, skippedNoCompensation, currency: run.currency },
      },
    });
    return { kind: "generated" as const, generated, skippedExisting, skippedFrequency, skippedCurrency, skippedNoCompensation };
  });

  if (outcome.kind === "run_missing") return res.status(404).json({ success: false, message: "Payroll run not found in this workspace." });
  if (outcome.kind === "run_locked") return res.status(409).json({ success: false, message: "Approved payroll runs are locked." });
  if (outcome.kind === "full_month_required") {
    return res.status(400).json({ success: false, message: "Automatic generation currently supports complete calendar months only. Use manual entries for partial periods." });
  }
  return res.json({ success: true, message: `${outcome.generated} payroll item(s) generated from monthly compensation.`, ...outcome });
}));

app.post("/api/payroll-runs/:runId/items", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to edit payroll items." });
  }
  const parsed = payrollItemSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check gross pay and deductions. Deductions cannot exceed gross pay." });
  const outcome = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "PayrollRun"
      WHERE "id" = ${req.params.runId} AND "organizationId" = ${req.organizationId!}
      FOR UPDATE
    `;
    if (!locked.length) return { kind: "run_missing" as const };
    const run = await tx.payrollRun.findUnique({ where: { id: req.params.runId }, select: { id: true, organizationId: true, status: true } });
    if (!run || run.organizationId !== req.organizationId) return { kind: "run_missing" as const };
    if (run.status !== "DRAFT") return { kind: "run_locked" as const };
    const employee = await tx.employee.findFirst({
      where: { id: parsed.data.employeeId, organizationId: req.organizationId!, status: "ACTIVE" },
      select: { id: true },
    });
    if (!employee) return { kind: "employee_missing" as const };
    const netPay = Math.round((parsed.data.grossPay - parsed.data.deductions) * 100) / 100;
    const saved = await tx.payrollItem.upsert({
      where: { payrollRunId_employeeId: { payrollRunId: run.id, employeeId: employee.id } },
      create: { payrollRunId: run.id, employeeId: employee.id, grossPay: parsed.data.grossPay, deductions: parsed.data.deductions, netPay, notes: parsed.data.notes, statutoryBreakdown: parsed.data.statutoryBreakdown as Prisma.InputJsonValue | undefined },
      update: { grossPay: parsed.data.grossPay, deductions: parsed.data.deductions, netPay, notes: parsed.data.notes, statutoryBreakdown: parsed.data.statutoryBreakdown as Prisma.InputJsonValue | undefined },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "PAYROLL_ITEM_SAVED", entityType: "PayrollItem", entityId: saved.id, metadata: { runId: run.id, employeeId: employee.id, grossPay: parsed.data.grossPay, deductions: parsed.data.deductions, netPay } } });
    return { kind: "saved" as const, item: saved };
  });
  if (outcome.kind === "run_missing") return res.status(404).json({ success: false, message: "Payroll run not found in this workspace." });
  if (outcome.kind === "run_locked") return res.status(409).json({ success: false, message: "Approved payroll runs are locked." });
  if (outcome.kind === "employee_missing") return res.status(404).json({ success: false, message: "Active employee not found in this workspace." });
  return res.status(201).json({ success: true, item: outcome.item });
}));

app.delete("/api/payroll-runs/:runId/items/:itemId", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to remove payroll items." });
  }
  const outcome = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "PayrollRun"
      WHERE "id" = ${req.params.runId} AND "organizationId" = ${req.organizationId!}
      FOR UPDATE
    `;
    if (!locked.length) return { kind: "run_missing" as const };
    const run = await tx.payrollRun.findUnique({ where: { id: req.params.runId }, select: { id: true, organizationId: true, status: true } });
    if (!run || run.organizationId !== req.organizationId) return { kind: "run_missing" as const };
    if (run.status !== "DRAFT") return { kind: "run_locked" as const };
    const item = await tx.payrollItem.findFirst({
      where: { id: req.params.itemId, payrollRunId: run.id },
      select: { id: true, employeeId: true },
    });
    if (!item) return { kind: "item_missing" as const };
    await tx.payrollItem.delete({ where: { id: item.id } });
    await tx.auditLog.create({
      data: {
        organizationId: req.organizationId!,
        userId: req.userId!,
        action: "PAYROLL_ITEM_REMOVED",
        entityType: "PayrollItem",
        entityId: item.id,
        metadata: { runId: run.id, employeeId: item.employeeId },
      },
    });
    return { kind: "removed" as const };
  });
  if (outcome.kind === "run_missing") return res.status(404).json({ success: false, message: "Payroll run not found in this workspace." });
  if (outcome.kind === "run_locked") return res.status(409).json({ success: false, message: "Approved payroll runs are locked." });
  if (outcome.kind === "item_missing") return res.status(404).json({ success: false, message: "Payroll item not found in this run." });
  return res.json({ success: true });
}));

app.patch("/api/payroll-runs/:runId/approve", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "Only workspace owners and administrators can approve payroll runs." });
  }
  const outcome = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "PayrollRun"
      WHERE "id" = ${req.params.runId} AND "organizationId" = ${req.organizationId!}
      FOR UPDATE
    `;
    if (!locked.length) return { kind: "run_missing" as const };
    const run = await tx.payrollRun.findUnique({
      where: { id: req.params.runId },
      include: { _count: { select: { items: true } } },
    });
    if (!run || run.organizationId !== req.organizationId) return { kind: "run_missing" as const };
    if (run.status !== "DRAFT") return { kind: "run_locked" as const };
    if (run.createdById === req.userId) return { kind: "creator_cannot_approve" as const };
    if (run._count.items === 0) return { kind: "empty" as const };
    const updated = await tx.payrollRun.update({
      where: { id: run.id },
      data: { status: "APPROVED", approvedById: req.userId!, approvedAt: new Date() },
      include: { items: { include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true, userId: true , user: { select: { profileImageData: true } } } } } } },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "PAYROLL_RUN_APPROVED", entityType: "PayrollRun", entityId: updated.id } });
    const notifications = updated.items.flatMap(item => item.employee.userId ? [{
      organizationId: req.organizationId!,
      userId: item.employee.userId,
      type: "PAYROLL_STATEMENT",
      title: "New payroll statement available",
      message: `Your approved payroll statement for ${updated.periodStart.toISOString().slice(0, 10)} to ${updated.periodEnd.toISOString().slice(0, 10)} is now available.`,
      href: "Overview",
    }] : []);
    if (notifications.length) await tx.notification.createMany({ data: notifications });
    return { kind: "approved" as const, run: updated };
  });
  if (outcome.kind === "run_missing") return res.status(404).json({ success: false, message: "Payroll run not found in this workspace." });
  if (outcome.kind === "run_locked") return res.status(409).json({ success: false, message: "This payroll run has already been approved." });
  if (outcome.kind === "creator_cannot_approve") return res.status(403).json({ success: false, message: "The person who prepared a payroll run cannot approve it. Ask another workspace owner or administrator to review it." });
  if (outcome.kind === "empty") return res.status(409).json({ success: false, message: "Add at least one employee payroll item before approval." });
  await Promise.all(outcome.run.items.flatMap((item) => item.employee.userId ? [sendPushToUser({ organizationId: req.organizationId!, userId: item.employee.userId, type: "PAYROLL_STATEMENT", title: "New payroll statement available", message: "Your approved payroll statement for " + outcome.run.periodStart.toISOString().slice(0, 10) + " to " + outcome.run.periodEnd.toISOString().slice(0, 10) + " is now available.", href: "Overview" })] : []));
  return res.json({ success: true, run: outcome.run });
}));

app.post("/api/payroll-runs/:runId/payments", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to reconcile payroll payments." });
  }
  const parsed = payrollPaymentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide a positive amount, valid payment date, payment method and reference." });
  const paidAt = parseAttendanceDate(parsed.data.paidAt);
  if (!paidAt) return res.status(400).json({ success: false, message: "Enter a valid payment date." });
  const createPaymentTransaction = () => prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "PayrollRun"
      WHERE "id" = ${req.params.runId} AND "organizationId" = ${req.organizationId!}
      FOR UPDATE
    `;
    if (!locked.length) return { kind: "run_missing" as const };
    const run = await tx.payrollRun.findFirst({
      where: { id: req.params.runId, organizationId: req.organizationId! },
      select: { id: true, status: true, currency: true, items: { select: { netPay: true } } },
    });
    if (!run) return { kind: "run_missing" as const };
    if (run.status !== "APPROVED") return { kind: "not_approved" as const };
    const totalDue = run.items.reduce((sum, item) => sum + Number(item.netPay), 0);
    const duplicateReference = await tx.payrollPayment.findFirst({
      where: { organizationId: req.organizationId!, reference: parsed.data.reference },
      select: { id: true },
    });
    if (duplicateReference) return { kind: "duplicate_reference" as const };
    const alreadyPaid = await tx.payrollPayment.aggregate({ where: { organizationId: req.organizationId!, payrollRunId: run.id }, _sum: { amount: true } });
    const paidSoFar = Number(alreadyPaid._sum.amount ?? 0);
    const remaining = Math.round((totalDue - paidSoFar) * 100) / 100;
    if (remaining <= 0) return { kind: "fully_paid" as const };
    if (parsed.data.amount > remaining + 0.000001) return { kind: "exceeds_balance" as const, remaining };
    const payment = await tx.payrollPayment.create({
        data: {
          organizationId: req.organizationId!, payrollRunId: run.id, amount: parsed.data.amount,
          method: parsed.data.method, reference: parsed.data.reference, paidAt,
          note: parsed.data.note, recordedById: req.userId!,
        },
    });
    const newPaid = Math.round((paidSoFar + parsed.data.amount) * 100) / 100;
    await tx.auditLog.create({
        data: {
          organizationId: req.organizationId!, userId: req.userId!, action: "PAYROLL_PAYMENT_RECORDED",
          entityType: "PayrollRun", entityId: run.id,
          metadata: { paymentId: payment.id, amount: parsed.data.amount, method: parsed.data.method, reference: parsed.data.reference, paidAt: paidAt.toISOString(), totalDue, paidTotal: newPaid, remaining: Math.max(0, Math.round((totalDue - newPaid) * 100) / 100) },
        },
    });
    return { kind: "recorded" as const, payment, totalDue, paidTotal: newPaid, remaining: Math.max(0, Math.round((totalDue - newPaid) * 100) / 100) };
  });
  let outcome: Awaited<ReturnType<typeof createPaymentTransaction>>;
  try {
    outcome = await createPaymentTransaction();
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "That payment reference has already been recorded in this workspace." });
    }
    throw error;
  }
  if (outcome.kind === "run_missing") return res.status(404).json({ success: false, message: "Payroll run not found in this workspace." });
  if (outcome.kind === "not_approved") return res.status(409).json({ success: false, message: "Only approved payroll runs can have payments reconciled." });
  if (outcome.kind === "fully_paid") return res.status(409).json({ success: false, message: "This payroll run is already fully reconciled." });
  if (outcome.kind === "exceeds_balance") return res.status(422).json({ success: false, message: "The payment exceeds the outstanding payroll balance.", remaining: outcome.remaining });
  if (outcome.kind === "duplicate_reference") return res.status(409).json({ success: false, message: "That payment reference has already been recorded in this workspace." });
  return res.status(201).json({ success: true, payment: outcome.payment, reconciliation: { totalDue: outcome.totalDue, paidTotal: outcome.paidTotal, outstanding: outcome.remaining, status: outcome.remaining === 0 ? "PAID" : "PARTIALLY_PAID" } });
}));

app.get("/api/compensation", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to view compensation records." });
  }
  const records = await prisma.compensation.findMany({
    where: { organizationId: req.organizationId!, effectiveTo: null },
    include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true , user: { select: { profileImageData: true } } } } },
    orderBy: [{ employee: { name: "asc" } }, { effectiveFrom: "desc" }],
  });
  return res.json({ success: true, records });
}));


app.get("/api/compensation/:employeeId/history", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to view compensation history." });
  }
  const employee = await prisma.employee.findFirst({
    where: { id: req.params.employeeId, organizationId: req.organizationId! },
    select: { id: true },
  });
  if (!employee) return res.status(404).json({ success: false, message: "Employee not found in this workspace." });
  const history = await prisma.compensation.findMany({
    where: { organizationId: req.organizationId!, employeeId: employee.id },
    orderBy: { effectiveFrom: "desc" },
  });
  return res.json({ success: true, history });
}));

app.post("/api/compensation", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to manage compensation." });
  }
  const parsed = compensationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the employee, amount, currency, pay frequency, and effective date." });
  const effectiveFrom = parseAttendanceDate(parsed.data.effectiveFrom);
  if (!effectiveFrom) return res.status(400).json({ success: false, message: "Enter a valid effective date." });
  const employee = await prisma.employee.findFirst({
    where: { id: parsed.data.employeeId, organizationId: req.organizationId!, status: "ACTIVE" },
    select: { id: true },
  });
  if (!employee) return res.status(404).json({ success: false, message: "Active employee not found in this workspace." });
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Employee" WHERE "id" = ${employee.id} AND "organizationId" = ${req.organizationId!} FOR UPDATE`;
    const current = await tx.compensation.findFirst({
      where: { organizationId: req.organizationId!, employeeId: employee.id, effectiveTo: null },
      orderBy: { effectiveFrom: "desc" },
      select: { id: true, effectiveFrom: true },
    });
    if (current && effectiveFrom <= current.effectiveFrom) return { kind: "date_conflict" as const };
    if (current) {
      const previousDay = new Date(effectiveFrom.getTime() - 86400000);
      await tx.compensation.update({ where: { id: current.id }, data: { effectiveTo: previousDay } });
    }
    const created = await tx.compensation.create({
      data: { organizationId: req.organizationId!, employeeId: employee.id, amount: parsed.data.amount, currency: parsed.data.currency, frequency: parsed.data.frequency, effectiveFrom, notes: parsed.data.notes, createdById: req.userId! },
      include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true , user: { select: { profileImageData: true } } } } },
    });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "COMPENSATION_UPDATED", entityType: "Compensation", entityId: created.id, metadata: { employeeId: employee.id, amount: parsed.data.amount, currency: parsed.data.currency, frequency: parsed.data.frequency } } });
    return { kind: "created" as const, record: created };
  });
  if (outcome.kind === "date_conflict") return res.status(409).json({ success: false, message: "The new compensation date must be later than the current record's effective date." });
  return res.status(201).json({ success: true, record: outcome.record });
}));




const publicRecruitmentLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false });

app.get("/api/public/jobs", publicRecruitmentLimiter, asyncRoute(async (_req, res) => {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const jobs = await prisma.jobOpening.findMany({
    where: {
      status: "OPEN",
      OR: [{ closingDate: null }, { closingDate: { gte: today } }],
      organization: { isSuspended: false },
    },
    select: {
      id: true, title: true, department: true, employmentType: true, location: true, workArrangement: true,
      salaryMin: true, salaryMax: true, salaryCurrency: true,
      description: true, requirements: true, closingDate: true, createdAt: true,
      organization: { select: { name: true, slug: true, logoData: true, verificationStatus: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  return res.json({ success: true, jobs });
}));

app.get("/api/public/careers/:organizationSlug", publicRecruitmentLimiter, asyncRoute(async (req, res) => {
  const organization = await prisma.organization.findUnique({
    where: { slug: String(req.params.organizationSlug).toLowerCase() },
    select: { id: true, name: true, logoData: true, isSuspended: true, verificationStatus: true },
  });
  if (!organization || organization.isSuspended) return res.status(404).json({ success: false, message: "Careers page not found." });
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const jobs = await prisma.jobOpening.findMany({
    where: { organizationId: organization.id, status: "OPEN", OR: [{ closingDate: null }, { closingDate: { gte: today } }] },
    select: { id: true, title: true, department: true, employmentType: true, location: true, workArrangement: true, salaryMin: true, salaryMax: true, salaryCurrency: true, description: true, requirements: true, closingDate: true, createdAt: true },
    orderBy: { createdAt: "desc" },
  });
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  return res.json({ success: true, organization: { name: organization.name, logoData: organization.logoData, verificationStatus: organization.verificationStatus }, jobs });
}));

const recruitmentFileTypes = new Set(["application/pdf", "image/jpeg", "image/png", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain"]);
const RECRUITMENT_FILE_MAX_BYTES = 5 * 1024 * 1024 * 1024; // Neon Object Storage single-request PUT maximum
const recruitmentUploadSchema = z.object({ fileName: z.string().trim().min(1).max(180), mimeType: z.enum(["application/pdf", "image/jpeg", "image/png", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "text/plain"]), sizeBytes: z.number().int().min(1).max(RECRUITMENT_FILE_MAX_BYTES) });
const recruitmentStorageReady = () => Boolean(recruitmentBucket && (process.env.NEON_STORAGE_ENDPOINT || process.env.AWS_ENDPOINT_URL_S3) && (process.env.NEON_STORAGE_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID) && (process.env.NEON_STORAGE_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY));
const safeRecruitmentFileName = (name: string) => name.replaceAll("/", "_").replaceAll("\\", "_").replace(/[\x00-\x1f\x7f]/g, "_").slice(0, 180) || "application-document";
const validRecruitmentFileSignature = (content: Buffer, mime: string) =>
  (mime === "application/pdf" && content.subarray(0, 5).toString("ascii") === "%PDF-") ||
  (mime === "image/jpeg" && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) ||
  (mime === "image/png" && content.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ||
  (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" && content.subarray(0, 4).equals(Buffer.from([0x50,0x4b,0x03,0x04]))) ||
  (mime === "text/plain" && !content.includes(0));

let recruitmentCorsConfigured = false;
async function ensureRecruitmentStorageCors() {
  if (recruitmentCorsConfigured) return;
  await recruitmentStorage.send(new PutBucketCorsCommand({ Bucket: recruitmentBucket, CORSConfiguration: { CORSRules: [{
    AllowedOrigins: [...new Set([...allowedOrigins, ...previewOrigins])], AllowedMethods: ["PUT", "GET", "HEAD"], AllowedHeaders: ["*"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 900,
  }] } }));
  recruitmentCorsConfigured = true;
}

app.post("/api/public/careers/:organizationSlug/jobs/:jobId/uploads", publicRecruitmentLimiter, asyncRoute(async (req, res) => {
  const parsed = recruitmentUploadSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a supported document. Individual files can be up to 5 GiB (storage-provider maximum)." });
  if (!recruitmentStorageReady()) return res.status(503).json({ success: false, message: "Document uploads are temporarily unavailable." });
  const organization = await prisma.organization.findUnique({ where: { slug: String(req.params.organizationSlug).toLowerCase() }, select: { id: true, isSuspended: true } });
  if (!organization || organization.isSuspended) return res.status(404).json({ success: false, message: "Careers page not found." });
  const today = new Date(); today.setUTCHours(0,0,0,0);
  const job = await prisma.jobOpening.findFirst({ where: { id: String(req.params.jobId), organizationId: organization.id, status: "OPEN", OR: [{ closingDate: null }, { closingDate: { gte: today } }] }, select: { id: true } });
  if (!job) return res.status(404).json({ success: false, message: "This vacancy is no longer accepting applications." });
  await ensureRecruitmentStorageCors();
  const objectKey = "quarantine/" + organization.id + "/" + job.id + "/" + randomUUID();
  const claims = { type: "recruitment_upload", organizationId: organization.id, jobId: job.id, objectKey, fileName: safeRecruitmentFileName(parsed.data.fileName), mimeType: parsed.data.mimeType, sizeBytes: parsed.data.sizeBytes };
  const uploadToken = jwt.sign(claims, ACCESS_TOKEN_SECRET!, { expiresIn: "30m", issuer: "nexora-upload", audience: "nexora-recruitment" });
  const uploadUrl = await getSignedUrl(recruitmentStorage, new PutObjectCommand({ Bucket: recruitmentBucket, Key: objectKey, ContentType: parsed.data.mimeType }), { expiresIn: 900 });
  return res.json({ success: true, uploadUrl, uploadToken, method: "PUT", headers: { "Content-Type": parsed.data.mimeType }, expiresInSeconds: 900 });
}));

app.post("/api/public/careers/:organizationSlug/jobs/:jobId/applications", publicRecruitmentLimiter, asyncRoute(async (req, res) => {
  const parsed = publicJobApplicationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check your details and upload supported documents." });
  if (parsed.data.website) return res.status(202).json({ success: true, message: "Your application has been received." });
  const organization = await prisma.organization.findUnique({ where: { slug: String(req.params.organizationSlug).toLowerCase() }, select: { id: true, isSuspended: true } });
  if (!organization || organization.isSuspended) return res.status(404).json({ success: false, message: "This vacancy is no longer available." });
  const today = new Date(); today.setUTCHours(0,0,0,0);
  const job = await prisma.jobOpening.findFirst({ where: { id: String(req.params.jobId), organizationId: organization.id, status: "OPEN", OR: [{ closingDate: null }, { closingDate: { gte: today } }] }, select: { id: true } });
  if (!job) return res.status(404).json({ success: false, message: "This vacancy is no longer accepting applications." });
  if (parsed.data.attachments.length && !recruitmentStorageReady()) return res.status(503).json({ success: false, message: "Document uploads are temporarily unavailable." });
  const stored: Array<{ fileName: string; mimeType: string; sizeBytes: number; objectKey: string; scanStatus: "UNSCANNED" }> = [];
  try {
    for (const item of parsed.data.attachments) {
      let claims: jwt.JwtPayload;
      try { claims = jwt.verify(item.uploadToken, ACCESS_TOKEN_SECRET!, { issuer: "nexora-upload", audience: "nexora-recruitment" }) as jwt.JwtPayload; }
      catch { return res.status(400).json({ success: false, message: "An uploaded document has expired. Please upload it again." }); }
      if (claims.type !== "recruitment_upload" || claims.organizationId !== organization.id || claims.jobId !== job.id || typeof claims.objectKey !== "string" || !claims.objectKey.startsWith("quarantine/" + organization.id + "/" + job.id + "/") || typeof claims.fileName !== "string" || typeof claims.mimeType !== "string" || !recruitmentFileTypes.has(claims.mimeType) || typeof claims.sizeBytes !== "number" || claims.sizeBytes < 1 || claims.sizeBytes > RECRUITMENT_FILE_MAX_BYTES) return res.status(400).json({ success: false, message: "An uploaded document is invalid. Please upload it again." });
      const head = await recruitmentStorage.send(new HeadObjectCommand({ Bucket: recruitmentBucket, Key: claims.objectKey }));
      if (head.ContentLength !== claims.sizeBytes || head.ContentType !== claims.mimeType) return res.status(400).json({ success: false, message: "An uploaded document is incomplete or does not match its details." });
      // Inspect only the first 4 KiB. Never pull a potentially multi-gigabyte CV into the small API container.
      const object = await recruitmentStorage.send(new GetObjectCommand({ Bucket: recruitmentBucket, Key: claims.objectKey, Range: "bytes=0-4095" }));
      if (!object.Body || !("transformToByteArray" in object.Body)) throw new Error("Uploaded document could not be read.");
      const sample = Buffer.from(await object.Body.transformToByteArray());
      if (!validRecruitmentFileSignature(sample, claims.mimeType)) {
        await recruitmentStorage.send(new DeleteObjectCommand({ Bucket: recruitmentBucket, Key: claims.objectKey }));
        return res.status(400).json({ success: false, message: "A document does not match its selected file type." });
      }
      // Recruitment attachments are accepted without a malware scanner. Keep them private and explicitly unverified.
      stored.push({ fileName: claims.fileName, mimeType: claims.mimeType, sizeBytes: claims.sizeBytes, objectKey: claims.objectKey, scanStatus: "UNSCANNED" });
    }
    const application = await prisma.jobApplication.create({ data: { organizationId: organization.id, jobId: job.id, fullName: parsed.data.fullName, email: parsed.data.email.toLowerCase(), phone: parsed.data.phone, source: "CAREER_PAGE", resumeUrl: parsed.data.resumeUrl, attachments: stored.length ? stored : Prisma.JsonNull, notes: "", privacyConsentAt: new Date(), privacyNoticeVersion: "2027-01" } });
    const trackingToken = jwt.sign({ type: "candidate_application_tracking", applicationId: application.id, emailHash: createHash("sha256").update(application.email).digest("hex") }, ACCESS_TOKEN_SECRET!, { expiresIn: "180d", issuer: "nexora-candidate", audience: "nexora-public-tracking" });
    return res.status(201).json({ success: true, message: "Your application has been submitted successfully.", trackingToken, trackingExpiresInDays: 180 });
  } catch (error) {
    await Promise.all(stored.map(file => recruitmentStorage.send(new DeleteObjectCommand({ Bucket: recruitmentBucket, Key: file.objectKey })).catch(() => undefined)));
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return res.status(409).json({ success: false, message: "An application with this email has already been submitted for this vacancy." });
    throw error;
  }
}));

app.get("/api/public/applications/track", publicRecruitmentLimiter, asyncRoute(async (req, res) => {
  const token = typeof req.query.token === "string" ? req.query.token : "";
  if (!token || token.length > 3000) return res.status(400).json({ success: false, message: "Enter a valid application tracking link." });
  let claims: jwt.JwtPayload;
  try { claims = jwt.verify(token, ACCESS_TOKEN_SECRET!, { issuer: "nexora-candidate", audience: "nexora-public-tracking" }) as jwt.JwtPayload; }
  catch { return res.status(401).json({ success: false, message: "This tracking link is invalid or has expired." }); }
  if (claims.type !== "candidate_application_tracking" || typeof claims.applicationId !== "string" || typeof claims.emailHash !== "string") return res.status(401).json({ success: false, message: "This tracking link is invalid or has expired." });
  const application = await prisma.jobApplication.findUnique({
    where: { id: claims.applicationId },
    select: { id: true, email: true, stage: true, createdAt: true, updatedAt: true, job: { select: { title: true } }, organization: { select: { name: true, isSuspended: true } } },
  });
  if (!application || application.organization.isSuspended || createHash("sha256").update(application.email).digest("hex") !== claims.emailHash) return res.status(404).json({ success: false, message: "Application tracking details could not be found." });
  return res.json({ success: true, application: { reference: application.id.slice(-8).toUpperCase(), stage: application.stage, submittedAt: application.createdAt, updatedAt: application.updatedAt, jobTitle: application.job.title, organizationName: application.organization.name } });
}));

const canManageRecruitment = (role?: MembershipRole) => Boolean(role && (["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(role));

app.get("/api/recruitment/jobs", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!canManageRecruitment(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to manage recruitment." });
  const jobs = await prisma.jobOpening.findMany({
    where: { organizationId: req.organizationId! },
    include: { _count: { select: { applications: true } } },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
  });
  return res.json({ success: true, jobs });
}));

app.post("/api/recruitment/jobs", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!canManageRecruitment(req.role)) return res.status(403).json({ success: false, message: "Only owners, administrators and HR managers can create job openings." });
  const parsed = jobOpeningSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the job title, description, department and closing date." });
  const closingDate = parsed.data.closingDate ? parseAttendanceDate(parsed.data.closingDate) : null;
  if (parsed.data.closingDate && !closingDate) return res.status(400).json({ success: false, message: "Enter a valid closing date." });
  const job = await prisma.jobOpening.create({
    data: { ...parsed.data, closingDate, organizationId: req.organizationId!, createdById: req.userId! },
    include: { _count: { select: { applications: true } } },
  });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "RECRUITMENT_JOB_CREATED", entityType: "JobOpening", entityId: job.id, metadata: { title: job.title, status: job.status } } });
  return res.status(201).json({ success: true, job });
}));

app.patch("/api/recruitment/jobs/:jobId/status", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!canManageRecruitment(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to update job openings." });
  const parsed = jobOpeningStatusSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid job opening status." });
  const existing = await prisma.jobOpening.findFirst({ where: { id: req.params.jobId, organizationId: req.organizationId! }, select: { id: true, status: true, title: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Job opening not found in this workspace." });
  const job = await prisma.jobOpening.update({ where: { id: existing.id }, data: { status: parsed.data.status }, include: { _count: { select: { applications: true } } } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "RECRUITMENT_JOB_STATUS_UPDATED", entityType: "JobOpening", entityId: job.id, metadata: { from: existing.status, to: job.status } } });
  return res.json({ success: true, job });
}));

app.get("/api/recruitment/analytics", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!canManageRecruitment(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to view recruitment analytics." });
  const organizationId = req.organizationId!;
  const [total, stages, jobs, hired] = await Promise.all([
    prisma.jobApplication.count({ where: { organizationId } }),
    prisma.jobApplication.groupBy({ by: ["stage"], where: { organizationId }, _count: { _all: true } }),
    prisma.jobOpening.findMany({ where: { organizationId }, select: { id: true, title: true, status: true, _count: { select: { applications: true } } }, orderBy: { createdAt: "desc" }, take: 100 }),
    prisma.jobApplication.findMany({ where: { organizationId, stage: "HIRED" }, select: { createdAt: true, updatedAt: true } }),
  ]);
  const averageDaysToHire = hired.length ? Math.round(hired.reduce((sum, item) => sum + Math.max(0, item.updatedAt.getTime() - item.createdAt.getTime()) / 86400000, 0) / hired.length * 10) / 10 : null;
  return res.json({ success: true, analytics: { totalApplications: total, stages: Object.fromEntries(stages.map(item => [item.stage, item._count._all])), openJobs: jobs.filter(job => job.status === "OPEN").length, jobs: jobs.map(job => ({ id: job.id, title: job.title, status: job.status, applications: job._count.applications })), hires: hired.length, averageDaysToHire } });
}));

app.get("/api/recruitment/applications", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!canManageRecruitment(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to view applicants." });
  const jobId = typeof req.query.jobId === "string" ? req.query.jobId : undefined;
  if (jobId) {
    const job = await prisma.jobOpening.findFirst({ where: { id: jobId, organizationId: req.organizationId! }, select: { id: true } });
    if (!job) return res.status(404).json({ success: false, message: "Job opening not found in this workspace." });
  }
  const applications = await prisma.jobApplication.findMany({
    where: { organizationId: req.organizationId!, ...(jobId ? { jobId } : {}) },
    include: { job: { select: { id: true, title: true, department: true, status: true } } },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  const safeApplications = applications.map(application => ({ ...application, attachments: Array.isArray(application.attachments) ? (application.attachments as Array<Record<string, unknown>>).map(file => ({ fileName: String(file.fileName || "Document"), mimeType: String(file.mimeType || "application/octet-stream"), sizeBytes: Number(file.sizeBytes || 0), scanStatus: String(file.scanStatus || "LEGACY") })) : [] }));
  return res.json({ success: true, applications: safeApplications });
}));

app.get("/api/recruitment/applications/:applicationId/attachments/:attachmentIndex/download", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!canManageRecruitment(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to download applicant documents." });
  const application = await prisma.jobApplication.findFirst({ where: { id: String(req.params.applicationId), organizationId: req.organizationId! }, select: { id: true, attachments: true } });
  if (!application || !Array.isArray(application.attachments)) return res.status(404).json({ success: false, message: "Applicant document not found." });
  const file = application.attachments[Number(req.params.attachmentIndex)] as Record<string, unknown> | undefined;
  if (!file || typeof file.objectKey !== "string" || !["CLEAN", "UNSCANNED"].includes(String(file.scanStatus)) || !file.objectKey.startsWith("quarantine/" + req.organizationId + "/")) return res.status(404).json({ success: false, message: "Applicant document is unavailable." });
  const url = await getSignedUrl(recruitmentStorage, new GetObjectCommand({ Bucket: recruitmentBucket, Key: file.objectKey, ResponseContentDisposition: "attachment; filename*=UTF-8''" + encodeURIComponent(String(file.fileName || "applicant-document")), ResponseContentType: String(file.mimeType || "application/octet-stream") }), { expiresIn: 300 });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "RECRUITMENT_DOCUMENT_DOWNLOADED", entityType: "JobApplication", entityId: application.id, metadata: { fileName: String(file.fileName || "Applicant document"), scanStatus: String(file.scanStatus || "UNKNOWN") } } });
  return res.json({ success: true, url, expiresInSeconds: 300 });
}));

app.post("/api/recruitment/applications", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!canManageRecruitment(req.role)) return res.status(403).json({ success: false, message: "Only owners, administrators and HR managers can add applicants." });
  const parsed = jobApplicationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the applicant name, email and job opening." });
  const email = parsed.data.email.toLowerCase();
  const job = await prisma.jobOpening.findFirst({ where: { id: parsed.data.jobId, organizationId: req.organizationId!, status: "OPEN" }, select: { id: true, title: true } });
  if (!job) return res.status(404).json({ success: false, message: "An open job opening was not found in this workspace." });
  try {
    const application = await prisma.jobApplication.create({
      data: { ...parsed.data, email, organizationId: req.organizationId! },
      include: { job: { select: { id: true, title: true, department: true, status: true } } },
    });
    await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "RECRUITMENT_APPLICATION_CREATED", entityType: "JobApplication", entityId: application.id, metadata: { jobId: job.id, jobTitle: job.title, source: application.source } } });
    return res.status(201).json({ success: true, application });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "This applicant has already been added to this job opening." });
    }
    throw error;
  }
}));


app.post("/api/recruitment/applications/:applicationId/hire", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER"].includes(req.role ?? "")) return res.status(403).json({ success: false, message: "Only HR, administrators and owners can convert an offer into an employee record." });
  const application = await prisma.jobApplication.findFirst({
    where: { id: req.params.applicationId, organizationId: req.organizationId! },
    include: { job: { select: { id: true, title: true, department: true, employmentType: true } } },
  });
  if (!application) return res.status(404).json({ success: false, message: "Applicant not found in this workspace." });
  if (application.employeeId) return res.status(409).json({ success: false, message: "This applicant has already been converted to an employee." });
  if (application.stage !== "OFFER") return res.status(409).json({ success: false, message: "Move the applicant to Offer before creating an employee record." });
  const existing = await prisma.employee.findUnique({ where: { organizationId_email: { organizationId: req.organizationId!, email: application.email.toLowerCase() } }, select: { id: true } });
  if (existing) return res.status(409).json({ success: false, message: "An employee with this email already exists. Review the employee directory before hiring this applicant." });
  const subscription = await prisma.organizationSubscription.findUnique({ where: { organizationId: req.organizationId! }, include: { plan: { select: { maxEmployees: true } } } });
  if (!subscription) return res.status(503).json({ success: false, message: "Workspace subscription could not be verified." });
  try {
    const outcome = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${req.organizationId! + ":employee-cap"})) IS NULL AS locked`;
      const lockedSubscription = await tx.organizationSubscription.findUnique({ where: { organizationId: req.organizationId! }, include: { plan: { select: { maxEmployees: true } } } });
      if (!lockedSubscription) return { kind: "subscription" as const };
      if (!lockedSubscription.isGrandfathered && lockedSubscription.plan.maxEmployees !== null) {
        const used = await tx.employee.count({ where: { organizationId: req.organizationId!, status: { not: "TERMINATED" } } });
        if (used >= lockedSubscription.plan.maxEmployees) return { kind: "capacity" as const, limit: lockedSubscription.plan.maxEmployees, used };
      }
      const current = await tx.jobApplication.findFirst({ where: { id: application.id, organizationId: req.organizationId!, stage: "OFFER", employeeId: null }, select: { id: true } });
      if (!current) return { kind: "changed" as const };
      const startDate = new Date();
      const employee = await tx.employee.create({ data: {
        organizationId: req.organizationId!, name: application.fullName, email: application.email.toLowerCase(),
        phone: application.phone, jobTitle: application.job.title, department: application.job.department,
        employmentType: application.job.employmentType, employmentStartDate: new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate())),
      } });
      await tx.department.upsert({
        where: { organizationId_name: { organizationId: req.organizationId!, name: employee.department } },
        create: { organizationId: req.organizationId!, name: employee.department }, update: {},
      });
      const linked = await tx.jobApplication.updateMany({
        where: { id: application.id, organizationId: req.organizationId!, stage: "OFFER", employeeId: null },
        data: { stage: "HIRED", employeeId: employee.id },
      });
      if (linked.count !== 1) throw new Error("APPLICATION_HIRE_CONFLICT");
      await tx.onboardingTask.createMany({ data: [
        { organizationId: req.organizationId!, employeeId: employee.id, title: "Complete employee details", description: "Review personal, contact and emergency contact information.", createdById: req.userId! },
        { organizationId: req.organizationId!, employeeId: employee.id, title: "Sign employment documents", description: "Upload and acknowledge the employment contract and appointment letter.", createdById: req.userId! },
        { organizationId: req.organizationId!, employeeId: employee.id, title: "Complete workplace orientation", description: "Review workplace policies, safety guidance and team procedures.", createdById: req.userId! },
        { organizationId: req.organizationId!, employeeId: employee.id, title: "Set up tools and access", description: "Coordinate required accounts, equipment and system access.", createdById: req.userId! },
      ] });
      await tx.employeeHistory.create({ data: {
        organizationId: req.organizationId!, employeeId: employee.id, changeType: "HIRED_FROM_RECRUITMENT",
        summary: "Hired through recruitment: " + application.job.title,
        details: { applicationId: application.id, jobId: application.job.id, source: application.source },
        effectiveDate: employee.employmentStartDate!, createdById: req.userId!,
      } });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "RECRUITMENT_CANDIDATE_HIRED", entityType: "JobApplication", entityId: application.id, metadata: { employeeId: employee.id, jobId: application.job.id } } });
      return { kind: "created" as const, employee };
    });
    if (outcome.kind === "subscription") return res.status(503).json({ success: false, message: "Workspace subscription could not be verified." });
    if (outcome.kind === "capacity") return res.status(402).json({ success: false, code: "PLAN_LIMIT_REACHED", message: "Your plan has reached its active employee limit. Upgrade your subscription to hire this applicant.", limit: outcome.limit, used: outcome.used });
    if (outcome.kind === "changed") return res.status(409).json({ success: false, message: "This application changed while the hire was being processed. Refresh and try again." });
    return res.status(201).json({ success: true, employee: outcome.employee, message: "Employee record created and onboarding checklist started." });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return res.status(409).json({ success: false, message: "An employee with this email already exists or this applicant has already been hired." });
    throw error;
  }
}));

app.patch("/api/recruitment/applications/:applicationId", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!canManageRecruitment(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to update applicants." });
  const parsed = jobApplicationUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide a valid applicant stage or notes update." });
  const existing = await prisma.jobApplication.findFirst({ where: { id: req.params.applicationId, organizationId: req.organizationId! }, select: { id: true, stage: true, jobId: true, employeeId: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Applicant not found in this workspace." });
  if (existing.employeeId || existing.stage === "HIRED") return res.status(409).json({ success: false, message: "A hired applicant cannot be moved back through the recruitment pipeline." });
  const application = await prisma.jobApplication.update({
    where: { id: existing.id },
    data: { ...(parsed.data.stage !== undefined ? { stage: parsed.data.stage } : {}), ...(parsed.data.notes !== undefined ? { notes: parsed.data.notes } : {}) },
    include: { organization: { select: { name: true } }, job: { select: { id: true, title: true, department: true, status: true } } },
  });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "RECRUITMENT_APPLICATION_UPDATED", entityType: "JobApplication", entityId: application.id, metadata: { jobId: existing.jobId, previousStage: existing.stage, stage: application.stage } } });
  if (parsed.data.stage !== undefined && parsed.data.stage !== existing.stage) {
    const stageLabels: Record<string, string> = { NEW: "Application received", SCREENING: "Under review", INTERVIEW: "Interview stage", OFFER: "Offer stage", HIRED: "Hired", REJECTED: "Application update", WITHDRAWN: "Application withdrawn" };
    const trackingToken = jwt.sign({ type: "candidate_application_tracking", applicationId: application.id, emailHash: createHash("sha256").update(application.email).digest("hex") }, ACCESS_TOKEN_SECRET!, { expiresIn: "180d", issuer: "nexora-candidate", audience: "nexora-public-tracking" });
    await sendNotificationEmail({ to: application.email, recipientName: application.fullName, organizationName: application.organization.name, title: stageLabels[application.stage] || "Application status updated", message: "Your application for " + application.job.title + " is now marked as " + application.stage.toLowerCase().replaceAll("_", " ") + ". Use the secure link below to view your latest status.", actionUrl: (process.env.FRONTEND_URL || "https://nexora-8i26.vercel.app").replace(/\/+$/, "") + "/jobs?track=" + encodeURIComponent(trackingToken) });
  }
  return res.json({ success: true, application });
}));


const canManageShifts = (role?: MembershipRole) => Boolean(role && (["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"] as MembershipRole[]).includes(role));
const shiftTemplateSchema = z.object({
  name: z.string().trim().min(2).max(80),
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  breakMinutes: z.number().int().min(0).max(240).default(0),
  daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7).default([]),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#2563eb"),
});
const workShiftSchema = z.object({
  employeeId: z.string().min(1),
  templateId: z.string().min(1).nullable().optional(),
  shiftDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startAt: z.string().datetime(),
  endAt: z.string().datetime(),
  breakMinutes: z.number().int().min(0).max(240).default(0),
  notes: z.string().trim().max(1000).default(""),
});
const dateOnly = (value: Date) => new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));

app.get("/api/shifts/templates", requireAuth, requireOrganization, requireFeature("shiftScheduling", "advanced"), asyncRoute(async (req, res) => {
  if (!canManageShifts(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to manage shift templates." });
  const templates = await prisma.shiftTemplate.findMany({ where: { organizationId: req.organizationId! }, orderBy: { name: "asc" } });
  return res.json({ success: true, templates });
}));

app.post("/api/shifts/templates", requireAuth, requireOrganization, requireFeature("shiftScheduling", "advanced"), asyncRoute(async (req, res) => {
  if (!canManageShifts(req.role)) return res.status(403).json({ success: false, message: "Only HR and managers can create shift templates." });
  const parsed = shiftTemplateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the template name, times, break and working days." });
  if (parsed.data.endTime <= parsed.data.startTime) return res.status(400).json({ success: false, message: "Shift template end time must be later than its start time. Overnight templates are not supported yet." });
  try {
    const template = await prisma.shiftTemplate.create({ data: { ...parsed.data, organizationId: req.organizationId!, createdById: req.userId! } });
    await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "SHIFT_TEMPLATE_CREATED", entityType: "ShiftTemplate", entityId: template.id } });
    return res.status(201).json({ success: true, template });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") return res.status(409).json({ success: false, message: "A shift template with this name already exists." });
    throw error;
  }
}));

app.get("/api/shifts", requireAuth, requireOrganization, requireFeature("shiftScheduling", "basic"), asyncRoute(async (req, res) => {
  const from = parseAttendanceDate(req.query.from);
  const to = parseAttendanceDate(req.query.to);
  if (!from || !to || to < from || (to.getTime() - from.getTime()) / 86400000 > 62) return res.status(400).json({ success: false, message: "Choose a valid shift date range of up to 63 days." });
  const ownEmployee = req.role === "EMPLOYEE" ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } }) : null;
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const shifts = await prisma.workShift.findMany({
    where: { organizationId: req.organizationId!, shiftDate: { gte: from, lte: to }, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__none__" } : {}), ...(req.role === "MANAGER" ? { employeeId: { in: managerEmployeeIds ?? [] } } : {}) },
    include: { employee: { select: { id: true, name: true, email: true, department: true, jobTitle: true, status: true, user: { select: { profileImageData: true } } } }, template: { select: { id: true, name: true, color: true } } },
    orderBy: [{ shiftDate: "asc" }, { startAt: "asc" }], take: 1000,
  });
  return res.json({ success: true, shifts });
}));

app.post("/api/shifts", requireAuth, requireOrganization, requireFeature("shiftScheduling", "basic"), asyncRoute(async (req, res) => {
  if (!canManageShifts(req.role)) return res.status(403).json({ success: false, message: "Only HR and managers can assign shifts." });
  const parsed = workShiftSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the employee, date, start time and end time." });
  const shiftDate = parseAttendanceDate(parsed.data.shiftDate);
  const startAt = new Date(parsed.data.startAt);
  const endAt = new Date(parsed.data.endAt);
  if (!shiftDate || endAt <= startAt || endAt.getTime() - startAt.getTime() > 18 * 60 * 60 * 1000) return res.status(400).json({ success: false, message: "Enter a valid shift. Shifts must be no longer than 18 hours." });
  const employee = await prisma.employee.findFirst({ where: { id: parsed.data.employeeId, organizationId: req.organizationId!, status: "ACTIVE" }, select: { id: true, userId: true } });
  if (!employee) return res.status(404).json({ success: false, message: "Active employee not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, employee.id))) return res.status(403).json({ success: false, message: "You can only assign shifts to employees in your department." });
  if (parsed.data.templateId) {
    const template = await prisma.shiftTemplate.findFirst({ where: { id: parsed.data.templateId, organizationId: req.organizationId! }, select: { id: true } });
    if (!template) return res.status(404).json({ success: false, message: "Shift template not found in this workspace." });
  }
  const overlap = await prisma.workShift.findFirst({ where: { organizationId: req.organizationId!, employeeId: employee.id, status: { not: "CANCELLED" }, startAt: { lt: endAt }, endAt: { gt: startAt } }, select: { id: true } });
  if (overlap) return res.status(409).json({ success: false, message: "This assignment overlaps another scheduled shift for the employee." });
  const shift = await prisma.workShift.create({
    data: { organizationId: req.organizationId!, employeeId: employee.id, templateId: parsed.data.templateId ?? null, shiftDate, startAt, endAt, breakMinutes: parsed.data.breakMinutes, notes: parsed.data.notes, createdById: req.userId! },
    include: { employee: { select: { id: true, name: true, department: true, jobTitle: true , user: { select: { profileImageData: true } } } }, template: { select: { id: true, name: true, color: true } } },
  });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "SHIFT_ASSIGNED", entityType: "WorkShift", entityId: shift.id, metadata: { employeeId: employee.id, shiftDate: parsed.data.shiftDate } } });
  if (employee.userId) {
    const notification = { organizationId: req.organizationId!, userId: employee.userId, type: "SHIFT_ASSIGNED", title: "A new shift has been assigned to you", message: "You have a shift scheduled for " + parsed.data.shiftDate + ". Check your shift schedule for details.", href: "Overview" };
    await prisma.notification.create({ data: notification });
    await sendPushToUser(notification);
  }
  return res.status(201).json({ success: true, shift });
}));

app.patch("/api/shifts/:shiftId/status", requireAuth, requireOrganization, requireFeature("shiftScheduling", "basic"), asyncRoute(async (req, res) => {
  if (!canManageShifts(req.role)) return res.status(403).json({ success: false, message: "Only HR and managers can update shift status." });
  const parsed = z.object({ status: z.enum(["SCHEDULED", "COMPLETED", "CANCELLED"]) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid shift status." });
  const existing = await prisma.workShift.findFirst({ where: { id: req.params.shiftId, organizationId: req.organizationId! }, select: { id: true, status: true, employeeId: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Shift not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, existing.employeeId))) return res.status(403).json({ success: false, message: "You can only update shifts for employees in your department." });
  const shift = await prisma.workShift.update({ where: { id: existing.id }, data: { status: parsed.data.status }, include: { employee: { select: { id: true, name: true, department: true , user: { select: { profileImageData: true } } } }, template: { select: { id: true, name: true, color: true } } } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "SHIFT_STATUS_UPDATED", entityType: "WorkShift", entityId: shift.id, metadata: { from: existing.status, to: shift.status } } });
  return res.json({ success: true, shift });
}));


const shiftSwapSchema = z.object({ shiftId: z.string().min(1), note: z.string().trim().max(1000).default("") });
app.get("/api/shift-swaps", requireAuth, requireOrganization, requireFeature("shiftScheduling", "advanced"), asyncRoute(async (req, res) => {
  const own = req.role === "EMPLOYEE" ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } }) : null;
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const requests = await prisma.shiftSwapRequest.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { OR: [{ requesterEmployeeId: own?.id ?? "__none__" }, { targetEmployeeId: own?.id ?? "__none__" }] } : {}), ...(req.role === "MANAGER" ? { OR: [{ requesterEmployeeId: { in: managerEmployeeIds ?? [] } }, { targetEmployeeId: { in: managerEmployeeIds ?? [] } }] } : {}) },
    orderBy: { createdAt: "desc" }, take: 200,
  });
  const enriched = await Promise.all(requests.map(async request => {
    const [shift, requester, target] = await Promise.all([
      prisma.workShift.findFirst({ where: { id: request.shiftId, organizationId: req.organizationId! }, select: { id: true, shiftDate: true, startAt: true, endAt: true, status: true } }),
      prisma.employee.findFirst({ where: { id: request.requesterEmployeeId, organizationId: req.organizationId! }, select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true, user: { select: { profileImageData: true } } } }),
      request.targetEmployeeId ? prisma.employee.findFirst({ where: { id: request.targetEmployeeId, organizationId: req.organizationId! }, select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true, user: { select: { profileImageData: true } } } }) : null,
    ]);
    return { ...request, shift, requester, target };
  }));
  return res.json({ success: true, requests: enriched });
}));
app.post("/api/shift-swaps", requireAuth, requireOrganization, requireFeature("shiftScheduling", "advanced"), asyncRoute(async (req, res) => {
  if (req.role !== "EMPLOYEE") return res.status(403).json({ success: false, message: "Only employees can request a shift swap." });
  const parsed = shiftSwapSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a shift and provide a valid note." });
  const employee = await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true, name: true } });
  if (!employee) return res.status(404).json({ success: false, message: "Your employee profile is not linked to this account." });
  const shift = await prisma.workShift.findFirst({ where: { id: parsed.data.shiftId, organizationId: req.organizationId!, employeeId: employee.id, status: "SCHEDULED" }, select: { id: true, shiftDate: true } });
  if (!shift) return res.status(404).json({ success: false, message: "This scheduled shift was not found on your employee record." });
  if (shift.shiftDate < dateOnly(new Date())) return res.status(409).json({ success: false, message: "Past shifts cannot be swapped." });
  const pending = await prisma.shiftSwapRequest.findFirst({ where: { organizationId: req.organizationId!, shiftId: shift.id, status: "PENDING" }, select: { id: true } });
  if (pending) return res.status(409).json({ success: false, message: "A swap request is already pending for this shift." });
  const request = await prisma.shiftSwapRequest.create({ data: { organizationId: req.organizationId!, shiftId: shift.id, requesterEmployeeId: employee.id, note: parsed.data.note } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "SHIFT_SWAP_REQUESTED", entityType: "ShiftSwapRequest", entityId: request.id } });
  const reviewers = await prisma.membership.findMany({
    where: { organizationId: req.organizationId!, role: { in: ["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"] }, userId: { not: req.userId! } },
    select: { userId: true },
  });
  if (reviewers.length) {
    const notificationData = reviewers.map(reviewer => ({ organizationId: req.organizationId!, userId: reviewer.userId, type: "SHIFT_SWAP_REQUEST", title: "New shift swap request", message: employee.name + " requested a shift swap for " + shift.shiftDate.toISOString().slice(0, 10) + ".", href: "Shifts" }));
    await prisma.notification.createMany({ data: notificationData });
    await Promise.all(notificationData.map((notification) => sendPushToUser(notification)));
  }
  return res.status(201).json({ success: true, request });
}));
app.patch("/api/shift-swaps/:requestId/review", requireAuth, requireOrganization, requireFeature("shiftScheduling", "advanced"), asyncRoute(async (req, res) => {
  if (!canManageShifts(req.role)) return res.status(403).json({ success: false, message: "Only HR and managers can review shift swap requests." });
  const parsed = z.object({ status: z.enum(["APPROVED", "REJECTED"]), targetEmployeeId: z.string().min(1).optional(), reviewNote: z.string().trim().max(1000).default("") }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose approve or reject and provide valid review details." });
  const request = await prisma.shiftSwapRequest.findFirst({ where: { id: req.params.requestId, organizationId: req.organizationId!, status: "PENDING" } });
  if (!request) return res.status(404).json({ success: false, message: "Pending shift swap request not found." });
  if (!(await managerCanAccessEmployee(req, request.requesterEmployeeId))) return res.status(403).json({ success: false, message: "You can only review shift swaps involving employees in your department." });
  if (parsed.data.targetEmployeeId && !(await managerCanAccessEmployee(req, parsed.data.targetEmployeeId))) return res.status(403).json({ success: false, message: "The selected replacement must belong to a department you manage." });
  const requesterEmployee = await prisma.employee.findFirst({ where: { id: request.requesterEmployeeId, organizationId: req.organizationId! }, select: { userId: true } });
  if (parsed.data.status === "APPROVED") {
    if (!parsed.data.targetEmployeeId) return res.status(400).json({ success: false, message: "Select the employee who will take this shift." });
    const target = await prisma.employee.findFirst({ where: { id: parsed.data.targetEmployeeId, organizationId: req.organizationId!, status: "ACTIVE" }, select: { id: true, name: true, userId: true } });
    if (!target || target.id === request.requesterEmployeeId) return res.status(400).json({ success: false, message: "Choose a different active employee in this workspace." });
    const shift = await prisma.workShift.findFirst({ where: { id: request.shiftId, organizationId: req.organizationId!, status: "SCHEDULED" } });
    if (!shift) return res.status(409).json({ success: false, message: "The shift is no longer available to swap." });
    const overlap = await prisma.workShift.findFirst({ where: { organizationId: req.organizationId!, employeeId: target.id, status: { not: "CANCELLED" }, startAt: { lt: shift.endAt }, endAt: { gt: shift.startAt } }, select: { id: true } });
    if (overlap) return res.status(409).json({ success: false, message: "The selected employee already has an overlapping shift." });
    await prisma.$transaction([
      prisma.workShift.update({ where: { id: shift.id }, data: { employeeId: target.id } }),
      prisma.shiftSwapRequest.update({ where: { id: request.id }, data: { status: "APPROVED", targetEmployeeId: target.id, reviewedById: req.userId!, reviewedAt: new Date(), reviewNote: parsed.data.reviewNote } }),
    ]);
  } else {
    await prisma.shiftSwapRequest.update({ where: { id: request.id }, data: { status: "REJECTED", reviewedById: req.userId!, reviewedAt: new Date(), reviewNote: parsed.data.reviewNote } });
  }
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: parsed.data.status === "APPROVED" ? "SHIFT_SWAP_APPROVED" : "SHIFT_SWAP_REJECTED", entityType: "ShiftSwapRequest", entityId: request.id, metadata: { targetEmployeeId: parsed.data.targetEmployeeId ?? null } } });
  const shiftInfo = await prisma.workShift.findFirst({ where: { id: request.shiftId, organizationId: req.organizationId! }, select: { shiftDate: true } });
  const shiftDateLabel = shiftInfo?.shiftDate.toISOString().slice(0, 10) ?? "your scheduled shift";
  if (requesterEmployee?.userId) {
    const notification = { organizationId: req.organizationId!, userId: requesterEmployee.userId, type: "SHIFT_SWAP_REVIEW", title: parsed.data.status === "APPROVED" ? "Shift swap approved" : "Shift swap declined", message: "Your shift swap request for " + shiftDateLabel + " was " + parsed.data.status.toLowerCase() + ".", href: "Overview" };
    await prisma.notification.create({ data: notification });
    await sendPushToUser(notification);
  }
  if (parsed.data.status === "APPROVED" && parsed.data.targetEmployeeId) {
    const assignedEmployee = await prisma.employee.findFirst({ where: { id: parsed.data.targetEmployeeId, organizationId: req.organizationId! }, select: { userId: true } });
    if (assignedEmployee?.userId) {
      const notification = { organizationId: req.organizationId!, userId: assignedEmployee.userId, type: "SHIFT_ASSIGNED", title: "A shift has been assigned to you", message: "You have been assigned a shift on " + shiftDateLabel + ". Check your shift schedule for details.", href: "Overview" };
      await prisma.notification.create({ data: notification });
      await sendPushToUser(notification);
    }
  }
  return res.json({ success: true });
}));

app.get("/api/timesheets", requireAuth, requireOrganization, requireFeature("timesheets"), asyncRoute(async (req, res) => {
  const ownEmployee = req.role === "EMPLOYEE" ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } }) : null;
  const managerEmployeeIds = await getManagerEmployeeIds(req);
  const timesheets = await prisma.timesheet.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__none__" } : {}), ...(req.role === "MANAGER" ? { employeeId: { in: managerEmployeeIds ?? [] } } : {}) },
    include: { employee: { select: { id: true, name: true, email: true, department: true, jobTitle: true, status: true, user: { select: { profileImageData: true } } } } },
    orderBy: [{ periodStart: "desc" }, { createdAt: "desc" }], take: 500,
  });
  return res.json({ success: true, timesheets });
}));

app.post("/api/timesheets/generate", requireAuth, requireOrganization, requireFeature("timesheets"), asyncRoute(async (req, res) => {
  if (!canManageShifts(req.role)) return res.status(403).json({ success: false, message: "Only HR and managers can generate timesheets." });
  const parsed = z.object({ employeeId: z.string().min(1), periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose an employee and a valid week starting date." });
  const periodStart = parseAttendanceDate(parsed.data.periodStart);
  if (!periodStart) return res.status(400).json({ success: false, message: "Enter a valid week starting date." });
  const periodEnd = new Date(periodStart.getTime() + 6 * 86400000);
  const employee = await prisma.employee.findFirst({ where: { id: parsed.data.employeeId, organizationId: req.organizationId!, status: "ACTIVE" }, select: { id: true } });
  if (!employee) return res.status(404).json({ success: false, message: "Active employee not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, employee.id))) return res.status(403).json({ success: false, message: "You can only manage timesheets for employees in your department." });
  const attendance = await prisma.attendance.findMany({ where: { organizationId: req.organizationId!, employeeId: employee.id, date: { gte: periodStart, lte: periodEnd } }, select: { date: true, checkInAt: true, checkOutAt: true, workShiftId: true } });
  const assignedShifts = await prisma.workShift.findMany({ where: { organizationId: req.organizationId!, employeeId: employee.id, shiftDate: { gte: periodStart, lte: periodEnd }, status: { not: "CANCELLED" } }, select: { id: true, shiftDate: true, startAt: true, endAt: true, breakMinutes: true } });
  const shiftsById = new Map(assignedShifts.map(shift => [shift.id, shift]));
  const shiftsByDate = new Map(assignedShifts.map(shift => [shift.shiftDate.toISOString().slice(0, 10), shift]));
  let workedMinutes = 0;
  let overtimeMinutes = 0;
  let lateMinutes = 0;
  let earlyDepartureMinutes = 0;
  let missingCheckoutDays = 0;
  let completeAttendanceDays = 0;
  const dailyBreakdown = attendance.map(record => {
    const date = record.date.toISOString().slice(0, 10);
    const shift = (record.workShiftId ? shiftsById.get(record.workShiftId) : undefined) ?? shiftsByDate.get(date);
    const missingCheckout = Boolean(record.checkInAt && !record.checkOutAt);
    if (missingCheckout) missingCheckoutDays++;
    const complete = Boolean(record.checkInAt && record.checkOutAt);
    if (complete) completeAttendanceDays++;
    const rawMinutes = complete ? Math.max(0, Math.floor((record.checkOutAt!.getTime() - record.checkInAt!.getTime()) / 60000)) : 0;
    const minutes = complete ? Math.max(0, rawMinutes - (shift?.breakMinutes ?? 0)) : 0;
    const plannedMinutes = shift ? Math.max(0, Math.floor((shift.endAt.getTime() - shift.startAt.getTime()) / 60000) - shift.breakMinutes) : 480;
    const dayOvertime = complete ? Math.max(0, minutes - plannedMinutes) : 0;
    const dayLate = complete && shift ? Math.max(0, Math.floor((record.checkInAt!.getTime() - shift.startAt.getTime()) / 60000)) : 0;
    const dayEarly = complete && shift ? Math.max(0, Math.floor((shift.endAt.getTime() - record.checkOutAt!.getTime()) / 60000)) : 0;
    workedMinutes += minutes;
    overtimeMinutes += dayOvertime;
    lateMinutes += dayLate;
    earlyDepartureMinutes += dayEarly;
    return {
      date,
      checkInAt: record.checkInAt?.toISOString() ?? null,
      checkOutAt: record.checkOutAt?.toISOString() ?? null,
      breakMinutes: shift?.breakMinutes ?? 0,
      workedMinutes: minutes,
      regularMinutes: minutes - dayOvertime,
      overtimeMinutes: dayOvertime,
      lateMinutes: dayLate,
      earlyDepartureMinutes: dayEarly,
      missingCheckout,
    };
  });
  const regularMinutes = workedMinutes - overtimeMinutes;
  if (completeAttendanceDays === 0 && missingCheckoutDays === 0) return res.status(409).json({ success: false, message: "No attendance records with a check-in were found for this week." });
  const existing = await prisma.timesheet.findUnique({ where: { organizationId_employeeId_periodStart: { organizationId: req.organizationId!, employeeId: employee.id, periodStart } }, select: { id: true, status: true } });
  if (existing && existing.status !== "DRAFT" && existing.status !== "REJECTED") return res.status(409).json({ success: false, message: "This timesheet has already been submitted or approved and cannot be regenerated." });
  const timesheet = await prisma.timesheet.upsert({
    where: { organizationId_employeeId_periodStart: { organizationId: req.organizationId!, employeeId: employee.id, periodStart } },
    create: { organizationId: req.organizationId!, employeeId: employee.id, periodStart, periodEnd, regularMinutes, overtimeMinutes, lateMinutes, earlyDepartureMinutes, missingCheckoutDays, dailyBreakdown },
    update: { periodEnd, regularMinutes, overtimeMinutes, lateMinutes, earlyDepartureMinutes, missingCheckoutDays, dailyBreakdown, status: "DRAFT", submittedAt: null, reviewedById: null, reviewedAt: null, reviewNote: "" },
    include: { employee: { select: { id: true, name: true, department: true, jobTitle: true , user: { select: { profileImageData: true } } } } },
  });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "TIMESHEET_GENERATED", entityType: "Timesheet", entityId: timesheet.id, metadata: { employeeId: employee.id, periodStart: parsed.data.periodStart, workedMinutes, overtimeMinutes, lateMinutes, earlyDepartureMinutes } } });
  return res.status(201).json({ success: true, timesheet });
}));

app.post("/api/timesheets/:timesheetId/submit", requireAuth, requireOrganization, requireFeature("timesheets"), asyncRoute(async (req, res) => {
  const employee = req.role === "EMPLOYEE" ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } }) : null;
  const existing = await prisma.timesheet.findFirst({ where: { id: req.params.timesheetId, organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employeeId: employee?.id ?? "__none__" } : {}) }, select: { id: true, status: true, employeeId: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Timesheet not found in this workspace." });
  if (req.role !== "EMPLOYEE" && !canManageShifts(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to submit this timesheet." });
  if (!(await managerCanAccessEmployee(req, existing.employeeId))) return res.status(403).json({ success: false, message: "You can only submit timesheets for employees in your department." });
  if (!["DRAFT", "REJECTED"].includes(existing.status)) return res.status(409).json({ success: false, message: "Only draft or returned timesheets can be submitted." });
  const timesheet = await prisma.timesheet.update({ where: { id: existing.id }, data: { status: "SUBMITTED", submittedAt: new Date(), reviewNote: "", reviewedAt: null, reviewedById: null }, include: { employee: { select: { id: true, name: true , user: { select: { profileImageData: true } } } } } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "TIMESHEET_SUBMITTED", entityType: "Timesheet", entityId: timesheet.id } });
  return res.json({ success: true, timesheet });
}));

app.patch("/api/timesheets/:timesheetId/review", requireAuth, requireOrganization, requireFeature("timesheets"), asyncRoute(async (req, res) => {
  if (!canManageShifts(req.role)) return res.status(403).json({ success: false, message: "Only HR and managers can review timesheets." });
  const parsed = z.object({ status: z.enum(["APPROVED", "REJECTED"]), reviewNote: z.string().trim().max(1000).default("") }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose approve or return and provide a valid note." });
  if (parsed.data.status === "REJECTED" && !parsed.data.reviewNote.trim()) return res.status(400).json({ success: false, message: "Add a reason when returning a timesheet." });
  const existing = await prisma.timesheet.findFirst({ where: { id: req.params.timesheetId, organizationId: req.organizationId! }, select: { id: true, status: true, employeeId: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Timesheet not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, existing.employeeId))) return res.status(403).json({ success: false, message: "You can only review timesheets for employees in your department." });
  if (req.role === "MANAGER") {
    const ownEmployee = await prisma.employee.findFirst({
      where: { organizationId: req.organizationId!, userId: req.userId! },
      select: { id: true },
    });
    if (ownEmployee?.id === existing.employeeId) {
      return res.status(403).json({ success: false, message: "Managers cannot review their own timesheets. Ask HR or another authorized manager to review it." });
    }
  }
  if (existing.status !== "SUBMITTED") return res.status(409).json({ success: false, message: "Only submitted timesheets can be reviewed." });
  const claimed = await prisma.timesheet.updateMany({
    where: { id: existing.id, organizationId: req.organizationId!, status: "SUBMITTED" },
    data: { status: parsed.data.status, reviewNote: parsed.data.reviewNote, reviewedById: req.userId!, reviewedAt: new Date() },
  });
  if (claimed.count !== 1) return res.status(409).json({ success: false, message: "This timesheet has already been reviewed." });
  const timesheet = await prisma.timesheet.findFirst({
    where: { id: existing.id, organizationId: req.organizationId! },
    include: { employee: { select: { id: true, name: true, user: { select: { profileImageData: true } } } } },
  });
  if (!timesheet) throw new Error("TIMESHEET_DISAPPEARED_AFTER_REVIEW");
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: parsed.data.status === "APPROVED" ? "TIMESHEET_APPROVED" : "TIMESHEET_RETURNED", entityType: "Timesheet", entityId: timesheet.id, metadata: { employeeId: existing.employeeId, reviewNote: parsed.data.reviewNote } } });
  const reviewedEmployee = await prisma.employee.findFirst({ where: { id: existing.employeeId, organizationId: req.organizationId! }, select: { userId: true } });
  if (reviewedEmployee?.userId) {
    const notification = { organizationId: req.organizationId!, userId: reviewedEmployee.userId, type: "TIMESHEET_REVIEW", title: parsed.data.status === "APPROVED" ? "Timesheet approved" : "Timesheet returned for correction", message: parsed.data.status === "APPROVED" ? "Your weekly timesheet has been approved." : "Your weekly timesheet was returned. Review the manager's note and resubmit it.", href: "Shifts & Timesheets" };
    await prisma.notification.create({ data: notification });
    await sendPushToUser(notification);
  }
  return res.json({ success: true, timesheet });
}));


app.patch("/api/timesheets/:timesheetId/reopen", requireAuth, requireOrganization, requireFeature("timesheets"), asyncRoute(async (req, res) => {
  if (!canManageShifts(req.role)) return res.status(403).json({ success: false, message: "Only HR and managers can reopen timesheets." });
  const parsed = z.object({ reason: z.string().trim().min(5).max(1000) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide a reason of at least 5 characters for reopening this timesheet." });
  const existing = await prisma.timesheet.findFirst({ where: { id: req.params.timesheetId, organizationId: req.organizationId! }, select: { id: true, status: true, employeeId: true, periodStart: true, periodEnd: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Timesheet not found in this workspace." });
  if (!(await managerCanAccessEmployee(req, existing.employeeId))) return res.status(403).json({ success: false, message: "You can only reopen timesheets for employees in your department." });
  if (existing.status !== "APPROVED" && existing.status !== "REJECTED") return res.status(409).json({ success: false, message: "Only approved or rejected timesheets can be reopened." });
  if (existing.status === "APPROVED") {
    const processedPayroll = await prisma.payrollRun.findFirst({
      where: {
        organizationId: req.organizationId!,
        status: "APPROVED",
        periodStart: { lte: existing.periodEnd },
        periodEnd: { gte: existing.periodStart },
        items: { some: { employeeId: existing.employeeId } },
      },
      select: { id: true },
    });
    if (processedPayroll) return res.status(409).json({ success: false, message: "This timesheet is locked because an approved payroll run already includes this employee and period. Use a payroll adjustment instead." });
  }
  const timesheet = await prisma.timesheet.update({
    where: { id: existing.id },
    data: { status: "SUBMITTED", submittedAt: new Date(), reviewedById: null, reviewedAt: null, reviewNote: "Reopened by HR: " + parsed.data.reason },
    include: { employee: { select: { id: true, name: true, user: { select: { profileImageData: true } } } } },
  });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: existing.status === "APPROVED" ? "TIMESHEET_APPROVAL_REVERSED" : "TIMESHEET_REJECTION_REVERSED", entityType: "Timesheet", entityId: existing.id, metadata: { employeeId: existing.employeeId, previousStatus: existing.status, reason: parsed.data.reason } } });
  const employee = await prisma.employee.findFirst({ where: { id: existing.employeeId, organizationId: req.organizationId! }, select: { userId: true } });
  if (employee?.userId) {
    const notification = { organizationId: req.organizationId!, userId: employee.userId, type: "TIMESHEET_REOPENED", title: "Timesheet reopened for review", message: "Your weekly timesheet has been reopened by HR. Reason: " + parsed.data.reason, href: "Shifts & Timesheets" };
    await prisma.notification.create({ data: notification });
    await sendPushToUser(notification);
  }
  return res.json({ success: true, timesheet });
}));

app.get("/api/audit-logs", requireAuth, requireOrganization, requireFeature("auditLogs"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to view workspace audit logs." });
  }
  const rawLimit = Number(req.query.limit ?? 50);
  const take = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
  const logs = await prisma.auditLog.findMany({
    where: { organizationId: req.organizationId! },
    include: { user: { select: { name: true, email: true, profileImageData: true } } },
    orderBy: { createdAt: "desc" },
    take,
  });
  return res.json({ success: true, logs });
}));


const supportTicketSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254),
  category: z.enum(["ACCOUNT", "TECHNICAL", "BILLING", "ONBOARDING", "OTHER"]),
  subject: z.string().trim().min(4).max(140),
  message: z.string().trim().min(15).max(4000),
  organizationId: z.string().cuid().optional(),
});
const supportMessageSchema = z.object({ message: z.string().trim().min(2).max(4000) });
const supportTicketLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });

app.post("/api/support/tickets", requireAuth, supportTicketLimiter, asyncRoute(async (req, res) => {
  const parsed = supportTicketSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the support request and try again." });
  const user = await prisma.user.findUnique({ where: { id: req.userId! }, select: { id: true, name: true, email: true } });
  if (!user) return res.status(401).json({ success: false, message: "Account not found." });
  const organizationId = parsed.data.organizationId;
  if (organizationId) {
    const membership = await prisma.membership.findFirst({ where: { userId: user.id, organizationId }, select: { id: true } });
    if (!membership) return res.status(403).json({ success: false, message: "You do not have access to this workspace." });
  }
  const reference = `NX-${Date.now().toString(36).toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`;
  const ticket = await prisma.supportTicket.create({
    data: { name: user.name, email: user.email, category: parsed.data.category, subject: parsed.data.subject, message: parsed.data.message, userId: user.id, organizationId, reference, messages: { create: { senderRole: "CUSTOMER", senderName: user.name, body: parsed.data.message } } },
    select: { id: true, reference: true, createdAt: true, subject: true },
  });
  const platformAdmins = await prisma.platformAdmin.findMany({ include: { user: { select: { name: true, email: true } } } });
  await Promise.allSettled(platformAdmins.map(admin => sendNotificationEmail({
    to: admin.user.email, recipientName: admin.user.name, organizationName: "Nexora",
    title: `New support request: ${ticket.subject}`,
    message: `A customer submitted support request ${ticket.reference}. Open the Nexora Platform Admin Support Centre to review and reply.`,
    actionUrl: process.env.FRONTEND_URL,
  })));
  return res.status(201).json({ success: true, ticket });
}));

app.get("/api/support/tickets/mine", requireAuth, asyncRoute(async (req, res) => {
  const tickets = await prisma.supportTicket.findMany({
    where: { userId: req.userId! },
    include: { messages: { orderBy: { createdAt: "asc" } } },
    orderBy: { updatedAt: "desc" }, take: 100,
  });
  return res.json({ success: true, tickets });
}));

app.post("/api/support/tickets/:ticketId/messages", requireAuth, asyncRoute(async (req, res) => {
  const parsed = supportMessageSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter a message of up to 4,000 characters." });
  const user = await prisma.user.findUnique({ where: { id: req.userId! }, select: { id: true, name: true } });
  if (!user) return res.status(401).json({ success: false, message: "Account not found." });
  const ticket = await prisma.supportTicket.findFirst({ where: { id: req.params.ticketId, userId: user.id }, select: { id: true, status: true } });
  if (!ticket) return res.status(404).json({ success: false, message: "Support request not found." });
  if (ticket.status === "CLOSED") return res.status(409).json({ success: false, message: "This conversation is closed. Submit a new request if you need further help." });
  const message = await prisma.supportMessage.create({ data: { ticketId: ticket.id, senderRole: "CUSTOMER", senderName: user.name, body: parsed.data.message } });
  await prisma.supportTicket.update({ where: { id: ticket.id }, data: { status: "REOPENED" } });
  const admins = await prisma.platformAdmin.findMany({ include: { user: { select: { name: true, email: true } } } });
  await Promise.allSettled(admins.map(admin => sendNotificationEmail({
    to: admin.user.email, recipientName: admin.user.name, organizationName: "Nexora",
    title: `Customer replied: ${ticket.id}`,
    message: `A customer has replied to support ticket ${ticket.id}. Open the Nexora Platform Admin Support Centre to continue the conversation.`,
    actionUrl: process.env.FRONTEND_URL,
  })));
  return res.status(201).json({ success: true, message });
}));

app.get("/api/platform/support/tickets", requireAuth, requirePlatformAdmin, asyncRoute(async (_req, res) => {
  const tickets = await prisma.supportTicket.findMany({
    include: { messages: { orderBy: { createdAt: "asc" } } },
    orderBy: { updatedAt: "desc" }, take: 200,
  });
  return res.json({ success: true, tickets });
}));

app.patch("/api/platform/support/tickets/:ticketId", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = z.object({ status: z.enum(["OPEN", "IN_PROGRESS", "WAITING_FOR_USER", "RESOLVED", "REOPENED", "CLOSED"]) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid ticket status." });
  const ticket = await prisma.supportTicket.updateMany({ where: { id: req.params.ticketId }, data: { status: parsed.data.status } });
  if (!ticket.count) return res.status(404).json({ success: false, message: "Support ticket not found." });
  return res.json({ success: true });
}));

app.post("/api/platform/support/tickets/:ticketId/messages", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = supportMessageSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Enter a message of up to 4,000 characters." });
  const [ticket, admin] = await Promise.all([
    prisma.supportTicket.findUnique({ where: { id: req.params.ticketId } }),
    prisma.user.findUnique({ where: { id: req.userId! }, select: { name: true } }),
  ]);
  if (!ticket) return res.status(404).json({ success: false, message: "Support ticket not found." });
  if (ticket.status === "CLOSED") return res.status(409).json({ success: false, message: "This conversation is closed." });
  const message = await prisma.supportMessage.create({
    data: { ticketId: ticket.id, senderRole: "ADMIN", senderName: admin?.name || "Nexora Support", body: parsed.data.message },
  });
  await prisma.supportTicket.update({ where: { id: ticket.id }, data: { status: "WAITING_FOR_USER" } });
  if (ticket.userId && ticket.organizationId) {
    const notification = { organizationId: ticket.organizationId, userId: ticket.userId, type: "SUPPORT_REPLY", title: "Nexora Support replied", message: `There is a new reply to your support request: ${ticket.subject}.`, href: "Overview" };
    await prisma.notification.create({ data: notification });
    await sendPushToUser(notification);
  }
  let emailStatus = "queued";
  try {
    const emailResult = await sendNotificationEmail({
      to: ticket.email, recipientName: ticket.name, organizationName: "Nexora",
      title: `Nexora support replied: ${ticket.subject}`,
      message: `A support administrator replied to ticket ${ticket.reference}:\n\n${parsed.data.message}\n\nSign in to Nexora and open My Support Requests to continue the conversation.`,
      actionUrl: process.env.FRONTEND_URL,
    });
    emailStatus = emailResult.status;
  } catch (error) { console.error("Support reply email could not be sent:", error); emailStatus = "failed"; }
  return res.status(201).json({ success: true, message, emailStatus });
}));

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const message = err instanceof Error ? err.message : "Unexpected server error.";
  if (message.includes("CORS")) return res.status(403).json({ success: false, message: "Origin is not allowed." });
  if (typeof err === "object" && err !== null && "type" in err) {
    if (err.type === "entity.parse.failed") {
      return res.status(400).json({ success: false, message: "Request body contains invalid JSON." });
    }
    if (err.type === "entity.too.large") {
      return res.status(413).json({ success: false, message: "Request body is too large." });
    }
  }
  const databaseUnavailable = typeof err === "object" && err !== null && "code" in err
    && ["P1001", "P1002", "P1017"].includes(String(err.code));
  if (databaseUnavailable) {
    console.error("Database temporarily unavailable:", err);
    return res.status(503).json({
      success: false,
      code: "DATABASE_TEMPORARILY_UNAVAILABLE",
      message: "Nexora is temporarily unable to reach its database. Please retry shortly.",
      retryable: true,
    });
  }
  console.error(err);
  return res.status(500).json({ success: false, message: "An unexpected server error occurred." });
});

export { app, prisma };

let server: ReturnType<typeof app.listen> | undefined;
async function runSubscriptionRenewalNotifications() {
  const now = new Date();
  const dayMs = 24 * 60 * 60 * 1000;
  const freePlan = await prisma.subscriptionPlan.findUnique({ where: { code: "free" }, select: { id: true } });
  const lifecycle = await prisma.organizationSubscription.findMany({
    where: { currentPeriodEnd: { not: null }, status: { in: ["ACTIVE", "PAST_DUE", "CANCELED"] } },
    select: { id: true, organizationId: true, status: true, currentPeriodEnd: true, currentPeriodStart: true, cancelAtPeriodEnd: true },
  });
  for (const item of lifecycle) {
    if (!item.currentPeriodEnd || item.currentPeriodEnd > now) continue;
    if (item.status === "ACTIVE" && item.cancelAtPeriodEnd) {
      await prisma.organizationSubscription.updateMany({ where: { id: item.id, status: "ACTIVE", cancelAtPeriodEnd: true, currentPeriodEnd: { lte: now } }, data: { status: "CANCELED", canceledAt: now, cancelAtPeriodEnd: false, pendingPlanId: null } });
    } else if (item.status === "ACTIVE") {
      await prisma.organizationSubscription.updateMany({ where: { id: item.id, status: "ACTIVE", currentPeriodEnd: { lte: now } }, data: { status: "PAST_DUE" } });
    } else if (item.status === "PAST_DUE" && now.getTime() > item.currentPeriodEnd.getTime() + 7 * dayMs && freePlan) {
      const changed = await prisma.organizationSubscription.updateMany({ where: { id: item.id, status: "PAST_DUE", currentPeriodEnd: { lte: new Date(now.getTime() - 7 * dayMs) } }, data: { planId: freePlan.id, pendingPlanId: null, status: "ACTIVE", currentPeriodStart: now, currentPeriodEnd: null, cancelAtPeriodEnd: false, canceledAt: null } });
      if (changed.count) await prisma.platformAuditLog.create({ data: { actorUserId: "system", action: "SUBSCRIPTION_AUTOMATIC_FREE_DOWNGRADE", entityType: "SUBSCRIPTION", entityId: item.id, reason: "Paid subscription was not renewed within the seven-day grace period.", metadata: { organizationId: item.organizationId, gracePeriodDays: 7 } } });
    } else if (item.status === "CANCELED" && freePlan && now.getTime() > item.currentPeriodEnd.getTime() + 7 * dayMs) {
      const changed = await prisma.organizationSubscription.updateMany({ where: { id: item.id, status: "CANCELED", currentPeriodEnd: { lte: new Date(now.getTime() - 7 * dayMs) } }, data: { planId: freePlan.id, pendingPlanId: null, status: "ACTIVE", currentPeriodStart: now, currentPeriodEnd: null, cancelAtPeriodEnd: false, canceledAt: null } });
      if (changed.count) await prisma.platformAuditLog.create({ data: { actorUserId: "system", action: "SUBSCRIPTION_AUTOMATIC_FREE_DOWNGRADE", entityType: "SUBSCRIPTION", entityId: item.id, reason: "Canceled paid subscription completed its seven-day grace period.", metadata: { organizationId: item.organizationId, gracePeriodDays: 7 } } });
    }
  }
  const subscriptions = await prisma.organizationSubscription.findMany({
    where: { status: { in: ["ACTIVE", "PAST_DUE", "CANCELED"] }, currentPeriodEnd: { not: null } },
    include: { plan: { select: { name: true } }, organization: { include: { billingProfile: true, memberships: { where: { role: { in: ["OWNER", "ADMIN"] } }, include: { user: true } } } } },
  });
  for (const subscription of subscriptions) {
    const end = subscription.currentPeriodEnd!;
    const daysLeft = Math.ceil((end.getTime() - now.getTime()) / dayMs);
    const overdueDays = Math.floor((now.getTime() - end.getTime()) / dayMs);
    let type: string | null = null;
    let title = "Subscription renewal reminder";
    let message = "";
    if ([7, 5, 3, 1].includes(daysLeft)) {
      type = `SUBSCRIPTION_RENEWAL_${daysLeft}D`;
      title = `Your subscription ends in ${daysLeft} days`;
      message = `Your ${subscription.plan.name} subscription for ${subscription.organization.name} ends on ${end.toLocaleDateString("en-KE")}. Renew now to keep your paid features active.`;
    } else if (daysLeft === 0) {
      type = "SUBSCRIPTION_RENEWAL_TODAY";
      title = "Your subscription ends today";
      message = "Renew today to avoid interruption. If you do not renew, a seven-day grace period begins before automatic downgrade to Free.";
    } else if (daysLeft < 0 && overdueDays <= 7) {
      type = "SUBSCRIPTION_RENEWAL_OVERDUE";
      title = "Subscription renewal is overdue";
      message = `Your subscription expired ${overdueDays} day(s) ago. Renew during the seven-day grace period to retain your paid plan. Your data will not be deleted.`;
    }
    if (!type) continue;
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const emailedAddresses = new Set<string>();
    for (const membership of subscription.organization.memberships) {
      const user = membership.user;
      if (user.isSuspended) continue;
      const duplicate = await prisma.notification.findFirst({ where: { organizationId: subscription.organizationId, userId: user.id, type, createdAt: { gte: type === "SUBSCRIPTION_RENEWAL_OVERDUE" ? dayStart : subscription.currentPeriodStart } }, select: { id: true } });
      if (duplicate) continue;
      await prisma.notification.create({ data: { organizationId: subscription.organizationId, userId: user.id, type, title, message, href: "Subscription" } });
      const email = (subscription.organization.billingProfile?.billingEmail || user.email).trim().toLowerCase();
      if (subscription.organization.emailNotifications && email && !emailedAddresses.has(email)) {
        emailedAddresses.add(email);
        await sendNotificationEmail({ to: email, recipientName: subscription.organization.billingProfile?.billingContactName || user.name, organizationName: subscription.organization.name, title, message });
      }
    }
  }
}

if (process.env.NODE_ENV !== "test") {
  void runSubscriptionRenewalNotifications().catch(error => console.error("Initial subscription reminder job failed:", error));
  setInterval(() => { void runSubscriptionRenewalNotifications().catch(error => console.error("Subscription reminder job failed:", error)); }, 6 * 60 * 60 * 1000);
  server = app.listen(PORT, () => console.log(`Nexora API listening on port ${PORT}`));
}
async function shutdown() {
  if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  await prisma.$disconnect();
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
