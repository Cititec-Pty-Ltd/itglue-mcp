/**
 * psa_id search filters: IT Glue answers HTTP 422 to filter[psa_id] unless
 * filter[psa_integration_type] comes with it, so the tools always send both.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index.js";
import { addPsaFilter, addRmmFilter, PSA_INTEGRATION_TYPES, RMM_INTEGRATION_TYPES } from "../mcp-server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

function respond(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

const ONE_ORG = {
  data: [{ id: "1", type: "organizations", attributes: { name: "Example Pty Ltd" } }],
  meta: { "current-page": 1, "next-page": null, "prev-page": null, "total-pages": 1, "total-count": 1 },
};

async function connect(): Promise<Client> {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "psa-filter-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function url(i = 0): string {
  return decodeURIComponent(mockFetch.mock.calls[i][0] as string);
}

function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

function text(result: unknown): string {
  return (result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "";
}

describe("psa_id search filters", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubEnv("ITGLUE_PSA_INTEGRATION_TYPE", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("search_organizations sends psa_id with the autotask type by default", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond(ONE_ORG));
    const result = await client.callTool({ name: "search_organizations", arguments: { psa_id: "12345" } });
    expect(isError(result)).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(url()).toContain("filter[psa-id]=12345");
    expect(url()).toContain("filter[psa-integration-type]=autotask");
  });

  it("search_organizations uses ITGLUE_PSA_INTEGRATION_TYPE when the call names no type", async () => {
    vi.stubEnv("ITGLUE_PSA_INTEGRATION_TYPE", "Manage");
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond(ONE_ORG));
    await client.callTool({ name: "search_organizations", arguments: { psa_id: "12345" } });
    expect(url()).toContain("filter[psa-integration-type]=manage");
  });

  it("search_organizations sends an explicit psa_integration_type over the setting", async () => {
    vi.stubEnv("ITGLUE_PSA_INTEGRATION_TYPE", "manage");
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond(ONE_ORG));
    await client.callTool({
      name: "search_organizations",
      arguments: { psa_id: "12345", psa_integration_type: "tigerpaw" },
    });
    expect(url()).toContain("filter[psa-id]=12345");
    expect(url()).toContain("filter[psa-integration-type]=tigerpaw");
    expect(url()).not.toContain("psa-integration-type]=manage");
  });

  it("search_organizations without psa_id sends neither PSA filter", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond(ONE_ORG));
    await client.callTool({
      name: "search_organizations",
      arguments: { name: "Example Pty Ltd", psa_integration_type: "autotask" },
    });
    expect(url()).toContain("filter[name]=Example+Pty+Ltd");
    expect(url()).not.toContain("psa");
  });

  it("search_organizations refuses an unknown psa_integration_type without a request", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "search_organizations",
      arguments: { psa_id: "12345", psa_integration_type: "not-a-psa" },
    });
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("psa_integration_type must be one of");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("search_organizations refuses an invalid ITGLUE_PSA_INTEGRATION_TYPE without a request", async () => {
    vi.stubEnv("ITGLUE_PSA_INTEGRATION_TYPE", "not-a-psa");
    const client = await connect();
    const result = await client.callTool({ name: "search_organizations", arguments: { psa_id: "12345" } });
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("ITGLUE_PSA_INTEGRATION_TYPE");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("search_configurations sends both PSA filters", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond({ data: [], meta: {} }));
    await client.callTool({
      name: "search_configurations",
      arguments: { organization_id: 10, psa_id: "777" },
    });
    expect(url()).toContain("/configurations?");
    expect(url()).toContain("filter[psa-id]=777");
    expect(url()).toContain("filter[psa-integration-type]=autotask");
  });

  it("search_locations sends both PSA filters, with an explicit type", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond({ data: [], meta: {} }));
    await client.callTool({
      name: "search_locations",
      arguments: { organization_id: 10, psa_id: "888", psa_integration_type: "kaseya-bms" },
    });
    expect(url()).toContain("/locations?");
    expect(url()).toContain("filter[psa-id]=888");
    expect(url()).toContain("filter[psa-integration-type]=kaseya-bms");
  });

  it("search_configurations and search_locations refuse an unknown type without a request", async () => {
    const client = await connect();
    for (const name of ["search_configurations", "search_locations"]) {
      const result = await client.callTool({
        name,
        arguments: { organization_id: 10, psa_id: "1", psa_integration_type: "AUTOTASK" },
      });
      expect(isError(result), name).toBe(true);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("advertises psa_integration_type as an enum on every tool that takes psa_id", async () => {
    const { tools } = await (await connect()).listTools();
    const withPsaId = tools.filter((t) => (t.inputSchema.properties as Record<string, unknown>)?.psa_id);
    expect(withPsaId.map((t) => t.name).sort()).toEqual([
      "search_configurations",
      "search_locations",
      "search_organizations",
    ]);
    for (const tool of withPsaId) {
      const prop = (tool.inputSchema.properties as Record<string, { enum?: string[] }>).psa_integration_type;
      expect(prop?.enum, tool.name).toEqual([...PSA_INTEGRATION_TYPES]);
    }
  });
});

describe("addPsaFilter", () => {
  it("adds nothing without psa_id", () => {
    const filter: Record<string, unknown> = {};
    expect(addPsaFilter(filter, { psa_integration_type: "tigerpaw" }, {})).toBeNull();
    expect(filter).toEqual({});
  });

  it("defaults to autotask when neither the call nor the setting names a type", () => {
    const filter: Record<string, unknown> = {};
    expect(addPsaFilter(filter, { psa_id: 42 }, {})).toBeNull();
    expect(filter).toEqual({ psaId: "42", psaIntegrationType: "autotask" });
  });

  it("leaves the filter alone when it refuses a type", () => {
    const filter: Record<string, unknown> = {};
    expect(addPsaFilter(filter, { psa_id: "1", psa_integration_type: 5 }, {})).toMatch(/must be one of/);
    expect(filter).toEqual({});
  });
});

describe("PSA type list", () => {
  it("holds only the values IT Glue's docs list", () => {
    expect([...PSA_INTEGRATION_TYPES]).toEqual(["manage", "autotask", "tigerpaw", "kaseya-bms", "pulseway-psa", "vorex"]);
    for (const t of ["halo", "syncro"]) {
      expect(addPsaFilter({}, { psa_id: "1", psa_integration_type: t }, {})).toMatch(/must be one of/);
    }
  });
});

describe("rmm_id search filter", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubEnv("ITGLUE_RMM_INTEGRATION_TYPE", "");
    vi.stubEnv("ITGLUE_PSA_INTEGRATION_TYPE", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses rmm_id without a type when ITGLUE_RMM_INTEGRATION_TYPE is not set, without a request", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "search_configurations",
      arguments: { organization_id: 10, rmm_id: "abc-123" },
    });
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("rmm_integration_type");
    expect(text(result)).toContain("ITGLUE_RMM_INTEGRATION_TYPE");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("uses ITGLUE_RMM_INTEGRATION_TYPE when the call names no type", async () => {
    vi.stubEnv("ITGLUE_RMM_INTEGRATION_TYPE", "Ninja-RMM");
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond({ data: [], meta: {} }));
    const result = await client.callTool({
      name: "search_configurations",
      arguments: { organization_id: 10, rmm_id: "abc-123" },
    });
    expect(isError(result)).toBe(false);
    expect(url()).toContain("filter[rmm-id]=abc-123");
    expect(url()).toContain("filter[rmm-integration-type]=ninja-rmm");
  });

  it("sends an explicit rmm_integration_type over the setting", async () => {
    vi.stubEnv("ITGLUE_RMM_INTEGRATION_TYPE", "ninja-rmm");
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond({ data: [], meta: {} }));
    await client.callTool({
      name: "search_configurations",
      arguments: { organization_id: 10, rmm_id: "abc-123", rmm_integration_type: "aem" },
    });
    expect(url()).toContain("filter[rmm-id]=abc-123");
    expect(url()).toContain("filter[rmm-integration-type]=aem");
    expect(url()).not.toContain("ninja-rmm");
  });

  it("sends neither RMM filter without rmm_id", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond({ data: [], meta: {} }));
    await client.callTool({
      name: "search_configurations",
      arguments: { organization_id: 10, rmm_integration_type: "aem" },
    });
    expect(url()).toContain("filter[organization-id]=10");
    expect(url()).not.toContain("rmm");
  });

  it("refuses an unknown rmm_integration_type without a request", async () => {
    const client = await connect();
    const result = await client.callTool({
      name: "search_configurations",
      arguments: { organization_id: 10, rmm_id: "abc-123", rmm_integration_type: "datto-rmm" },
    });
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("rmm_integration_type must be one of");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses an invalid ITGLUE_RMM_INTEGRATION_TYPE without a request", async () => {
    vi.stubEnv("ITGLUE_RMM_INTEGRATION_TYPE", "datto-rmm");
    const client = await connect();
    const result = await client.callTool({
      name: "search_configurations",
      arguments: { organization_id: 10, rmm_id: "abc-123" },
    });
    expect(isError(result)).toBe(true);
    expect(text(result)).toContain("ITGLUE_RMM_INTEGRATION_TYPE setting");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("sends PSA and RMM filters together", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond({ data: [], meta: {} }));
    await client.callTool({
      name: "search_configurations",
      arguments: { organization_id: 10, psa_id: "777", rmm_id: "abc-123", rmm_integration_type: "kaseya-vsa" },
    });
    expect(url()).toContain("filter[psa-integration-type]=autotask");
    expect(url()).toContain("filter[rmm-integration-type]=kaseya-vsa");
  });

  it("advertises rmm_integration_type as an enum of IT Glue's documented values", async () => {
    const { tools } = await (await connect()).listTools();
    const withRmmId = tools.filter((t) => (t.inputSchema.properties as Record<string, unknown>)?.rmm_id);
    expect(withRmmId.map((t) => t.name)).toEqual(["search_configurations"]);
    const prop = (withRmmId[0].inputSchema.properties as Record<string, { enum?: string[] }>).rmm_integration_type;
    expect(prop?.enum).toEqual([...RMM_INTEGRATION_TYPES]);
    expect(RMM_INTEGRATION_TYPES).toHaveLength(20);
  });

  it("addRmmFilter adds nothing without rmm_id and leaves the filter alone when it refuses", () => {
    const filter: Record<string, unknown> = {};
    expect(addRmmFilter(filter, { rmm_integration_type: "aem" }, {})).toBeNull();
    expect(addRmmFilter(filter, { rmm_id: "1" }, {})).toMatch(/only accepts rmm_id together with rmm_integration_type/);
    expect(filter).toEqual({});
    expect(addRmmFilter(filter, { rmm_id: 7 }, { ITGLUE_RMM_INTEGRATION_TYPE: " atera " })).toBeNull();
    expect(filter).toEqual({ rmmId: "7", rmmIntegrationType: "atera" });
  });
});
