import "dotenv/config";
import { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import webpush from "web-push";
import { z } from "zod";
import { PrismaClient, MembershipRole } from "@prisma/client";

const app = express();
const prisma = new PrismaClient();
const isProduction = process.env.NODE_ENV === "production";
const PORT = Number(process.env.PORT || 4000);
const ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET;

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
if (!ACCESS_TOKEN_SECRET || ACCESS_TOKEN_SECRET.length < 32) {
  throw new Error("ACCESS_TOKEN_SECRET must contain at least 32 characters.");
}

const allowedOrigins = (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || "http://localhost:5173")
  .split(",").map((origin) => origin.trim()).filter(Boolean);

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
});

app.set("trust proxy", 1);
app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origin is not allowed by CORS."));
  },
  credentials: true,
}));
app.use("/api", apiLimiter);
app.use(express.json({ limit: "6mb", verify: (req, _res, buffer) => { (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer); } }));
app.use(cookieParser());

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });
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
  const subscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId },
    select: { status: true, currentPeriodEnd: true, trialEndsAt: true, updatedAt: true },
  });
  const isWriteRequest = !["GET", "HEAD", "OPTIONS"].includes(req.method);
  const isBillingRecoveryRequest =
    (req.method === "POST" && req.path === "/api/billing/invoices") ||
    (req.method === "PUT" && req.path === "/api/billing/profile") ||
    (req.method === "POST" && req.path.startsWith("/api/billing/invoices/") && req.path.endsWith("/pay/mpesa"));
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

    if (subscription.status === "CANCELED" || subscription.status === "EXPIRED") {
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
  const canceledAndEnded = subscription.status === "CANCELED" && (!subscription.currentPeriodEnd || subscription.currentPeriodEnd <= now);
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
  password: z.string().min(10).max(128),
  organizationName: z.string().trim().min(2).max(120),
});
const passwordChangeSchema = z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(10).max(128) });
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

const jobOpeningSchema = z.object({
  title: z.string().trim().min(3).max(140),
  department: z.string().trim().min(2).max(100).default("Unassigned"),
  employmentType: z.enum(["FULL_TIME", "PART_TIME", "CONTRACT", "INTERN", "TEMPORARY"]).default("FULL_TIME"),
  location: z.string().trim().max(140).default(""),
  description: z.string().trim().min(20).max(8000),
  requirements: z.string().trim().max(8000).default(""),
  closingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});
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
const jobApplicationUpdateSchema = z.object({
  stage: z.enum(["NEW", "SCREENING", "INTERVIEW", "OFFER", "HIRED", "REJECTED", "WITHDRAWN"]).optional(),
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
});
const departmentSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).default(""),
  headEmployeeId: z.string().trim().min(1).nullable().optional(),
});
const departmentUpdateSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  headEmployeeId: z.string().trim().min(1).nullable().optional(),
}).refine((data) => Object.keys(data).length > 0, { message: "Provide at least one field to update." });

const leaveRequestSchema = z.object({
  employeeId: z.string().trim().min(1).optional(),
  type: z.enum(["ANNUAL", "SICK", "PERSONAL", "MATERNITY", "PATERNITY", "UNPAID", "OTHER"]),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().max(1000).default(""),
});
const invitationAcceptSchema = z.object({
  token: z.string().trim().min(32).max(200),
  name: z.string().trim().min(2).max(100),
  password: z.string().min(10).max(128),
});
const existingInvitationAcceptSchema = z.object({ token: z.string().trim().min(32).max(200) });
const employeeRoleSchema = z.object({ role: z.enum(["ADMIN", "HR_MANAGER", "MANAGER", "EMPLOYEE"]) });
const payrollRunSchema = z.object({
  periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  currency: z.string().trim().regex(/^[A-Z]{3}$/),
});
const payrollItemSchema = z.object({
  employeeId: z.string().trim().min(1),
  grossPay: z.number().nonnegative().max(999999999.99),
  deductions: z.number().nonnegative().max(999999999.99),
  notes: z.string().trim().max(500).default(""),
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
}).refine((data) => Object.keys(data).length > 0, { message: "Provide at least one field to update." });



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
      select: { id: true, code: true, name: true, monthlyPrice: true, yearlyPrice: true, maxEmployees: true, maxStorageMb: true, features: true, isActive: true, _count: { select: { subscriptions: true } } },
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

const platformSubscriptionUpdateSchema = z.object({
  planId: z.string().trim().min(1).optional(),
  status: z.enum(["ACTIVE", "TRIALING", "PAST_DUE", "CANCELED", "EXPIRED"]).optional(),
  billingInterval: z.enum(["MONTHLY", "YEARLY"]).optional(),
  trialEndsAt: z.string().datetime().nullable().optional(),
  reason: z.string().trim().min(5).max(1000),
}).refine(data => Object.keys(data).some(key => key !== "reason"), { message: "Provide at least one subscription field to update." });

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
        organization: { select: { id: true, name: true, slug: true, isSuspended: true } },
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
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const [organizations, users, employees, suspendedOrganizations, suspendedUsers, newOrganizations, newUsers, subscriptionGroups, planGroups] = await Promise.all([
    prisma.organization.count(), prisma.user.count(), prisma.employee.count(),
    prisma.organization.count({ where: { isSuspended: true } }), prisma.user.count({ where: { isSuspended: true } }),
    prisma.organization.count({ where: { createdAt: { gte: since } } }), prisma.user.count({ where: { createdAt: { gte: since } } }),
    prisma.organizationSubscription.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.organizationSubscription.groupBy({ by: ["planId"], _count: { _all: true } }),
  ]);
  const plans = await prisma.subscriptionPlan.findMany({ select: { id: true, code: true, name: true } });
  return res.json({ success: true, generatedAt: new Date(), periodDays: 30,
    totals: { organizations, users, employees, suspendedOrganizations, suspendedUsers, newOrganizations, newUsers },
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


async function verifyPaystackTransaction(reference: string) {
  const secretKey = process.env.PAYSTACK_SECRET_KEY ?? "";
  if (!secretKey.startsWith("sk_test_") && !secretKey.startsWith("sk_live_")) {
    return { configured: false as const, response: null, body: null };
  }
  try {
    const response = await fetch("https://api.paystack.co/transaction/verify/" + encodeURIComponent(reference), {
      method: "GET",
      headers: { Authorization: "Bearer " + secretKey, Accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    const body = await response.json().catch(() => null);
    return { configured: true as const, response, body };
  } catch {
    return { configured: true as const, response: null, body: null };
  }
}

async function settlePaystackPayment(payment: any, verified: any, actorUserId?: string) {
  const data = verified?.data;
  if (
    !data ||
    data.reference !== payment.providerReference ||
    data.currency !== payment.currency ||
    Number(data.amount) !== decimalToCents(payment.amount)
  ) {
    await prisma.auditLog.create({
      data: {
        organizationId: payment.organizationId,
        ...(actorUserId ? { userId: actorUserId } : {}),
        action: "PAYSTACK_PAYMENT_VALIDATION_FAILED",
        entityType: "PaymentRecord",
        entityId: payment.id,
        metadata: { reason: "REFERENCE_AMOUNT_OR_CURRENCY_MISMATCH", receivedCurrency: data?.currency ?? null, receivedAmount: data?.amount ?? null },
      },
    });
    return { confirmed: false, mismatch: true, state: "MISMATCH" };
  }

  const state = String(data.status ?? "unknown").toLowerCase();
  if (state !== "success") {
    if (state === "failed" || state === "abandoned") {
      await prisma.paymentRecord.updateMany({
        where: { id: payment.id, status: "PENDING" },
        data: { status: "FAILED", notes: "Paystack verified the M-Pesa charge as " + state + ".", metadata: { provider: "PAYSTACK", provider_state: state, paystack_reference: data.reference, gateway_response: String(data.gateway_response ?? "").slice(0, 240) } },
      });
      return { confirmed: false, failed: true, state: state.toUpperCase() };
    }
    return { confirmed: false, pending: true, state: state.toUpperCase() };
  }

  if (payment.status === "SUCCEEDED") return { confirmed: true, duplicate: true, state: "SUCCESS" };
  await prisma.$transaction(async tx => {
    const claimed = await tx.paymentRecord.updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: {
        status: "SUCCEEDED",
        providerReference: data.reference,
        notes: "Paystack verified the M-Pesa payment as successful.",
        metadata: { provider: "PAYSTACK", provider_state: "success", paystack_reference: data.reference, mpesa_reference: data.reference, paid_at: data.paid_at ?? null },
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
        },
      });
      await tx.auditLog.create({
        data: {
          organizationId: payment.organizationId,
          ...(actorUserId ? { userId: actorUserId } : {}),
          action: "PAYSTACK_PAYMENT_CONFIRMED",
          entityType: "Invoice",
          entityId: payment.invoiceId,
          metadata: { paymentId: payment.id, invoiceNumber: payment.invoice.invoiceNumber, paystackReference: data.reference },
        },
      });
    } else {
      await tx.auditLog.create({
        data: {
          organizationId: payment.organizationId,
          ...(actorUserId ? { userId: actorUserId } : {}),
          action: "PAYSTACK_PAYMENT_REQUIRES_REVIEW",
          entityType: "Invoice",
          entityId: payment.invoiceId,
          metadata: { paymentId: payment.id, invoiceNumber: payment.invoice.invoiceNumber, paystackReference: data.reference },
        },
      });
    }
  });
  const finalInvoice = await prisma.invoice.findUnique({ where: { id: payment.invoiceId }, select: { status: true } });
  return finalInvoice?.status === "PAID"
    ? { confirmed: true, state: "SUCCESS" }
    : { confirmed: false, mismatch: true, state: "REVIEW_REQUIRED" };
}

async function darajaAccessToken() {
  const consumerKey = process.env.MPESA_CONSUMER_KEY ?? "";
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET ?? "";
  if (!consumerKey || !consumerSecret) throw new Error("Daraja consumer credentials are not configured.");
  const credentials = Buffer.from(consumerKey + ":" + consumerSecret).toString("base64");
  const response = await fetch("https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials", {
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
  const response = await fetch("https://sandbox.safaricom.co.ke/mpesa/stkpushquery/v1/query", {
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

  if (metadata.provider === "PAYSTACK") {
    if (!payment.providerReference) return res.status(409).json({ success: false, code: "PAYMENT_REFERENCE_MISSING", message: "Paystack has not returned a transaction reference. Do not retry; support review is required." });
    const verification = await verifyPaystackTransaction(payment.providerReference);
    if (!verification.configured) return res.status(503).json({ success: false, message: "Paystack test credentials are not configured on the server." });
    if (!verification.response?.ok || verification.body?.status !== true) {
      return res.status(503).json({ success: false, message: "Paystack could not verify this transaction right now. The payment remains pending." });
    }
    const result = await settlePaystackPayment({ ...payment, invoice }, verification.body, req.userId);
    if (result.confirmed) return res.json({ success: true, state: result.state, confirmed: true });
    if (result.failed) return res.json({ success: true, state: result.state, failed: true });
    if (result.mismatch) return res.status(409).json({ success: false, state: result.state, message: "Paystack transaction details did not match this invoice. Support review is required." });
    return res.json({ success: true, state: result.state, pending: true });
  }

  return res.status(409).json({
    success: false,
    code: "LEGACY_PROVIDER_RECONCILIATION_REQUIRED",
    message: "This pending payment belongs to the previous IntaSend integration. Do not retry or mark it failed. Nexora support must reconcile it directly with IntaSend before another M-Pesa attempt.",
  });
}));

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
  if (subscription.status === "CANCELED" || subscription.status === "EXPIRED") return res.status(409).json({ success: false, message: "An invoice cannot be generated for a canceled or expired subscription." });

  const targetPlan = request.data.planId
    ? await prisma.subscriptionPlan.findFirst({ where: { id: request.data.planId, isActive: true } })
    : subscription.plan;
  if (!targetPlan) return res.status(404).json({ success: false, message: "The selected subscription plan is unavailable." });
  if (targetPlan.sortOrder < subscription.plan.sortOrder) {
    return res.status(409).json({ success: false, code: "DOWNGRADE_REQUIRES_REVIEW", message: "Plan downgrades require a review by Nexora support so employee capacity and existing features are not interrupted." });
  }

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
  const cycleDays = billingInterval === "YEARLY" ? 365 : 30;
  const isPlanChange = targetPlan.id !== subscription.planId;
  const periodStart = isPlanChange
    ? now
    : subscription.currentPeriodEnd && subscription.currentPeriodEnd > now
      ? subscription.currentPeriodEnd
      : now;
  const periodEnd = new Date(periodStart.getTime() + cycleDays * 24 * 60 * 60 * 1000);
  const existing = await prisma.invoice.findUnique({
    where: { organizationId_periodStart_periodEnd: { organizationId: req.organizationId!, periodStart, periodEnd } },
    include: { payments: true },
  });
  if (existing) return res.json({ success: true, invoice: { ...existing, subtotal: existing.subtotal.toString(), taxAmount: existing.taxAmount.toString(), total: existing.total.toString(), payments: existing.payments.map(payment => ({ ...payment, amount: payment.amount.toString() })) }, existing: true });

  const invoice = await prisma.invoice.create({
    data: {
      organizationId: req.organizationId!, subscriptionId: subscription.id, planId: targetPlan.id, billingInterval,
      invoiceNumber: `NX-${now.toISOString().slice(0,10).replace(/-/g,"")}-${randomUUID().slice(0,8).toUpperCase()}`,
      currency: targetPlan.currency, subtotal: amount, taxAmount: 0, total: amount,
      description: `${targetPlan.name} ${billingInterval.toLowerCase()} subscription${isPlanChange ? " upgrade" : " renewal"}`,
      lineItems: [{ description: `${targetPlan.name} plan — ${billingInterval.toLowerCase()}`, quantity: 1, unitPrice: amount.toString(), total: amount.toString() }],
      billingSnapshot: { legalName: profile.legalName, billingEmail: profile.billingEmail, billingPhone: profile.billingPhone, address: profile.address, taxPin: profile.taxPin, billingContactName: profile.billingContactName },
      periodStart, periodEnd, issueDate: now, dueDate: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    },
  });
  await prisma.auditLog.create({ data: {
    organizationId: req.organizationId!, userId: req.userId!, action: isPlanChange ? "PLAN_UPGRADE_INVOICE_ISSUED" : "INVOICE_ISSUED",
    entityType: "Invoice", entityId: invoice.id,
    metadata: { invoiceNumber: invoice.invoiceNumber, planCode: targetPlan.code, billingInterval, total: invoice.total.toString(), currency: invoice.currency },
  } });
  return res.status(201).json({ success: true, invoice: { ...invoice, subtotal: invoice.subtotal.toString(), taxAmount: invoice.taxAmount.toString(), total: invoice.total.toString() } });
}));


const intasendMpesaSchema = z.object({
  phoneNumber: z.string().trim().regex(/^(?:254[17]\d{8}|0[17]\d{8})$/, "Enter a valid Kenyan M-Pesa number, e.g. 0712345678 or 254712345678."),
});

function normalizeKenyanPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  return digits.startsWith("0") ? "254" + digits.slice(1) : digits;
}

