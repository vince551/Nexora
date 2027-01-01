import "dotenv/config";
import { PrismaClient, MembershipRole } from "@prisma/client";
import { sendNotificationEmail } from "../dist/notifications/email.js";

const prisma = new PrismaClient();

function getPreviousWeek(now = new Date()) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = end.getUTCDay();
  end.setUTCDate(end.getUTCDate() - (day === 0 ? 7 : day) + 1);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 7);
  return { start, end };
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
  const { start, end } = getPreviousWeek();
  const periodKey = start.toISOString().slice(0, 10);
  const organizations = await prisma.organization.findMany({
    where: { weeklySummary: true, emailNotifications: true, isSuspended: false },
    select: {
      id: true, name: true,
      memberships: {
        where: { role: { in: [MembershipRole.OWNER, MembershipRole.ADMIN, MembershipRole.HR_MANAGER] } },
        select: { id: true, userId: true, user: { select: { name: true, email: true } } },
      },
    },
  });

  let sent = 0;
  let skipped = 0;
  for (const organization of organizations) {
    const [activeEmployees, newEmployees, pendingLeave, attendanceEntries, expiringDocuments] = await Promise.all([
      prisma.employee.count({ where: { organizationId: organization.id, status: "ACTIVE" } }),
      prisma.employee.count({ where: { organizationId: organization.id, createdAt: { gte: start, lt: end } } }),
      prisma.leaveRequest.count({ where: { organizationId: organization.id, status: "PENDING" } }),
      prisma.attendance.count({ where: { organizationId: organization.id, date: { gte: start, lt: end } } }),
      prisma.employeeDocument.count({ where: { organizationId: organization.id, expiresAt: { gte: end, lt: new Date(end.getTime() + 30 * 86400000) } } }),
    ]);

    const summary = [
      "Here is your weekly HR activity summary.",
      "",
      "Active employees: " + activeEmployees,
      "New employees this week: " + newEmployees,
      "Pending leave requests: " + pendingLeave,
      "Attendance records this week: " + attendanceEntries,
      "Documents expiring in the next 30 days: " + expiringDocuments,
      "",
      "Reporting period: " + start.toISOString().slice(0, 10) + " to " + new Date(end.getTime() - 86400000).toISOString().slice(0, 10) + ".",
    ].join("\n");

    for (const membership of organization.memberships) {
      const email = membership.user.email?.trim();
      if (!email) { skipped++; continue; }
      const alreadySent = await prisma.auditLog.findFirst({
        where: {
          organizationId: organization.id, userId: membership.userId,
          action: "WEEKLY_HR_SUMMARY_SENT", entityType: "WeeklySummary",
          entityId: periodKey, createdAt: { gte: end },
        },
        select: { id: true },
      });
      if (alreadySent) { skipped++; continue; }

      const result = await sendNotificationEmail({
        to: email,
        recipientName: membership.user.name,
        organizationName: organization.name,
        title: "Your weekly Nexora HR summary",
        message: summary,
      });
      if (result.status === "sent") {
        await prisma.auditLog.create({
          data: {
            organizationId: organization.id, userId: membership.userId,
            action: "WEEKLY_HR_SUMMARY_SENT", entityType: "WeeklySummary", entityId: periodKey,
            metadata: { periodStart: start.toISOString(), periodEnd: end.toISOString() },
          },
        });
        sent++;
      } else {
        skipped++;
        if (result.status === "failed") console.error("Weekly summary email failed for", organization.id, result.reason);
      }
    }
  }
  console.log(JSON.stringify({ periodStart: start.toISOString(), organizations: organizations.length, sent, skipped }));
}

main().catch((error) => {
  console.error("Weekly HR summary failed:", error);
  process.exitCode = 1;
}).finally(async () => {
  await prisma.$disconnect();
});
