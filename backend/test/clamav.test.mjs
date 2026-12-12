import test from "node:test";
import assert from "node:assert/strict";
import { scanDocumentWithClamAV } from "../src/security/clamav.js";

test("document scanning remains explicitly unconfigured when no ClamAV host is supplied", async () => {
  const result = await scanDocumentWithClamAV(Buffer.from("safe"), { host: "" });
  assert.deepEqual(result, { status: "not_configured" });
});
