import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/ratelimit", () => ({
  vpnLimiter: { limit: vi.fn() },
  getClientIp: vi.fn(() => "203.0.113.7"),
}));

import { auth } from "@/lib/auth";
import { vpnLimiter, getClientIp } from "@/lib/ratelimit";
import { VPNResellersAPIError } from "@/lib/vpnresellers";
import { requireUser, requireAdmin, rateLimitVpn, vpnError } from "./api-helpers";

const mAuth = auth as unknown as ReturnType<typeof vi.fn>;
const mLimit = vpnLimiter.limit as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("requireUser", () => {
  it("returns a 401 response when there is no session", async () => {
    mAuth.mockResolvedValue(null);
    const { error, session } = await requireUser();
    expect(session).toBeNull();
    expect(error?.status).toBe(401);
    expect(await error?.json()).toEqual({ error: "Unauthorized" });
  });

  it("returns a 401 when the session has no user id", async () => {
    mAuth.mockResolvedValue({ user: {} });
    const { error } = await requireUser();
    expect(error?.status).toBe(401);
  });

  it("passes through the session when authenticated", async () => {
    const session = { user: { id: "u1", role: "USER" } };
    mAuth.mockResolvedValue(session);
    const { error, session: out } = await requireUser();
    expect(error).toBeNull();
    expect(out).toBe(session);
  });
});

describe("requireAdmin", () => {
  it("returns the 401 from requireUser when unauthenticated", async () => {
    mAuth.mockResolvedValue(null);
    const { error } = await requireAdmin();
    expect(error?.status).toBe(401);
  });

  it("returns 403 when the user is not an admin", async () => {
    mAuth.mockResolvedValue({ user: { id: "u1", role: "USER" } });
    const { error, session } = await requireAdmin();
    expect(session).toBeNull();
    expect(error?.status).toBe(403);
    expect(await error?.json()).toEqual({ error: "Forbidden" });
  });

  it("passes through for an admin", async () => {
    const session = { user: { id: "u1", role: "ADMIN" } };
    mAuth.mockResolvedValue(session);
    const { error, session: out } = await requireAdmin();
    expect(error).toBeNull();
    expect(out).toBe(session);
  });
});

describe("rateLimitVpn", () => {
  const req = new Request("https://nexguardvpn.com/api/vpn/account");

  it("returns null when under the limit", async () => {
    mLimit.mockResolvedValue({ success: true, remaining: 9, reset: Date.now() + 1000 });
    expect(await rateLimitVpn(req, "account")).toBeNull();
    // key is namespaced by the client IP
    expect(mLimit).toHaveBeenCalledWith("account:203.0.113.7");
    expect(getClientIp).toHaveBeenCalledWith(req);
  });

  it("returns a 429 with Retry-After / remaining headers when throttled", async () => {
    mLimit.mockResolvedValue({ success: false, remaining: 0, reset: Date.now() + 5000 });
    const res = await rateLimitVpn(req, "account");
    expect(res).not.toBeNull();
    expect(res!.status).toBe(429);
    expect(Number(res!.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(res!.headers.get("X-RateLimit-Remaining")).toBe("0");
  });
});

describe("vpnError", () => {
  function apiError(status: number, fieldErrors?: Record<string, string[]>) {
    return new VPNResellersAPIError({
      message: "boom",
      status,
      endpoint: "/accounts",
      method: "POST",
      fieldErrors,
    });
  }

  it("forwards a valid HTTP status and field errors from an API error", async () => {
    const res = vpnError(apiError(422, { username: ["taken"] }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "boom", fieldErrors: { username: ["taken"] } });
  });

  it("maps a network error (status 0) to 502", () => {
    expect(vpnError(apiError(0)).status).toBe(502);
  });

  it("maps an out-of-range status to 500", () => {
    expect(vpnError(apiError(200)).status).toBe(500);
  });

  it("returns a generic 500 for unknown (non-API) errors", async () => {
    const res = vpnError(new Error("kaboom"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal error" });
  });
});