function decimalToCents(value: unknown) {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) : NaN;
}

app.post("/api/billing/invoices/:id/pay/mpesa", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can initiate subscription payments." });
  const parsed = intasendMpesaSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Enter a valid Kenyan M-Pesa number." });

  const secretKey = process.env.INTASEND_SECRET_KEY ?? "";
  if (!secretKey.startsWith("ISSecretKey_test_") && !secretKey.startsWith("ISSecretKey_live_")) {
    return res.status(503).json({ success: false, code: "INTASEND_NOT_CONFIGURED", message: "IntaSend payment credentials are missing or invalid. Please contact Nexora support." });
  }

  const invoice = await prisma.invoice.findFirst({
    where: { id: req.params.id, organizationId: req.organizationId! },
  });
  if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found in this workspace." });
  if (invoice.status === "PAID" || invoice.status === "VOID") return res.status(409).json({ success: false, message: "This invoice is already settled or void." });
  if (invoice.currency !== "KES") return res.status(400).json({ success: false, message: "M-Pesa payments are currently available for KES invoices only." });

  const amount = Number(invoice.total);
  if (!Number.isSafeInteger(amount) || amount < 1) {
    return res.status(400).json({ success: false, message: "This invoice amount cannot be collected through M-Pesa STK Push. Contact Nexora support." });
  }

  const phoneNumber = normalizeKenyanPhone(parsed.data.phoneNumber);
  const apiRef = "NEXORA-" + invoice.id + "-" + randomUUID().replace(/-/g, "").slice(0, 12);

  // Reserve the attempt before making the external request. The transaction-level
  // advisory lock serializes concurrent requests across all API instances.
  const reservation = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${invoice.id})) IS NULL AS locked`;
    const existing = await tx.paymentRecord.findFirst({
      where: { invoiceId: invoice.id, provider: "MPESA", status: "PENDING" },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (existing) return { created: false as const, paymentId: existing.id };

    const payment = await tx.paymentRecord.create({
      data: {
        organizationId: invoice.organizationId,
        invoiceId: invoice.id,
        provider: "MPESA",
        status: "PENDING",
        amount: invoice.total,
        currency: invoice.currency,
        notes: "IntaSend M-Pesa payment attempt reserved; provider response pending.",
        metadata: { api_ref: apiRef, provider_state: "INITIATING", phone_last4: phoneNumber.slice(-4) },
      },
    });
    await tx.auditLog.create({
      data: {
        organizationId: invoice.organizationId,
        userId: req.userId!,
        action: "INTASEND_MPESA_PAYMENT_INITIATING",
        entityType: "Invoice",
        entityId: invoice.id,
        metadata: { invoiceNumber: invoice.invoiceNumber, paymentId: payment.id },
      },
    });
    return { created: true as const, paymentId: payment.id };
  });

  if (!reservation.created) {
    console.info("INTASEND_PAYMENT_DUPLICATE_BLOCKED", { invoiceId: invoice.id, paymentId: reservation.paymentId });
    return res.status(409).json({
      success: false,
      code: "PAYMENT_ALREADY_PENDING",
      message: "A M-Pesa payment request for this invoice is already pending or being reconciled. Check the existing prompt or contact support before trying again.",
    });
  }

  let providerResponse: any;
  let providerHttpStatus = 0;
  try {
    const response = await fetch("https://api.intasend.com/api/v1/payment/mpesa-stk-push/", {
      method: "POST",
      headers: { Authorization: "Bearer " + secretKey, "Content-Type": "application/json" },
      body: JSON.stringify({ amount, phone_number: phoneNumber, api_ref: apiRef }),
      signal: AbortSignal.timeout(20000),
    });
    providerHttpStatus = response.status;
    providerResponse = await response.json().catch(() => null);
  } catch (error) {
    // Network timeouts are ambiguous: IntaSend may have accepted the request.
    // Leave the reservation pending so a retry cannot accidentally charge twice.
    await prisma.paymentRecord.update({
      where: { id: reservation.paymentId },
      data: { notes: "IntaSend response was not received; payment status is unknown and requires reconciliation." },
    });
    console.error("INTASEND_STK_STATUS_UNKNOWN", { paymentId: reservation.paymentId, errorName: error instanceof Error ? error.name : "unknown" });
    return res.status(503).json({
      success: false,
      code: "PAYMENT_STATUS_UNKNOWN",
      message: "We could not confirm whether IntaSend received the request. Do not retry yet; contact support so the attempt can be reconciled safely.",
    });
  }

  if (providerHttpStatus < 200 || providerHttpStatus >= 300) {
    await prisma.paymentRecord.update({
      where: { id: reservation.paymentId },
      data: {
        status: "FAILED",
        notes: "IntaSend rejected the M-Pesa payment request.",
        metadata: { api_ref: apiRef, provider_state: "INITIATION_FAILED", phone_last4: phoneNumber.slice(-4) },
      },
    });
    console.error("INTASEND_STK_REQUEST_FAILED", { paymentId: reservation.paymentId, httpStatus: providerHttpStatus, providerCode: providerResponse?.code ?? null });
    return res.status(502).json({ success: false, message: "IntaSend could not start the M-Pesa request. Check the phone number and try again." });
  }

  const providerInvoiceId = typeof providerResponse?.invoice?.invoice_id === "string" ? providerResponse.invoice.invoice_id : "";
  if (!providerInvoiceId) {
    // A malformed success response is not proof that the provider rejected it.
    await prisma.paymentRecord.update({
      where: { id: reservation.paymentId },
      data: { notes: "IntaSend returned an incomplete response; payment status is unknown and requires reconciliation." },
    });
    console.error("INTASEND_STK_RESPONSE_INCOMPLETE", { paymentId: reservation.paymentId, httpStatus: providerHttpStatus });
    return res.status(503).json({
      success: false,
      code: "PAYMENT_STATUS_UNKNOWN",
      message: "IntaSend did not return a verifiable payment reference. Do not retry yet; contact support for reconciliation.",
    });
  }

  const linked = await prisma.paymentRecord.updateMany({
    where: { id: reservation.paymentId, status: { not: "SUCCEEDED" }, OR: [{ providerReference: null }, { providerReference: providerInvoiceId }] },
    data: {
      providerReference: providerInvoiceId,
      notes: "IntaSend M-Pesa STK Push initiated.",
      metadata: {
        api_ref: apiRef,
        provider_state: String(providerResponse.invoice.state ?? "PENDING"),
        phone_last4: phoneNumber.slice(-4),
      },
    },
  });
  const payment = await prisma.paymentRecord.findUnique({ where: { id: reservation.paymentId } });
  if (linked.count !== 1 && !(payment?.status === "SUCCEEDED" && payment.providerReference === providerInvoiceId)) {
    console.error("INTASEND_PAYMENT_REFERENCE_LINK_FAILED", { paymentId: reservation.paymentId });
    return res.status(503).json({ success: false, code: "PAYMENT_RECONCILIATION_REQUIRED", message: "The payment request was sent but could not be safely linked. Contact support before retrying." });
  }
  console.info("INTASEND_STK_REQUEST_ACCEPTED", { paymentId: reservation.paymentId, invoiceId: invoice.id, providerState: String(providerResponse.invoice.state ?? "PENDING") });
  return res.status(201).json({
    success: true,
    message: "M-Pesa payment prompt sent. Complete the request on your phone; Nexora will update the invoice after provider confirmation.",
    payment: { id: payment!.id, status: payment!.status, provider: payment!.provider, phoneLast4: phoneNumber.slice(-4) },
  });
}));

app.post("/api/billing/invoices/:id/pay/daraja", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can initiate subscription payments." });
  const parsed = intasendMpesaSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Enter a valid Kenyan M-Pesa number." });

  const shortcode = process.env.MPESA_BUSINESS_SHORTCODE ?? "";
  const passkey = process.env.MPESA_PASSKEY ?? "";
  if (!process.env.MPESA_CONSUMER_KEY || !process.env.MPESA_CONSUMER_SECRET || !shortcode || !passkey) {
    return res.status(503).json({ success: false, code: "DARAJA_NOT_CONFIGURED", message: "Safaricom Daraja sandbox credentials are incomplete on the server." });
  }
  const invoice = await prisma.invoice.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
  if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found in this workspace." });
  if (invoice.status === "PAID" || invoice.status === "VOID") return res.status(409).json({ success: false, message: "This invoice is already settled or void." });
  if (invoice.currency !== "KES") return res.status(400).json({ success: false, message: "M-Pesa payments are available for KES invoices only." });
  const amount = Number(invoice.total);
  if (!Number.isSafeInteger(amount) || amount < 1) return res.status(400).json({ success: false, message: "Daraja STK Push requires a whole-number KES invoice amount." });

  const phoneNumber = normalizeKenyanPhone(parsed.data.phoneNumber);
  const reservation = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${invoice.id})) IS NULL AS locked`;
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
  if (!reservation.created) return res.status(409).json({
    success: false, code: "PAYMENT_ALREADY_PENDING",
    message: "A M-Pesa payment attempt is already pending for this invoice. Check its status before starting another payment.",
  });

  const timestamp = darajaTimestamp();
  let providerResponse: any;
  try {
    const token = await darajaAccessToken();
    const response = await fetch("https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({
        BusinessShortCode: shortcode,
        Password: darajaPassword(shortcode, passkey, timestamp),
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: amount,
        PartyA: phoneNumber,
        PartyB: shortcode,
        PhoneNumber: phoneNumber,
        CallBackURL: "https://nexora-api-hs9r.onrender.com/api/webhooks/daraja",
        AccountReference: invoice.invoiceNumber.slice(0, 12),
        TransactionDesc: "Nexora plan",
      }),
      signal: AbortSignal.timeout(20000),
    });
    providerResponse = await response.json().catch(() => null);
    if (!response.ok || String(providerResponse?.ResponseCode ?? "") !== "0" ||
        typeof providerResponse?.CheckoutRequestID !== "string" ||
        typeof providerResponse?.MerchantRequestID !== "string") {
      await prisma.paymentRecord.update({
        where: { id: reservation.paymentId },
        data: { status: "FAILED", notes: "Safaricom rejected the STK Push initiation.", metadata: { provider: "DARAJA", provider_state: "INITIATION_FAILED", response_code: String(providerResponse?.ResponseCode ?? response.status), response_description: String(providerResponse?.ResponseDescription ?? providerResponse?.errorMessage ?? "Request rejected").slice(0, 240), phone_last4: phoneNumber.slice(-4) } },
      });
      return res.status(502).json({ success: false, message: providerResponse?.ResponseDescription || providerResponse?.errorMessage || "Safaricom could not start the M-Pesa prompt." });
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


app.post("/api/webhooks/paystack", asyncRoute(async (req, res) => {
  const secretKey = process.env.PAYSTACK_SECRET_KEY ?? "";
  const signature = req.header("x-paystack-signature") ?? "";
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if ((!secretKey.startsWith("sk_test_") && !secretKey.startsWith("sk_live_")) || !rawBody || !/^[0-9a-f]{128}$/i.test(signature)) {
    return res.status(401).json({ success: false, message: "Invalid Paystack webhook signature." });
  }
  const expected = createHmac("sha512", secretKey).update(rawBody).digest("hex");
  const supplied = Buffer.from(signature, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  if (supplied.length !== expectedBuffer.length || !timingSafeEqual(expectedBuffer, supplied)) {
    return res.status(401).json({ success: false, message: "Invalid Paystack webhook signature." });
  }

  const event = req.body as Record<string, any>;
  if (event.event !== "charge.success") return res.status(200).json({ success: true, ignored: true });
  const reference = typeof event.data?.reference === "string" ? event.data.reference : "";
  if (!reference) return res.status(400).json({ success: false, message: "Paystack event has no transaction reference." });
  const payment = await prisma.paymentRecord.findFirst({
    where: { provider: "MPESA", providerReference: reference },
    include: { invoice: true },
  });
  if (!payment) return res.status(503).json({ success: false, message: "Payment attempt is not yet linked. Paystack may retry this webhook." });
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {};
  if (metadata.provider !== "PAYSTACK" || metadata.paystack_reference !== reference) {
    return res.status(409).json({ success: false, message: "Paystack reference does not match the recorded payment." });
  }
  if (payment.status === "SUCCEEDED") return res.status(200).json({ success: true, duplicate: true });

  const verification = await verifyPaystackTransaction(reference);
  if (!verification.configured || !verification.response?.ok || verification.body?.status !== true) {
    return res.status(503).json({ success: false, message: "Paystack transaction verification is temporarily unavailable. Please retry the webhook." });
  }
  const result = await settlePaystackPayment(payment, verification.body);
  if (result.confirmed) return res.status(200).json({ success: true, confirmed: true });
  if (result.mismatch) return res.status(409).json({ success: false, message: "Verified Paystack transaction does not match the Nexora invoice." });
  return res.status(200).json({ success: true, pending: true, state: result.state });
}));

app.post("/api/webhooks/daraja", asyncRoute(async (req, res) => {
  const callback = req.body?.Body?.stkCallback;
  if (!callback || typeof callback.CheckoutRequestID !== "string") {
    return res.status(400).json({ success: false, message: "Invalid Daraja STK callback payload." });
  }
  const checkoutId = callback.CheckoutRequestID;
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

app.post("/api/webhooks/intasend", asyncRoute(async (req, res) => {
  const expectedChallenge = process.env.INTASEND_WEBHOOK_CHALLENGE ?? "";
  const suppliedChallenge = typeof req.body?.challenge === "string" ? req.body.challenge : "";
  if (expectedChallenge.length < 32 || suppliedChallenge.length !== expectedChallenge.length) {
    return res.status(401).json({ success: false, message: "Invalid webhook challenge." });
  }
  const expected = Buffer.from(expectedChallenge);
  const supplied = Buffer.from(suppliedChallenge);
  if (!timingSafeEqual(expected, supplied)) return res.status(401).json({ success: false, message: "Invalid webhook challenge." });

  const event = req.body as Record<string, unknown>;
  if (event.topic !== "collection_event") return res.status(200).json({ success: true, ignored: true });
  const providerInvoiceId = typeof event.invoice_id === "string" ? event.invoice_id : "";
  const apiRef = typeof event.api_ref === "string" ? event.api_ref : "";
  const state = typeof event.state === "string" ? event.state.toUpperCase() : "";
  if (!providerInvoiceId || !apiRef || !state) return res.status(400).json({ success: false, message: "Incomplete collection event." });

  const payment = await prisma.paymentRecord.findFirst({
    where: { provider: "MPESA", OR: [
      { providerReference: providerInvoiceId },
      { metadata: { path: ["api_ref"], equals: apiRef } },
    ] },
    include: { invoice: true },
  });
  if (!payment) {
    // STK Push can complete quickly enough for the webhook to arrive before the
    // payment record is committed. Ask IntaSend to retry Nexora references so
    // the event is reconciled after the initiating request finishes persisting.
    if (apiRef.startsWith("NEXORA-")) {
      return res.status(503).json({ success: false, message: "Payment attempt is still being recorded. Please retry this webhook." });
    }
    return res.status(200).json({ success: true, ignored: true });
  }
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {};
  if (metadata.api_ref !== apiRef) return res.status(401).json({ success: false, message: "Payment reference mismatch." });
  if (payment.providerReference && payment.providerReference !== providerInvoiceId) {
    console.error("INTASEND_WEBHOOK_REFERENCE_CONFLICT", { paymentId: payment.id });
    return res.status(409).json({ success: false, message: "Provider invoice reference did not match the recorded payment." });
  }
  console.info("INTASEND_WEBHOOK_RECEIVED", { paymentId: payment.id, state });

  if (event.currency !== payment.currency || decimalToCents(event.value) !== decimalToCents(payment.amount)) {
    await prisma.auditLog.create({
      data: {
        organizationId: payment.organizationId,
        action: "INTASEND_PAYMENT_VALIDATION_FAILED",
        entityType: "PaymentRecord",
        entityId: payment.id,
        metadata: { reason: "AMOUNT_OR_CURRENCY_MISMATCH", receivedCurrency: event.currency ?? null, receivedValue: String(event.value ?? "") },
      },
    });
    return res.status(409).json({ success: false, message: "Payment amount or currency did not match the invoice." });
  }

  const safeMetadata = {
    api_ref: apiRef,
    provider_state: state,
    provider_ref: typeof event.provider_ref === "string" ? event.provider_ref : null,
    mpesa_reference: typeof event.mpesa_reference === "string" ? event.mpesa_reference : null,
    failed_reason: typeof event.failed_reason === "string" ? event.failed_reason.slice(0, 300) : null,
  };

  if (state === "COMPLETE") {
    if (payment.status === "SUCCEEDED") return res.status(200).json({ success: true, duplicate: true });

    // Never activate a plan from a webhook payload alone. Reconcile the provider invoice
    // directly with IntaSend before changing the tenant's subscription.
    const secretKey = process.env.INTASEND_SECRET_KEY ?? "";
    if (!secretKey.startsWith("ISSecretKey_test_") && !secretKey.startsWith("ISSecretKey_live_")) {
      return res.status(503).json({ success: false, message: "Payment verification is temporarily unavailable." });
    }
    let verifiedInvoice: any;
    try {
      const verificationResponse = await fetch("https://api.intasend.com/api/v1/payment/status/", {
        method: "POST",
        headers: { Authorization: "Bearer " + secretKey, "Content-Type": "application/json" },
        body: JSON.stringify({ invoice_id: providerInvoiceId }),
        signal: AbortSignal.timeout(15000),
      });
      const verificationBody = await verificationResponse.json().catch(() => null);
      if (!verificationResponse.ok || !verificationBody?.invoice) {
        console.error("IntaSend payment verification failed", { status: verificationResponse.status });
        return res.status(503).json({ success: false, message: "Payment verification is temporarily unavailable. IntaSend will retry the webhook." });
      }
      verifiedInvoice = verificationBody.invoice;
    } catch (error) {
      console.error("IntaSend payment verification request failed", error);
      return res.status(503).json({ success: false, message: "Payment verification is temporarily unavailable. IntaSend will retry the webhook." });
    }
    if (
      verifiedInvoice.invoice_id !== providerInvoiceId ||
      verifiedInvoice.api_ref !== apiRef ||
      String(verifiedInvoice.state ?? "").toUpperCase() !== "COMPLETE" ||
      verifiedInvoice.currency !== payment.currency ||
      decimalToCents(verifiedInvoice.value) !== decimalToCents(payment.amount)
    ) {
      await prisma.auditLog.create({
        data: {
          organizationId: payment.organizationId,
          action: "INTASEND_PAYMENT_PROVIDER_VERIFICATION_FAILED",
          entityType: "PaymentRecord",
          entityId: payment.id,
          metadata: { providerInvoiceId, reason: "PROVIDER_STATUS_MISMATCH" },
        },
      });
      return res.status(409).json({ success: false, message: "IntaSend payment status did not match the expected invoice." });
    }

    await prisma.$transaction(async tx => {
      const paymentClaim = await tx.paymentRecord.updateMany({
        where: { id: payment.id, status: { not: "SUCCEEDED" } },
        data: {
          status: "SUCCEEDED",
          providerReference: providerInvoiceId,
          notes: "IntaSend confirmed payment completion.",
          metadata: safeMetadata,
        },
      });
      if (paymentClaim.count !== 1) return;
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
          },
        });
        await tx.auditLog.create({
          data: {
            organizationId: payment.organizationId,
            action: "INTASEND_PAYMENT_CONFIRMED",
            entityType: "Invoice",
            entityId: payment.invoiceId,
            metadata: { paymentId: payment.id, invoiceNumber: payment.invoice.invoiceNumber, providerInvoiceId, providerReference: safeMetadata.provider_ref },
          },
        });
      } else {
        await tx.auditLog.create({
          data: {
            organizationId: payment.organizationId,
            action: "INTASEND_OVERPAYMENT_REQUIRES_REVIEW",
            entityType: "Invoice",
            entityId: payment.invoiceId,
            metadata: { paymentId: payment.id, invoiceNumber: payment.invoice.invoiceNumber, providerInvoiceId },
          },
        });
      }
    });
    return res.status(200).json({ success: true, confirmed: true });
  }

  if (state === "FAILED" || state === "CANCELED") {
    if (payment.status !== "SUCCEEDED") {
      await prisma.paymentRecord.updateMany({
        where: { id: payment.id, status: { not: "SUCCEEDED" } },
        data: { status: "FAILED", providerReference: providerInvoiceId, notes: "IntaSend payment " + state.toLowerCase() + ".", metadata: safeMetadata },
      });
    }
    return res.status(200).json({ success: true, failed: true });
  }

  if (payment.status !== "SUCCEEDED") {
    await prisma.paymentRecord.updateMany({
      where: { id: payment.id, status: { not: "SUCCEEDED" } },
      data: { providerReference: providerInvoiceId, metadata: safeMetadata },
    });
  }
  return res.status(200).json({ success: true, pending: true });
}));

app.get("/api/platform/billing/invoices", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status.toUpperCase() : "";
  const invoices = await prisma.invoice.findMany({
    where: status && ["OPEN", "PAID", "VOID"].includes(status) ? { status: status as "OPEN" | "PAID" | "VOID" } : undefined,
    orderBy: { issueDate: "desc" }, take: 200,
    include: { organization: { select: { id: true, name: true, logoData: true, slug: true } }, payments: { orderBy: { createdAt: "desc" } } },
  });
  return res.json({ success: true, invoices: invoices.map(invoice => ({
    ...invoice, subtotal: invoice.subtotal.toString(), taxAmount: invoice.taxAmount.toString(), total: invoice.total.toString(),
    payments: invoice.payments.map(payment => ({ ...payment, amount: payment.amount.toString() })),
    status: invoice.status === "OPEN" && invoice.dueDate < new Date() ? "OVERDUE" : invoice.status,
  })) });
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
  const payment = await prisma.$transaction(async tx => {
    const created = await tx.paymentRecord.create({ data: {
      organizationId: invoice.organizationId, invoiceId: invoice.id, provider: "MANUAL",
      status: "SUCCEEDED", amount: invoice.total, currency: invoice.currency,
      providerReference: parsed.data.providerReference, notes: parsed.data.notes, recordedByAdminId: req.userId!,
    } });
    await tx.invoice.update({ where: { id: invoice.id }, data: { status: "PAID", paidAt: new Date() } });
    await tx.organizationSubscription.update({
      where: { id: invoice.subscriptionId },
      data: { planId: invoice.planId, billingInterval: invoice.billingInterval, status: "ACTIVE", currentPeriodStart: invoice.periodStart, currentPeriodEnd: invoice.periodEnd, canceledAt: null },
    });
    await tx.platformAuditLog.create({ data: {
      actorUserId: req.userId!, action: "MANUAL_PAYMENT_RECORDED", entityType: "INVOICE",
      entityId: invoice.id, reason: parsed.data.notes || "Manual payment verified by platform administrator.",
      metadata: { organizationId: invoice.organizationId, invoiceNumber: invoice.invoiceNumber, amount: invoice.total.toString(), reference: parsed.data.providerReference },
    } });
    return created;
  });
  return res.status(201).json({ success: true, payment: { ...payment, amount: payment.amount.toString() } });
}));

