import { createConnection } from "node:net";

export type MalwareScanResult =
  | { status: "clean" }
  | { status: "infected"; signature: string }
  | { status: "not_configured" }
  | { status: "unavailable"; reason: string };

export async function scanDocumentWithClamAV(
  content: Buffer,
  options: { host?: string; port?: number; timeoutMs?: number } = {},
): Promise<MalwareScanResult> {
  const host = options.host ?? process.env.CLAMAV_HOST;
  if (!host) return { status: "not_configured" };
  const port = options.port ?? Number(process.env.CLAMAV_PORT || 3310);
  const timeoutMs = options.timeoutMs ?? 15000;

  return new Promise((resolve) => {
    let response = "";
    let settled = false;
    const finish = (result: MalwareScanResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.on("connect", () => {
      socket.write(Buffer.from("zINSTREAM\\0"));
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < content.length; offset += chunkSize) {
        const chunk = content.subarray(offset, Math.min(offset + chunkSize, content.length));
        const size = Buffer.alloc(4);
        size.writeUInt32BE(chunk.length, 0);
        socket.write(size);
        socket.write(chunk);
      }
      const end = Buffer.alloc(4);
      end.writeUInt32BE(0, 0);
      socket.end(end);
    });
    socket.on("data", (chunk) => {
      response += chunk.toString("utf8");
      if (!response.includes("\\0")) return;
      if (/FOUND\\0$/.test(response)) {
        finish({ status: "infected", signature: response.replace(/\\0.*$/, "").split(":").slice(1).join(":").trim() || "Malware detected" });
      } else if (/OK\\0$/.test(response)) {
        finish({ status: "clean" });
      } else {
        finish({ status: "unavailable", reason: "ClamAV returned an unexpected scan response." });
      }
    });
    socket.on("timeout", () => finish({ status: "unavailable", reason: "ClamAV scan timed out." }));
    socket.on("error", (error) => finish({ status: "unavailable", reason: error.message }));
    socket.on("close", () => {
      if (!settled) finish({ status: "unavailable", reason: response || "ClamAV closed the scan connection without a result." });
    });
  });
}
