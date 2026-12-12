import test from "node:test";
import assert from "node:assert/strict";
import { sendNotificationEmail } from "../src/notifications/email.js";

test("email delivery reports not configured without provider credentials", async () => {
  const result = await sendNotificationEmail({ to: "person@example.com", recipientName: "A", organizationName: "Org", title: "Update", message: "Hello" }, { apiKey: "", from: "" });
  assert.deepEqual(result, { status: "not_configured" });
});

test("email delivery sends a text and HTML message through Resend", async () => {
  let request: RequestInit | undefined;
  const result = await sendNotificationEmail({
    to: "person@example.com", recipientName: "<script>A</script>", organizationName: "Org & Co",
    title: "A new update", message: "Your request <was> reviewed.",
  }, {
    apiKey: "test-key", from: "Nexora <notifications@example.com>", appUrl: "https://nexora.example",
    fetcher: async (_url, init) => {
      request = init;
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    },
  });
  assert.deepEqual(result, { status: "sent" });
  assert.equal((request?.headers as Record<string, string>).Authorization, "Bearer test-key");
  const body = JSON.parse(String(request?.body));
  assert.equal(body.to[0], "person@example.com");
  assert.match(body.html, /&lt;script&gt;A&lt;\/script&gt;/);
  assert.match(body.html, /Org &amp; Co/);
  assert.match(body.text, /Your request <was> reviewed\./);
});

test("email action links use the supplied HTTPS invitation URL", async () => {
  let request: RequestInit | undefined;
  await sendNotificationEmail({ to: "person@example.com", recipientName: "A", organizationName: "Org", title: "Invitation", message: "Join the team.", actionUrl: "https://nexora.example/accept-invitation?token=secure" }, {
    apiKey: "test-key", from: "Nexora <notifications@example.com>",
    fetcher: async (_url, init) => { request = init; return new Response("{}", { status: 200 }); },
  });
  const body = JSON.parse(String(request?.body));
  assert.match(body.html, /https:\/\/nexora\.example\/accept-invitation\?token=secure/);
  assert.match(body.text, /Open Nexora: https:\/\/nexora\.example\/accept-invitation\?token=secure/);
});

test("email delivery surfaces provider failures without throwing", async () => {
  const result = await sendNotificationEmail({
    to: "person@example.com", recipientName: "A", organizationName: "Org", title: "Update", message: "Hello",
  }, {
    apiKey: "test-key", from: "Nexora <notifications@example.com>",
    fetcher: async () => new Response("rate limited", { status: 429 }),
  });
  assert.equal(result.status, "failed");
  assert.match(result.reason ?? "", /429/);
});