app.get("/api/plans", asyncRoute(async (_req, res) => {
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
    (subscription.status === "CANCELED" && (!subscription.currentPeriodEnd || subscription.currentPeriodEnd <= now)) ||
    (subscription.status === "ACTIVE" && !!subscription.currentPeriodEnd && subscription.currentPeriodEnd <= now);
  const featureAccess = Object.fromEntries(Object.entries(features).map(([key, value]) => [key, !expired && (subscription.isGrandfathered || featureValueEnabled(value))]));
  return res.json({ success: true, plan: { code: subscription.plan.code, name: subscription.plan.name }, status: subscription.status, isGrandfathered: subscription.isGrandfathered, features, featureAccess });
}));

app.get("/api/subscription", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "Only workspace owners and administrators can view subscription and usage details." });
  }
  const subscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: req.organizationId! },
    include: { plan: true },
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
  if (!preferences?.inAppNotifications) return res.json({ success: true, notifications: [], unreadCount: 0 });
  const enabledTypes = [
    ...(preferences.notifyLeaveUpdates ? ["LEAVE_REQUEST", "LEAVE_REVIEW"] : []),
    ...(preferences.notifyShiftUpdates ? ["SHIFT_SWAP_REQUEST", "SHIFT_SWAP_REVIEW", "SHIFT_ASSIGNED"] : []),
    ...(preferences.notifyDocumentUpdates ? ["EMPLOYEE_DOCUMENT"] : []),
    ...(preferences.notifyPeopleUpdates ? ["PERFORMANCE_REVIEW", "ONBOARDING_TASK"] : []),
    ...(preferences.notifyPayrollUpdates ? ["PAYROLL_STATEMENT"] : []),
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
  if (!pushConfigured) return;
  try {
    const preferences = await prisma.organization.findUnique({ where: { id: event.organizationId }, select: { inAppNotifications: true, notifyLeaveUpdates: true, notifyShiftUpdates: true, notifyDocumentUpdates: true, notifyPeopleUpdates: true, notifyPayrollUpdates: true } });
    if (!preferences?.inAppNotifications) return;
    const enabled =
      (["LEAVE_REQUEST", "LEAVE_REVIEW"].includes(event.type) && preferences.notifyLeaveUpdates) ||
      (["SHIFT_SWAP_REQUEST", "SHIFT_SWAP_REVIEW", "SHIFT_ASSIGNED"].includes(event.type) && preferences.notifyShiftUpdates) ||
      (event.type === "EMPLOYEE_DOCUMENT" && preferences.notifyDocumentUpdates) ||
      (["PERFORMANCE_REVIEW", "ONBOARDING_TASK"].includes(event.type) && preferences.notifyPeopleUpdates) ||
      (event.type === "PAYROLL_STATEMENT" && preferences.notifyPayrollUpdates);
    if (!enabled) return;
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
  } catch (error) { console.error("Could not dispatch workspace push notification:", error); }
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
  if (!parsed.success) return res.status(400).json({ success: false, message: "The new password must be at least 10 characters." });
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
  const reviews = await prisma.performanceReview.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}) },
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
  if (![ "OWNER", "ADMIN", "HR_MANAGER", "MANAGER" ].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "You do not have permission to view company assets." });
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
  const cases = await prisma.offboardingCase.findMany({
    where: { organizationId: req.organizationId! },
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

app.patch("/api/offboarding-tasks/:taskId", requireAuth, requireOrganization, requireFeature("offboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(req.role ?? "")) return res.status(403).json({ success: false, message: "Only HR and managers can update clearance tasks." });
  const parsed = offboardingTaskUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Select a valid task status." });
  const task = await prisma.offboardingTask.findFirst({ where: { id: req.params.taskId, offboardingCase: { organizationId: req.organizationId! } }, select: { id: true, caseId: true, status: true } });
  if (!task) return res.status(404).json({ success: false, message: "Clearance task not found." });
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
  const tasks = await prisma.onboardingTask.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}) },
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
    return task;
  });
  return res.json({ success: true, task: updated });
}));

