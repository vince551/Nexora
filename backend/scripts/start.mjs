import { spawn } from "node:child_process";

const maxAttempts = 8;
const delaysMs = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000];
const transientDatabaseError = /P1001|P1002|P1017|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|Can't reach database server|Timed out fetching a new connection/i;

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["inherit", "pipe", "pipe"], env: process.env });
    let output = "";
    child.stdout.on("data", (chunk) => { process.stdout.write(chunk); output += chunk.toString(); });
    child.stderr.on("data", (chunk) => { process.stderr.write(chunk); output += chunk.toString(); });
    child.on("error", (error) => resolve({ code: 1, output: error.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

const npm = process.platform === "win32" ? "npx.cmd" : "npx";
let migrated = false;

if (process.env.NEXORA_SKIP_MIGRATIONS === "true") {
  console.warn("[startup] Skipping migrations because this isolated preview database is already provisioned from the current Prisma schema.");
  migrated = true;
} else {
for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
  console.log(`[startup] Applying database migrations (attempt ${attempt}/${maxAttempts})...`);
  const result = await run(npm, ["prisma", "migrate", "deploy"]);
  if (result.code === 0) {
    migrated = true;
    break;
  }

  if (!transientDatabaseError.test(result.output) || attempt === maxAttempts) {
    console.error("[startup] Migration failed. The API will not start against an unverified schema.");
    process.exit(1);
  }

  const delay = delaysMs[attempt - 1] ?? 30_000;
  console.warn(`[startup] Database is temporarily unreachable. Retrying in ${delay / 1000}s.`);
  await new Promise((resolve) => setTimeout(resolve, delay));
}

}

if (!migrated) process.exit(1);

console.log("[startup] Migrations are up to date. Starting Nexora API...");
const server = spawn(process.execPath, ["dist/index.js"], { stdio: "inherit", env: process.env });
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.kill(signal));
}
server.on("error", (error) => {
  console.error("[startup] Could not start Nexora API:", error);
  process.exit(1);
});
server.on("close", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
