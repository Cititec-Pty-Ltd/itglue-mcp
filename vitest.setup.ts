/** Every test starts with empty lookup caches, so a cached read never leaks between tests. */
import { beforeEach } from "vitest";
import { resetLookupCaches } from "./src/utils/lookup-cache.js";

beforeEach(() => {
  resetLookupCaches();
});