app.delete("/api/onboarding-tasks/:taskId", requireAuth, requireOrganization, requireFeature("onboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "Only HR and managers can remove onboarding tasks." });
  }
  const task = await prisma.onboardingTask.findFirst({ where: { id: req.params.taskId, organizationId: req.organizationId! }, select: { id: true, title: true } });
  if (!task) return res.status(404).json({ success: false, message: "Onboarding task not found in this workspace." });
  await prisma.$transaction(async tx => {
    await tx.onboardingTask.delete({ where: { id: task.id } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ONBOARDING_TASK_DELETED", entityType: "OnboardingTask", entityId: task.id, metadata: { title: task.title } } });
  });
  return res.json({ success: true });
}));

app.get("/api/performance-goals", requireAuth, requireOrganization, requireFeature("performance", "basic"), asyncRoute(async (req, res) => {
  const goals = await prisma.performanceGoal.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}) },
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
  const employees = await prisma.employee.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { userId: req.userId! } : {}) },
    include: { user: { select: { id: true, profileImageData: true, memberships: { where: { organizationId: req.organizationId! }, select: { role: true } } } } },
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
      const offboarding = parsed.data.status === "TERMINATED" && !!existing.userId;
      const updated = await tx.employee.update({
        where: { id: existing.id },
        data: {
          ...parsed.data,
          ...(parsed.data.email ? { email: parsed.data.email.toLowerCase() } : {}),
          ...(offboarding ? { userId: null } : {}),
        },
      });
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


app.get("/api/leave-requests", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const ownEmployee = req.role === "EMPLOYEE"
    ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } })
    : null;
  if (!canManageAttendance(req.role) && req.role !== "EMPLOYEE") return res.status(403).json({ success: false, message: "You do not have permission to view leave requests." });
  const requests = await prisma.leaveRequest.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__no_employee_link__" } : {}) },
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
  const organization = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { timezone: true } });
  const today = currentDateInTimezone(organization?.timezone ?? "UTC");
  const date = req.query.date === undefined ? today : parseAttendanceDate(req.query.date);
  if (!date) return res.status(400).json({ success: false, message: "Date must use YYYY-MM-DD format." });
  const records = await prisma.attendance.findMany({
    where: { organizationId: req.organizationId!, date, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__no_employee_link__" } : {}) },
    include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true , user: { select: { profileImageData: true } } } } },
    orderBy: [{ checkInAt: "asc" }, { createdAt: "asc" }],
  });
  const totalEmployees = req.role === "EMPLOYEE" ? (ownEmployee ? 1 : 0) : await prisma.employee.count({ where: { organizationId: req.organizationId!, status: "ACTIVE" } });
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
  const now = new Date();
  const organization = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { timezone: true } });
  const date = currentDateInTimezone(organization?.timezone ?? "UTC");
  const assignedShift = await prisma.workShift.findFirst({ where: { organizationId: req.organizationId!, employeeId: employee.id, shiftDate: date, status: "SCHEDULED" }, orderBy: { startAt: "asc" }, select: { id: true, startAt: true } });
  const existing = await prisma.attendance.findUnique({ where: { employeeId_date: { employeeId: employee.id, date } } });
  if (existing?.checkInAt) return res.status(409).json({ success: false, message: "This employee has already been checked in today." });
  const record = existing
    ? await prisma.attendance.update({ where: { id: existing.id }, data: { checkInAt: now, note: parsed.data.note, workShiftId: assignedShift?.id ?? null } })
    : await prisma.attendance.create({ data: { organizationId: req.organizationId!, employeeId: employee.id, date, checkInAt: now, note: parsed.data.note, workShiftId: assignedShift?.id ?? null } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ATTENDANCE_CHECKED_IN", entityType: "Attendance", entityId: record.id, metadata: { employeeId: employee.id, workShiftId: assignedShift?.id ?? null } } });
  return res.status(201).json({ success: true, record, assignedShiftId: assignedShift?.id ?? null, scheduledStartAt: assignedShift?.startAt ?? null });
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
  const organization = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { timezone: true } });
  const date = currentDateInTimezone(organization?.timezone ?? "UTC");
  const existing = await prisma.attendance.findUnique({ where: { employeeId_date: { employeeId: employee.id, date } } });
  if (!existing?.checkInAt) return res.status(409).json({ success: false, message: "This employee has not been checked in today." });
  if (existing.checkOutAt) return res.status(409).json({ success: false, message: "This employee has already been checked out today." });
  const now = new Date();
  const record = await prisma.attendance.update({ where: { id: existing.id }, data: { checkOutAt: now, ...(parsed.data.note ? { note: parsed.data.note } : {}) } });
  if (existing.workShiftId) await prisma.workShift.updateMany({ where: { id: existing.workShiftId, organizationId: req.organizationId!, status: "SCHEDULED" }, data: { status: "COMPLETED" } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ATTENDANCE_CHECKED_OUT", entityType: "Attendance", entityId: record.id, metadata: { employeeId: employee.id } } });
  return res.json({ success: true, record });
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
  if (req.role === "EMPLOYEE") return res.status(403).json({ success: false, message: "Department directory access is not available to employee accounts." });
  const departments = await prisma.department.findMany({
    where: { organizationId: req.organizationId! },
    include: { headEmployee: { select: { id: true, name: true, jobTitle: true, email: true, user: { select: { profileImageData: true } } } } },
    orderBy: { name: "asc" },
  });
  const employees = await prisma.employee.findMany({
    where: { organizationId: req.organizationId! },
    select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true, user: { select: { profileImageData: true } } },
    orderBy: { name: "asc" },
  });
  return res.json({ success: true, departments: departments.map((department) => ({
    ...department,
    employees: employees.filter((employee) => employee.department.toLowerCase() === department.name.toLowerCase()),
    employeeCount: employees.filter((employee) => employee.department.toLowerCase() === department.name.toLowerCase()).length,
  })) });
}));

app.post("/api/departments", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to create departments." });
  }
  const parsed = departmentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the department details." });
  if (parsed.data.headEmployeeId) {
    const head = await prisma.employee.findFirst({ where: { id: parsed.data.headEmployeeId, organizationId: req.organizationId! }, select: { id: true, department: true } });
    if (!head) return res.status(400).json({ success: false, message: "The selected department head is not in this workspace." });
    if (head.department.toLowerCase() !== parsed.data.name.toLowerCase()) {
      return res.status(400).json({ success: false, message: "The department head must be assigned to this department first." });
    }
  }
  try {
    const department = await prisma.$transaction(async (tx) => {
      const created = await tx.department.create({ data: {
        organizationId: req.organizationId!, name: parsed.data.name, description: parsed.data.description,
        headEmployeeId: parsed.data.headEmployeeId ?? null,
      }, include: { headEmployee: { select: { id: true, name: true, jobTitle: true, email: true } } } });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "DEPARTMENT_CREATED", entityType: "Department", entityId: created.id } });
      return created;
    });
    return res.status(201).json({ success: true, department });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "A department with this name already exists in this workspace." });
    }
    throw error;
  }
}));

app.patch("/api/departments/:departmentId", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to update departments." });
  }
  const parsed = departmentUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the department details." });
  const existing = await prisma.department.findFirst({ where: { id: req.params.departmentId, organizationId: req.organizationId! }, select: { id: true, name: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Department not found in this workspace." });
  if (parsed.data.headEmployeeId) {
    const head = await prisma.employee.findFirst({ where: { id: parsed.data.headEmployeeId, organizationId: req.organizationId! }, select: { id: true, department: true } });
    if (!head) return res.status(400).json({ success: false, message: "The selected department head is not in this workspace." });
    if (head.department.toLowerCase() !== existing.name.toLowerCase()) {
      return res.status(400).json({ success: false, message: "The department head must be assigned to this department first." });
    }
  }
  try {
    const department = await prisma.$transaction(async (tx) => {
      const nextName = parsed.data.name;
      if (nextName && nextName.toLowerCase() !== existing.name.toLowerCase()) {
        await tx.employee.updateMany({
          where: { organizationId: req.organizationId!, department: existing.name },
          data: { department: nextName },
        });
      }
      const updated = await tx.department.update({
        where: { id: existing.id }, data: parsed.data,
        include: { headEmployee: { select: { id: true, name: true, jobTitle: true, email: true } } },
      });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "DEPARTMENT_UPDATED", entityType: "Department", entityId: updated.id, metadata: parsed.data } });
      return updated;
    });
    return res.json({ success: true, department });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "A department with this name already exists in this workspace." });
    }
    throw error;
  }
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
  return res.status(201).json({
    success: true,
    invitation: { id: invitation.id, email: invitation.email, expiresAt: invitation.expiresAt, url: frontend ? `${frontend}/accept-invitation?token=${token}` : null },
  });
}));

