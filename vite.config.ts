import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { resolve } from "node:path";

const brandedAppIcons = {
  name: "nexora-branded-app-icons",
  closeBundle() {
    const root = process.cwd();
    const out = resolve(root, "dist");
    copyFileSync(resolve(root, "favicon.jpg"), resolve(out, "favicon.jpg"));
    copyFileSync(resolve(root, "logo.jpg"), resolve(out, "logo.jpg"));
    const logo = readFileSync(resolve(root, "logo.jpg")).toString("base64");
    const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#101d36"/><stop offset="1" stop-color="#2563eb"/></linearGradient><linearGradient id="edge" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#ffffff" stop-opacity=".42"/><stop offset="1" stop-color="#ffffff" stop-opacity=".06"/></linearGradient><clipPath id="clip"><rect x="42" y="42" width="428" height="428" rx="112"/></clipPath></defs><rect width="512" height="512" rx="128" fill="url(#bg)"/><rect x="42" y="42" width="428" height="428" rx="112" fill="url(#edge)" stroke="#ffffff" stroke-opacity=".28" stroke-width="3"/><g clip-path="url(#clip)"><image href="data:image/webp;base64,${logo}" x="82" y="82" width="348" height="348" preserveAspectRatio="xMidYMid meet"/></g></svg>`;
    writeFileSync(resolve(out, "pwa-icon.svg"), icon);
  },
};

export default defineConfig({
  plugins: [react(), brandedAppIcons],
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
