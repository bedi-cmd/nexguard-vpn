import { describe, it, expect, vi, beforeEach } from "vitest";

// --- Mocks ----------------------------------------------------------------
// Keep the real VPNResellersAPIError (used via `instanceof`) and only stub
// the `vpnApi()` client factory.
vi.mock("@/lib/vpnresellers", async (importActual) => {
  const actual = await importActual<typeof import("./vpnresellers")>();
  return { ...actual, vpnApi: vi.fn() };
});

vi.mock("@/lib/db", () => ({
  db: {
    vpnAccount: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock("@/lib/encryption", () => ({ encrypt: vi.fn((s: string) => `enc(${s})`) }));
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn(async () => {}) }));
vi.mock("@/lib/email", () => ({ sendCreditLowAlertEmail: vi.fn(async () => {}) }));

import { db } from "@/lib/db";
import { logAudit } from "@/lib/audit";
import { sendCreditLowAlertEmail } from "@/lib/email";
import { vpnApi, VPNResellersAPIError } from "@/lib/vpnresellers";
import {
  provisionVpnAccountForUser,
  suspendVpnAccountForUser,
  unsuspendVpnAccountForUser,
  terminateVpnAccountForUser,
} from "./vpn-provisioning";

// Typed handles to the mocked functions.
const mDb = db as unknown as {
  vpnAccount: {
    findFirst: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
};
const mVpnApi = vpnApi as unknown as ReturnType<typeof vi.fn>;

function apiError(status: number) {
  return new VPNResellersAPIError({
    message: `status ${status}`,
    status,
    endpoint: "/accounts",
    method: "POST",
  });
}

function makeClient(overrides: Record<string, unknown> = {}) {
  const client = {
    createAccount: vi.fn(),
    suspendAccount: vi.fn(async () => {}),
    unsuspendAccount: vi.fn(async () => {}),
    terminateAccount: vi.fn(async () => {}),
    ...overrides,
  };
  mVpnApi.mockReturnValue(client);
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("provisionVpnAccountForUser", () => {
  it("is idempotent: returns the existing ACTIVE/SUSPENDED account without calling the API", async () => {
    const existing = { id: "row1", status: "ACTIVE" };
    mDb.vpnAccount.findFirst.mockResolvedValue(existing);
    const client = makeClient();

    const result = await provisionVpnAccountForUser("user-1");

    expect(result).toBe(existing);
    expect(client.createAccount).not.toHaveBeenCalled();
    expect(mDb.vpnAccount.create).not.toHaveBeenCalled();
  });

  it("creates the account, encrypts the password, persists the row, and audits", async () => {
    mDb.vpnAccount.findFirst.mockResolvedValue(null);
    const client = makeClient({
      createAccount: vi.fn(async () => ({ id: 4242, username: "vpnabc" })),
    });
    const row = {
      id: "row-new",
      vpnResellersId: "4242",
      vpnUsername: "vpnabc",
      status: "ACTIVE",
    };
    mDb.vpnAccount.create.mockResolvedValue(row);

    const result = await provisionVpnAccountForUser("user-9");

    expect(result).toBe(row);
    // username derives from the user id; password is freshly generated.
    const createArg = client.createAccount.mock.calls[0][0];
    expect(createArg.username).toMatch(/^vpn[0-9a-f]{8}user9$/);
    expect(typeof createArg.password).toBe("string");

    // Stored row encrypts the generated password (not the plaintext).
    const persisted = mDb.vpnAccount.create.mock.calls[0][0].data;
    expect(persisted.vpnPasswordEnc).toBe(`enc(${createArg.password})`);
    expect(persisted.vpnResellersId).toBe("4242");
    expect(persisted.status).toBe("ACTIVE");

    expect(logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-9", action: "vpn.account_created", target: "row-new" }),
    );
  });

  it("on 402 insufficient balance: audits the failure, fires a credit-low alert, and rethrows", async () => {
    mDb.vpnAccount.findFirst.mockResolvedValue(null);
    makeClient({ createAccount: vi.fn(async () => { throw apiError(402); }) });

    await expect(provisionVpnAccountForUser("user-2")).rejects.toBeInstanceOf(VPNResellersAPIError);

    expect(logAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-2",
        action: "vpn.account_created",
        metadata: { error: "insufficient_balance" },
      }),
    );
    expect(sendCreditLowAlertEmail).toHaveBeenCalledOnce();
    expect(mDb.vpnAccount.create).not.toHaveBeenCalled();
  });

  it("rethrows non-balance API errors without sending an alert", async () => {
    mDb.vpnAccount.findFirst.mockResolvedValue(null);
    makeClient({ createAccount: vi.fn(async () => { throw apiError(500); }) });

    await expect(provisionVpnAccountForUser("user-3")).rejects.toBeInstanceOf(VPNResellersAPIError);
    expect(sendCreditLowAlertEmail).not.toHaveBeenCalled();
  });
});

describe("suspendVpnAccountForUser", () => {
  it("returns null when there is no ACTIVE account", async () => {
    mDb.vpnAccount.findFirst.mockResolvedValue(null);
    const client = makeClient();

    expect(await suspendVpnAccountForUser("user-1")).toBeNull();
    expect(client.suspendAccount).not.toHaveBeenCalled();
  });

  it("suspends upstream, flips status to SUSPENDED, and audits", async () => {
    mDb.vpnAccount.findFirst.mockResolvedValue({ id: "row1", vpnResellersId: "77" });
    const updated = { id: "row1", status: "SUSPENDED" };
    mDb.vpnAccount.update.mockResolvedValue(updated);
    const client = makeClient();

    const result = await suspendVpnAccountForUser("user-1");

    expect(client.suspendAccount).toHaveBeenCalledWith("77");
    expect(mDb.vpnAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "row1" }, data: { status: "SUSPENDED" } }),
    );
    expect(result).toBe(updated);
    expect(logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "vpn.account_suspended", target: "row1" }),
    );
  });
});