app.post("/api/auth/accept-invitation", authLimiter, asyncRoute(async (req, res) => {
  const parsed = invitationAcceptSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the invitation details and password. Passwords must be at least 10 characters." });
  const invitation = await prisma.employeeInvitation.findUnique({ where: { tokenHash: hashToken(parsed.data.token) }, include: { employee: true, organization: true } });
  if (!invitation || invitation.acceptedAt || invitation.expiresAt <= new Date()) return res.status(400).json({ success: false, message: "This invitation is invalid, expired, or already used." });
  if (invitation.organization.isSuspended) return res.status(403).json({ success: false, code: "ORGANIZATION_SUSPENDED", message: "This workspace has been suspended. Contact Nexora support." });
  if (invitation.employee.email.toLowerCase() !== invitation.email.toLowerCase()) return res.status(400).json({ success: false, message: "The employee email has changed. Ask an administrator to issue a new invitation." });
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
        where: { id: invitation.employeeId, organizationId: invitation.organizationId, userId: null },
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
        where: { id: invitation.employeeId, organizationId: invitation.organizationId, userId: null },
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
  if (req.role !== "OWNER" && ["ADMIN", "HR_MANAGER"].includes(parsed.data.role)) {
    return res.status(403).json({ success: false, message: "Only the workspace owner can assign administrator or HR manager roles." });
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
  if (req.role !== "OWNER" && ["ADMIN", "HR_MANAGER"].includes(currentMembership.role)) {
    return res.status(403).json({ success: false, message: "Only the workspace owner can change administrator or HR manager accounts." });
  }
  await prisma.$transaction(async (tx) => {
    await tx.membership.update({
      where: { userId_organizationId: { userId: employee.userId!, organizationId: req.organizationId! } },
      data: { role: parsed.data.role },
    });
    await tx.auditLog.create({
      data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_ROLE_UPDATED", entityType: "Employee", entityId: employee.id, metadata: { role: parsed.data.role } },
    });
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
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const yearEnd = new Date(Date.UTC(year + 1, 0, 1));
  const [employees, policies, holidays, approved, pending] = await Promise.all([
    prisma.employee.findMany({ where: { organizationId: req.organizationId!, status: "ACTIVE", ...(req.role === "EMPLOYEE" ? { id: ownEmployee!.id } : {}) }, select: { id: true, name: true, email: true, jobTitle: true, department: true } }),
    prisma.leavePolicy.findMany({ where: { organizationId: req.organizationId! }, orderBy: { type: "asc" } }),
    prisma.publicHoliday.findMany({ where: { organizationId: req.organizationId!, date: { gte: yearStart, lt: yearEnd } }, select: { date: true } }),
    prisma.leaveRequest.findMany({ where: { organizationId: req.organizationId!, status: "APPROVED", startDate: { lt: yearEnd }, endDate: { gte: yearStart }, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee!.id } : {}) }, select: { employeeId: true, type: true, startDate: true, endDate: true } }),
    prisma.leaveRequest.findMany({ where: { organizationId: req.organizationId!, status: "PENDING", startDate: { lt: yearEnd }, endDate: { gte: yearStart }, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee!.id } : {}) }, select: { employeeId: true, type: true, startDate: true, endDate: true } }),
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

app.get("/api/payroll-runs", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to view payroll runs." });
  }
  const runs = await prisma.payrollRun.findMany({
    where: { organizationId: req.organizationId! },
    include: { items: { include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } }, orderBy: { employee: { name: "asc" } } } },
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
      create: { payrollRunId: run.id, employeeId: employee.id, grossPay: parsed.data.grossPay, deductions: parsed.data.deductions, netPay, notes: parsed.data.notes },
      update: { grossPay: parsed.data.grossPay, deductions: parsed.data.deductions, netPay, notes: parsed.data.notes },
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
  if (outcome.kind === "empty") return res.status(409).json({ success: false, message: "Add at least one employee payroll item before approval." });
  await Promise.all(outcome.run.items.flatMap((item) => item.employee.userId ? [sendPushToUser({ organizationId: req.organizationId!, userId: item.employee.userId, type: "PAYROLL_STATEMENT", title: "New payroll statement available", message: "Your approved payroll statement for " + outcome.run.periodStart.toISOString().slice(0, 10) + " to " + outcome.run.periodEnd.toISOString().slice(0, 10) + " is now available.", href: "Overview" })] : []));
  return res.json({ success: true, run: outcome.run });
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
  return res.json({ success: true, applications });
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

app.patch("/api/recruitment/applications/:applicationId", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!canManageRecruitment(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to update applicants." });
  const parsed = jobApplicationUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide a valid applicant stage or notes update." });
  const existing = await prisma.jobApplication.findFirst({ where: { id: req.params.applicationId, organizationId: req.organizationId! }, select: { id: true, stage: true, jobId: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Applicant not found in this workspace." });
  const application = await prisma.jobApplication.update({
    where: { id: existing.id },
    data: { ...(parsed.data.stage !== undefined ? { stage: parsed.data.stage } : {}), ...(parsed.data.notes !== undefined ? { notes: parsed.data.notes } : {}) },
    include: { job: { select: { id: true, title: true, department: true, status: true } } },
  });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "RECRUITMENT_APPLICATION_UPDATED", entityType: "JobApplication", entityId: application.id, metadata: { jobId: existing.jobId, previousStage: existing.stage, stage: application.stage } } });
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
  const shifts = await prisma.workShift.findMany({
    where: { organizationId: req.organizationId!, shiftDate: { gte: from, lte: to }, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__none__" } : {}) },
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
  const existing = await prisma.workShift.findFirst({ where: { id: req.params.shiftId, organizationId: req.organizationId! }, select: { id: true, status: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Shift not found in this workspace." });
  const shift = await prisma.workShift.update({ where: { id: existing.id }, data: { status: parsed.data.status }, include: { employee: { select: { id: true, name: true, department: true , user: { select: { profileImageData: true } } } }, template: { select: { id: true, name: true, color: true } } } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "SHIFT_STATUS_UPDATED", entityType: "WorkShift", entityId: shift.id, metadata: { from: existing.status, to: shift.status } } });
  return res.json({ success: true, shift });
}));


const shiftSwapSchema = z.object({ shiftId: z.string().min(1), note: z.string().trim().max(1000).default("") });
app.get("/api/shift-swaps", requireAuth, requireOrganization, requireFeature("shiftScheduling", "advanced"), asyncRoute(async (req, res) => {
  const own = req.role === "EMPLOYEE" ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } }) : null;
  const requests = await prisma.shiftSwapRequest.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { OR: [{ requesterEmployeeId: own?.id ?? "__none__" }, { targetEmployeeId: own?.id ?? "__none__" }] } : {}) },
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
  const timesheets = await prisma.timesheet.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__none__" } : {}) },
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
  if (existing.status !== "SUBMITTED") return res.status(409).json({ success: false, message: "Only submitted timesheets can be reviewed." });
  const timesheet = await prisma.timesheet.update({ where: { id: existing.id }, data: { status: parsed.data.status, reviewNote: parsed.data.reviewNote, reviewedById: req.userId!, reviewedAt: new Date() }, include: { employee: { select: { id: true, name: true , user: { select: { profileImageData: true } } } } } });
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
});
const supportTicketLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });

app.post("/api/support/tickets", supportTicketLimiter, asyncRoute(async (req, res) => {
  const parsed = supportTicketSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the support request and try again." });
  const reference = `NX-${Date.now().toString(36).toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`;
  const ticket = await prisma.supportTicket.create({ data: { ...parsed.data, reference } });
  return res.status(201).json({ success: true, ticket: { reference: ticket.reference, createdAt: ticket.createdAt } });
}));

app.get("/api/platform/support/tickets", requireAuth, requirePlatformAdmin, asyncRoute(async (_req, res) => {
  const tickets = await prisma.supportTicket.findMany({ orderBy: { createdAt: "desc" }, take: 200 });
  return res.json({ success: true, tickets });
}));

app.patch("/api/platform/support/tickets/:ticketId", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = z.object({ status: z.enum(["OPEN", "IN_PROGRESS", "RESOLVED"]) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid ticket status." });
  const ticket = await prisma.supportTicket.updateMany({ where: { id: req.params.ticketId }, data: { status: parsed.data.status } });
  if (!ticket.count) return res.status(404).json({ success: false, message: "Support ticket not found." });
  return res.json({ success: true });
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
if (process.env.NODE_ENV !== "test") {
  server = app.listen(PORT, () => console.log(`Nexora API listening on port ${PORT}`));
}
async function shutdown() {
  if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  await prisma.$disconnect();
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
, requireAuth, requireOrganization, asyncRoute(async (req, res) => {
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

  if (metadata.provider === "PAYSTACK") {
    if (!payment.providerReference) return res.status(409).json({ success: false, code: "PAYMENT_REFERENCE_MISSING", message: "Paystack has not returned a transaction reference. Do not retry; support review is required." });
    const verification = await verifyPaystackTransaction(payment.providerReference);
    if (!verification.configured) return res.status(503).json({ success: false, message: "Paystack test credentials are not configured on the server." });
    if (!verification.response?.ok || verification.body?.status !== true) {
      return res.status(503).json({ success: false, message: "Paystack could not verify this transaction right now. The payment remains pending." });
    }
    const result = await settlePaystackPayment({ ...payment, invoice }, verification.body, req.userId);
    if (result.confirmed) return res.json({ success: true, state: result.state, confirmed: true });
    if (result.failed) return res.json({ success: true, state: result.state, failed: true });
    if (result.mismatch) return res.status(409).json({ success: false, state: result.state, message: "Paystack transaction details did not match this invoice. Support review is required." });
    return res.json({ success: true, state: result.state, pending: true });
  }

  return res.status(409).json({
    success: false,
    code: "LEGACY_PROVIDER_RECONCILIATION_REQUIRED",
    message: "This pending payment belongs to the previous IntaSend integration. Do not retry or mark it failed. Nexora support must reconcile it directly with IntaSend before another M-Pesa attempt.",
  });
}));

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
  if (subscription.status === "CANCELED" || subscription.status === "EXPIRED") return res.status(409).json({ success: false, message: "An invoice cannot be generated for a canceled or expired subscription." });

  const targetPlan = request.data.planId
    ? await prisma.subscriptionPlan.findFirst({ where: { id: request.data.planId, isActive: true } })
    : subscription.plan;
  if (!targetPlan) return res.status(404).json({ success: false, message: "The selected subscription plan is unavailable." });
  if (targetPlan.sortOrder < subscription.plan.sortOrder) {
    return res.status(409).json({ success: false, code: "DOWNGRADE_REQUIRES_REVIEW", message: "Plan downgrades require a review by Nexora support so employee capacity and existing features are not interrupted." });
  }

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
  const cycleDays = billingInterval === "YEARLY" ? 365 : 30;
  const isPlanChange = targetPlan.id !== subscription.planId;
  const periodStart = isPlanChange
    ? now
    : subscription.currentPeriodEnd && subscription.currentPeriodEnd > now
      ? subscription.currentPeriodEnd
      : now;
  const periodEnd = new Date(periodStart.getTime() + cycleDays * 24 * 60 * 60 * 1000);
  const existing = await prisma.invoice.findUnique({
    where: { organizationId_periodStart_periodEnd: { organizationId: req.organizationId!, periodStart, periodEnd } },
    include: { payments: true },
  });
  if (existing) return res.json({ success: true, invoice: { ...existing, subtotal: existing.subtotal.toString(), taxAmount: existing.taxAmount.toString(), total: existing.total.toString(), payments: existing.payments.map(payment => ({ ...payment, amount: payment.amount.toString() })) }, existing: true });

  const invoice = await prisma.invoice.create({
    data: {
      organizationId: req.organizationId!, subscriptionId: subscription.id, planId: targetPlan.id, billingInterval,
      invoiceNumber: `NX-${now.toISOString().slice(0,10).replace(/-/g,"")}-${randomUUID().slice(0,8).toUpperCase()}`,
      currency: targetPlan.currency, subtotal: amount, taxAmount: 0, total: amount,
      description: `${targetPlan.name} ${billingInterval.toLowerCase()} subscription${isPlanChange ? " upgrade" : " renewal"}`,
      lineItems: [{ description: `${targetPlan.name} plan — ${billingInterval.toLowerCase()}`, quantity: 1, unitPrice: amount.toString(), total: amount.toString() }],
      billingSnapshot: { legalName: profile.legalName, billingEmail: profile.billingEmail, billingPhone: profile.billingPhone, address: profile.address, taxPin: profile.taxPin, billingContactName: profile.billingContactName },
      periodStart, periodEnd, issueDate: now, dueDate: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    },
  });
  await prisma.auditLog.create({ data: {
    organizationId: req.organizationId!, userId: req.userId!, action: isPlanChange ? "PLAN_UPGRADE_INVOICE_ISSUED" : "INVOICE_ISSUED",
    entityType: "Invoice", entityId: invoice.id,
    metadata: { invoiceNumber: invoice.invoiceNumber, planCode: targetPlan.code, billingInterval, total: invoice.total.toString(), currency: invoice.currency },
  } });
  return res.status(201).json({ success: true, invoice: { ...invoice, subtotal: invoice.subtotal.toString(), taxAmount: invoice.taxAmount.toString(), total: invoice.total.toString() } });
}));


const intasendMpesaSchema = z.object({
  phoneNumber: z.string().trim().regex(/^(?:254[17]\d{8}|0[17]\d{8})$/, "Enter a valid Kenyan M-Pesa number, e.g. 0712345678 or 254712345678."),
});

function normalizeKenyanPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  return digits.startsWith("0") ? "254" + digits.slice(1) : digits;
}

function decimalToCents(value: unknown) {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) : NaN;
}

