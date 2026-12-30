const API_URL = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") || "http://localhost:4000";
let accessToken: string | null = null;
let refreshPromise: Promise<string | null> | null = null;

async function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit, timeoutMs = 20000): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Nexora is taking too long to respond. Check your connection and retry.");
    throw error;
  } finally { clearTimeout(timeout); }
}

export function setAccessToken(token: string | null) {
  accessToken = token;
}

async function performRefresh(): Promise<string | null> {
  const response = await fetchWithTimeout(`${API_URL}/api/auth/refresh`, {
    method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
  });
  if (!response.ok) { accessToken = null; return null; }
  const data = await response.json() as { accessToken?: string };
  accessToken = data.accessToken ?? null;
  return accessToken;
}

export function refreshAccessToken(): Promise<string | null> {
  if (refreshPromise) return refreshPromise;
  const refresh = async () => {
    // Web Locks serializes refresh-token rotation across tabs sharing this origin.
    // The browser applies the rotated HttpOnly cookie before releasing the lock.
    const lockManager = typeof navigator !== "undefined"
      ? (navigator as Navigator & { locks?: { request<T>(name: string, callback: () => Promise<T>): Promise<T> } }).locks
      : undefined;
    return lockManager
      ? lockManager.request("nexora-refresh-token-rotation", performRefresh)
      : performRefresh();
  };
  refreshPromise = refresh().finally(() => { refreshPromise = null; });
  return refreshPromise;
}

export async function apiRequest<T>(path: string, options: RequestInit = {}, organizationId?: string): Promise<T> {
  const send = () => {
    const headers = new Headers(options.headers);
    if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
    if (organizationId) headers.set("X-Organization-Id", organizationId);
    if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    return fetchWithTimeout(`${API_URL}${path}`, { ...options, headers, credentials: "include" });
  };
  let response = await send();
  if (response.status === 401 && path !== "/api/auth/refresh" && path !== "/api/auth/login" && path !== "/api/auth/register") {
    const token = await refreshAccessToken();
    if (token) response = await send();
  }
  const data = await response.json().catch(() => ({})) as T & { message?: string; code?: string };
  if (!response.ok) {
    if (response.status === 403 && data.code === "ORGANIZATION_SUSPENDED" && organizationId && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("nexora:workspace-suspended", {
        detail: { organizationId, message: data.message || "This workspace has been suspended by Nexora." },
      }));
    }
    throw new Error(data.message || "The request could not be completed.");
  }
  return data;
}

export async function authRequest<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetchWithTimeout(`${API_URL}${path}`, {
    method: "POST", credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = await response.json().catch(() => ({})) as T & { message?: string };
  if (!response.ok) throw new Error(data.message || "Authentication failed.");
  return data;
}
