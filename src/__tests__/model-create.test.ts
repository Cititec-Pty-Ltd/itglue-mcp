/**
 * create_model / create_manufacturer and their read-only checks: the duplicate check (same name,
 * case- and whitespace-insensitive) that stops a create, the requests a create sends, the compact
 * result, and argument checks before any request.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, lookupCreateName, lookupNameKey, sameNameRecords } from "../mcp-server.js";

const fetchMock = vi.fn();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/vnd.api+json" } });
}

function listing(type: string, records: Array<Record<string, unknown>>, nextPage: number | null = null) {
  return {
    data: records.map(({ id, ...attributes }) => ({ id: String(id), type, attributes })),
    meta: { "current-page": 1, "next-page": nextPage, "total-pages": nextPage ? 2 : 1, "total-count": records.length },
  };
}

const MAKER = { data: { id: "300", type: "manufacturers", attributes: { name: "Example Maker" } } };

async function connect(): Promise<Client> {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "model-create-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

type ToolResult = { content?: Array<{ text?: string }>; isError?: boolean };
const text = (r: unknown) => (r as ToolResult).content?.[0]?.text ?? "";
const payload = (r: unknown) => {
  const t = text(r);
  return JSON.parse(t.slice(t.indexOf("{")));
};
const call = (i: number) => fetchMock.mock.calls[i] as [string, RequestInit];

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("name helpers", () => {
  it("compare names case- and whitespace-insensitively, whole name only", () => {
    expect(lookupNameKey("  Apeos   C4570 ")).toBe("apeos c4570");
    const rows = [{ id: "1", name: "APEOS C4570" }, { id: "2", name: "Apeos C4570 Plus" }, { id: "3", name: null }];
    expect(sameNameRecords(rows, "apeos  c4570").map((r) => r.id)).toEqual(["1"]);
  });

  it("lookupCreateName trims, collapses spaces and limits the length", () => {
    expect(lookupCreateName("  HL-L2350DW  ")).toEqual({ name: "HL-L2350DW" });
    expect(lookupCreateName("A  B")).toEqual({ name: "A B" });
    expect(lookupCreateName("   ")).toEqual({ error: "name is required and must be a non-empty string" });
    expect(lookupCreateName(5)).toEqual({ error: "name is required and must be a non-empty string" });
    expect(lookupCreateName("x".repeat(256))).toEqual({ error: "name must be at most 255 characters (got 256)" });
  });
});

describe("annotations", () => {
  it("check tools are read-only; create tools are non-destructive, idempotent writes", async () => {
    const { tools } = await (await connect()).listTools();
    const t = (n: string) => tools.find((x) => x.name === n);
    expect(t("check_model")?.annotations?.readOnlyHint).toBe(true);
    expect(t("check_manufacturer")?.annotations?.readOnlyHint).toBe(true);
    for (const n of ["create_model", "create_manufacturer"]) {
      expect(t(n)?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    }
    expect(t("create_model")?.inputSchema.required).toEqual(["manufacturer_id", "name"]);
    expect(t("create_manufacturer")?.inputSchema.required).toEqual(["name"]);
  });
});

describe("create_model", () => {
  it("checks the manufacturer and its models, then POSTs under the manufacturer and returns id, name and manufacturer_id", async () => {
    fetchMock
      .mockResolvedValueOnce(json(MAKER))
      .mockResolvedValueOnce(json(listing("models", [{ id: 1, name: "Other Model", "manufacturer-id": 300 }])))
      .mockResolvedValueOnce(
        json({ data: { id: "901", type: "models", attributes: { name: "Model X200", "manufacturer-id": 300, "created-at": "2026-01-01" } } })
      );
    const result = await (await connect()).callTool({ name: "create_model", arguments: { manufacturer_id: 300, name: " Model  X200 " } });
    expect((result as ToolResult).isError).toBeFalsy();
    expect(call(0)[0]).toBe("https://api.itglue.com/manufacturers/300");
    expect(decodeURIComponent(call(1)[0])).toContain("https://api.itglue.com/manufacturers/300/relationships/models?");
    expect(decodeURIComponent(call(1)[0])).toContain("page[size]=1000");
    const [url, init] = call(2);
    expect(url).toBe("https://api.itglue.com/manufacturers/300/relationships/models");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      data: { type: "models", attributes: { name: "Model X200", manufacturer_id: 300 } },
    });
    expect(payload(result)).toEqual({ created: true, data: { id: "901", name: "Model X200", manufacturer_id: 300 } });
  });

  it("returns the existing model and creates nothing when the name is already there (any case)", async () => {
    fetchMock
      .mockResolvedValueOnce(json(MAKER))
      .mockResolvedValueOnce(json(listing("models", [{ id: 77, name: "MODEL X200", "manufacturer-id": 300 }])));
    const result = await (await connect()).callTool({ name: "create_model", arguments: { manufacturer_id: "300", name: "model x200" } });
    expect((result as ToolResult).isError).toBeFalsy();
    expect(text(result)).toContain("No create needed");
    expect(payload(result)).toEqual({ created: false, data: { id: "77", name: "MODEL X200", manufacturer_id: 300 } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit).method === "GET")).toBe(true);
  });

  it("reads every page of the manufacturer's models before deciding", async () => {
    fetchMock
      .mockResolvedValueOnce(json(MAKER))
      .mockResolvedValueOnce(json(listing("models", [{ id: 1, name: "A" }], 2)))
      .mockResolvedValueOnce(json(listing("models", [{ id: 2, name: "Model X200" }])));
    const result = await (await connect()).callTool({ name: "create_model", arguments: { manufacturer_id: 300, name: "Model X200" } });
    expect(payload(result).created).toBe(false);
    expect(decodeURIComponent(call(2)[0])).toContain("page[number]=2");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("refuses a manufacturer IT Glue does not have, and creates nothing", async () => {
    fetchMock.mockResolvedValueOnce(json({ errors: [{ status: "404", title: "Record not found" }] }, 404));
    const result = (await (await connect()).callTool({ name: "create_model", arguments: { manufacturer_id: 999, name: "X" } })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("no manufacturer 999");
    expect(text(result)).toContain("Nothing was created");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses bad arguments before sending anything", async () => {
    const client = await connect();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ name: "X" }, "manufacturer_id is required"],
      [{ manufacturer_id: "5/../9", name: "X" }, "manufacturer_id is required"],
      [{ manufacturer_id: 0, name: "X" }, "manufacturer_id is required"],
      [{ manufacturer_id: 5 }, "name is required"],
      [{ manufacturer_id: 5, name: "  " }, "name is required"],
      [{ manufacturer_id: 5, name: "x".repeat(300) }, "at most 255 characters"],
    ];
    for (const [args, message] of cases) {
      for (const tool of ["create_model", "check_model"]) {
        const r = (await client.callTool({ name: tool, arguments: args })) as ToolResult;
        expect(r.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
        expect(text(r)).toContain(message);
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("check_model", () => {
  it("says canCreate true for a new name, and sends only reads", async () => {
    fetchMock.mockResolvedValueOnce(json(MAKER)).mockResolvedValueOnce(json(listing("models", [])));
    const result = await (await connect()).callTool({ name: "check_model", arguments: { manufacturer_id: 300, name: "New Model" } });
    expect(payload(result)).toEqual({
      data: { resource: "model", name: "New Model", manufacturer_id: 300, canCreate: true, existing: null, problems: [] },
    });
    expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit).method === "GET")).toBe(true);
  });

  it("says canCreate false with the existing model, its ID in problems (not its name)", async () => {
    fetchMock
      .mockResolvedValueOnce(json(MAKER))
      .mockResolvedValueOnce(json(listing("models", [{ id: 77, name: "Model  X200", "manufacturer-id": 300 }])));
    const result = await (await connect()).callTool({ name: "check_model", arguments: { manufacturer_id: 300, name: "model x200" } });
    const { data } = payload(result);
    expect(data.canCreate).toBe(false);
    expect(data.existing).toEqual({ id: "77", name: "Model  X200", manufacturer_id: 300 });
    expect(data.problems).toHaveLength(1);
    expect(data.problems[0]).toContain("model_id 77");
    expect(data.problems[0]).toContain("No create is needed");
    expect(data.problems[0]).not.toContain("X200");
  });

  it("says canCreate false for a missing manufacturer (a result, not an error)", async () => {
    fetchMock.mockResolvedValueOnce(json({ errors: [{ status: "404", title: "Record not found" }] }, 404));
    const result = (await (await connect()).callTool({ name: "check_model", arguments: { manufacturer_id: 999, name: "X" } })) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(payload(result).data).toMatchObject({ canCreate: false, existing: null });
  });
});

describe("a listing too long to check in full (fails closed)", () => {
  const fivePages = (type: string) => {
    for (let i = 0; i < 5; i++) fetchMock.mockResolvedValueOnce(json(listing(type, [{ id: 1000 + i, name: `Other ${i}` }], i + 2)));
  };

  it("create_model refuses when the model list is longer than 5000 records and no match was read", async () => {
    fetchMock.mockResolvedValueOnce(json(MAKER));
    fivePages("models");
    const result = (await (await connect()).callTool({ name: "create_model", arguments: { manufacturer_id: 300, name: "Model X200" } })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("duplicate check could not finish");
    expect(text(result)).toContain("Nothing was created");
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit).method === "GET")).toBe(true);
  });

  it("check_model says canCreate false, with no existing record, when the list is capped", async () => {
    fetchMock.mockResolvedValueOnce(json(MAKER));
    fivePages("models");
    const result = await (await connect()).callTool({ name: "check_model", arguments: { manufacturer_id: 300, name: "Model X200" } });
    const { data } = payload(result);
    expect(data).toMatchObject({ canCreate: false, existing: null });
    expect(data.problems[0]).toContain("more than 5000 records");
  });

  it("a match inside the capped listing is still returned as the existing model", async () => {
    fetchMock.mockResolvedValueOnce(json(MAKER));
    fetchMock.mockResolvedValueOnce(json(listing("models", [{ id: 77, name: "Model X200" }], 2)));
    for (let i = 1; i < 5; i++) fetchMock.mockResolvedValueOnce(json(listing("models", [{ id: 1000 + i, name: `Other ${i}` }], i + 2)));
    const result = await (await connect()).callTool({ name: "create_model", arguments: { manufacturer_id: 300, name: "model x200" } });
    expect(payload(result)).toMatchObject({ created: false, data: { id: "77" } });
  });

  it("create_manufacturer refuses when the filter misses and the manufacturer list is capped", async () => {
    fetchMock.mockResolvedValueOnce(json(listing("manufacturers", [])));
    fivePages("manufacturers");
    const result = (await (await connect()).callTool({ name: "create_manufacturer", arguments: { name: "New Maker" } })) as ToolResult;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("duplicate check could not finish");
    expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit).method === "GET")).toBe(true);
  });
});

describe("create_manufacturer", () => {
  it("checks by filter[name] and the full list, then POSTs /manufacturers", async () => {
    fetchMock
      .mockResolvedValueOnce(json(listing("manufacturers", [])))
      .mockResolvedValueOnce(json(listing("manufacturers", [{ id: 1, name: "Brother" }])))
      .mockResolvedValueOnce(json({ data: { id: "410", type: "manufacturers", attributes: { name: "Example Ticket Printers" } } }));
    const result = await (await connect()).callTool({ name: "create_manufacturer", arguments: { name: "Example Ticket Printers" } });
    expect(decodeURIComponent(call(0)[0])).toContain("filter[name]=Example+Ticket+Printers");
    expect(decodeURIComponent(call(1)[0])).not.toContain("filter[name]");
    const [url, init] = call(2);
    expect(url).toBe("https://api.itglue.com/manufacturers");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ data: { type: "manufacturers", attributes: { name: "Example Ticket Printers" } } });
    expect(payload(result)).toEqual({ created: true, data: { id: "410", name: "Example Ticket Printers" } });
  });

  it("returns the existing manufacturer (different case) and creates nothing", async () => {
    fetchMock.mockResolvedValueOnce(json(listing("manufacturers", [{ id: 12, name: "FUJIFILM" }])));
    const result = await (await connect()).callTool({ name: "create_manufacturer", arguments: { name: "Fujifilm" } });
    expect(text(result)).toContain("No create needed");
    expect(payload(result)).toEqual({ created: false, data: { id: "12", name: "FUJIFILM" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not take a partial name match for a duplicate", async () => {
    fetchMock
      .mockResolvedValueOnce(json(listing("manufacturers", [{ id: 12, name: "Brother International" }])))
      .mockResolvedValueOnce(json(listing("manufacturers", [{ id: 12, name: "Brother International" }])));
    const result = await (await connect()).callTool({ name: "check_manufacturer", arguments: { name: "Brother" } });
    expect(payload(result).data).toMatchObject({ canCreate: true, existing: null });
  });

  it("refuses a missing name before sending anything", async () => {
    const r = (await (await connect()).callTool({ name: "create_manufacturer", arguments: {} })) as ToolResult;
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("name is required");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
