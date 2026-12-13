// Sign-In with Ethereum and sessions against anvil (roadmap step 10): the signature is checked through the chain's RPC,
// as for a smart wallet. The cases of the roadmap: reused and expired nonce, another domain, another address's
// signature, a form from another origin, a revoked session; plus what db.md asks of the stored rows.
import { createHash } from "node:crypto";
import { ANVIL_CHAIN_ID, probeAnvil } from "@oam/test-utils";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { describe, expect, it } from "vitest";
import { createChainClients } from "../src/chain.js";
import { FRONTEND, useApp } from "./helpers/app.js";
import { useTestDatabase } from "./helpers/db.js";
import { testRpcUrl } from "./helpers/env.js";

const rpcUrl = testRpcUrl();
const probe = await probeAnvil(rpcUrl);
const COOKIE = "__Host-oam_session";

type MessageOverrides = Partial<Parameters<typeof createSiweMessage>[0]>;

describe.skipIf(probe.client === undefined)(`SIWE and sessions${probe.reason === undefined ? "" : ` (skipped: ${probe.reason})`}`, () => {
  const db = useTestDatabase();
  const { request } = useApp(db, { chains: () => createChainClients(new Map([[ANVIL_CHAIN_ID, rpcUrl]])) });

  async function nonce(): Promise<string> {
    const res = await request("/v1/siwe/nonce");
    return ((await res.json()) as { data: { nonce: string } }).data.nonce;
  }

  function message(account: PrivateKeyAccount, value: string, overrides: MessageOverrides = {}): string {
    return createSiweMessage({ address: account.address, chainId: ANVIL_CHAIN_ID, domain: "localhost:5173", nonce: value, uri: FRONTEND, version: "1", ...overrides });
  }

  function verify(body: { message: string; signature: string }, headers: Record<string, string> = {}): Promise<Response> {
    return request("/v1/siwe/verify", { method: "POST", headers: { "content-type": "application/json", origin: FRONTEND, ...headers }, body: JSON.stringify(body) });
  }

  /** Signs in and returns the session cookie (name=value). */
  async function signIn(account: PrivateKeyAccount, headers: Record<string, string> = {}): Promise<string> {
    const text = message(account, await nonce());
    const res = await verify({ message: text, signature: await account.signMessage({ message: text }) }, headers);
    expect(res.status, await res.clone().text()).toBe(200);
    return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  }

  const code = async (res: Response): Promise<string> => ((await res.json()) as { code: string }).code;

  it("opens a session: __Host- cookie with HttpOnly, Secure and SameSite, only the token's hash and the lowercase address in the DB", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const text = message(account, await nonce());
    const res = await verify({ message: text, signature: await account.signMessage({ message: text }) });

    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(new RegExp(`^${COOKIE}=[A-Za-z0-9_-]{43}; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax$`));
    const token = setCookie.split(";")[0]?.split("=")[1] ?? "";
    const [row] = await db().session.findMany();
    expect(row?.tokenHash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(row?.address).toBe(account.address.toLowerCase());
    expect(await db().siweNonce.count()).toBe(0);

    const session = await request("/v1/session", { headers: { cookie: setCookie.split(";")[0] ?? "" } });
    expect(((await session.json()) as { data: { address: string } }).data.address).toBe(account.address.toLowerCase());
  });

  it("refuses a nonce used twice, and an expired one, with 409 NONCE_USED and no cookie", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const text = message(account, await nonce());
    const signature = await account.signMessage({ message: text });
    expect((await verify({ message: text, signature })).status).toBe(200);

    const again = await verify({ message: text, signature });
    expect(again.status).toBe(409);
    expect(again.headers.get("set-cookie")).toBeNull();
    expect(await code(again)).toBe("NONCE_USED");

    await db().siweNonce.create({ data: { nonce: "f".repeat(32), expiresAt: new Date(Date.now() - 1000) } });
    const expired = message(account, "f".repeat(32));
    expect(await code(await verify({ message: expired, signature: await account.signMessage({ message: expired }) }))).toBe("NONCE_USED");
  });

  it("opens one session for two verifications of the same message in parallel", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const text = message(account, await nonce());
    const signature = await account.signMessage({ message: text });

    const statuses = (await Promise.all([verify({ message: text, signature }), verify({ message: text, signature })])).map((r) => r.status).sort();

    expect(statuses).toEqual([200, 409]);
    expect(await db().session.count()).toBe(1);
  });

  it.each([
    ["another domain", { domain: "evil.example" }],
    ["an uri on another origin", { uri: "https://evil.example/login" as const }],
    ["an unsupported chain", { chainId: 1 }],
    ["an expired message", { expirationTime: new Date(Date.now() - 60_000) }],
    ["a message not valid yet", { notBefore: new Date(Date.now() + 3_600_000) }],
  ])("refuses %s with 400 SIWE_INVALID and keeps the nonce", async (_label, overrides) => {
    const account = privateKeyToAccount(generatePrivateKey());
    const text = message(account, await nonce(), overrides);

    const res = await verify({ message: text, signature: await account.signMessage({ message: text }) });

    expect(res.status).toBe(400);
    expect(await code(res)).toBe("SIWE_INVALID");
    expect(await db().siweNonce.count()).toBe(1);
  });

  it("refuses the signature of another address with 400 INVALID_SIGNATURE", async () => {
    const victim = privateKeyToAccount(generatePrivateKey());
    const attacker = privateKeyToAccount(generatePrivateKey());
    const text = message(victim, await nonce());

    const res = await verify({ message: text, signature: await attacker.signMessage({ message: text }) });

    expect(res.status).toBe(400);
    expect(await code(res)).toBe("INVALID_SIGNATURE");
    expect(await db().session.count()).toBe(0);
  });

  it("refuses a login from another origin or from a form, before looking at the signature", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const text = message(account, await nonce());
    const signature = await account.signMessage({ message: text });

    expect(await code(await verify({ message: text, signature }, { origin: "https://evil.example" }))).toBe("ORIGIN_FORBIDDEN");
    const form = await request("/v1/siwe/verify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
      body: new URLSearchParams({ message: text, signature }).toString(),
    });
    expect(form.status).toBe(403);
    expect(await db().siweNonce.count()).toBe(1);
  });

  it("logs out: the session is revoked, its cookie deleted and refused afterwards", async () => {
    const cookie = await signIn(privateKeyToAccount(generatePrivateKey()));

    const res = await request("/v1/session", { method: "DELETE", headers: { cookie, origin: FRONTEND } });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(new RegExp(`^${COOKIE}=; Max-Age=0;`));
    expect((await db().session.findFirst())?.revokedAt).not.toBeNull();

    expect(((await (await request("/v1/session", { headers: { cookie } })).json()) as { data: unknown }).data).toBeNull();
    // The revoked cookie gets a 401, and is deleted in the browser on that same answer.
    const again = await request("/v1/session", { method: "DELETE", headers: { cookie, origin: FRONTEND } });
    expect(again.headers.get("set-cookie")).toMatch(new RegExp(`^${COOKIE}=; Max-Age=0;`));
    expect(await code(again)).toBe("SESSION_REQUIRED");
  });

  it("refuses a logout from another origin: the session stays", async () => {
    const cookie = await signIn(privateKeyToAccount(generatePrivateKey()));

    expect(await code(await request("/v1/session", { method: "DELETE", headers: { cookie, origin: "https://evil.example" } }))).toBe("ORIGIN_FORBIDDEN");
    expect((await db().session.findFirst())?.revokedAt).toBeNull();
  });

  it("logs out everywhere: every valid session of the wallet, and no other wallet's", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const first = await signIn(account);
    const second = await signIn(account);
    const other = await signIn(privateKeyToAccount(generatePrivateKey()));

    const res = await request("/v1/sessions", { method: "DELETE", headers: { cookie: second, origin: FRONTEND } });

    expect(((await res.json()) as { data: { revoked: number } }).data.revoked).toBe(2);
    for (const cookie of [first, second]) expect(((await (await request("/v1/session", { headers: { cookie } })).json()) as { data: unknown }).data).toBeNull();
    expect(((await (await request("/v1/session", { headers: { cookie: other } })).json()) as { data: unknown }).data).not.toBeNull();
  });

  it("revokes the session already on the request when a new one is opened", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const old = await signIn(account);

    const fresh = await signIn(account, { cookie: old });

    expect(fresh).not.toBe(old);
    expect(((await (await request("/v1/session", { headers: { cookie: old } })).json()) as { data: unknown }).data).toBeNull();
    expect(await db().session.count({ where: { revokedAt: null } })).toBe(1);
  });

  it("refuses an expired session", async () => {
    const cookie = await signIn(privateKeyToAccount(generatePrivateKey()));
    await db().session.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });

    expect(((await (await request("/v1/session", { headers: { cookie } })).json()) as { data: unknown }).data).toBeNull();
  });

  it("refuses a signature longer than 12,000 characters with 400 VALIDATION_FAILED, not 413", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const text = message(account, await nonce());
    const tooLong = await verify({ message: text, signature: `0x${"ab".repeat(6_000)}` });

    expect(tooLong.status).toBe(400);
    expect(await code(tooLong)).toBe("VALIDATION_FAILED");
  });
});

