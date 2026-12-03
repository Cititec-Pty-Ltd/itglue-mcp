/**
 * Lookup caches: flexible asset type fields (1 h), the organization listing the name fallback
 * walks (10 min) and the unfiltered flexible asset type list (1 h).
 *
 * Each cache is keyed by a sha256 of the endpoint and credential, shares a load in flight, never
 * stores a failed or partial read, sweeps expired entries on insert at most once a minute and is
 * capped (oldest dropped first). A flexible asset write refused for a field mismatch while using
 * cached fields drops them and retries once with fresh ones.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { TtlCache, credentialScope } from "../utils/lookup-cache.js";

// --- TtlCache --------------------------------------------------------------------------------

describe("TtlCache", () => {
  let clock = 0;
  const now = () => clock;
  beforeEach(() => {
    clock = 1_000_000;
  });

  it("returns a stored value until its TTL passes, then loads again", async () => {
    const cache = new TtlCache<string>({ ttlMs: 1000, maxEntries: 10, now });
    const load = vi.fn().mockResolvedValueOnce("a").mockResolvedValueOnce("b");
    expect(await cache.get("k", load)).toEqual({ value: "a", cached: false });
    clock += 999;
    expect(await cache.get("k", load)).toEqual({ value: "a", cached: true });
    clock += 1;
    expect(await cache.get("k", load)).toEqual({ value: "b", cached: false });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shares one load between concurrent reads of the same key", async () => {
    const cache = new TtlCache<string>({ ttlMs: 1000, maxEntries: 10, now });
    let release!: (v: string) => void;
    const load = vi.fn(() => new Promise<string>((resolve) => (release = resolve)));
    const first = cache.get("k", load);
    const second = cache.get("k", load);
    await Promise.resolve();
    release("v");
    expect((await first).value).toBe("v");
    expect((await second).value).toBe("v");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not store a failed load, and every waiter sees the failure", async () => {
    const cache = new TtlCache<string>({ ttlMs: 1000, maxEntries: 10, now });
    const load = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce("ok");
    const a = cache.get("k", load);
    const b = cache.get("k", load);
    await expect(a).rejects.toThrow("boom");
    await expect(b).rejects.toThrow("boom");
    expect(cache.size).toBe(0);
    expect(await cache.get("k", load)).toEqual({ value: "ok", cached: false });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("does not store a value marked not cacheable (a partial read)", async () => {
    const cache = new TtlCache<{ complete: boolean }>({ ttlMs: 1000, maxEntries: 10, now });
    const load = vi.fn().mockResolvedValue({ complete: false });
    await cache.get("k", load, (v) => v.complete);
    await cache.get("k", load, (v) => v.complete);
    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(0);
  });

  it("does not store a load that was in flight when the key was deleted", async () => {
    const cache = new TtlCache<string>({ ttlMs: 1000, maxEntries: 10, now });
    let release!: (v: string) => void;
    const pending = cache.get("k", () => new Promise<string>((resolve) => (release = resolve)));
    await Promise.resolve();
    cache.delete("k");
    release("stale");
    expect((await pending).value).toBe("stale");
    expect(cache.peek("k")).toBeUndefined();
  });

  it("caps the size, dropping the oldest entry first", async () => {
    const cache = new TtlCache<string>({ ttlMs: 10_000, maxEntries: 2, now });
    await cache.get("a", async () => "A");
    await cache.get("b", async () => "B");
    await cache.get("c", async () => "C");
    expect(cache.size).toBe(2);
    expect(cache.peek("a")).toBeUndefined();
    expect(cache.peek("b")).toBe("B");
    expect(cache.peek("c")).toBe("C");
  });

  it("sweeps expired entries on insert, at most once a minute", async () => {
    const cache = new TtlCache<string>({ ttlMs: 1000, maxEntries: 100, now });
    await cache.get("a", async () => "A");
    await cache.get("b", async () => "B");
    clock += 30_000; // both expired, but under a minute since the cache was made
    await cache.get("c", async () => "C");
    expect(cache.size).toBe(3);
    clock += 30_000; // a minute since the last sweep: this insert sweeps
    await cache.get("d", async () => "D");
    expect(cache.size).toBe(1);
    expect(cache.peek("d")).toBe("D");
  });

  it("credentialScope is a sha256 per endpoint and credential, never the credential", () => {
    const scope = credentialScope("https://api.itglue.com", "key:secret-value");
    expect(scope).toMatch(/^[0-9a-f]{64}$/);
    expect(scope).not.toContain("secret-value");
    expect(credentialScope("https://api.itglue.com", "key:other")).not.toBe(scope);
    expect(credentialScope("https://api.eu.itglue.com", "key:secret-value")).not.toBe(scope);
  });
});

// --- Through the MCP server --------------------------------------------------------------------

function respond(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const META = { "current-page": 1, "next-page": null, "prev-page": null, "total-pages": 1, "total-count": 1 };

function fieldRecord(id: string, nameKey: string, kind = "Text", extra: Record<string, unknown> = {}) {
  return { id, type: "flexible-asset-fields", attributes: { name: nameKey, "name-key": nameKey, kind, order: Number(id), ...extra } };
}

const FIELDS = { data: [fieldRecord("1", "name", "Text", { required: true }), fieldRecord("2", "isp")], meta: META };
const FIELDS_WITH_CIRCUIT = { data: [...FIELDS.data, fieldRecord("3", "circuit-id")], meta: META };
const FIELDS_WITH_PASSWORD = { data: [...FIELDS.data, fieldRecord("4", "admin-password", "Password")], meta: META };

function asset(traits: Record<string, unknown>) {
  return {
    data: {
      id: "900",
      type: "flexible-assets",
      attributes: { name: "Main office", "organization-id": 10, "flexible-asset-type-id": 77, traits },
    },
  };
}

async function connect(apiKey = "test-api-key"): Promise<Client> {
  const server = createMcpServer({ apiKey });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "lookup-cache-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function text(result: unknown): string {
  return (result as { content?: Array<{ text?: string }> }).content?.map((c) => c.text ?? "").join("\n") ?? "";
}

function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

function urls(): string[] {
  return mockFetch.mock.calls.map(([url]) => decodeURIComponent(String(url)));
}

function methods(): string[] {
  return mockFetch.mock.calls.map(([, init]) => (init as RequestInit | undefined)?.method ?? "GET");
}

const fieldsCalls = () => urls().filter((u) => u.includes("/relationships/flexible_asset_fields")).length;

const listFields = (client: Client, typeId = 77) =>
  client.callTool({ name: "list_flexible_asset_fields", arguments: { flexible_asset_type_id: typeId } });

const createAsset = (client: Client, traits: Record<string, unknown>) =>
  client.callTool({
    name: "create_flexible_asset",
    arguments: { organization_id: 10, flexible_asset_type_id: 77, traits },
  });

describe("flexible asset field cache", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reads a type's fields once, then serves creates from the cache", async () => {
    const client = await connect();
    mockFetch
      .mockReturnValueOnce(respond(FIELDS))
      .mockReturnValueOnce(respond(asset({ name: "A" })))
      .mockReturnValueOnce(respond(asset({ name: "B" })));
    expect(isError(await createAsset(client, { name: "A" }))).toBe(false);
    expect(isError(await createAsset(client, { name: "B" }))).toBe(false);
    expect(fieldsCalls()).toBe(1);
    expect(methods()).toEqual(["GET", "POST", "POST"]);
  });

  it("keeps fields apart per API key and per type", async () => {
    mockFetch.mockImplementation(() => respond(FIELDS));
    await listFields(await connect("key-one"));
    await listFields(await connect("key-two"));
    await listFields(await connect("key-one"), 78);
    expect(fieldsCalls()).toBe(3);
    await listFields(await connect("key-one"));
    await listFields(await connect("key-two"));
    expect(fieldsCalls()).toBe(3);
  });

  it("reads the fields again after an hour", async () => {
    const client = await connect();
    mockFetch.mockImplementation(() => respond(FIELDS));
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await listFields(client);
    clock.mockReturnValue(start + 60 * 60 * 1000 - 1);
    await listFields(client);
    expect(fieldsCalls()).toBe(1);
    clock.mockReturnValue(start + 60 * 60 * 1000);
    await listFields(client);
    expect(fieldsCalls()).toBe(2);
  });

  it("shares one field read between concurrent calls", async () => {
    const client = await connect();
    mockFetch.mockImplementation(() => respond(FIELDS));
    const results = await Promise.all([listFields(client), listFields(client), listFields(client)]);
    expect(results.every((r) => !isError(r))).toBe(true);
    expect(fieldsCalls()).toBe(1);
  });

  it("does not cache a failed or partial field read", async () => {
    const client = await connect();
    mockFetch
      .mockReturnValueOnce(respond({ errors: [{ detail: "server error" }] }, 500))
      .mockReturnValueOnce(respond({ ...FIELDS, meta: { ...META, "next-page": 2 } }))
      .mockReturnValueOnce(respond(FIELDS))
      .mockReturnValueOnce(respond(FIELDS));
    expect(isError(await listFields(client))).toBe(true);
    await listFields(client); // has a next page: returned, not cached
    await listFields(client); // complete: cached
    await listFields(client);
    expect(fieldsCalls()).toBe(3);
  });

  it("retries a create once with fresh fields when a cached field list lacks a supplied key", async () => {
    const client = await connect();
    mockFetch
      .mockReturnValueOnce(respond(FIELDS)) // cached by the listing
      .mockReturnValueOnce(respond(FIELDS_WITH_CIRCUIT)) // re-read after the mismatch
      .mockReturnValueOnce(respond(asset({ name: "A", "circuit-id": "C-1" })));
    await listFields(client);
    const result = await createAsset(client, { name: "A", "circuit-id": "C-1" });
    expect(isError(result)).toBe(false);
    expect(fieldsCalls()).toBe(2);
    expect(methods()).toEqual(["GET", "GET", "POST"]);
  });

  it("retries only once, and never when the fields were just read", async () => {
    const client = await connect();
    mockFetch.mockImplementation(() => respond(FIELDS));
    await listFields(client);
    const cachedMiss = await createAsset(client, { name: "A", "no-such-key": "x" });
    expect(isError(cachedMiss)).toBe(true);
    expect(text(cachedMiss)).toContain("Unknown field key(s): no-such-key");
    expect(fieldsCalls()).toBe(2); // cached, then one fresh read; no more
    expect(methods()).not.toContain("POST");

    // With an empty cache the call reads the fields itself, and its refusal is not retried.
    mockFetch.mockClear();
    const { resetLookupCaches } = await import("../utils/lookup-cache.js");
    resetLookupCaches();
    const freshMiss = await createAsset(client, { name: "A", "no-such-key": "x" });
    expect(isError(freshMiss)).toBe(true);
    expect(fieldsCalls()).toBe(1);
  });

  it("does not retry a refusal that has nothing to do with the fields", async () => {
    const client = await connect();
    mockFetch.mockImplementation(() => respond(FIELDS));
    await listFields(client);
    const result = await client.callTool({
      name: "create_flexible_asset",
      arguments: { organization_id: 10, flexible_asset_type_id: 77, traits: "not an object" },
    });
    expect(isError(result)).toBe(true);
    expect(fieldsCalls()).toBe(1);
  });

  it("retries a create IT Glue refused with a 422 about a field, with fresh fields", async () => {
    const client = await connect();
    const unprocessable = { errors: [{ status: "422", detail: "Traits isp is not a field of this type" }] };
    mockFetch
      .mockReturnValueOnce(respond(FIELDS))
      .mockReturnValueOnce(respond(unprocessable, 422))
      .mockReturnValueOnce(respond(FIELDS))
      .mockReturnValueOnce(respond(asset({ name: "A" })));
    await listFields(client);
    const result = await createAsset(client, { name: "A", isp: "Example ISP" });
    expect(isError(result)).toBe(false);
    expect(methods()).toEqual(["GET", "POST", "GET", "POST"]);
  });

  it("does not retry a 422 when the fields were read by the same call, or a non-field error", async () => {
    const client = await connect();
    const unprocessable = { errors: [{ status: "422", detail: "Traits isp is not valid" }] };
    mockFetch.mockReturnValueOnce(respond(FIELDS)).mockReturnValueOnce(respond(unprocessable, 422));
    expect(isError(await createAsset(client, { name: "A", isp: "x" }))).toBe(true);
    expect(methods()).toEqual(["GET", "POST"]);

    mockFetch.mockReset();
    mockFetch.mockReturnValueOnce(respond({ errors: [{ detail: "server error" }] }, 500));
    expect(isError(await createAsset(client, { name: "A", isp: "x" }))).toBe(true);
    expect(methods()).toEqual(["POST"]); // fields from the cache, the 500 is not retried
  });

  it("an update refuses a field that became a Password field under the same key, before writing", async () => {
    const client = await connect();
    const isp = (kind: string) => ({ data: [FIELDS.data[0], fieldRecord("2", "isp", kind)], meta: META });
    mockFetch
      .mockReturnValueOnce(respond(isp("Text"))) // cached with the old kind
      .mockReturnValueOnce(respond(asset({ name: "Main office", isp: "stored-secret" })))
      .mockReturnValueOnce(respond(isp("Password")));
    await listFields(client);
    const result = await client.callTool({ name: "update_flexible_asset", arguments: { id: 900, traits: { name: "B" } } });
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("isp (Password)");
    expect(methods()).not.toContain("PATCH");
  });

  it("an update always reads the fields afresh, so a field added since is kept in the PATCH", async () => {
    const client = await connect();
    mockFetch
      .mockReturnValueOnce(respond(FIELDS)) // cached by the listing
      .mockReturnValueOnce(respond(asset({ name: "Main office", "circuit-id": "C-1" })))
      .mockReturnValueOnce(respond(FIELDS_WITH_CIRCUIT))
      .mockReturnValueOnce(respond(asset({})));
    await listFields(client);
    const result = await client.callTool({ name: "update_flexible_asset", arguments: { id: 900, traits: { isp: "x" } } });
    expect(isError(result)).toBe(false);
    const [, patch] = mockFetch.mock.calls[3] as [string, RequestInit];
    expect(patch.method).toBe("PATCH");
    expect(JSON.parse(String(patch.body)).data.attributes.traits).toEqual({
      name: "Main office",
      isp: "x",
      "circuit-id": "C-1",
    });
  });

  it("get_flexible_asset always reads the fields afresh, so a new Password field is redacted", async () => {
    const client = await connect();
    mockFetch
      .mockReturnValueOnce(respond(FIELDS))
      .mockReturnValueOnce(respond(asset({ name: "Main office", "admin-password": "do-not-show" })))
      .mockReturnValueOnce(respond(FIELDS_WITH_PASSWORD));
    await listFields(client);
    const out = text(await client.callTool({ name: "get_flexible_asset", arguments: { id: 900 } }));
    expect(out).not.toContain("do-not-show");
    expect(fieldsCalls()).toBe(2);
  });

  it("get_flexible_asset redacts a field that became a Password field under the same key", async () => {
    const client = await connect();
    const isp = (kind: string) => ({ data: [FIELDS.data[0], fieldRecord("2", "isp", kind)], meta: META });
    mockFetch
      .mockReturnValueOnce(respond(isp("Text"))) // cached with the old kind
      .mockReturnValueOnce(respond(asset({ name: "Main office", isp: "do-not-show" })))
      .mockReturnValueOnce(respond(isp("Password")))
      .mockReturnValueOnce(respond(asset({})));
    await listFields(client);
    const out = text(await client.callTool({ name: "get_flexible_asset", arguments: { id: 900 } }));
    expect(out).not.toContain("do-not-show");
    expect(fieldsCalls()).toBe(2);
    // The fresh read refreshed the cache: a create now uses it without another read.
    await createAsset(client, { name: "A" });
    expect(fieldsCalls()).toBe(2);
  });
});

// --- Organization listing for the name fallback ---------------------------------------------

const ORG_META_LAST = { "current-page": 1, "next-page": null, "prev-page": null, "total-pages": 1, "total-count": 3 };
const ORGS = {
  data: [
    { id: "1", type: "organizations", attributes: { name: "Example Holdings" } },
    { id: "2", type: "organizations", attributes: { name: "Sample Traders" } },
    { id: "3", type: "organizations", attributes: { name: "Example Logistics" } },
  ],
  meta: ORG_META_LAST,
};
const EMPTY = { data: [], meta: { ...ORG_META_LAST, "total-count": 0 } };

/** Exact-name searches come back empty; the unfiltered listing returns ORGS. */
function orgApi(listing: () => Promise<unknown> = () => respond(ORGS)) {
  mockFetch.mockImplementation((url: string) =>
    decodeURIComponent(url).includes("filter[name]") ? respond(EMPTY) : listing()
  );
}

