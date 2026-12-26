import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithRateLimitRetry, routeTemplate } from "../rate-limit.js";

describe("routeTemplate", () => {
  it("keeps the call and hides record IDs and the query", () => {
    expect(routeTemplate("GET /organizations/123/relationships/documents/456")).toBe(
      "GET /organizations/{param}/relationships/documents/{param}"
    );
  });
});

describe("a rate-limited response whose body cannot be cancelled", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is still retried, and the failure is recorded without its message", async () => {
    const limited = new Response("{}", { status: 429, headers: { "Retry-After": "0" } });
    vi.spyOn(limited.body!, "cancel").mockRejectedValue(new TypeError("private detail"));
    const fetchMock = vi.fn().mockResolvedValueOnce(limited).mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const res = await fetchWithRateLimitRetry("https://example.com", "GET /organizations", () => ({}));

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("private detail");
  });
});
