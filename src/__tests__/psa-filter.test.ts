/**
 * psa_id search filters: IT Glue answers HTTP 422 to filter[psa_id] unless
 * filter[psa_integration_type] comes with it, so the tools always send both.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index.js";
import { addPsaFilter, PSA_INTEGRATION_TYPES } from "../mcp-server.js";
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
      arguments: { psa_id: "12345", psa_integration_type: "halo" },
    });
    expect(url()).toContain("filter[psa-id]=12345");
    expect(url()).toContain("filter[psa-integration-type]=halo");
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
    expect(addPsaFilter(filter, { psa_integration_type: "halo" }, {})).toBeNull();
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
