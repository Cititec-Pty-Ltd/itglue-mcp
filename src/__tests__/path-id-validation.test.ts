/**
 * Read tools that put an ID argument into the request path: an ID that is not a positive integer
 * (for example "../passwords/5?show_password=true") is refused before anything is sent, so one
 * tool can never be steered to another resource's endpoint.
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
  const client = new Client({ name: "path-id-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function text(result: unknown): string {
  return (result as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "";
}

function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

const BAD_IDS = ["../passwords/5?show_password=true", "5/../12", "..", "5?show_password=true", "abc", "-3", "1.5"];

const CASES: Array<{ tool: string; key: string; extra?: Record<string, unknown> }> = [
  { tool: "get_organization", key: "id" },
  { tool: "get_configuration", key: "id" },
  { tool: "get_location", key: "id" },
  { tool: "get_password", key: "id" },
  { tool: "search_documents", key: "organization_id" },
  { tool: "list_document_folders", key: "organization_id" },
  { tool: "list_document_sections", key: "document_id" },
  { tool: "list_attachments", key: "resource_id", extra: { resource_type: "configurations" } },
];

describe("path ID validation on read tools", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  for (const { tool, key, extra } of CASES) {
    it(`${tool} refuses a ${key} that is not a positive integer and sends nothing`, async () => {
      const client = await connect();
      for (const bad of BAD_IDS) {
        const result = await client.callTool({ name: tool, arguments: { ...extra, [key]: bad } });
        expect(isError(result), `${tool} ${bad}`).toBe(true);
        expect(text(result), `${tool} ${bad}`).toContain(`${key} is required and must be a positive integer`);
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });
  }

  it("get_organization still accepts a numeric string and requests that record", async () => {
    mockFetch.mockReturnValueOnce(respond({ data: { id: "12", type: "organizations", attributes: { name: "Acme" } } }));
    const client = await connect();
    const result = await client.callTool({ name: "get_organization", arguments: { id: "12" } });
    expect(isError(result)).toBe(false);
    expect(new URL(mockFetch.mock.calls[0][0] as string).pathname).toBe("/organizations/12");
  });

  it("get_password requests only the password with that ID", async () => {
    mockFetch.mockReturnValueOnce(respond({ data: { id: "7", type: "passwords", attributes: { name: "x" } } }));
    const client = await connect();
    await client.callTool({ name: "get_password", arguments: { id: 7, show_password: false } });
    expect(new URL(mockFetch.mock.calls[0][0] as string).pathname).toBe("/passwords/7");
  });
});