describe("unsuspendVpnAccountForUser", () => {
  it("returns null when there is no SUSPENDED account", async () => {
    mDb.vpnAccount.findFirst.mockResolvedValue(null);
    const client = makeClient();

    expect(await unsuspendVpnAccountForUser("user-1")).toBeNull();
    expect(client.unsuspendAccount).not.toHaveBeenCalled();
  });

  it("unsuspends upstream, flips status to ACTIVE, and audits", async () => {
    mDb.vpnAccount.findFirst.mockResolvedValue({ id: "row1", vpnResellersId: "88" });
    mDb.vpnAccount.update.mockResolvedValue({ id: "row1", status: "ACTIVE" });
    const client = makeClient();

    await unsuspendVpnAccountForUser("user-1");

    expect(client.unsuspendAccount).toHaveBeenCalledWith("88");
    expect(mDb.vpnAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "ACTIVE" } }),
    );
    expect(logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "vpn.account_unsuspended" }),
    );
  });
});

describe("terminateVpnAccountForUser", () => {
  it("terminates every active/suspended row and returns the count", async () => {
    mDb.vpnAccount.findMany.mockResolvedValue([
      { id: "a", vpnResellersId: "1" },
      { id: "b", vpnResellersId: "2" },
    ]);
    const client = makeClient();

    const count = await terminateVpnAccountForUser("user-1");

    expect(count).toBe(2);
    expect(client.terminateAccount).toHaveBeenCalledTimes(2);
    expect(mDb.vpnAccount.update).toHaveBeenCalledTimes(2);
    expect(mDb.vpnAccount.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { status: "TERMINATED" } }),
    );
  });

  it("treats a 404 from upstream as already-terminated and still updates the row", async () => {
    mDb.vpnAccount.findMany.mockResolvedValue([{ id: "a", vpnResellersId: "1" }]);
    makeClient({ terminateAccount: vi.fn(async () => { throw apiError(404); }) });

    const count = await terminateVpnAccountForUser("user-1");

    expect(count).toBe(1);
    expect(mDb.vpnAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: "TERMINATED" } }),
    );
  });

  it("rethrows non-404 errors and stops processing", async () => {
    mDb.vpnAccount.findMany.mockResolvedValue([{ id: "a", vpnResellersId: "1" }]);
    makeClient({ terminateAccount: vi.fn(async () => { throw apiError(500); }) });

    await expect(terminateVpnAccountForUser("user-1")).rejects.toBeInstanceOf(VPNResellersAPIError);
    expect(mDb.vpnAccount.update).not.toHaveBeenCalled();
  });

  it("returns 0 when there are no accounts to terminate", async () => {
    mDb.vpnAccount.findMany.mockResolvedValue([]);
    makeClient();

    expect(await terminateVpnAccountForUser("user-1")).toBe(0);
  });
});
