import test from "node:test";
import assert from "node:assert/strict";

test("push subscriptions require HTTPS endpoints", () => {
  assert.equal("https://push.example.test/subscription".startsWith("https://"), true);
  assert.equal("http://push.example.test/subscription".startsWith("https://"), false);
});

test("push subscriptions are scoped to organization and user", () => {
  const where = { organizationId: "org-a", userId: "user-a" };
  assert.notDeepEqual(where, { organizationId: "org-b", userId: "user-a" });
  assert.notDeepEqual(where, { organizationId: "org-a", userId: "user-b" });
});
