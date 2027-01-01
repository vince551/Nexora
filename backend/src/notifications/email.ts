type NotificationEmail = {
  to: string;
  recipientName: string;
  organizationName: string;
  title: string;
  message: string;
  actionUrl?: string;
};

type EmailResult = { status: "sent" | "not_configured" | "failed"; reason?: string };

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]!);
}

export async function sendNotificationEmail(
  input: NotificationEmail,
  options: {
    apiKey?: string;
    from?: string;
    appUrl?: string;
    fetcher?: typeof fetch;
  } = {},
): Promise<EmailResult> {
  const apiKey = options.apiKey ?? process.env.RESEND_API_KEY;
  const from = options.from ?? process.env.EMAIL_FROM;
  if (!apiKey || !from) return { status: "not_configured" };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.to)) {
    return { status: "failed", reason: "Recipient email address is invalid." };
  }

  const fetcher = options.fetcher ?? fetch;
  const appUrl = (options.appUrl ?? process.env.FRONTEND_URL ?? "").replace(/\/$/, "");
  const safeTitle = escapeHtml(input.title);
  const safeMessage = escapeHtml(input.message);
  const safeName = escapeHtml(input.recipientName || "there");
  const safeOrganization = escapeHtml(input.organizationName);
  const actionUrl = input.actionUrl && /^https:\/\//i.test(input.actionUrl) ? input.actionUrl : (appUrl ? appUrl + "/" : undefined);
  const logoUrl = (appUrl || "https://nexorastaff.co.ke") + "/logo.jpg";
  const html = `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;color:#17251f">
    <div style="padding:22px 24px;background:#102b22;color:#fff;border-radius:12px 12px 0 0">
      <div style="display:inline-block;background:#fff;border-radius:8px;padding:7px 10px"><img src="${escapeHtml(logoUrl)}" alt="Nexora" width="112" style="display:block;width:112px;max-width:100%;height:auto;border:0" /></div>
      <div style="font-size:12px;opacity:.85;margin-top:10px">${safeOrganization}</div>
    </div>
    <div style="padding:26px 24px;border:1px solid #dce8e1;border-top:0;border-radius:0 0 12px 12px">
      <p>Hello ${safeName},</p><h2 style="font-size:19px">${safeTitle}</h2><p style="line-height:1.6">${safeMessage}</p>
      ${actionUrl ? `<p style="margin:24px 0"><a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:11px 18px;background:#137653;color:#fff;text-decoration:none;border-radius:8px">Open Nexora</a></p>` : ""}
      <p style="font-size:12px;color:#64756c">This message was sent by Nexora on behalf of your workspace.</p>
    </div></div>`;
  const text = `Hello ${input.recipientName || "there"},\n\n${input.title}\n${input.message}\n\n${actionUrl ? "Open Nexora: " + actionUrl + "\n\n" : ""}${input.organizationName}\nThis message was sent by Nexora on behalf of your workspace.`;

  try {
    const response = await fetcher("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [input.to], subject: input.title, html, text }),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 500);
      return { status: "failed", reason: "Email provider returned " + response.status + (detail ? ": " + detail : ".") };
    }
    return { status: "sent" };
  } catch (error) {
    return { status: "failed", reason: error instanceof Error ? error.message : "Email provider request failed." };
  }
}