app.post("/api/billing/invoices/:id/pay/mpesa", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can initiate subscription payments." });
  const parsed = intasendMpesaSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Enter a valid Kenyan M-Pesa number." });

  const secretKey = process.env.INTASEND_SECRET_KEY ?? "";
  if (!secretKey.startsWith("ISSecretKey_test_") && !secretKey.startsWith("ISSecretKey_live_")) {
    return res.status(503).json({ success: false, code: "INTASEND_NOT_CONFIGURED", message: "IntaSend payment credentials are missing or invalid. Please contact Nexora support." });
  }

  const invoice = await prisma.invoice.findFirst({
    where: { id: req.params.id, organizationId: req.organizationId! },
  });
  if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found in this workspace." });
  if (invoice.status === "PAID" || invoice.status === "VOID") return res.status(409).json({ success: false, message: "This invoice is already settled or void." });
  if (invoice.currency !== "KES") return res.status(400).json({ success: false, message: "M-Pesa payments are currently available for KES invoices only." });

  const amount = Number(invoice.total);
  if (!Number.isSafeInteger(amount) || amount < 1) {
    return res.status(400).json({ success: false, message: "This invoice amount cannot be collected through M-Pesa STK Push. Contact Nexora support." });
  }

  const phoneNumber = normalizeKenyanPhone(parsed.data.phoneNumber);
  const apiRef = "NEXORA-" + invoice.id + "-" + randomUUID().replace(/-/g, "").slice(0, 12);

  // Reserve the attempt before making the external request. The transaction-level
  // advisory lock serializes concurrent requests across all API instances.
  const reservation = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${invoice.id})) IS NULL AS locked`;
    const existing = await tx.paymentRecord.findFirst({
      where: { invoiceId: invoice.id, provider: "MPESA", status: "PENDING" },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (existing) return { created: false as const, paymentId: existing.id };

    const payment = await tx.paymentRecord.create({
      data: {
        organizationId: invoice.organizationId,
        invoiceId: invoice.id,
        provider: "MPESA",
        status: "PENDING",
        amount: invoice.total,
        currency: invoice.currency,
        notes: "IntaSend M-Pesa payment attempt reserved; provider response pending.",
        metadata: { api_ref: apiRef, provider_state: "INITIATING", phone_last4: phoneNumber.slice(-4) },
      },
    });
    await tx.auditLog.create({
      data: {
        organizationId: invoice.organizationId,
        userId: req.userId!,
        action: "INTASEND_MPESA_PAYMENT_INITIATING",
        entityType: "Invoice",
        entityId: invoice.id,
        metadata: { invoiceNumber: invoice.invoiceNumber, paymentId: payment.id },
      },
    });
    return { created: true as const, paymentId: payment.id };
  });

  if (!reservation.created) {
    console.info("INTASEND_PAYMENT_DUPLICATE_BLOCKED", { invoiceId: invoice.id, paymentId: reservation.paymentId });
    return res.status(409).json({
      success: false,
      code: "PAYMENT_ALREADY_PENDING",
      message: "A M-Pesa payment request for this invoice is already pending or being reconciled. Check the existing prompt or contact support before trying again.",
    });
  }

  let providerResponse: any;
  let providerHttpStatus = 0;
  try {
    const response = await fetch("https://api.intasend.com/api/v1/payment/mpesa-stk-push/", {
      method: "POST",
      headers: { Authorization: "Bearer " + secretKey, "Content-Type": "application/json" },
      body: JSON.stringify({ amount, phone_number: phoneNumber, api_ref: apiRef }),
      signal: AbortSignal.timeout(20000),
    });
    providerHttpStatus = response.status;
    providerResponse = await response.json().catch(() => null);
  } catch (error) {
    // Network timeouts are ambiguous: IntaSend may have accepted the request.
    // Leave the reservation pending so a retry cannot accidentally charge twice.
    await prisma.paymentRecord.update({
      where: { id: reservation.paymentId },
      data: { notes: "IntaSend response was not received; payment status is unknown and requires reconciliation." },
    });
    console.error("INTASEND_STK_STATUS_UNKNOWN", { paymentId: reservation.paymentId, errorName: error instanceof Error ? error.name : "unknown" });
    return res.status(503).json({
      success: false,
      code: "PAYMENT_STATUS_UNKNOWN",
      message: "We could not confirm whether IntaSend received the request. Do not retry yet; contact support so the attempt can be reconciled safely.",
    });
  }

  if (providerHttpStatus < 200 || providerHttpStatus >= 300) {
    await prisma.paymentRecord.update({
      where: { id: reservation.paymentId },
      data: {
        status: "FAILED",
        notes: "IntaSend rejected the M-Pesa payment request.",
        metadata: { api_ref: apiRef, provider_state: "INITIATION_FAILED", phone_last4: phoneNumber.slice(-4) },
      },
    });
    console.error("INTASEND_STK_REQUEST_FAILED", { paymentId: reservation.paymentId, httpStatus: providerHttpStatus, providerCode: providerResponse?.code ?? null });
    return res.status(502).json({ success: false, message: "IntaSend could not start the M-Pesa request. Check the phone number and try again." });
  }

  const providerInvoiceId = typeof providerResponse?.invoice?.invoice_id === "string" ? providerResponse.invoice.invoice_id : "";
  if (!providerInvoiceId) {
    // A malformed success response is not proof that the provider rejected it.
    await prisma.paymentRecord.update({
      where: { id: reservation.paymentId },
      data: { notes: "IntaSend returned an incomplete response; payment status is unknown and requires reconciliation." },
    });
    console.error("INTASEND_STK_RESPONSE_INCOMPLETE", { paymentId: reservation.paymentId, httpStatus: providerHttpStatus });
    return res.status(503).json({
      success: false,
      code: "PAYMENT_STATUS_UNKNOWN",
      message: "IntaSend did not return a verifiable payment reference. Do not retry yet; contact support for reconciliation.",
    });
  }

  const linked = await prisma.paymentRecord.updateMany({
    where: { id: reservation.paymentId, status: { not: "SUCCEEDED" }, OR: [{ providerReference: null }, { providerReference: providerInvoiceId }] },
    data: {
      providerReference: providerInvoiceId,
      notes: "IntaSend M-Pesa STK Push initiated.",
      metadata: {
        api_ref: apiRef,
        provider_state: String(providerResponse.invoice.state ?? "PENDING"),
        phone_last4: phoneNumber.slice(-4),
      },
    },
  });
  const payment = await prisma.paymentRecord.findUnique({ where: { id: reservation.paymentId } });
  if (linked.count !== 1 && !(payment?.status === "SUCCEEDED" && payment.providerReference === providerInvoiceId)) {
    console.error("INTASEND_PAYMENT_REFERENCE_LINK_FAILED", { paymentId: reservation.paymentId });
    return res.status(503).json({ success: false, code: "PAYMENT_RECONCILIATION_REQUIRED", message: "The payment request was sent but could not be safely linked. Contact support before retrying." });
  }
  console.info("INTASEND_STK_REQUEST_ACCEPTED", { paymentId: reservation.paymentId, invoiceId: invoice.id, providerState: String(providerResponse.invoice.state ?? "PENDING") });
  return res.status(201).json({
    success: true,
    message: "M-Pesa payment prompt sent. Complete the request on your phone; Nexora will update the invoice after provider confirmation.",
    payment: { id: payment!.id, status: payment!.status, provider: payment!.provider, phoneLast4: phoneNumber.slice(-4) },
  });
}));

app.post("/api/billing/invoices/:id/pay/paystack", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!canManageBilling(req.role)) return res.status(403).json({ success: false, message: "Only workspace owners and administrators can initiate subscription payments." });
  const parsed = intasendMpesaSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message ?? "Enter a valid Kenyan M-Pesa number." });

  const secretKey = process.env.PAYSTACK_SECRET_KEY ?? "";
  if (!secretKey.startsWith("sk_test_") && !secretKey.startsWith("sk_live_")) {
    return res.status(503).json({ success: false, code: "PAYSTACK_NOT_CONFIGURED", message: "Paystack payment credentials are missing or invalid. Please contact Nexora support." });
  }
  const invoice = await prisma.invoice.findFirst({ where: { id: req.params.id, organizationId: req.organizationId! } });
  if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found in this workspace." });
  if (invoice.status === "PAID" || invoice.status === "VOID") return res.status(409).json({ success: false, message: "This invoice is already settled or void." });
  if (invoice.currency !== "KES") return res.status(400).json({ success: false, message: "M-Pesa payments are available for KES invoices only." });

  const amountSubunit = decimalToCents(invoice.total);
  if (!Number.isSafeInteger(amountSubunit) || amountSubunit < 1) {
    return res.status(400).json({ success: false, message: "This invoice amount cannot be collected through M-Pesa. Contact Nexora support." });
  }
  const phoneNumber = "+" + normalizeKenyanPhone(parsed.data.phoneNumber);
  const snapshot = invoice.billingSnapshot && typeof invoice.billingSnapshot === "object" ? invoice.billingSnapshot as Record<string, unknown> : {};
  const billingEmail = typeof snapshot.billingEmail === "string" ? snapshot.billingEmail.trim() : "";
  if (!billingEmail) return res.status(400).json({ success: false, message: "Add a valid billing email to the company billing profile before paying." });
  const reference = "NX" + randomUUID().replace(/-/g, "").toUpperCase();

  const reservation = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${invoice.id})) IS NULL AS locked`;
    const existing = await tx.paymentRecord.findFirst({
      where: { invoiceId: invoice.id, provider: "MPESA", status: "PENDING" },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (existing) return { created: false as const, paymentId: existing.id };
    const payment = await tx.paymentRecord.create({
      data: {
        organizationId: invoice.organizationId,
        invoiceId: invoice.id,
        provider: "MPESA",
        status: "PENDING",
        amount: invoice.total,
        currency: invoice.currency,
        providerReference: reference,
        notes: "Paystack M-Pesa charge reserved; provider response pending.",
        metadata: { provider: "PAYSTACK", paystack_reference: reference, provider_state: "INITIATING", phone_last4: phoneNumber.slice(-4) },
      },
    });
    await tx.auditLog.create({
      data: {
        organizationId: invoice.organizationId,
        userId: req.userId!,
        action: "PAYSTACK_MPESA_PAYMENT_INITIATING",
        entityType: "Invoice",
        entityId: invoice.id,
        metadata: { invoiceNumber: invoice.invoiceNumber, paymentId: payment.id, reference },
      },
    });
    return { created: true as const, paymentId: payment.id };
  });
  if (!reservation.created) return res.status(409).json({
    success: false, code: "PAYMENT_ALREADY_PENDING",
    message: "A M-Pesa payment attempt is already pending for this invoice. Check its status before starting another payment.",
  });

  let providerResponse: any;
  let providerHttpStatus = 0;
  try {
    const response = await fetch("https://api.paystack.co/charge", {
      method: "POST",
      headers: { Authorization: "Bearer " + secretKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: amountSubunit,
        email: billingEmail,
        currency: "KES",
        reference,
        mobile_money: { phone: phoneNumber, provider: "mpesa" },
      }),
      signal: AbortSignal.timeout(20000),
    });
    providerHttpStatus = response.status;
    providerResponse = await response.json().catch(() => null);
  } catch (error) {
    await prisma.paymentRecord.update({
      where: { id: reservation.paymentId },
      data: { notes: "Paystack response was not received; payment status is unknown. Reconcile before retrying." },
    });
    console.error("PAYSTACK_STK_STATUS_UNKNOWN", { paymentId: reservation.paymentId, errorName: error instanceof Error ? error.name : "unknown" });
    return res.status(503).json({ success: false, code: "PAYMENT_STATUS_UNKNOWN", message: "We could not confirm whether Paystack received the request. Do not retry yet; check the invoice status first." });
  }

  const returnedReference = typeof providerResponse?.data?.reference === "string" ? providerResponse.data.reference : "";
  if (providerHttpStatus < 200 || providerHttpStatus >= 300 || providerResponse?.status !== true) {
    await prisma.paymentRecord.update({
      where: { id: reservation.paymentId },
      data: { status: "FAILED", notes: "Paystack rejected the M-Pesa charge request.", metadata: { provider: "PAYSTACK", paystack_reference: reference, provider_state: "INITIATION_FAILED", phone_last4: phoneNumber.slice(-4) } },
    });
    console.error("PAYSTACK_STK_REQUEST_FAILED", { paymentId: reservation.paymentId, httpStatus: providerHttpStatus });
    return res.status(502).json({ success: false, message: providerResponse?.message || "Paystack could not start the M-Pesa payment. Check the number and try again." });
  }
  if (returnedReference !== reference || !["pay_offline", "pending", "success"].includes(String(providerResponse?.data?.status ?? "").toLowerCase())) {
    await prisma.paymentRecord.update({
      where: { id: reservation.paymentId },
      data: { notes: "Paystack returned an unexpected response; transaction requires verification before retrying.", providerReference: returnedReference || null },
    });
    return res.status(503).json({ success: false, code: "PAYMENT_STATUS_UNKNOWN", message: "Paystack returned an incomplete payment response. Do not retry until the transaction is checked." });
  }

  await prisma.paymentRecord.update({
    where: { id: reservation.paymentId },
    data: {
      providerReference: reference,
      notes: "Paystack M-Pesa STK request initiated. Awaiting customer authorization and verified webhook.",
      metadata: { provider: "PAYSTACK", paystack_reference: reference, provider_state: String(providerResponse.data.status), phone_last4: phoneNumber.slice(-4) },
    },
  });
  return res.status(201).json({
    success: true,
    message: providerResponse.data.display_text || "Paystack M-Pesa prompt initiated. Complete the request on your phone; Nexora will update the invoice after verified confirmation.",
    payment: { id: reservation.paymentId, status: "PENDING", provider: "MPESA", phoneLast4: phoneNumber.slice(-4), reference },
  });
}));


app.post("/api/webhooks/paystack", asyncRoute(async (req, res) => {
  const secretKey = process.env.PAYSTACK_SECRET_KEY ?? "";
  const signature = req.header("x-paystack-signature") ?? "";
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if ((!secretKey.startsWith("sk_test_") && !secretKey.startsWith("sk_live_")) || !rawBody || !/^[0-9a-f]{128}$/i.test(signature)) {
    return res.status(401).json({ success: false, message: "Invalid Paystack webhook signature." });
  }
  const expected = createHmac("sha512", secretKey).update(rawBody).digest("hex");
  const supplied = Buffer.from(signature, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  if (supplied.length !== expectedBuffer.length || !timingSafeEqual(expectedBuffer, supplied)) {
    return res.status(401).json({ success: false, message: "Invalid Paystack webhook signature." });
  }

  const event = req.body as Record<string, any>;
  if (event.event !== "charge.success") return res.status(200).json({ success: true, ignored: true });
  const reference = typeof event.data?.reference === "string" ? event.data.reference : "";
  if (!reference) return res.status(400).json({ success: false, message: "Paystack event has no transaction reference." });
  const payment = await prisma.paymentRecord.findFirst({
    where: { provider: "MPESA", providerReference: reference },
    include: { invoice: true },
  });
  if (!payment) return res.status(503).json({ success: false, message: "Payment attempt is not yet linked. Paystack may retry this webhook." });
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {};
  if (metadata.provider !== "PAYSTACK" || metadata.paystack_reference !== reference) {
    return res.status(409).json({ success: false, message: "Paystack reference does not match the recorded payment." });
  }
  if (payment.status === "SUCCEEDED") return res.status(200).json({ success: true, duplicate: true });

  const verification = await verifyPaystackTransaction(reference);
  if (!verification.configured || !verification.response?.ok || verification.body?.status !== true) {
    return res.status(503).json({ success: false, message: "Paystack transaction verification is temporarily unavailable. Please retry the webhook." });
  }
  const result = await settlePaystackPayment(payment, verification.body);
  if (result.confirmed) return res.status(200).json({ success: true, confirmed: true });
  if (result.mismatch) return res.status(409).json({ success: false, message: "Verified Paystack transaction does not match the Nexora invoice." });
  return res.status(200).json({ success: true, pending: true, state: result.state });
}));

app.post("/api/webhooks/intasend", asyncRoute(async (req, res) => {
  const expectedChallenge = process.env.INTASEND_WEBHOOK_CHALLENGE ?? "";
  const suppliedChallenge = typeof req.body?.challenge === "string" ? req.body.challenge : "";
  if (expectedChallenge.length < 32 || suppliedChallenge.length !== expectedChallenge.length) {
    return res.status(401).json({ success: false, message: "Invalid webhook challenge." });
  }
  const expected = Buffer.from(expectedChallenge);
  const supplied = Buffer.from(suppliedChallenge);
  if (!timingSafeEqual(expected, supplied)) return res.status(401).json({ success: false, message: "Invalid webhook challenge." });

  const event = req.body as Record<string, unknown>;
  if (event.topic !== "collection_event") return res.status(200).json({ success: true, ignored: true });
  const providerInvoiceId = typeof event.invoice_id === "string" ? event.invoice_id : "";
  const apiRef = typeof event.api_ref === "string" ? event.api_ref : "";
  const state = typeof event.state === "string" ? event.state.toUpperCase() : "";
  if (!providerInvoiceId || !apiRef || !state) return res.status(400).json({ success: false, message: "Incomplete collection event." });

  const payment = await prisma.paymentRecord.findFirst({
    where: { provider: "MPESA", OR: [
      { providerReference: providerInvoiceId },
      { metadata: { path: ["api_ref"], equals: apiRef } },
    ] },
    include: { invoice: true },
  });
  if (!payment) {
    // STK Push can complete quickly enough for the webhook to arrive before the
    // payment record is committed. Ask IntaSend to retry Nexora references so
    // the event is reconciled after the initiating request finishes persisting.
    if (apiRef.startsWith("NEXORA-")) {
      return res.status(503).json({ success: false, message: "Payment attempt is still being recorded. Please retry this webhook." });
    }
    return res.status(200).json({ success: true, ignored: true });
  }
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata as Record<string, unknown> : {};
  if (metadata.api_ref !== apiRef) return res.status(401).json({ success: false, message: "Payment reference mismatch." });
  if (payment.providerReference && payment.providerReference !== providerInvoiceId) {
    console.error("INTASEND_WEBHOOK_REFERENCE_CONFLICT", { paymentId: payment.id });
    return res.status(409).json({ success: false, message: "Provider invoice reference did not match the recorded payment." });
  }
  console.info("INTASEND_WEBHOOK_RECEIVED", { paymentId: payment.id, state });

  if (event.currency !== payment.currency || decimalToCents(event.value) !== decimalToCents(payment.amount)) {
    await prisma.auditLog.create({
      data: {
        organizationId: payment.organizationId,
        action: "INTASEND_PAYMENT_VALIDATION_FAILED",
        entityType: "PaymentRecord",
        entityId: payment.id,
        metadata: { reason: "AMOUNT_OR_CURRENCY_MISMATCH", receivedCurrency: event.currency ?? null, receivedValue: String(event.value ?? "") },
      },
    });
    return res.status(409).json({ success: false, message: "Payment amount or currency did not match the invoice." });
  }

  const safeMetadata = {
    api_ref: apiRef,
    provider_state: state,
    provider_ref: typeof event.provider_ref === "string" ? event.provider_ref : null,
    mpesa_reference: typeof event.mpesa_reference === "string" ? event.mpesa_reference : null,
    failed_reason: typeof event.failed_reason === "string" ? event.failed_reason.slice(0, 300) : null,
  };

  if (state === "COMPLETE") {
    if (payment.status === "SUCCEEDED") return res.status(200).json({ success: true, duplicate: true });

    // Never activate a plan from a webhook payload alone. Reconcile the provider invoice
    // directly with IntaSend before changing the tenant's subscription.
    const secretKey = process.env.INTASEND_SECRET_KEY ?? "";
    if (!secretKey.startsWith("ISSecretKey_test_") && !secretKey.startsWith("ISSecretKey_live_")) {
      return res.status(503).json({ success: false, message: "Payment verification is temporarily unavailable." });
    }
    let verifiedInvoice: any;
    try {
      const verificationResponse = await fetch("https://api.intasend.com/api/v1/payment/status/", {
        method: "POST",
        headers: { Authorization: "Bearer " + secretKey, "Content-Type": "application/json" },
        body: JSON.stringify({ invoice_id: providerInvoiceId }),
        signal: AbortSignal.timeout(15000),
      });
      const verificationBody = await verificationResponse.json().catch(() => null);
      if (!verificationResponse.ok || !verificationBody?.invoice) {
        console.error("IntaSend payment verification failed", { status: verificationResponse.status });
        return res.status(503).json({ success: false, message: "Payment verification is temporarily unavailable. IntaSend will retry the webhook." });
      }
      verifiedInvoice = verificationBody.invoice;
    } catch (error) {
      console.error("IntaSend payment verification request failed", error);
      return res.status(503).json({ success: false, message: "Payment verification is temporarily unavailable. IntaSend will retry the webhook." });
    }
    if (
      verifiedInvoice.invoice_id !== providerInvoiceId ||
      verifiedInvoice.api_ref !== apiRef ||
      String(verifiedInvoice.state ?? "").toUpperCase() !== "COMPLETE" ||
      verifiedInvoice.currency !== payment.currency ||
      decimalToCents(verifiedInvoice.value) !== decimalToCents(payment.amount)
    ) {
      await prisma.auditLog.create({
        data: {
          organizationId: payment.organizationId,
          action: "INTASEND_PAYMENT_PROVIDER_VERIFICATION_FAILED",
          entityType: "PaymentRecord",
          entityId: payment.id,
          metadata: { providerInvoiceId, reason: "PROVIDER_STATUS_MISMATCH" },
        },
      });
      return res.status(409).json({ success: false, message: "IntaSend payment status did not match the expected invoice." });
    }

    await prisma.$transaction(async tx => {
      const paymentClaim = await tx.paymentRecord.updateMany({
        where: { id: payment.id, status: { not: "SUCCEEDED" } },
        data: {
          status: "SUCCEEDED",
          providerReference: providerInvoiceId,
          notes: "IntaSend confirmed payment completion.",
          metadata: safeMetadata,
        },
      });
      if (paymentClaim.count !== 1) return;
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
          },
        });
        await tx.auditLog.create({
          data: {
            organizationId: payment.organizationId,
            action: "INTASEND_PAYMENT_CONFIRMED",
            entityType: "Invoice",
            entityId: payment.invoiceId,
            metadata: { paymentId: payment.id, invoiceNumber: payment.invoice.invoiceNumber, providerInvoiceId, providerReference: safeMetadata.provider_ref },
          },
        });
      } else {
        await tx.auditLog.create({
          data: {
            organizationId: payment.organizationId,
            action: "INTASEND_OVERPAYMENT_REQUIRES_REVIEW",
            entityType: "Invoice",
            entityId: payment.invoiceId,
            metadata: { paymentId: payment.id, invoiceNumber: payment.invoice.invoiceNumber, providerInvoiceId },
          },
        });
      }
    });
    return res.status(200).json({ success: true, confirmed: true });
  }

  if (state === "FAILED" || state === "CANCELED") {
    if (payment.status !== "SUCCEEDED") {
      await prisma.paymentRecord.updateMany({
        where: { id: payment.id, status: { not: "SUCCEEDED" } },
        data: { status: "FAILED", providerReference: providerInvoiceId, notes: "IntaSend payment " + state.toLowerCase() + ".", metadata: safeMetadata },
      });
    }
    return res.status(200).json({ success: true, failed: true });
  }

  if (payment.status !== "SUCCEEDED") {
    await prisma.paymentRecord.updateMany({
      where: { id: payment.id, status: { not: "SUCCEEDED" } },
      data: { providerReference: providerInvoiceId, metadata: safeMetadata },
    });
  }
  return res.status(200).json({ success: true, pending: true });
}));

