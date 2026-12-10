/**
 * Lookup tools for configuration records (types, statuses, manufacturers, models): the request
 * each one sends, the compact output, and the client-side name match when IT Glue has none.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { createMcpServer } from "../index.js";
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

async function connect(): Promise<Client> {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "config-lookup-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function text(result: unknown): string {
  return (result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "";
}

function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

function url(i = 0): string {
  return decodeURIComponent(mockFetch.mock.calls[i][0] as string);
}

function page(type: string, records: Array<Record<string, unknown>>, nextPage: number | null = null) {
  return {
    data: records.map(({ id, ...attributes }) => ({ id: String(id), type, attributes })),
    meta: { "current-page": 1, "next-page": nextPage, "prev-page": null, "total-pages": nextPage ? 2 : 1, "total-count": records.length },
  };
}

function body(result: unknown): { data: Array<Record<string, unknown>>; meta: Record<string, unknown> } {
  const t = text(result);
  return JSON.parse(t.slice(t.indexOf("{")));
}

const LOOKUPS = [
  ["list_configuration_types", "/configuration_types", "configuration-types"],
  ["list_configuration_statuses", "/configuration_statuses", "configuration-statuses"],
  ["list_manufacturers", "/manufacturers", "manufacturers"],
] as const;

describe("configuration lookup tools", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("are all read-only", async () => {
    const { tools } = await (await connect()).listTools();
    for (const n of ["list_configuration_types", "list_configuration_statuses", "list_manufacturers", "list_models"]) {
      expect(tools.find((t) => t.name === n)?.annotations?.readOnlyHint, n).toBe(true);
    }
  });

  it.each(LOOKUPS)("%s lists by name with paging and returns only id and name", async (tool, path, type) => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond(page(type, [{ id: 7, name: "Firewall", "created-at": "2020-01-01" }])));
    const result = await client.callTool({ name: tool, arguments: { name: "Firewall", page_size: 100, page_number: 2 } });
    const u = url();
    expect(u).toContain(`https://api.itglue.com${path}?`);
    expect(u).toContain("filter[name]=Firewall");
    expect(u).toContain("sort=name");
    expect(u).toContain("page[size]=100");
    expect(u).toContain("page[number]=2");
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(body(result).data).toEqual([{ id: "7", name: "Firewall" }]);
  });

  it.each(LOOKUPS)("%s without a name lists the first page of 50", async (tool, path, type) => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond(page(type, [{ id: 1, name: "Active" }])));
    await client.callTool({ name: tool, arguments: {} });
    expect(url()).toContain(`${path}?`);
    expect(url()).not.toContain("filter[name]");
    expect(url()).toContain("page[size]=50");
    expect(url()).toContain("page[number]=1");
  });

  it("falls back to a substring match when the exact name finds nothing", async () => {
    const client = await connect();
    mockFetch
      .mockReturnValueOnce(respond(page("configuration-types", [])))
      .mockReturnValueOnce(respond(page("configuration-types", [
        { id: 1, name: "Firewall" }, { id: 2, name: "Managed Switch" }, { id: 3, name: "Switch" },
      ])));
    const result = await client.callTool({ name: "list_configuration_types", arguments: { name: "switch" } });
    expect(url(1)).not.toContain("filter[name]");
    expect(url(1)).toContain("page[size]=1000");
    expect(text(result)).toContain("NOTE:");
    expect(body(result).data).toEqual([{ id: "2", name: "Managed Switch" }, { id: "3", name: "Switch" }]);
  });

  it("falls back when IT Glue ignored the name filter", async () => {
    const client = await connect();
    const all = [{ id: 1, name: "Active" }, { id: 2, name: "Inactive" }];
    mockFetch
      .mockReturnValueOnce(respond(page("configuration-statuses", all)))
      .mockReturnValueOnce(respond(page("configuration-statuses", all)));
    const result = await client.callTool({ name: "list_configuration_statuses", arguments: { name: "inactive" } });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(body(result).data).toEqual([{ id: "2", name: "Inactive" }]);
  });

  it("list_models reads one manufacturer's models and keeps manufacturer_id", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond(page("models", [{ id: 30, name: "FG-60F", "manufacturer-id": 12, notes: "x" }])));
    const result = await client.callTool({ name: "list_models", arguments: { manufacturer_id: 12 } });
    expect(url()).toContain("https://api.itglue.com/manufacturers/12/relationships/models?");
    expect(body(result).data).toEqual([{ id: "30", name: "FG-60F", manufacturer_id: 12 }]);
  });

  it("list_models matches a name client-side, since IT Glue has no name filter for models", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond(page("models", [
      { id: 30, name: "FG-60F", "manufacturer-id": 12 }, { id: 31, name: "FG-100F", "manufacturer-id": 12 },
    ])));
    const result = await client.callTool({ name: "list_models", arguments: { manufacturer_id: 12, name: "60f" } });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(url()).not.toContain("filter[name]");
    expect(text(result)).toContain("no name filter for models");
    expect(body(result).data).toEqual([{ id: "30", name: "FG-60F", manufacturer_id: 12 }]);
  });

  it("list_models without a manufacturer reads /models", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond(page("models", [])));
    await client.callTool({ name: "list_models", arguments: {} });
    expect(url()).toContain("https://api.itglue.com/models?");
  });

  it("refuses a bad manufacturer_id or page_size without a request", async () => {
    const client = await connect();
    for (const [tool, args] of [
      ["list_models", { manufacturer_id: "12/../3" }],
      ["list_models", { manufacturer_id: 0 }],
      ["list_manufacturers", { page_size: 5000 }],
      ["list_configuration_types", { page_number: -1 }],
    ] as const) {
      const result = await client.callTool({ name: tool, arguments: args });
      expect(isError(result), `${tool} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