const listingCalls = () =>
  urls().filter((u) => u.includes("/organizations") && !u.includes("filter[name]")).length;

const searchOrgs = (client: Client, name: string) =>
  client.callTool({ name: "search_organizations", arguments: { name } });

describe("organization listing cache (name fallback)", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("walks the listing once and matches later searches against it", async () => {
    const client = await connect();
    orgApi();
    expect(text(await searchOrgs(client, "example"))).toContain("Example Logistics");
    const second = text(await searchOrgs(client, "sample"));
    expect(second).toContain("Sample Traders");
    expect(second).not.toContain("Example Holdings");
    expect(listingCalls()).toBe(1);
    // Every search still tries the exact name first.
    expect(urls().filter((u) => u.includes("filter[name]")).length).toBe(2);
  });

  it("keeps listings apart per API key and per other filter", async () => {
    orgApi();
    await searchOrgs(await connect("key-one"), "example");
    await searchOrgs(await connect("key-two"), "example");
    await (await connect("key-one")).callTool({
      name: "search_organizations",
      arguments: { name: "example", organization_type_id: 5 },
    });
    expect(listingCalls()).toBe(3);
    await searchOrgs(await connect("key-two"), "sample");
    expect(listingCalls()).toBe(3);
  });

  it("walks the listing again after ten minutes", async () => {
    const client = await connect();
    orgApi();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    await searchOrgs(client, "example");
    clock.mockReturnValue(start + 10 * 60 * 1000 - 1);
    await searchOrgs(client, "example");
    expect(listingCalls()).toBe(1);
    clock.mockReturnValue(start + 10 * 60 * 1000);
    await searchOrgs(client, "example");
    expect(listingCalls()).toBe(2);
  });

  it("shares one walk between concurrent searches", async () => {
    const client = await connect();
    orgApi();
    await Promise.all([searchOrgs(client, "example"), searchOrgs(client, "sample")]);
    expect(listingCalls()).toBe(1);
  });

  it("does not cache a walk that failed part-way", async () => {
    const client = await connect();
    let page = 0;
    orgApi(() => {
      page += 1;
      if (page === 1) return respond({ ...ORGS, meta: { ...ORG_META_LAST, "next-page": 2 } });
      if (page === 2) return respond({ errors: [{ detail: "server error" }] }, 500);
      return respond(ORGS);
    });
    expect(isError(await searchOrgs(client, "example"))).toBe(true);
    expect(isError(await searchOrgs(client, "example"))).toBe(false); // walks again: page 3 is complete
    await searchOrgs(client, "example");
    expect(listingCalls()).toBe(3);
  });
});