describe("SIWE without an RPC for the chain", () => {
  const db = useTestDatabase();
  const { request } = useApp(db);

  it("refuses an invented nonce before the signature: 409, not 503, so no eth_call is spent on it", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const text = createSiweMessage({ address: account.address, chainId: ANVIL_CHAIN_ID, domain: "localhost:5173", nonce: "0123456789abcdef", uri: FRONTEND, version: "1" });

    const res = await request("/v1/siwe/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: FRONTEND },
      body: JSON.stringify({ message: text, signature: await account.signMessage({ message: text }) }),
    });

    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("NONCE_USED");
  });

  it("answers 503 RPC_UNAVAILABLE and keeps the nonce", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const value = ((await (await request("/v1/siwe/nonce")).json()) as { data: { nonce: string } }).data.nonce;
    const text = createSiweMessage({ address: account.address, chainId: ANVIL_CHAIN_ID, domain: "localhost:5173", nonce: value, uri: FRONTEND, version: "1" });

    const res = await request("/v1/siwe/verify", {
      method: "POST",
      headers: { "content-type": "application/json", origin: FRONTEND },
      body: JSON.stringify({ message: text, signature: await account.signMessage({ message: text }) }),
    });

    expect(res.status).toBe(503);
    expect(await db().siweNonce.count()).toBe(1);
  });
});