app.get("/api/platform/billing/invoices", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status.toUpperCase() : "";
  const invoices = await prisma.invoice.findMany({
    where: status && ["OPEN", "PAID", "VOID"].includes(status) ? { status: status as "OPEN" | "PAID" | "VOID" } : undefined,
    orderBy: { issueDate: "desc" }, take: 200,
    include: { organization: { select: { id: true, name: true, logoData: true, slug: true } }, payments: { orderBy: { createdAt: "desc" } } },
  });
  return res.json({ success: true, invoices: invoices.map(invoice => ({
    ...invoice, subtotal: invoice.subtotal.toString(), taxAmount: invoice.taxAmount.toString(), total: invoice.total.toString(),
    payments: invoice.payments.map(payment => ({ ...payment, amount: payment.amount.toString() })),
    status: invoice.status === "OPEN" && invoice.dueDate < new Date() ? "OVERDUE" : invoice.status,
  })) });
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
  const payment = await prisma.$transaction(async tx => {
    const created = await tx.paymentRecord.create({ data: {
      organizationId: invoice.organizationId, invoiceId: invoice.id, provider: "MANUAL",
      status: "SUCCEEDED", amount: invoice.total, currency: invoice.currency,
      providerReference: parsed.data.providerReference, notes: parsed.data.notes, recordedByAdminId: req.userId!,
    } });
    await tx.invoice.update({ where: { id: invoice.id }, data: { status: "PAID", paidAt: new Date() } });
    await tx.organizationSubscription.update({
      where: { id: invoice.subscriptionId },
      data: { planId: invoice.planId, billingInterval: invoice.billingInterval, status: "ACTIVE", currentPeriodStart: invoice.periodStart, currentPeriodEnd: invoice.periodEnd, canceledAt: null },
    });
    await tx.platformAuditLog.create({ data: {
      actorUserId: req.userId!, action: "MANUAL_PAYMENT_RECORDED", entityType: "INVOICE",
      entityId: invoice.id, reason: parsed.data.notes || "Manual payment verified by platform administrator.",
      metadata: { organizationId: invoice.organizationId, invoiceNumber: invoice.invoiceNumber, amount: invoice.total.toString(), reference: parsed.data.providerReference },
    } });
    return created;
  });
  return res.status(201).json({ success: true, payment: { ...payment, amount: payment.amount.toString() } });
}));

app.get("/api/plans", asyncRoute(async (_req, res) => {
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
    (subscription.status === "CANCELED" && (!subscription.currentPeriodEnd || subscription.currentPeriodEnd <= now)) ||
    (subscription.status === "ACTIVE" && !!subscription.currentPeriodEnd && subscription.currentPeriodEnd <= now);
  const featureAccess = Object.fromEntries(Object.entries(features).map(([key, value]) => [key, !expired && (subscription.isGrandfathered || featureValueEnabled(value))]));
  return res.json({ success: true, plan: { code: subscription.plan.code, name: subscription.plan.name }, status: subscription.status, isGrandfathered: subscription.isGrandfathered, features, featureAccess });
}));

app.get("/api/subscription", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "Only workspace owners and administrators can view subscription and usage details." });
  }
  const subscription = await prisma.organizationSubscription.findUnique({
    where: { organizationId: req.organizationId! },
    include: { plan: true },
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
  if (!preferences?.inAppNotifications) return res.json({ success: true, notifications: [], unreadCount: 0 });
  const enabledTypes = [
    ...(preferences.notifyLeaveUpdates ? ["LEAVE_REQUEST", "LEAVE_REVIEW"] : []),
    ...(preferences.notifyShiftUpdates ? ["SHIFT_SWAP_REQUEST", "SHIFT_SWAP_REVIEW", "SHIFT_ASSIGNED"] : []),
    ...(preferences.notifyDocumentUpdates ? ["EMPLOYEE_DOCUMENT"] : []),
    ...(preferences.notifyPeopleUpdates ? ["PERFORMANCE_REVIEW", "ONBOARDING_TASK"] : []),
    ...(preferences.notifyPayrollUpdates ? ["PAYROLL_STATEMENT"] : []),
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
  if (!pushConfigured) return;
  try {
    const preferences = await prisma.organization.findUnique({ where: { id: event.organizationId }, select: { inAppNotifications: true, notifyLeaveUpdates: true, notifyShiftUpdates: true, notifyDocumentUpdates: true, notifyPeopleUpdates: true, notifyPayrollUpdates: true } });
    if (!preferences?.inAppNotifications) return;
    const enabled =
      (["LEAVE_REQUEST", "LEAVE_REVIEW"].includes(event.type) && preferences.notifyLeaveUpdates) ||
      (["SHIFT_SWAP_REQUEST", "SHIFT_SWAP_REVIEW", "SHIFT_ASSIGNED"].includes(event.type) && preferences.notifyShiftUpdates) ||
      (event.type === "EMPLOYEE_DOCUMENT" && preferences.notifyDocumentUpdates) ||
      (["PERFORMANCE_REVIEW", "ONBOARDING_TASK"].includes(event.type) && preferences.notifyPeopleUpdates) ||
      (event.type === "PAYROLL_STATEMENT" && preferences.notifyPayrollUpdates);
    if (!enabled) return;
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
  } catch (error) { console.error("Could not dispatch workspace push notification:", error); }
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
  if (!parsed.success) return res.status(400).json({ success: false, message: "The new password must be at least 10 characters." });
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
  const reviews = await prisma.performanceReview.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}) },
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
  if (![ "OWNER", "ADMIN", "HR_MANAGER", "MANAGER" ].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "You do not have permission to view company assets." });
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
  const cases = await prisma.offboardingCase.findMany({
    where: { organizationId: req.organizationId! },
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

app.patch("/api/offboarding-tasks/:taskId", requireAuth, requireOrganization, requireFeature("offboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(req.role ?? "")) return res.status(403).json({ success: false, message: "Only HR and managers can update clearance tasks." });
  const parsed = offboardingTaskUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Select a valid task status." });
  const task = await prisma.offboardingTask.findFirst({ where: { id: req.params.taskId, offboardingCase: { organizationId: req.organizationId! } }, select: { id: true, caseId: true, status: true } });
  if (!task) return res.status(404).json({ success: false, message: "Clearance task not found." });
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
  const tasks = await prisma.onboardingTask.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}) },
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
    return task;
  });
  return res.json({ success: true, task: updated });
}));

app.delete("/api/onboarding-tasks/:taskId", requireAuth, requireOrganization, requireFeature("onboarding"), asyncRoute(async (req, res) => {
  if (!["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(req.role ?? "")) {
    return res.status(403).json({ success: false, message: "Only HR and managers can remove onboarding tasks." });
  }
  const task = await prisma.onboardingTask.findFirst({ where: { id: req.params.taskId, organizationId: req.organizationId! }, select: { id: true, title: true } });
  if (!task) return res.status(404).json({ success: false, message: "Onboarding task not found in this workspace." });
  await prisma.$transaction(async tx => {
    await tx.onboardingTask.delete({ where: { id: task.id } });
    await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ONBOARDING_TASK_DELETED", entityType: "OnboardingTask", entityId: task.id, metadata: { title: task.title } } });
  });
  return res.json({ success: true });
}));

app.get("/api/performance-goals", requireAuth, requireOrganization, requireFeature("performance", "basic"), asyncRoute(async (req, res) => {
  const goals = await prisma.performanceGoal.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employee: { userId: req.userId! } } : {}) },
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
  const employees = await prisma.employee.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { userId: req.userId! } : {}) },
    include: { user: { select: { id: true, profileImageData: true, memberships: { where: { organizationId: req.organizationId! }, select: { role: true } } } } },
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
      const offboarding = parsed.data.status === "TERMINATED" && !!existing.userId;
      const updated = await tx.employee.update({
        where: { id: existing.id },
        data: {
          ...parsed.data,
          ...(parsed.data.email ? { email: parsed.data.email.toLowerCase() } : {}),
          ...(offboarding ? { userId: null } : {}),
        },
      });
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


app.get("/api/leave-requests", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  const ownEmployee = req.role === "EMPLOYEE"
    ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } })
    : null;
  if (!canManageAttendance(req.role) && req.role !== "EMPLOYEE") return res.status(403).json({ success: false, message: "You do not have permission to view leave requests." });
  const requests = await prisma.leaveRequest.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__no_employee_link__" } : {}) },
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
  const organization = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { timezone: true } });
  const today = currentDateInTimezone(organization?.timezone ?? "UTC");
  const date = req.query.date === undefined ? today : parseAttendanceDate(req.query.date);
  if (!date) return res.status(400).json({ success: false, message: "Date must use YYYY-MM-DD format." });
  const records = await prisma.attendance.findMany({
    where: { organizationId: req.organizationId!, date, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__no_employee_link__" } : {}) },
    include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true , user: { select: { profileImageData: true } } } } },
    orderBy: [{ checkInAt: "asc" }, { createdAt: "asc" }],
  });
  const totalEmployees = req.role === "EMPLOYEE" ? (ownEmployee ? 1 : 0) : await prisma.employee.count({ where: { organizationId: req.organizationId!, status: "ACTIVE" } });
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
  const now = new Date();
  const organization = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { timezone: true } });
  const date = currentDateInTimezone(organization?.timezone ?? "UTC");
  const assignedShift = await prisma.workShift.findFirst({ where: { organizationId: req.organizationId!, employeeId: employee.id, shiftDate: date, status: "SCHEDULED" }, orderBy: { startAt: "asc" }, select: { id: true, startAt: true } });
  const existing = await prisma.attendance.findUnique({ where: { employeeId_date: { employeeId: employee.id, date } } });
  if (existing?.checkInAt) return res.status(409).json({ success: false, message: "This employee has already been checked in today." });
  const record = existing
    ? await prisma.attendance.update({ where: { id: existing.id }, data: { checkInAt: now, note: parsed.data.note, workShiftId: assignedShift?.id ?? null } })
    : await prisma.attendance.create({ data: { organizationId: req.organizationId!, employeeId: employee.id, date, checkInAt: now, note: parsed.data.note, workShiftId: assignedShift?.id ?? null } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ATTENDANCE_CHECKED_IN", entityType: "Attendance", entityId: record.id, metadata: { employeeId: employee.id, workShiftId: assignedShift?.id ?? null } } });
  return res.status(201).json({ success: true, record, assignedShiftId: assignedShift?.id ?? null, scheduledStartAt: assignedShift?.startAt ?? null });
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
  const organization = await prisma.organization.findUnique({ where: { id: req.organizationId! }, select: { timezone: true } });
  const date = currentDateInTimezone(organization?.timezone ?? "UTC");
  const existing = await prisma.attendance.findUnique({ where: { employeeId_date: { employeeId: employee.id, date } } });
  if (!existing?.checkInAt) return res.status(409).json({ success: false, message: "This employee has not been checked in today." });
  if (existing.checkOutAt) return res.status(409).json({ success: false, message: "This employee has already been checked out today." });
  const now = new Date();
  const record = await prisma.attendance.update({ where: { id: existing.id }, data: { checkOutAt: now, ...(parsed.data.note ? { note: parsed.data.note } : {}) } });
  if (existing.workShiftId) await prisma.workShift.updateMany({ where: { id: existing.workShiftId, organizationId: req.organizationId!, status: "SCHEDULED" }, data: { status: "COMPLETED" } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "ATTENDANCE_CHECKED_OUT", entityType: "Attendance", entityId: record.id, metadata: { employeeId: employee.id } } });
  return res.json({ success: true, record });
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
  if (req.role === "EMPLOYEE") return res.status(403).json({ success: false, message: "Department directory access is not available to employee accounts." });
  const departments = await prisma.department.findMany({
    where: { organizationId: req.organizationId! },
    include: { headEmployee: { select: { id: true, name: true, jobTitle: true, email: true, user: { select: { profileImageData: true } } } } },
    orderBy: { name: "asc" },
  });
  const employees = await prisma.employee.findMany({
    where: { organizationId: req.organizationId! },
    select: { id: true, name: true, email: true, jobTitle: true, department: true, status: true, user: { select: { profileImageData: true } } },
    orderBy: { name: "asc" },
  });
  return res.json({ success: true, departments: departments.map((department) => ({
    ...department,
    employees: employees.filter((employee) => employee.department.toLowerCase() === department.name.toLowerCase()),
    employeeCount: employees.filter((employee) => employee.department.toLowerCase() === department.name.toLowerCase()).length,
  })) });
}));

