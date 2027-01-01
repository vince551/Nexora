import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { app, prisma } from "../dist/index.js";

let server;
let baseUrl;
const suffix = randomUUID();
const email = `auth-registration-${suffix}@nexora.test`;
const password = "Nexora-Registration-Test-123!";

async function request(path, { method = "GET", token, body } = {}) {
  const response = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

before(async () => {
  server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  const user = await prisma.user.findUnique({ where: { email } });
  if (user) {
    await prisma.organization.deleteMany({
      where: { memberships: { some: { userId: user.id } } },
    });
    await prisma.user.delete({ where: { id: user.id } });
  }
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await prisma.$disconnect();
});

test("self-service registration creates exactly one OWNER workspace and no extra-workspace API exists", async () => {
  const registration = await request("/api/auth/register", {
    method: "POST",
    body: {
      name: "Registration Test Owner",
      email,
      password,
      organizationName: "Registration Test Workspace",
    },
  });

  assert.equal(registration.response.status, 201, JSON.stringify(registration.data));
  assert.equal(registration.data.success, true);
  assert.ok(registration.data.accessToken);
  assert.equal(registration.data.user.email, email);
  assert.equal(registration.data.organization.role, "OWNER");

  const memberships = await prisma.membership.findMany({
    where: { userId: registration.data.user.id },
    include: { organization: { include: { subscription: { include: { plan: true } } } } },
  });
  assert.equal(memberships.length, 1, "A new customer must receive exactly one workspace.");
  assert.equal(memberships[0].role, "OWNER");
  assert.equal(memberships[0].organization.id, registration.data.organization.id);
  assert.equal(memberships[0].organization.subscription?.plan.code, "free");

  const duplicate = await request("/api/auth/register", {
    method: "POST",
    body: {
      name: "Duplicate Registration",
      email: email.toUpperCase(),
      password,
      organizationName: "Should Not Be Created",
    },
  });
  assert.equal(duplicate.response.status, 409, JSON.stringify(duplicate.data));
  assert.equal(
    await prisma.organization.count({ where: { memberships: { some: { userId: registration.data.user.id } } } }),
    1,
    "Rejected duplicate registration must not create another workspace.",
  );

  const removedEndpoint = await request("/api/organizations", {
    method: "POST",
    token: registration.data.accessToken,
    body: { name: "Unwanted Extra Workspace" },
  });
  assert.equal(removedEndpoint.response.status, 404, "The authenticated extra-workspace creation endpoint must not exist.");
});