// --- list_flexible_asset_types -------------------------------------------------------------

describe("flexible asset type list cache", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  const TYPES = { data: [{ id: "77", type: "flexible-asset-types", attributes: { name: "Internet / WAN" } }], meta: META };
  const typeCalls = () => urls().filter((u) => u.includes("/flexible_asset_types")).length;

  it("caches the complete unfiltered list per API key, but not an organization's list", async () => {
    mockFetch.mockImplementation(() => respond(TYPES));
    const one = await connect("key-one");
    const first = text(await one.callTool({ name: "list_flexible_asset_types", arguments: {} }));
    const second = text(await one.callTool({ name: "list_flexible_asset_types", arguments: {} }));
    expect(second).toBe(first);
    expect(typeCalls()).toBe(1);
    await (await connect("key-two")).callTool({ name: "list_flexible_asset_types", arguments: {} });
    expect(typeCalls()).toBe(2);
    await one.callTool({ name: "list_flexible_asset_types", arguments: { organization_id: 10 } });
    await one.callTool({ name: "list_flexible_asset_types", arguments: { organization_id: 10 } });
    expect(typeCalls()).toBe(4);
  });

  it("does not cache a list with a further page, or a failed read", async () => {
    const client = await connect();
    mockFetch
      .mockReturnValueOnce(respond({ errors: [{ detail: "server error" }] }, 500))
      .mockReturnValueOnce(respond({ ...TYPES, meta: { ...META, "next-page": 2 } }))
      .mockReturnValueOnce(respond(TYPES))
      .mockReturnValueOnce(respond(TYPES));
    for (let i = 0; i < 4; i++) await client.callTool({ name: "list_flexible_asset_types", arguments: {} });
    expect(typeCalls()).toBe(3);
  });
});