app.post("/api/departments", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to create departments." });
  }
  const parsed = departmentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the department details." });
  if (parsed.data.headEmployeeId) {
    const head = await prisma.employee.findFirst({ where: { id: parsed.data.headEmployeeId, organizationId: req.organizationId! }, select: { id: true, department: true } });
    if (!head) return res.status(400).json({ success: false, message: "The selected department head is not in this workspace." });
    if (head.department.toLowerCase() !== parsed.data.name.toLowerCase()) {
      return res.status(400).json({ success: false, message: "The department head must be assigned to this department first." });
    }
  }
  try {
    const department = await prisma.$transaction(async (tx) => {
      const created = await tx.department.create({ data: {
        organizationId: req.organizationId!, name: parsed.data.name, description: parsed.data.description,
        headEmployeeId: parsed.data.headEmployeeId ?? null,
      }, include: { headEmployee: { select: { id: true, name: true, jobTitle: true, email: true } } } });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "DEPARTMENT_CREATED", entityType: "Department", entityId: created.id } });
      return created;
    });
    return res.status(201).json({ success: true, department });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "A department with this name already exists in this workspace." });
    }
    throw error;
  }
}));

app.patch("/api/departments/:departmentId", requireAuth, requireOrganization, asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to update departments." });
  }
  const parsed = departmentUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the department details." });
  const existing = await prisma.department.findFirst({ where: { id: req.params.departmentId, organizationId: req.organizationId! }, select: { id: true, name: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Department not found in this workspace." });
  if (parsed.data.headEmployeeId) {
    const head = await prisma.employee.findFirst({ where: { id: parsed.data.headEmployeeId, organizationId: req.organizationId! }, select: { id: true, department: true } });
    if (!head) return res.status(400).json({ success: false, message: "The selected department head is not in this workspace." });
    if (head.department.toLowerCase() !== existing.name.toLowerCase()) {
      return res.status(400).json({ success: false, message: "The department head must be assigned to this department first." });
    }
  }
  try {
    const department = await prisma.$transaction(async (tx) => {
      const nextName = parsed.data.name;
      if (nextName && nextName.toLowerCase() !== existing.name.toLowerCase()) {
        await tx.employee.updateMany({
          where: { organizationId: req.organizationId!, department: existing.name },
          data: { department: nextName },
        });
      }
      const updated = await tx.department.update({
        where: { id: existing.id }, data: parsed.data,
        include: { headEmployee: { select: { id: true, name: true, jobTitle: true, email: true } } },
      });
      await tx.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "DEPARTMENT_UPDATED", entityType: "Department", entityId: updated.id, metadata: parsed.data } });
      return updated;
    });
    return res.json({ success: true, department });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") {
      return res.status(409).json({ success: false, message: "A department with this name already exists in this workspace." });
    }
    throw error;
  }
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
  return res.status(201).json({
    success: true,
    invitation: { id: invitation.id, email: invitation.email, expiresAt: invitation.expiresAt, url: frontend ? `${frontend}/accept-invitation?token=${token}` : null },
  });
}));

app.post("/api/auth/accept-invitation", authLimiter, asyncRoute(async (req, res) => {
  const parsed = invitationAcceptSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Check the invitation details and password. Passwords must be at least 10 characters." });
  const invitation = await prisma.employeeInvitation.findUnique({ where: { tokenHash: hashToken(parsed.data.token) }, include: { employee: true, organization: true } });
  if (!invitation || invitation.acceptedAt || invitation.expiresAt <= new Date()) return res.status(400).json({ success: false, message: "This invitation is invalid, expired, or already used." });
  if (invitation.organization.isSuspended) return res.status(403).json({ success: false, code: "ORGANIZATION_SUSPENDED", message: "This workspace has been suspended. Contact Nexora support." });
  if (invitation.employee.email.toLowerCase() !== invitation.email.toLowerCase()) return res.status(400).json({ success: false, message: "The employee email has changed. Ask an administrator to issue a new invitation." });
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
        where: { id: invitation.employeeId, organizationId: invitation.organizationId, userId: null },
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
        where: { id: invitation.employeeId, organizationId: invitation.organizationId, userId: null },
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
  if (req.role !== "OWNER" && ["ADMIN", "HR_MANAGER"].includes(parsed.data.role)) {
    return res.status(403).json({ success: false, message: "Only the workspace owner can assign administrator or HR manager roles." });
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
  if (req.role !== "OWNER" && ["ADMIN", "HR_MANAGER"].includes(currentMembership.role)) {
    return res.status(403).json({ success: false, message: "Only the workspace owner can change administrator or HR manager accounts." });
  }
  await prisma.$transaction(async (tx) => {
    await tx.membership.update({
      where: { userId_organizationId: { userId: employee.userId!, organizationId: req.organizationId! } },
      data: { role: parsed.data.role },
    });
    await tx.auditLog.create({
      data: { organizationId: req.organizationId!, userId: req.userId!, action: "EMPLOYEE_ROLE_UPDATED", entityType: "Employee", entityId: employee.id, metadata: { role: parsed.data.role } },
    });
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
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const yearEnd = new Date(Date.UTC(year + 1, 0, 1));
  const [employees, policies, holidays, approved, pending] = await Promise.all([
    prisma.employee.findMany({ where: { organizationId: req.organizationId!, status: "ACTIVE", ...(req.role === "EMPLOYEE" ? { id: ownEmployee!.id } : {}) }, select: { id: true, name: true, email: true, jobTitle: true, department: true } }),
    prisma.leavePolicy.findMany({ where: { organizationId: req.organizationId! }, orderBy: { type: "asc" } }),
    prisma.publicHoliday.findMany({ where: { organizationId: req.organizationId!, date: { gte: yearStart, lt: yearEnd } }, select: { date: true } }),
    prisma.leaveRequest.findMany({ where: { organizationId: req.organizationId!, status: "APPROVED", startDate: { lt: yearEnd }, endDate: { gte: yearStart }, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee!.id } : {}) }, select: { employeeId: true, type: true, startDate: true, endDate: true } }),
    prisma.leaveRequest.findMany({ where: { organizationId: req.organizationId!, status: "PENDING", startDate: { lt: yearEnd }, endDate: { gte: yearStart }, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee!.id } : {}) }, select: { employeeId: true, type: true, startDate: true, endDate: true } }),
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

app.get("/api/payroll-runs", requireAuth, requireOrganization, requireFeature("payroll", "basic_manual"), asyncRoute(async (req, res) => {
  if (!req.role || !(["OWNER", "ADMIN", "HR_MANAGER"] as MembershipRole[]).includes(req.role)) {
    return res.status(403).json({ success: false, message: "You do not have permission to view payroll runs." });
  }
  const runs = await prisma.payrollRun.findMany({
    where: { organizationId: req.organizationId! },
    include: { items: { include: { employee: { select: { id: true, name: true, email: true, jobTitle: true, department: true , user: { select: { profileImageData: true } } } } }, orderBy: { employee: { name: "asc" } } } },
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
      create: { payrollRunId: run.id, employeeId: employee.id, grossPay: parsed.data.grossPay, deductions: parsed.data.deductions, netPay, notes: parsed.data.notes },
      update: { grossPay: parsed.data.grossPay, deductions: parsed.data.deductions, netPay, notes: parsed.data.notes },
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
  if (outcome.kind === "empty") return res.status(409).json({ success: false, message: "Add at least one employee payroll item before approval." });
  await Promise.all(outcome.run.items.flatMap((item) => item.employee.userId ? [sendPushToUser({ organizationId: req.organizationId!, userId: item.employee.userId, type: "PAYROLL_STATEMENT", title: "New payroll statement available", message: "Your approved payroll statement for " + outcome.run.periodStart.toISOString().slice(0, 10) + " to " + outcome.run.periodEnd.toISOString().slice(0, 10) + " is now available.", href: "Overview" })] : []));
  return res.json({ success: true, run: outcome.run });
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
  return res.json({ success: true, applications });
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

app.patch("/api/recruitment/applications/:applicationId", requireAuth, requireOrganization, requireFeature("recruitment"), asyncRoute(async (req, res) => {
  if (!canManageRecruitment(req.role)) return res.status(403).json({ success: false, message: "You do not have permission to update applicants." });
  const parsed = jobApplicationUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide a valid applicant stage or notes update." });
  const existing = await prisma.jobApplication.findFirst({ where: { id: req.params.applicationId, organizationId: req.organizationId! }, select: { id: true, stage: true, jobId: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Applicant not found in this workspace." });
  const application = await prisma.jobApplication.update({
    where: { id: existing.id },
    data: { ...(parsed.data.stage !== undefined ? { stage: parsed.data.stage } : {}), ...(parsed.data.notes !== undefined ? { notes: parsed.data.notes } : {}) },
    include: { job: { select: { id: true, title: true, department: true, status: true } } },
  });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "RECRUITMENT_APPLICATION_UPDATED", entityType: "JobApplication", entityId: application.id, metadata: { jobId: existing.jobId, previousStage: existing.stage, stage: application.stage } } });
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
  const shifts = await prisma.workShift.findMany({
    where: { organizationId: req.organizationId!, shiftDate: { gte: from, lte: to }, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__none__" } : {}) },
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
  const existing = await prisma.workShift.findFirst({ where: { id: req.params.shiftId, organizationId: req.organizationId! }, select: { id: true, status: true } });
  if (!existing) return res.status(404).json({ success: false, message: "Shift not found in this workspace." });
  const shift = await prisma.workShift.update({ where: { id: existing.id }, data: { status: parsed.data.status }, include: { employee: { select: { id: true, name: true, department: true , user: { select: { profileImageData: true } } } }, template: { select: { id: true, name: true, color: true } } } });
  await prisma.auditLog.create({ data: { organizationId: req.organizationId!, userId: req.userId!, action: "SHIFT_STATUS_UPDATED", entityType: "WorkShift", entityId: shift.id, metadata: { from: existing.status, to: shift.status } } });
  return res.json({ success: true, shift });
}));


const shiftSwapSchema = z.object({ shiftId: z.string().min(1), note: z.string().trim().max(1000).default("") });
app.get("/api/shift-swaps", requireAuth, requireOrganization, requireFeature("shiftScheduling", "advanced"), asyncRoute(async (req, res) => {
  const own = req.role === "EMPLOYEE" ? await prisma.employee.findFirst({ where: { organizationId: req.organizationId!, userId: req.userId! }, select: { id: true } }) : null;
  const requests = await prisma.shiftSwapRequest.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { OR: [{ requesterEmployeeId: own?.id ?? "__none__" }, { targetEmployeeId: own?.id ?? "__none__" }] } : {}) },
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
  const timesheets = await prisma.timesheet.findMany({
    where: { organizationId: req.organizationId!, ...(req.role === "EMPLOYEE" ? { employeeId: ownEmployee?.id ?? "__none__" } : {}) },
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
  if (existing.status !== "SUBMITTED") return res.status(409).json({ success: false, message: "Only submitted timesheets can be reviewed." });
  const timesheet = await prisma.timesheet.update({ where: { id: existing.id }, data: { status: parsed.data.status, reviewNote: parsed.data.reviewNote, reviewedById: req.userId!, reviewedAt: new Date() }, include: { employee: { select: { id: true, name: true , user: { select: { profileImageData: true } } } } } });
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
});
const supportTicketLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });

app.post("/api/support/tickets", supportTicketLimiter, asyncRoute(async (req, res) => {
  const parsed = supportTicketSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Please check the support request and try again." });
  const reference = `NX-${Date.now().toString(36).toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`;
  const ticket = await prisma.supportTicket.create({ data: { ...parsed.data, reference } });
  return res.status(201).json({ success: true, ticket: { reference: ticket.reference, createdAt: ticket.createdAt } });
}));

app.get("/api/platform/support/tickets", requireAuth, requirePlatformAdmin, asyncRoute(async (_req, res) => {
  const tickets = await prisma.supportTicket.findMany({ orderBy: { createdAt: "desc" }, take: 200 });
  return res.json({ success: true, tickets });
}));

app.patch("/api/platform/support/tickets/:ticketId", requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
  const parsed = z.object({ status: z.enum(["OPEN", "IN_PROGRESS", "RESOLVED"]) }).safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a valid ticket status." });
  const ticket = await prisma.supportTicket.updateMany({ where: { id: req.params.ticketId }, data: { status: parsed.data.status } });
  if (!ticket.count) return res.status(404).json({ success: false, message: "Support ticket not found." });
  return res.json({ success: true });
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
if (process.env.NODE_ENV !== "test") {
  server = app.listen(PORT, () => console.log(`Nexora API listening on port ${PORT}`));
}
async function shutdown() {
  if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  await prisma.$disconnect();
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
