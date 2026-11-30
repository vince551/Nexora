import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiRequest, setAccessToken } from "./api";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("apiRequest", () => {
  beforeEach(() => {
    setAccessToken("test-access-token");
  });

  afterEach(() => {
    setAccessToken(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends the access token and selected organization", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await apiRequest<{ success: boolean }>("/api/employees", {}, "org-123");

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/api/employees");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer test-access-token");
    expect(headers.get("X-Organization-Id")).toBe("org-123");
    expect(init.credentials).toBe("include");
  });

  it("refreshes an expired access token and retries the original request", async () => {
    setAccessToken(null);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ message: "Session expired." }, 401))
      .mockResolvedValueOnce(jsonResponse({ accessToken: "fresh-access-token" }))
      .mockResolvedValueOnce(jsonResponse({ success: true }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await apiRequest<{ success: boolean }>("/api/employees", {}, "org-123");

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [refreshUrl, refreshInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(refreshUrl).toContain("/api/auth/refresh");
    expect(refreshInit.method).toBe("POST");
    const [, retryInit] = fetchMock.mock.calls[2] as unknown as [string, RequestInit];
    expect(new Headers(retryInit.headers).get("Authorization")).toBe("Bearer fresh-access-token");
    expect(new Headers(retryInit.headers).get("X-Organization-Id")).toBe("org-123");
  });

  it("surfaces API error messages to the caller", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ message: "You do not have permission." }, 403));
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiRequest("/api/payroll-runs")).rejects.toThrow("You do not have permission.");
  });
});
