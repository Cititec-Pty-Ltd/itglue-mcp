/**
 * Read tools for contacts, domains, configuration interfaces and expirations: the request each
 * one sends (path, filters, paging) and that the result reaches the caller.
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

function list(type: string, attributes: Record<string, unknown>) {
  return {
    data: [{ id: "1", type, attributes }],
    meta: { "current-page": 1, "next-page": null, "prev-page": null, "total-pages": 1, "total-count": 1 },
  };
}

async function connect(): Promise<Client> {
  const server = createMcpServer({ apiKey: "test-api-key" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "core-asset-test", version: "1.0.0" });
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

describe("core asset read tools", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("are all read-only", async () => {
    const { tools } = await (await connect()).listTools();
    for (const n of ["search_contacts", "get_contact", "search_domains", "get_domain", "list_configuration_interfaces", "search_expirations"]) {
      expect(tools.find((t) => t.name === n)?.annotations?.readOnlyHint, n).toBe(true);
    }
  });

  it("search_contacts sends the organization and name filters, and returns emails and phones", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(
      respond(list("contacts", {
        "first-name": "Sam", "last-name": "Example",
        "contact-emails": [{ value: "sam@example.com", primary: true, "label-name": "Work" }],
      }))
    );
    const result = await client.callTool({
      name: "search_contacts",
      arguments: { organization_id: 10, last_name: "Example", important: true, sort: "last_name", page_size: 100 },
    });
    const u = url();
    expect(u).toContain("https://api.itglue.com/contacts?");
    expect(u).toContain("filter[organization-id]=10");
    expect(u).toContain("filter[last-name]=Example");
    expect(u).toContain("filter[important]=true");
    expect(u).toContain("sort=last_name");
    expect(u).toContain("page[size]=100");
    expect(text(result)).toContain("sam@example.com");
  });

  it("get_contact reads one contact and refuses a bad id without a request", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(respond({ data: { id: "5", type: "contacts", attributes: { name: "Sam Example" } } }));
    const ok = await client.callTool({ name: "get_contact", arguments: { id: 5 } });
    expect(url()).toBe("https://api.itglue.com/contacts/5");
    expect(text(ok)).toContain("Sam Example");

    mockFetch.mockReset();
    const bad = await client.callTool({ name: "get_contact", arguments: { id: "5/../9" } });
    expect(isError(bad)).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("search_domains filters by organization and returns registrar and expiry", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(
      respond(list("domains", { name: "example.com", "registrar-name": "Example Registrar", "expires-on": "2027-03-01" }))
    );
    const result = await client.callTool({ name: "search_domains", arguments: { organization_id: 10 } });
    expect(url()).toContain("https://api.itglue.com/domains?");
    expect(url()).toContain("filter[organization-id]=10");
    expect(text(result)).toContain("example.com");
    expect(text(result)).toContain("2027-03-01");
  });

  it("get_domain reads one domain and refuses a bad id without a request", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(
      respond({ data: { id: "7", type: "domains", attributes: { name: "example.com", "registrar-name": "Example Registrar" } } })
    );
    const ok = await client.callTool({ name: "get_domain", arguments: { id: 7 } });
    expect(url()).toBe("https://api.itglue.com/domains/7");
    expect(text(ok)).toContain("example.com");
    expect(text(ok)).toContain("<itglue-data>");

    mockFetch.mockReset();
    for (const id of ["7/../9", 0, -1, 1.5]) {
      const bad = await client.callTool({ name: "get_domain", arguments: { id } });
      expect(isError(bad), String(id)).toBe(true);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("list_configuration_interfaces reads one configuration's interfaces in one request", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(
      respond(list("configuration-interfaces", { name: "wan1", "ip-address": "203.0.113.10", primary: true }))
    );
    const result = await client.callTool({
      name: "list_configuration_interfaces",
      arguments: { configuration_id: 42, ip_address: "203.0.113.10" },
    });
    const u = url();
    expect(u).toContain("https://api.itglue.com/configurations/42/relationships/configuration_interfaces?");
    expect(u).toContain("page[size]=1000");
    expect(u).toContain("filter[ip-address]=203.0.113.10");
    expect(text(result)).toContain("wan1");
  });

  it("list_configuration_interfaces refuses a missing configuration_id", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "list_configuration_interfaces", arguments: {} });
    expect(isError(result)).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("search_expirations filters by organization and record type", async () => {
    const client = await connect();
    mockFetch.mockReturnValueOnce(
      respond(list("expirations", { "resource-type-name": "Domain", "resource-name": "example.com", "expiration-date": "2027-03-01" }))
    );
    const result = await client.callTool({
      name: "search_expirations",
      arguments: { organization_id: 10, resource_type_name: "Domain", sort: "expiration_date" },
    });
    const u = url();
    expect(u).toContain("https://api.itglue.com/expirations?");
    expect(u).toContain("filter[organization-id]=10");
    expect(u).toContain("filter[resource-type-name]=Domain");
    expect(u).toContain("sort=expiration_date");
    expect(text(result)).toContain("2027-03-01");
  });
});
