import { initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { HttpsError, onCall } from "firebase-functions/v2/https";
import { logger } from "firebase-functions";

initializeApp();
const db = getFirestore();

function slugify(value: string) {
  return value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
}

/**
 * Creates an organization and its first owner using the trusted Admin SDK.
 * The caller must already be authenticated with Firebase Auth. Role and tenant
 * identifiers are assigned server-side, never accepted from the client.
 */
export const createOrganization = onCall({ enforceAppCheck: false, maxInstances: 10 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in before creating an organization.");
  const uid = request.auth.uid;
  const organizationName = typeof request.data?.organizationName === "string" ? request.data.organizationName.trim() : "";
  const ownerName = typeof request.data?.ownerName === "string" ? request.data.ownerName.trim() : "";
  if (organizationName.length < 2 || organizationName.length > 100) {
    throw new HttpsError("invalid-argument", "Organization name must be between 2 and 100 characters.");
  }
  if (ownerName.length < 2 || ownerName.length > 100) {
    throw new HttpsError("invalid-argument", "Your name must be between 2 and 100 characters.");
  }

  const userRef = db.collection("users").doc(uid);
  const existing = await userRef.get();
  if (existing.exists && existing.get("organizationId")) {
    throw new HttpsError("already-exists", "This account already belongs to an organization.");
  }

  const baseSlug = slugify(organizationName) || "organization";
  const orgRef = db.collection("organizations").doc();
  const memberRef = orgRef.collection("members").doc(uid);
  const now = FieldValue.serverTimestamp();
  const batch = db.batch();
  batch.create(orgRef, {
    name: organizationName,
    slug: baseSlug,
    ownerUid: uid,
    status: "active",
    plan: "free",
    createdAt: now,
    updatedAt: now
  });
  batch.set(memberRef, {
    uid,
    displayName: ownerName,
    email: request.auth.token.email ?? null,
    role: "OWNER",
    status: "active",
    createdAt: now
  });
  batch.set(userRef, {
    uid,
    displayName: ownerName,
    email: request.auth.token.email ?? null,
    organizationId: orgRef.id,
    organizationName,
    role: "OWNER",
    createdAt: now,
    updatedAt: now
  });
  try {
    await batch.commit();
  } catch (error) {
    logger.error("Organization creation failed", { uid, error });
    throw new HttpsError("internal", "We could not create your organization. Please try again.");
  }
  return { organizationId: orgRef.id, organizationName, role: "OWNER" };
});

/** Invite acceptance should be implemented with short-lived, server-issued invitation tokens. */
export const health = onCall(() => ({ status: "ok", service: "nexora-functions" }));