/**
 * Side-effect-free MCP server factory for IT Glue.
 *
 * Importing this module never starts a transport, so it can be reused by every
 * entrypoint:
 * - `index.ts`  — stdio + Node HTTP transport
 * - `worker.ts` — Cloudflare Workers (Web Standard) transport
 *
 * IT Glue is called directly over the global `fetch` API (no vendor SDK), so
 * this module runs natively on the Workers runtime.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { elicitSelection, elicitText } from "./utils/elicitation.js";
import { registerPromptHandlers } from "./prompts.js";
import { registerResourceHandlers } from "./resources.js";
import { buildDocumentCard, DOCUMENT_CARD_META } from "./card.builder.js";
import { applyUntrustedContentMarkers } from "./utils/untrusted-content.js";
import { ITGlueRateLimitError, fetchWithRateLimitRetry, retryAfterSecondsOf } from "./rate-limit.js";
import {
  FLEXIBLE_ASSET_FIELDS_TTL_MS,
  FLEXIBLE_ASSET_TYPES_TTL_MS,
  ORGANIZATION_LIST_TTL_MS,
  TtlCache,
  credentialScope,
  registerCache,
  type CacheRead,
} from "./utils/lookup-cache.js";
import {
  type FlexibleAssetField,
  checkSuppliedTraits,
  mergeTraitsForUpdate,
  missingRequired,
  redactTraits,
  sortFields,
  staleSelectValues,
  toField,
  toFieldDetail,
} from "./utils/flexible-assets.js";


// IT Glue region configuration
export type ITGlueRegion = "us" | "eu" | "au";

const REGION_URLS: Record<ITGlueRegion, string> = {
  us: "https://api.itglue.com",
  eu: "https://api.eu.itglue.com",
  au: "https://api.au.itglue.com",
};

// JSON:API types
interface JsonApiResource {
  id: string;
  type: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data: unknown }>;
}

interface JsonApiResponse {
  data: JsonApiResource | JsonApiResource[];
  meta?: {
    "current-page"?: number;
    "next-page"?: number | null;
    "prev-page"?: number | null;
    "total-pages"?: number;
    "total-count"?: number;
  };
  included?: JsonApiResource[];
  errors?: Array<{
    title?: string;
    detail?: string;
    status?: string;
  }>;
}

interface PaginationMeta {
  currentPage: number;
  nextPage: number | null;
  prevPage: number | null;
  totalPages: number;
  totalCount: number;
}

// Utility functions for JSON:API
function kebabToCamel(str: string): string {
  return str.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

function camelToKebab(str: string): string {
  return str.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/** Sort fields /user_metrics accepts, per the IT Glue developer docs. */
export const USER_METRIC_SORT_FIELDS = [
  "id",
  "created",
  "viewed",
  "edited",
  "deleted",
  "date",
] as const;

/**
 * PSA integration types IT Glue accepts in `filter[psa_integration_type]`, as its developer docs
 * list them. IT Glue rejects `filter[psa_id]` (HTTP 422) unless that filter comes with it.
 */
export const PSA_INTEGRATION_TYPES = [
  "manage",
  "autotask",
  "tigerpaw",
  "kaseya-bms",
  "pulseway-psa",
  "vorex",
] as const;

/** Used for `psa_id` filters when neither the call nor ITGLUE_PSA_INTEGRATION_TYPE names a type. */
export const DEFAULT_PSA_INTEGRATION_TYPE = "autotask";

/**
 * RMM integration types IT Glue accepts in `filter[rmm_integration_type]`, as its developer docs
 * list them. IT Glue requires that filter with `filter[rmm_id]`. The docs name no value for Datto
 * RMM, so there is no built-in default: the type comes from the call or ITGLUE_RMM_INTEGRATION_TYPE.
 */
export const RMM_INTEGRATION_TYPES = [
  "addigy",
  "aem",
  "atera",
  "auvik",
  "managed-workplace",
  "continuum",
  "jamf-pro",
  "kaseya-vsa",
  "automate",
  "log-me-in",
  "msp-rmm",
  "meraki",
  "msp-n-central",
  "ninja-rmm",
  "panorama9",
  "pulseway-rmm",
  "syncro",
  "watchman-monitoring",
  "office365",
  "vsa-x",
] as const;

const PSA_INTEGRATION_TYPE_HINT =
  `One of ${PSA_INTEGRATION_TYPES.join(", ")}. Used only with psa_id. When psa_id is given without it, ` +
  `the server's ITGLUE_PSA_INTEGRATION_TYPE setting is used, or ${DEFAULT_PSA_INTEGRATION_TYPE} if that is not set.`;

const RMM_INTEGRATION_TYPE_HINT =
  `One of ${RMM_INTEGRATION_TYPES.join(", ")}. Used only with rmm_id. When rmm_id is given without it, ` +
  `the server's ITGLUE_RMM_INTEGRATION_TYPE setting is used; if that is not set either, the call is refused.`;

interface IntegrationFilterSpec {
  idArg: string;
  typeArg: string;
  idKey: string;
  typeKey: string;
  envVar: string;
  allowed: readonly string[];
  fallback?: string;
}

/**
 * Add an integration ID filter and its type filter (IT Glue accepts the ID only together with the
 * type). The type comes from the call, else the env setting, else `spec.fallback`. Without the ID
 * neither filter is sent. Returns an error message, leaving `filter` untouched, when the type is not
 * one IT Glue accepts or none can be found.
 */
function addIntegrationFilter(
  filter: Record<string, unknown>,
  args: Record<string, unknown> | undefined,
  env: Record<string, string | undefined> | undefined,
  spec: IntegrationFilterSpec
): string | null {
  const allowed = spec.allowed as readonly unknown[];
  const explicit = args?.[spec.typeArg];
  if (explicit !== undefined && explicit !== null && !allowed.includes(explicit)) {
    return `Error: ${spec.typeArg} must be one of ${spec.allowed.join(", ")}`;
  }
  const id = args?.[spec.idArg];
  if (id === undefined || id === null || id === "") return null;

  let type = explicit as string | undefined | null;
  if (!type) {
    const configured = env?.[spec.envVar]?.trim().toLowerCase();
    if (configured) {
      if (!allowed.includes(configured)) {
        return (
          `Error: the server's ${spec.envVar} setting is not one of ` +
          `${spec.allowed.join(", ")}. Pass ${spec.typeArg} explicitly.`
        );
      }
      type = configured;
    }
  }
  type ||= spec.fallback;
  if (!type) {
    return (
      `Error: IT Glue only accepts ${spec.idArg} together with ${spec.typeArg}. Pass ` +
      `${spec.typeArg} (one of ${spec.allowed.join(", ")}), or set ${spec.envVar} on the server.`
    );
  }
  filter[spec.idKey] = String(id);
  filter[spec.typeKey] = type;
  return null;
}

function processEnv(): Record<string, string | undefined> | undefined {
  return typeof process !== "undefined" ? process.env : undefined;
}

/**
 * Add the `psaId` and `psaIntegrationType` filters for a `psa_id` search argument. The type comes
 * from the call, else ITGLUE_PSA_INTEGRATION_TYPE, else "autotask".
 */
export function addPsaFilter(
  filter: Record<string, unknown>,
  args: Record<string, unknown> | undefined,
  env: Record<string, string | undefined> | undefined = processEnv()
): string | null {
  return addIntegrationFilter(filter, args, env, {
    idArg: "psa_id",
    typeArg: "psa_integration_type",
    idKey: "psaId",
    typeKey: "psaIntegrationType",
    envVar: "ITGLUE_PSA_INTEGRATION_TYPE",
    allowed: PSA_INTEGRATION_TYPES,
    fallback: DEFAULT_PSA_INTEGRATION_TYPE,
  });
}

/**
 * Add the `rmmId` and `rmmIntegrationType` filters for an `rmm_id` search argument. The type comes
 * from the call, else ITGLUE_RMM_INTEGRATION_TYPE; with neither, the call is refused.
 */
export function addRmmFilter(
  filter: Record<string, unknown>,
  args: Record<string, unknown> | undefined,
  env: Record<string, string | undefined> | undefined = processEnv()
): string | null {
  return addIntegrationFilter(filter, args, env, {
    idArg: "rmm_id",
    typeArg: "rmm_integration_type",
    idKey: "rmmId",
    typeKey: "rmmIntegrationType",
    envVar: "ITGLUE_RMM_INTEGRATION_TYPE",
    allowed: RMM_INTEGRATION_TYPES,
  });
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Largest `page[size]` the IT Glue API accepts. Anything above this is
 * rejected by the server, so an over-large request is a failed call rather
 * than a big page.
 */
export const MAX_PAGE_SIZE = 1000;

/**
 * Clamp a caller-supplied `page[size]` into the range IT Glue accepts.
 *
 * Every tool advertises "max 1000" in its schema, but a schema description is
 * a hint, not a constraint — nothing stopped a model from asking for 5000 and
 * getting an opaque API error back. Clamping here, at the single point where
 * `page[size]` is serialised onto the query string, means no call site can
 * bypass it (including the folder picker's hard-coded 1000).
 *
 * Returns `null` for values that aren't a usable page size, so the caller
 * omits the parameter and lets IT Glue apply its own default.
 */
export function clampPageSize(size: unknown): number | null {
  const n = Number(size);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(Math.floor(n), MAX_PAGE_SIZE);
}

/**
 * Maximum end-minus-start difference IT Glue accepts on `filter[date]`.
 *
 * Verified live 2026-08-06 against api.itglue.com by bisection:
 *   2026-08-01,2026-08-08  (diff 7) → 200
 *   2026-08-01,2026-08-09  (diff 8) → 422
 * So the server compares the *difference*, not the inclusive day count — a
 * range spanning 8 calendar days is legal. The docs' phrase "longer than a
 * week" is the difference, and reading it as an inclusive count (7 days) is
 * off by one in the direction that rejects valid queries.
 */
const USER_METRICS_MAX_RANGE_DIFF_DAYS = 7;

/**
 * Build the `filter[date]` value for /user_metrics, or return an error string.
 *
 * IT Glue expects `start,end` with `*` for an open boundary. Two rules are
 * enforced here rather than left to the API, both verified live 2026-08-06:
 *
 *  1. **Range cap.** A difference over 7 days returns 422 with the title
 *     "date range filter cannot be longer than a week, and cannot start with
 *     a wildcard" — one message for two distinct faults, so it cannot tell a
 *     caller which one they hit. We say which.
 *
 *  2. **No open start.** `*,2026-08-07` is rejected outright (422); only the
 *     END may be a wildcard. `2026-08-01,*` and the degenerate `*,*` both
 *     return 200. So an `end_date` without a `start_date` is not a narrower
 *     query — it is a guaranteed error, and we refuse it before the call.
 *
 * Returns null when neither bound is supplied, so the caller omits the filter
 * and lets IT Glue apply its own default window.
 */
export function buildUserMetricsDateFilter(
  startDate?: string,
  endDate?: string
): { value: string | null } | { error: string } {
  for (const [label, value] of [
    ["start_date", startDate],
    ["end_date", endDate],
  ] as const) {
    if (value !== undefined && !ISO_DATE.test(value)) {
      return { error: `${label} must be in YYYY-MM-DD format (got "${value}")` };
    }
  }

  if (!startDate && !endDate) return { value: null };

  if (!startDate && endDate) {
    return {
      error:
        `end_date requires a start_date. IT Glue rejects a date filter that begins with a ` +
        `wildcard ("*,${endDate}" → 422), so an open start is not a valid narrowing — ` +
        `supply start_date, or omit both to use the default window.`,
    };
  }

  if (startDate && endDate) {
    const start = Date.parse(`${startDate}T00:00:00Z`);
    const end = Date.parse(`${endDate}T00:00:00Z`);
    if (Number.isNaN(start) || Number.isNaN(end)) {
      return { error: "start_date and end_date must be valid calendar dates" };
    }
    if (end < start) {
      return { error: `end_date (${endDate}) is before start_date (${startDate})` };
    }
    const diffDays = Math.round((end - start) / 86_400_000);
    if (diffDays > USER_METRICS_MAX_RANGE_DIFF_DAYS) {
      return {
        error:
          `Date range spans ${diffDays} days end-to-start; IT Glue allows at most ` +
          `${USER_METRICS_MAX_RANGE_DIFF_DAYS} (so ${startDate} through ` +
          `${new Date(start + USER_METRICS_MAX_RANGE_DIFF_DAYS * 86_400_000).toISOString().slice(0, 10)} ` +
          `is the widest window from this start). Narrow the range and page through it.`,
      };
    }
  }

  return { value: `${startDate},${endDate ?? "*"}` };
}

function convertKeysToCamel(obj: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    const camelKey = kebabToCamel(key);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      result[camelKey] = convertKeysToCamel(value as Record<string, unknown>);
    } else {
      result[camelKey] = value;
    }
  }
  return result;
}

function deserializeResource(resource: JsonApiResource): Record<string, unknown> {
  const result: Record<string, unknown> = {
    id: resource.id,
    type: resource.type,
  };
  if (resource.attributes) {
    Object.assign(result, convertKeysToCamel(resource.attributes));
  }
  return result;
}

function buildFilterParams(filter: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined || value === null) continue;
    const kebabKey = camelToKebab(key);
    if (typeof value === "object" && !Array.isArray(value)) {
      // JSON:API filter operator form, e.g. { ne: "" } → filter[key][ne]=
      for (const [op, opValue] of Object.entries(value as Record<string, unknown>)) {
        result[`${kebabKey}][${op}`] = String(opValue ?? "");
      }
    } else {
      result[kebabKey] = String(value);
    }
  }
  return result;
}

/**
 * Extract the HTTP status from an ITGlueClient error message
 * ("IT Glue API error (404): ..."), or null for non-HTTP errors.
 */
function apiErrorStatus(err: unknown): number | null {
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/IT Glue API error \((\d{3})\)/);
  return match ? Number(match[1]) : null;
}

/**
 * Coerce a tool argument to a positive integer.
 *
 * MCP hosts sometimes send numeric IDs as strings. Missing, blank, NaN,
 * non-integer, zero, and negative values are rejected.
 */
function positiveInteger(value: unknown): number | undefined {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (!Number.isInteger(numeric) || numeric <= 0) return undefined;
  return numeric;
}

/** A tool error for a bad argument. Nothing has been sent to IT Glue. */
function argumentError(message: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}

/**
 * Reads ID arguments that end up in a URL path. Each must be a positive
 * integer (a numeric string is accepted), so a value such as "5/../12" can
 * never change which record a write reaches. Returns the IDs, or the first
 * bad argument's name.
 */
export function pathIds<K extends string>(
  args: Record<string, unknown> | undefined,
  keys: readonly K[]
): { ids: Record<K, number> } | { bad: K } {
  const ids = {} as Record<K, number>;
  for (const key of keys) {
    const value = positiveInteger(args?.[key]);
    if (value === undefined) return { bad: key };
    ids[key] = value;
  }
  return { ids };
}

function badIdError(key: string) {
  return argumentError(`${key} is required and must be a positive integer`);
}

/** True for non-empty raw base64 (whitespace and line breaks allowed). */
export function isBase64(value: string): boolean {
  const compact = value.replace(/\s+/g, "");
  return compact.length > 0 && compact.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(compact);
}

/** Text attributes update_configuration may set (snake_case, as IT Glue accepts on write). */
export const CONFIGURATION_TEXT_FIELDS = [
  "name", "hostname", "primary_ip", "mac_address", "default_gateway", "serial_number",
  "asset_tag", "position", "installed_by", "purchased_by", "notes", "operating_system_notes",
] as const;
/** Date attributes update_configuration may set (YYYY-MM-DD). */
export const CONFIGURATION_DATE_FIELDS = ["warranty_expires_at", "purchased_at"] as const;
/** ID attributes update_configuration may set. */
export const CONFIGURATION_ID_FIELDS = [
  "configuration_type_id", "configuration_status_id", "location_id", "contact_id",
  "manufacturer_id", "model_id", "operating_system_id",
] as const;

/**
 * Builds update_configuration's attributes from the tool arguments, or an
 * error message. Only the listed fields are sent; organization, archive
 * state and anything else cannot be changed through this tool.
 */
export function configurationUpdateAttributes(
  args: Record<string, unknown>
): { attributes: Record<string, string | number> } | { error: string } {
  const attributes: Record<string, string | number> = {};
  for (const field of CONFIGURATION_TEXT_FIELDS) {
    const value = args[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return { error: `${field} must be a string` };
    if (field === "name" && value.trim() === "") return { error: "name must not be empty" };
    attributes[field] = value;
  }
  for (const field of CONFIGURATION_DATE_FIELDS) {
    const value = args[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
      return { error: `${field} must be a date as YYYY-MM-DD` };
    }
    attributes[field] = value;
  }
  for (const field of CONFIGURATION_ID_FIELDS) {
    const value = args[field];
    if (value === undefined || value === null) continue;
    const id = positiveInteger(value);
    if (id === undefined) return { error: `${field} must be a positive integer` };
    attributes[field] = id;
  }
  if (Object.keys(attributes).length === 0) {
    return { error: "provide at least one field to update (for example name, hostname or notes)" };
  }
  return { attributes };
}

/**
 * Builds create_configuration's attributes, or an error message. Same allow-list
 * as update_configuration, but name and configuration_type_id are required
 * (IT Glue needs both to create a configuration).
 */
export function configurationCreateAttributes(
  args: Record<string, unknown>
): { attributes: Record<string, string | number> } | { error: string } {
  if (typeof args.name !== "string" || args.name.trim() === "") {
    return { error: "name is required and must be a non-empty string" };
  }
  if (positiveInteger(args.configuration_type_id) === undefined) {
    return { error: "configuration_type_id is required and must be a positive integer" };
  }
  return configurationUpdateAttributes(args);
}

/**
 * Supplied attributes that the record IT Glue returned does not show with the
 * new value (IT Glue can ignore an attribute without an error). Compared as
 * strings, after mapping snake_case to the camelCase keys of a deserialized
 * record; a field the response leaves out entirely, and notes fields (HTML
 * that IT Glue may rewrite), are not reported.
 */
export function attributesNotApplied(
  sent: Record<string, string | number>,
  record: Record<string, unknown> | undefined
): string[] {
  if (!record || typeof record !== "object") return [];
  const notApplied: string[] = [];
  for (const [field, value] of Object.entries(sent)) {
    // IT Glue may rewrite HTML in notes, so a difference there means nothing.
    if (field.endsWith("notes")) continue;
    const camel = field.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    if (!(camel in record)) continue;
    const got = record[camel];
    if (value === "") {
      // Clearing a field: IT Glue may return it as null or "".
      if (got !== null && got !== undefined && got !== "") notApplied.push(field);
      continue;
    }
    if (got === null || got === undefined || String(got) !== String(value)) {
      // Only a date may come back as a timestamp of the same day; every other
      // field must match exactly ("ws-010" is not "ws-01").
      const isDate = (CONFIGURATION_DATE_FIELDS as readonly string[]).includes(field);
      if (isDate && typeof got === "string" && got.startsWith(`${value}T`)) continue;
      notApplied.push(field);
    }
  }
  return notApplied;
}

/**
 * Flexible asset type fields, per credential and type, for an hour. They change only when someone
 * edits the type in IT Glue. Served from the cache to creates and field listings; a create refused
 * for a field mismatch drops the type's entry and retries once with fresh fields (see
 * withFlexibleAssetFields). update_flexible_asset and get_flexible_asset decide from each field's
 * kind what is re-sent or redacted, so they always read fresh fields (and refresh the entry).
 */
const flexibleAssetFieldsCache = registerCache(
  new TtlCache<{ fields: FlexibleAssetField[]; complete: boolean }>({
    ttlMs: FLEXIBLE_ASSET_FIELDS_TTL_MS,
    maxEntries: 500,
  })
);

function flexibleAssetFieldsKey(client: ITGlueClient, typeId: number): string {
  return `${client.cacheScope}:${typeId}`;
}

/**
 * A flexible asset type's fields, in display order (one request; types rarely have 100+ fields),
 * and whether they came from the cache. A listing with a further page is returned but not cached.
 */
async function loadFlexibleAssetFields(
  client: ITGlueClient,
  typeId: number
): Promise<CacheRead<FlexibleAssetField[]>> {
  const read = await flexibleAssetFieldsCache.get(
    flexibleAssetFieldsKey(client, typeId),
    async () => {
      const result = await client.request<Record<string, unknown>>(
        `/flexible_asset_types/${typeId}/relationships/flexible_asset_fields`,
        { page: { size: 1000, number: 1 } }
      );
      return {
        fields: sortFields(result.data.map(toField).filter((f): f is FlexibleAssetField => f !== null)),
        complete: !result.meta.nextPage,
      };
    },
    (value) => value.complete
  );
  return { value: read.value.fields, cached: read.cached };
}

/** A flexible asset type's fields, in display order. */
async function flexibleAssetFields(client: ITGlueClient, typeId: number): Promise<FlexibleAssetField[]> {
  return (await loadFlexibleAssetFields(client, typeId)).value;
}

/** The flexible asset type ID of a raw flexible asset. */
function typeIdOfAsset(raw: JsonApiResource): number {
  const typeId = positiveInteger(raw.attributes?.["flexible-asset-type-id"]);
  if (typeId === undefined) throw new Error(`Flexible asset ${raw.id} has no flexible asset type`);
  return typeId;
}

/**
 * A 422 from IT Glue that is about a field: it mentions traits or fields, or names one of the
 * keys involved. IT Glue refused the request, so nothing was written.
 */
function isFieldMismatchError(err: unknown, keys: string[]): boolean {
  if (apiErrorStatus(err) !== 422) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /trait|field/i.test(msg) || keys.some((k) => k !== "" && msg.includes(k));
}

/** One attempt of a flexible asset write: its result, and whether it failed for a field mismatch. */
interface FlexibleAssetWriteAttempt {
  result: CallToolResult;
  fieldMismatch: boolean;
}

/**
 * Run a flexible asset create with the type's fields, from the cache while fresh. A create sends
 * only the supplied traits, so stale cached fields can at worst refuse it. When cached fields do
 * not match the type (the create is refused locally for a field reason, or IT Glue refuses it with
 * a 422 about a field), the type may have changed since they were cached: drop them and run the
 * create once more with fields read afresh. This is safe because nothing was written either way:
 * a local refusal sends nothing, and a 422 is a rejected request. Fields read fresh by this call
 * are never retried. (Updates and reads that expose trait values always read fresh fields.)
 */
async function withFlexibleAssetFields(
  client: ITGlueClient,
  typeId: number,
  suppliedKeys: string[],
  run: (fields: FlexibleAssetField[]) => Promise<FlexibleAssetWriteAttempt>
): Promise<CallToolResult> {
  const first = await loadFlexibleAssetFields(client, typeId);
  if (!first.cached) return (await run(first.value)).result;
  try {
    const attempt = await run(first.value);
    if (!attempt.fieldMismatch) return attempt.result;
  } catch (err) {
    const keys = [...suppliedKeys, ...first.value.map((f) => f.name_key)];
    if (!isFieldMismatchError(err, keys)) throw err;
  }
  return (await run(await refreshFlexibleAssetFields(client, typeId))).result;
}

/** Drop a type's cached fields, read them afresh, and cache the fresh ones. */
async function refreshFlexibleAssetFields(client: ITGlueClient, typeId: number): Promise<FlexibleAssetField[]> {
  flexibleAssetFieldsCache.delete(flexibleAssetFieldsKey(client, typeId));
  return (await loadFlexibleAssetFields(client, typeId)).value;
}


/** A tool error result for a flexible asset write. Nothing has been sent to IT Glue. */
function writeRefused(message: string): CallToolResult {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/** Whether a traits argument is a non-empty plain object (its shape, not its keys, is right). */
function traitsObjectGiven(traits: unknown): traits is Record<string, unknown> {
  return !!traits && typeof traits === "object" && !Array.isArray(traits) && Object.keys(traits).length > 0;
}

/**
 * The organization listing {@link searchByNameWithFallback} walks, per credential, filters and
 * sort, for ten minutes: a name that matches nothing exactly otherwise re-reads up to five pages
 * of 1,000 organizations on every search.
 */
const organizationListCache = registerCache(
  new TtlCache<NameFallbackListing>({ ttlMs: ORGANIZATION_LIST_TTL_MS, maxEntries: 20 })
);

/**
 * The unfiltered list_flexible_asset_types page, per credential, for an hour. Cached only when
 * the page holds every type (no further page).
 */
const flexibleAssetTypesCache = registerCache(
  new TtlCache<{ data: unknown[]; meta: PaginationMeta }>({ ttlMs: FLEXIBLE_ASSET_TYPES_TTL_MS, maxEntries: 100 })
);

/**
 * Record types that IT Glue accepts attachments on, as the plural path segment
 * used by `/:resource_type/:resource_id/relationships/attachments`.
 *
 * Kept as an explicit list rather than a free-text string so a wrong path is
 * rejected by the schema instead of returning a 404 from the API.
 */
export const ATTACHABLE_RESOURCE_TYPES = [
  "checklists",
  "checklist_templates",
  "configurations",
  "contacts",
  "documents",
  "domains",
  "flexible_assets",
  "locations",
  "passwords",
  "ssl_certificates",
  "tickets",
] as const;

/**
 * Rejects a base64 payload that still carries its data: URI prefix.
 *
 * IT Glue stores whatever it is given, so a prefixed string uploads "cleanly"
 * and produces a corrupt file that only shows up when someone opens it. Cheaper
 * to refuse it here than to debug a broken image later.
 */
function stripDataUriPrefix(content: string): string {
  const match = content.match(/^data:[^;,]*;base64,(.*)$/s);
  return match ? match[1] : content;
}

// Simple IT Glue client
/** Per-attempt timeout for IT Glue API calls. */
const REQUEST_TIMEOUT_MS = 60_000;

/** Wait to report when a 429 has no Retry-After (IT Glue's window is 3,000 requests per 5 minutes). */
const DEFAULT_RETRY_AFTER_SECONDS = 60;

export class ITGlueClient {
  private readonly apiKey?: string;
  private readonly jwt?: string;
  private readonly baseUrl: string;
  private scope?: string;

  constructor(config: {
    apiKey?: string;
    jwt?: string;
    region?: ITGlueRegion;
    baseUrl?: string;
  }) {
    if (!config.apiKey && !config.jwt) {
      throw new Error("ITGlueClient requires either an apiKey or a jwt");
    }
    this.apiKey = config.apiKey;
    this.jwt = config.jwt;

    if (config.baseUrl) {
      this.baseUrl = config.baseUrl;
    } else {
      const region = config.region || "us";
      // REGION_URLS is keyed by ITGlueRegion, but callers reach this via an
      // `as ITGlueRegion` cast on ITGLUE_REGION / X-ITGlue-Region, so the value
      // can be any string at runtime. Validate explicitly: an unknown region
      // used to yield baseUrl=undefined and a "Failed to parse URL from
      // undefined/..." error downstream (issue #40).
      const regionUrl = (REGION_URLS as Record<string, string>)[region];
      if (!regionUrl) {
        throw new Error(
          `Invalid IT Glue region "${region}". Valid regions are: ${Object.keys(REGION_URLS).join(", ")}. ` +
            `ITGLUE_REGION is the IT Glue API region, not your account subdomain. ` +
            `To target a custom API endpoint, set ITGLUE_BASE_URL instead.`
        );
      }
      this.baseUrl = regionUrl;
    }
  }

  /**
   * Build the auth header for outbound requests. JWT (when present) wins over
   * API key because it carries strictly broader scope on the IT Glue API.
   */
  /**
   * A sha256 of this client's endpoint and the credential it sends, for lookup cache keys (see
   * utils/lookup-cache.ts). Never the credential itself.
   */
  get cacheScope(): string {
    this.scope ??= credentialScope(this.baseUrl, this.jwt ? `jwt:${this.jwt}` : `key:${this.apiKey}`);
    return this.scope;
  }

  private authHeaders(): Record<string, string> {
    if (this.jwt) return { Authorization: `Bearer ${this.jwt}` };
    return { "x-api-key": this.apiKey as string };
  }

  private buildQueryString(params: Record<string, unknown>): string {
    const searchParams = new URLSearchParams();

    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;

      if (key === "filter" && typeof value === "object") {
        const filterParams = buildFilterParams(value as Record<string, unknown>);
        for (const [filterKey, filterValue] of Object.entries(filterParams)) {
          searchParams.append(`filter[${filterKey}]`, filterValue);
        }
      } else if (key === "page" && typeof value === "object") {
        const pageObj = value as { size?: number; number?: number };
        const size = clampPageSize(pageObj.size);
        if (size !== null) searchParams.append("page[size]", String(size));
        if (pageObj.number) searchParams.append("page[number]", String(pageObj.number));
      } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        searchParams.append(key, String(value));
      }
    }

    const queryString = searchParams.toString();
    return queryString ? `?${queryString}` : "";
  }

  /**
   * fetch() with the bounded rate-limit retry (see rate-limit.ts) and a fresh
   * timeout per attempt. Throws "IT Glue API error (<status>): ..." on any
   * non-2xx; a 429 that outlasts the retry also says "Try again in N s.".
   */
  private async send(url: string, init: RequestInit): Promise<Response> {
    const label = `${init.method ?? "GET"} ${new URL(url).pathname}`;
    const response = await fetchWithRateLimitRetry(url, label, () => ({
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }));
    if (!response.ok) {
      const errorBody = await response.text();
      if (response.status === 429) {
        const retryAfterSeconds = retryAfterSecondsOf(response) ?? DEFAULT_RETRY_AFTER_SECONDS;
        throw new ITGlueRateLimitError(
          `IT Glue API error (429): IT Glue rate-limited the request (HTTP 429). ` +
            `Try again in ${retryAfterSeconds} s. ${errorBody}`,
          retryAfterSeconds
        );
      }
      // A 503 that still carries Retry-After (over the cap, retries used up,
      // or a write that is never replayed) keeps the requested wait.
      const retryAfterSeconds = response.status === 503 ? retryAfterSecondsOf(response) : undefined;
      if (retryAfterSeconds !== undefined) {
        throw new Error(`IT Glue API error (503): Try again in ${retryAfterSeconds} s. ${errorBody}`);
      }
      throw new Error(`IT Glue API error (${response.status}): ${errorBody}`);
    }
    return response;
  }

  async request<T>(
    path: string,
    params: Record<string, unknown> = {}
  ): Promise<{ data: T[]; meta: PaginationMeta }> {
    const url = `${this.baseUrl}${path}${this.buildQueryString(params)}`;

    const response = await this.send(url, {
      method: "GET",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/vnd.api+json",
        Accept: "application/vnd.api+json",
      },
    });


    const json = (await response.json()) as JsonApiResponse;

    if (json.errors && json.errors.length > 0) {
      const errorMessages = json.errors.map((e) => e.detail || e.title).join(", ");
      throw new Error(`IT Glue API error: ${errorMessages}`);
    }

    const data = Array.isArray(json.data)
      ? json.data.map(deserializeResource)
      : [deserializeResource(json.data)];

    const meta: PaginationMeta = {
      currentPage: json.meta?.["current-page"] || 1,
      nextPage: json.meta?.["next-page"] || null,
      prevPage: json.meta?.["prev-page"] || null,
      totalPages: json.meta?.["total-pages"] || 1,
      totalCount: json.meta?.["total-count"] || data.length,
    };

    return { data: data as T[], meta };
  }

  async get<T>(path: string, params: Record<string, unknown> = {}): Promise<T> {
    const result = await this.request<T>(path, params);
    return result.data[0];
  }

  /**
   * One resource exactly as IT Glue returns it, without converting attribute keys to camelCase.
   * Flexible asset traits are keyed by each field's name-key (for example `wan-ip`); the camelCase
   * conversion in request() would change those keys, and writes need the originals.
   */
  async getRaw(path: string): Promise<JsonApiResource> {
    const url = `${this.baseUrl}${path}`;

    const response = await this.send(url, {
      method: "GET",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/vnd.api+json",
        Accept: "application/vnd.api+json",
      },
    });

    const json = (await response.json()) as JsonApiResponse;

    if (json.errors && json.errors.length > 0) {
      const errorMessages = json.errors.map((e) => e.detail || e.title).join(", ");
      throw new Error(`IT Glue API error: ${errorMessages}`);
    }

    return Array.isArray(json.data) ? json.data[0] : json.data;
  }

  /**
   * One resource plus the JSON:API `included` records, both deserialized, for a read that asks
   * IT Glue to side-load related records (`include=...`). `included` is undefined when the
   * response has no `included` member (the include was not honoured).
   */
  async getWithIncluded(
    path: string,
    params: Record<string, unknown> = {}
  ): Promise<{ data: Record<string, unknown>; included: Record<string, unknown>[] | undefined }> {
    const url = `${this.baseUrl}${path}${this.buildQueryString(params)}`;

    const response = await this.send(url, {
      method: "GET",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/vnd.api+json",
        Accept: "application/vnd.api+json",
      },
    });

    const json = (await response.json()) as JsonApiResponse;

    if (json.errors && json.errors.length > 0) {
      const errorMessages = json.errors.map((e) => e.detail || e.title).join(", ");
      throw new Error(`IT Glue API error: ${errorMessages}`);
    }

    const resource = Array.isArray(json.data) ? json.data[0] : json.data;
    return {
      data: deserializeResource(resource),
      included: Array.isArray(json.included) ? json.included.map(deserializeResource) : undefined,
    };
  }

  async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl}${path}`;

    const response = await this.send(url, {
      method: "POST",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/vnd.api+json",
        Accept: "application/vnd.api+json",
      },
      body: JSON.stringify(body),
    });


    const json = (await response.json()) as JsonApiResponse;

    if (json.errors && json.errors.length > 0) {
      const errorMessages = json.errors.map((e) => e.detail || e.title).join(", ");
      throw new Error(`IT Glue API error: ${errorMessages}`);
    }

    const resource = Array.isArray(json.data) ? json.data[0] : json.data;
    return deserializeResource(resource) as T;
  }

  async patch<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
    const url = `${this.baseUrl}${path}`;

    const response = await this.send(url, {
      method: "PATCH",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/vnd.api+json",
        Accept: "application/vnd.api+json",
      },
      body: Object.keys(body).length > 0 ? JSON.stringify(body) : undefined,
    });


    const json = (await response.json()) as JsonApiResponse;

    if (json.errors && json.errors.length > 0) {
      const errorMessages = json.errors.map((e) => e.detail || e.title).join(", ");
      throw new Error(`IT Glue API error: ${errorMessages}`);
    }

    const resource = Array.isArray(json.data) ? json.data[0] : json.data;
    return deserializeResource(resource) as T;
  }

  /**
   * Delete a resource. Resolves with no value.
   *
   * Most IT Glue deletes are path-addressed and take no body (for example
   * `DELETE /documents/:id/relationships/sections/:id`). Documents themselves
   * are the exception: there is no `DELETE /documents/:id`. Permanent
   * deletion is bulk destroy (`DELETE /documents`), and the caller must pass
   * the JSON:API body that identifies the records. Omit `body` for
   * path-addressed deletes.
   */
  async delete(path: string, body?: Record<string, unknown>): Promise<void> {
    const url = `${this.baseUrl}${path}`;

    await this.send(url, {
      method: "DELETE",
      headers: {
        ...this.authHeaders(),
        ...(body ? { "Content-Type": "application/vnd.api+json" } : {}),
        Accept: "application/vnd.api+json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  }
}

/**
 * Create a document *with* its body content.
 *
 * IT Glue's Documents API accepts but does not persist a top-level `content`
 * attribute on POST — documents are section-structured, so a document's body
 * only exists once a child `document-sections` resource has been created.
 * This helper performs the full flow: POST the document, then (if content was
 * supplied) POST a `Document::Text` section against it.
 *
 * Payload shape verified live against IT Glue's API: the section-type lives
 * in the `resource_type` attribute (values `Document::Text` or
 * `Document::Heading`). The `section-type` field is accepted but ignored; a
 * `relationships.resource` binding causes HTTP 400
 * `"param is missing or the value is empty: resource_type"`.
 *
 * Returns the deserialized document resource (not the section) so the caller
 * sees the same shape as a simple POST.
 */
export async function createDocumentWithContent(
  client: ITGlueClient,
  args: {
    organization_id: number | string;
    name: string;
    content?: string;
    document_folder_id?: number | string;
  }
): Promise<Record<string, unknown>> {
  const attributes: Record<string, unknown> = { name: args.name };
  if (args.document_folder_id !== undefined && args.document_folder_id !== null) {
    // Verified live 2026-05-12: IT Glue accepts both snake_case
    // `document_folder_id` and kebab-case `document-folder-id` on write
    // (both reach the same validation path; 99999999 → 422 "must exist in
    // the same organization"). We use snake_case to match the precedent set
    // by `resource_type` on document-sections.
    attributes.document_folder_id = args.document_folder_id;
  }

  const newDoc = await client.post<Record<string, unknown>>(
    `/organizations/${args.organization_id}/relationships/documents`,
    {
      data: {
        type: "documents",
        attributes,
      },
    }
  );

  if (args.content !== undefined && args.content !== "") {
    const docId = String(newDoc.id);
    try {
      await client.post(`/documents/${docId}/relationships/sections`, {
        data: {
          type: "document-sections",
          attributes: {
            resource_type: "Document::Text",
            content: args.content,
          },
        },
      });
    } catch (err) {
      // The document already exists. Say so, with its ID, so the caller does not
      // create a duplicate document. The section may exist too (for example after
      // a timeout), so the caller checks before adding the content again.
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Document ${docId} was created, but adding its content failed: ${msg} ` +
          `Do not create the document again. The content may still have been saved: check with ` +
          `list_document_sections (document_id ${docId}) first, and only if it is missing add it with ` +
          `create_document_section (document_id ${docId}, section_type text).`,
        { cause: err }
      );
    }
  }

  return newDoc;
}

/**
 * Parse a folder reference supplied by the user. This is the last-resort
 * folder prompt for when folder *names* cannot be enumerated — i.e. the
 * tenant's API key does not (yet) expose the Document Folders resource and no
 * JWT fallback is available (see the README). It accepts inputs the user can
 * copy out of their browser tab while looking at the folder they want:
 *
 *   - empty / whitespace → root
 *   - bare numeric id    → folder
 *   - URL containing `/documents/folder/<id>/` → folder
 *   - URL containing `/docs/<id>` or `/DOC-<org>-<id>` → doc (caller GETs
 *     the doc and reads its `document-folder-id` to resolve the folder)
 *   - anything else      → invalid
 */
export type FolderReference =
  | { kind: "root" }
  | { kind: "folder"; folderId: number }
  | { kind: "doc"; docId: number }
  | { kind: "invalid"; input: string };

/**
 * IT Glue document folder resource shape (subset used by the folder-picker
 * path). Folders are nested via `parent-id` (kebab) on the wire; the
 * helper also accepts `parent_id` defensively.
 */
export interface DocumentFolderResource {
  id: string;
  attributes?: Record<string, unknown>;
}

/**
 * Turn a flat folder list into elicitation-picker options.
 *
 * The `__root__` sentinel is pinned first so picking "no folder" stays
 * distinguishable from declining. Other entries are labelled with their full
 * breadcrumb path (so duplicate folder names under different parents stay
 * distinguishable), then locale-collated.
 *
 * Cycle-safe via a `seen` set; orphan folders (parent id pointing nowhere)
 * fall back to their own name only.
 */
export function buildFolderPickerOptions(
  folders: DocumentFolderResource[]
): Array<{ value: string; label: string }> {
  const byId = new Map<string, DocumentFolderResource>(
    folders.map((f) => [f.id, f])
  );

  const labelFor = (f: DocumentFolderResource): string => {
    const parts: string[] = [];
    let cur: DocumentFolderResource | undefined = f;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const attrs: Record<string, unknown> = cur.attributes ?? {};
      parts.unshift(String(attrs.name ?? `folder ${cur.id}`));
      const parentId = attrs["parent-id"] ?? attrs.parent_id;
      cur = parentId != null ? byId.get(String(parentId)) : undefined;
    }
    return parts.join(" / ");
  };

  return [
    { value: "__root__", label: "(Root — no folder)" },
    ...folders
      .map((f) => ({ value: String(f.id), label: labelFor(f) }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
}

export function parseFolderReference(input: string | null | undefined): FolderReference {
  if (input == null) return { kind: "root" };
  const trimmed = input.trim();
  if (trimmed === "") return { kind: "root" };

  if (/^\d+$/.test(trimmed)) {
    return { kind: "folder", folderId: Number(trimmed) };
  }

  const folderMatch = trimmed.match(/\/documents\/folder\/(\d+)/);
  if (folderMatch) return { kind: "folder", folderId: Number(folderMatch[1]) };

  const docMatch =
    trimmed.match(/\/docs\/(\d+)/) ??
    trimmed.match(/\/DOC-\d+-(\d+)/i);
  if (docMatch) return { kind: "doc", docId: Number(docMatch[1]) };

  return { kind: "invalid", input: trimmed };
}

/**
 * Advisory note for `search_documents` results.
 *
 * IT Glue's `/organizations/:id/relationships/documents` endpoint returns only
 * ROOT-LEVEL documents unless a `filter[document_folder_id]` is supplied. The
 * handler defaults to `filter[document_folder_id]=null` (which — despite the
 * name — returns ALL documents including foldered ones) so this note is only
 * emitted when the tenant's API rejected both folder-inclusive filter forms
 * and the search degraded to the legacy root-only listing. Without the caveat
 * the model reports that truncated count as authoritative ("this org has 1
 * document" for an org holding thousands).
 *
 * Returns a note to prepend to the result, or null when a folder filter was
 * applied (in which case the result is complete for that folder's scope).
 */
export function rootLevelDocumentsNote(opts: {
  folderFiltered: boolean;
  haveJwt: boolean;
}): string | null {
  if (opts.folderFiltered) return null;
  return (
    "NOTE: this listing contains only ROOT-LEVEL documents. The folder-inclusive filter forms " +
    "(filter[document_folder_id]=null and its [ne] variant) were rejected by this IT Glue tenant's " +
    "API, so the search degraded to the legacy root-only listing. Documents inside folders are NOT " +
    "included here and are NOT reflected in meta.total-count — do not report this as the " +
    "organization's complete document count. To include foldered documents, call " +
    "list_document_folders, then re-run search_documents with document_folder_id for each folder." +
    (opts.haveJwt
      ? ""
      : " list_document_folders works with an API key on tenants where IT Glue exposes the " +
        "Document Folders resource; a JWT (ITGLUE_JWT) is only needed as a fallback if it does not. " +
        "See the README.")
  );
}

/**
 * Advisory note prepended to `search_documents` results when the
 * folder-inclusive listing succeeded: tells the model how to read folder
 * membership off each document instead of assuming a flat listing.
 */
export function folderedDocumentsIncludedNote(): string {
  return (
    "NOTE: this listing includes documents inside folders. Each document's documentFolderId " +
    "identifies its folder (null/absent = organization root). Use list_document_folders to " +
    "resolve folder names."
  );
}

/**
 * Drop one top-level field from every resource in a list result.
 *
 * `deserializeResource` flattens `attributes` and camelCases the keys, so the
 * fields these list tools want to withhold sit at the top level of each record.
 */
function omitResourceField(items: unknown[], field: string): unknown[] {
  return items.map((item) => {
    if (item && typeof item === "object" && field in item) {
      const { [field]: _omitted, ...rest } = item as Record<string, unknown>;
      return rest;
    }
    return item;
  });
}

/**
 * Strip each document's full body from a `search_documents` listing.
 *
 * IT Glue's documents list endpoint embeds every document's full sectioned body
 * in a `content` array. That body dominates the payload — on a heavily-foldered
 * org it is ~90% of the bytes — so passing it through makes the list response so
 * large it can exceed the MCP client's response limit and hang with no error
 * (issue #55: folder enumeration works, but viewing the documents inside chokes).
 * search_documents is a LIST/SEARCH tool, so it returns metadata only; full-body
 * retrieval stays with get_document / list_document_sections.
 *
 * Coupled to IT Glue's current field name: the body arrives as a top-level
 * `content` key. If IT Glue renames the body field or adds another heavy one,
 * revisit this.
 */
export function stripDocumentBodies(docs: unknown[]): unknown[] {
  return omitResourceField(docs, "content");
}

/**
 * Remove secret material from a `search_passwords` listing.
 *
 * `search_passwords` asks IT Glue not to send secrets (`show_password=false`),
 * but that is a request, not a guarantee: it is one query parameter away from
 * being dropped by a refactor, and a tenant or API version that ignores it would
 * spill every matched secret into the model's context in a single bulk listing.
 * Reading a secret is `get_password`'s job — one id at a time, deliberately — so
 * the list tool strips the value on the way out regardless of what came back.
 */
export function stripPasswordValues(passwords: unknown[]): unknown[] {
  return omitResourceField(passwords, "password");
}

/**
 * The only fields get_password_metadata returns. An allow-list, not a deny-list: a field IT Glue
 * adds later (or the secret, if show_password=false is ignored) is left out by default. Notes are
 * excluded because they often hold PINs and recovery codes.
 */
export const PASSWORD_METADATA_FIELDS = [
  "id", "name", "username", "url", "organizationId", "organizationName", "passwordCategoryId",
  "passwordCategoryName", "archived", "restricted", "resourceUrl", "createdAt", "updatedAt",
  "passwordUpdatedAt",
] as const;

/** Advisory that document bodies are omitted from `search_documents` results. */
export function documentBodyOmittedNote(): string {
  return (
    "NOTE: document bodies are omitted from these results to keep the listing small — each " +
    "item is metadata only. Call get_document (or list_document_sections) to read a specific " +
    "document's content."
  );
}

/**
 * Warning attached to a `search_*` result that ran WITHOUT an organization
 * filter.
 *
 * These tools try to scope themselves by eliciting an organization name when
 * `organization_id` is omitted. That can fail to produce a scope in several
 * ways: elicitation is unavailable on any client that doesn't support it
 * — notably through the MCP gateway, which does not proxy server-initiated
 * requests — the user can decline, and the name they give can match no
 * organization at all. Every one of those paths silently widened the search to
 * the whole account. A caller that asked for "the VPN password for Acme" then
 * received an arbitrary page drawn from every organization and reasonably
 * concluded the entry did not exist.
 *
 * The query still runs (organization_id is genuinely optional — an account-wide
 * search is a legitimate request). What changes is that the result now says
 * which search actually happened, so an unscoped miss can't be read as proof of
 * absence. The wording deliberately does not blame a particular cause: the
 * handler can't tell "could not ask" from "asked, and nothing matched", and
 * naming the wrong one sends the reader after the wrong fix.
 */
export function unscopedSearchNote(
  resource: string,
  meta: PaginationMeta
): string {
  return (
    `NOTE: this search was NOT scoped to an organization — no organization_id was ` +
    `supplied and one could not be determined, ` +
    `so it searched ${resource} across ALL organizations — returning page ${meta.currentPage} ` +
    `of ${meta.totalPages} (${meta.totalCount} matching entries account-wide). ` +
    `An empty or unexpected result here does NOT mean the entry is absent. ` +
    `To scope the search, call search_organizations to find the organization's id, ` +
    `then re-run this tool with organization_id set.`
  );
}

/**
 * The unscoped-search warning, emitted only when no organization filter
 * actually went out on the wire.
 *
 * Deliberately keyed off the built filter rather than the caller's raw
 * `organization_id`. The handlers apply the filter under `if (orgId)` but the
 * warning used to be gated on `orgId === undefined`, so a falsy-but-present id
 * (`0`, or the `NaN` from `Number(<non-numeric id>)` after an elicited lookup)
 * fell through the gap: the scope was dropped AND the warning suppressed. One
 * helper reading the filter keeps the two from drifting apart again.
 */
function unscopedSearchNoteFor(
  resource: string,
  filter: Record<string, unknown>,
  meta: PaginationMeta
): string {
  return filter.organizationId === undefined
    ? unscopedSearchNote(resource, meta)
    : "";
}

/** Which filter form ultimately produced a `search_documents` listing. */
export type DocumentSearchAttempt = "null-filter" | "ne-filter" | "unfiltered";

/**
 * Fetch an organization's documents, defaulting to a folder-INCLUSIVE listing.
 *
 * IT Glue's documents relationship endpoint returns only root-level documents
 * unless `filter[document_folder_id]` is supplied. Passing the literal value
 * `null` returns ALL documents (foldered ones included); the
 * `filter[document_folder_id][ne]=` form is a community-verified alternative.
 * Layered degradation, so tenants whose API rejects either form still work:
 *
 *   1. `filter[document_folder_id]=null`   → all documents
 *   2. `filter[document_folder_id][ne]=`   → all documents (alternate form)
 *   3. unfiltered                          → root-level only (legacy)
 *
 * Only a 400/422 (filter rejected) triggers the next layer — anything else
 * (401/404/5xx) propagates to the caller unchanged.
 */
export async function requestDocumentsWithFolderDefault(
  client: ITGlueClient,
  organizationId: number | string,
  params: Record<string, unknown>
): Promise<{
  result: { data: unknown[]; meta: PaginationMeta };
  attempt: DocumentSearchAttempt;
}> {
  const path = `/organizations/${organizationId}/relationships/documents`;
  const withFolderFilter = (folderFilter: Record<string, unknown>) => ({
    ...params,
    filter: { ...((params.filter as Record<string, unknown>) ?? {}), ...folderFilter },
  });
  const filterRejected = (err: unknown) => {
    const status = apiErrorStatus(err);
    return status === 400 || status === 422;
  };

  try {
    const result = await client.request(path, withFolderFilter({ document_folder_id: "null" }));
    return { result, attempt: "null-filter" };
  } catch (err) {
    if (!filterRejected(err)) throw err;
  }

  try {
    const result = await client.request(path, withFolderFilter({ document_folder_id: { ne: "" } }));
    return { result, attempt: "ne-filter" };
  } catch (err) {
    if (!filterRejected(err)) throw err;
  }

  const result = await client.request(path, params);
  return { result, attempt: "unfiltered" };
}

/**
 * IT Glue page size cap, used as the fetch size for
 * {@link searchByNameWithFallback}'s broad listing.
 */
const NAME_FALLBACK_PAGE_SIZE = 1000;

/**
 * Max IT Glue pages {@link searchByNameWithFallback} will walk before giving
 * up, so a name that matches nothing doesn't walk an entire multi-thousand
 * -record account one page at a time.
 */
const NAME_FALLBACK_MAX_PAGES = 5;

/**
 * Result of a {@link searchByNameWithFallback} client-side substring search.
 *
 * `data` and `meta` describe the CALLER's requested page — not the
 * underlying IT Glue fetch. Matches are accumulated across the fallback's own
 * (up to NAME_FALLBACK_MAX_PAGES) requests, at NAME_FALLBACK_PAGE_SIZE each,
 * before `data` is sliced down to the caller's `page.size`/`page.number` and
 * `meta` (currentPage/nextPage/prevPage/totalPages/totalCount) is computed
 * over that accumulated match set, exactly as if it had come back from IT
 * Glue directly.
 */
export interface NameFallbackResult {
  /** The caller's requested page of matches — already sliced, ready to return as-is. */
  data: unknown[];
  /** Pagination over the accumulated matches (not over the underlying IT Glue pages fetched to find them). */
  meta: PaginationMeta;
  /**
   * True when the underlying listing hit NAME_FALLBACK_MAX_PAGES while a
   * page still reported a `nextPage` — i.e. the search gave up before
   * exhausting the resource, so `meta.totalCount` (and therefore `data`) may
   * be missing matches that exist beyond the pages actually walked.
   */
  capped: boolean;
}

/**
 * True when a `filter[name]` query came back with records that do not match
 * the name - IT Glue silently ignored the filter. Observed for documents: with
 * `filter[document_folder_id]=null` (the folder-inclusive listing) IT Glue
 * returns every document in the organization regardless of `filter[name]`.
 * An honoured exact-match filter only returns records whose name equals the
 * filter, so any record whose name is not equal to it (case-insensitively,
 * ignoring surrounding spaces) proves the filter was dropped. Equality rather
 * than "contains" matters: an unfiltered page can easily hold only names that
 * contain the text, but practically never only names that equal it. Records
 * without a string name are ignored.
 */
export function nameFilterWasIgnored(items: unknown[], name: string): boolean {
  const needle = name.trim().toLowerCase();
  return items.some((item) => {
    const itemName = (item as { name?: unknown } | null)?.name;
    return typeof itemName === "string" && itemName.trim().toLowerCase() !== needle;
  });
}

/**
 * Client-side "contains" search for a resource whose IT Glue `filter[name]`
 * is exact-match only.
 *
 * Organizations and Documents match `filter[name]` exactly rather than
 * partially, unlike most other IT Glue resources (Configurations, Locations,
 * Passwords) whose `filter[name]` genuinely does a case-insensitive contains
 * match. Callers should therefore try the cheap, correct path first — send
 * `filter[name]` as-is, which is fast and right whenever the caller already
 * has the exact name — and only reach for this when that comes back empty.
 *
 * This walks `fetchPage` at the maximum IT Glue page size, matching `name`
 * case-insensitively as a substring, until a page reports no `nextPage` or
 * NAME_FALLBACK_MAX_PAGES is reached (`capped: true` in the latter case — the
 * result may be incomplete). The caller's requested page is then sliced out
 * of the accumulated matches, so pagination behaves the same as any other
 * search result from the tool's perspective. Callers also use it when
 * {@link nameFilterWasIgnored} shows IT Glue dropped the name filter.
 *
 * With `listingCache`, the walked listing is kept under `key` (search_organizations keeps the
 * organization listing for ten minutes), so later searches match against it without re-reading.
 */
export async function searchByNameWithFallback(
  fetchPage: (page: {
    size: number;
    number: number;
  }) => Promise<{ data: unknown[]; meta: PaginationMeta }>,
  name: string,
  page: { size: number; number: number },
  listingCache?: { cache: TtlCache<NameFallbackListing>; key: string }
): Promise<NameFallbackResult> {
  const listing = listingCache
    ? (await listingCache.cache.get(listingCache.key, () => walkNameFallbackListing(fetchPage))).value
    : await walkNameFallbackListing(fetchPage);
  const needle = name.toLowerCase();
  const matches = listing.items.filter((item) => {
    const itemName = (item as { name?: unknown } | null)?.name;
    return typeof itemName === "string" && itemName.toLowerCase().includes(needle);
  });
  const capped = listing.capped;

  const totalCount = matches.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / page.size));
  const start = (page.number - 1) * page.size;

  return {
    data: matches.slice(start, start + page.size),
    meta: {
      currentPage: page.number,
      nextPage: page.number < totalPages ? page.number + 1 : null,
      prevPage: page.number > 1 ? page.number - 1 : null,
      totalPages,
      totalCount,
    },
    capped,
  };
}

/**
 * Every record {@link searchByNameWithFallback} read, before matching. `capped` as in
 * {@link NameFallbackResult}: the walk stopped at NAME_FALLBACK_MAX_PAGES with more to read.
 */
export interface NameFallbackListing {
  items: unknown[];
  capped: boolean;
}

/**
 * Read the listing a name fallback matches against: pages of NAME_FALLBACK_PAGE_SIZE until one
 * reports no `nextPage`, or NAME_FALLBACK_MAX_PAGES. A failed page throws, so a partly read
 * listing is never returned (or cached). A capped listing is the walk's normal, complete result:
 * the same request always reads the same first pages.
 */
async function walkNameFallbackListing(
  fetchPage: (page: { size: number; number: number }) => Promise<{ data: unknown[]; meta: PaginationMeta }>
): Promise<NameFallbackListing> {
  const items: unknown[] = [];
  let capped = false;
  for (let pageNumber = 1; pageNumber <= NAME_FALLBACK_MAX_PAGES; pageNumber++) {
    const result = await fetchPage({ size: NAME_FALLBACK_PAGE_SIZE, number: pageNumber });
    items.push(...result.data);
    if (!result.meta.nextPage) break;
    if (pageNumber === NAME_FALLBACK_MAX_PAGES) capped = true;
  }
  return { items, capped };
}

/**
 * Page arguments for the lookup list tools (list_configuration_types and the like): page_size
 * 1-1000 (default 50) and page_number from 1 (default 1).
 */
export function lookupPage(
  args: Record<string, unknown> | undefined
): { size: number; number: number } | { error: string } {
  const size = args?.page_size === undefined ? 50 : positiveInteger(args.page_size);
  if (size === undefined || size > 1000) return { error: "page_size must be an integer from 1 to 1000" };
  const number = args?.page_number === undefined ? 1 : positiveInteger(args.page_number);
  if (number === undefined) return { error: "page_number must be a positive integer" };
  return { size, number };
}

/** One lookup record as the list tools return it: id and name, plus manufacturer_id for a model. */
export function compactLookupRecord(record: unknown): Record<string, unknown> {
  const r = (record ?? {}) as Record<string, unknown>;
  const compact: Record<string, unknown> = { id: r.id, name: r.name };
  if (r.manufacturerId !== undefined) compact.manufacturer_id = r.manufacturerId;
  return compact;
}

/** Longest manufacturer or model name create_manufacturer / create_model accept. */
export const LOOKUP_NAME_MAX_LENGTH = 255;

/**
 * A manufacturer or model name as it is compared for duplicates: trimmed, runs of whitespace
 * made one space, lower case ("  Apeos  c4570 " and "APEOS C4570" are the same model).
 */
export function lookupNameKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/** The name argument of a create/check tool, trimmed with whitespace runs collapsed, or an error. */
export function lookupCreateName(value: unknown): { name: string } | { error: string } {
  if (typeof value !== "string" || value.trim() === "") {
    return { error: "name is required and must be a non-empty string" };
  }
  const name = value.trim().replace(/\s+/g, " ");
  if (name.length > LOOKUP_NAME_MAX_LENGTH) {
    return { error: `name must be at most ${LOOKUP_NAME_MAX_LENGTH} characters (got ${name.length})` };
  }
  return { name };
}

/**
 * Records in a listing whose name is the same as `name` once both are compared with
 * {@link lookupNameKey} (case-insensitive, whitespace-insensitive, whole name).
 */
export function sameNameRecords(records: unknown[], name: string): Array<Record<string, unknown>> {
  const key = lookupNameKey(name);
  return records.filter((r): r is Record<string, unknown> => {
    const n = (r as { name?: unknown } | null)?.name;
    return typeof n === "string" && lookupNameKey(n) === key;
  });
}

/**
 * Result of check_model / check_manufacturer, and the duplicate check create_model /
 * create_manufacturer run first. canCreate is false when a record with the same name already
 * exists (existing names it), the manufacturer of a model does not exist, or the listing was too
 * long to check in full (more than 5000 records: fails closed); problems says why, in
 * IDs only (names are IT Glue free text, and a host may put problems into an error message).
 */
export interface LookupCreateCheck {
  canCreate: boolean;
  resource: "model" | "manufacturer";
  name: string;
  manufacturer_id?: number;
  existing: Record<string, unknown> | null;
  problems: string[];
}

/**
 * The check could not read the whole listing (over NAME_FALLBACK_MAX_PAGES pages) and found no
 * match in what it read: refuse rather than risk a duplicate further on (fails closed).
 */
function cappedCheck(
  base: Pick<LookupCreateCheck, "resource" | "name" | "manufacturer_id">,
  what: string
): LookupCreateCheck {
  return {
    ...base,
    canCreate: false,
    existing: null,
    problems: [
      `The duplicate check could not finish: ${what} has more than ` +
        `${NAME_FALLBACK_MAX_PAGES * NAME_FALLBACK_PAGE_SIZE} records, and a record with this name may exist ` +
        `past the ones read. Nothing can be created through this tool; create it in IT Glue after checking there.`,
    ],
  };
}

/** Is there already a model with this name under the manufacturer (and does the manufacturer exist)? */
export async function checkModelCreate(
  client: ITGlueClient,
  manufacturerId: number,
  name: string
): Promise<LookupCreateCheck> {
  const base = { resource: "model" as const, name, manufacturer_id: manufacturerId };
  try {
    await client.get(`/manufacturers/${manufacturerId}`);
  } catch (err) {
    if (apiErrorStatus(err) !== 404) throw err;
    return {
      ...base,
      canCreate: false,
      existing: null,
      problems: [
        `IT Glue has no manufacturer ${manufacturerId} (404). Find the manufacturer with list_manufacturers, ` +
          `or create it first with create_manufacturer.`,
      ],
    };
  }
  const listing = await walkNameFallbackListing((p) =>
    client.request<Record<string, unknown>>(`/manufacturers/${manufacturerId}/relationships/models`, {
      sort: "name",
      page: p,
    })
  );
  const matches = sameNameRecords(listing.items, name);
  if (matches.length > 0) {
    const existing = compactLookupRecord(matches[0]);
    return {
      ...base,
      canCreate: false,
      existing,
      problems: [
        `Manufacturer ${manufacturerId} already has a model with this name (model_id ${String(existing.id)}, ` +
          `compared case-insensitively). No create is needed: use model_id ${String(existing.id)}.`,
      ],
    };
  }
  if (listing.capped) return cappedCheck(base, `manufacturer ${manufacturerId}'s model list`);
  return { ...base, canCreate: true, existing: null, problems: [] };
}

/** Is there already a manufacturer with this name? filter[name] first, then the whole listing. */
export async function checkManufacturerCreate(client: ITGlueClient, name: string): Promise<LookupCreateCheck> {
  const base = { resource: "manufacturer" as const, name };
  const fetchPage = (p: { size: number; number: number }, filter?: Record<string, unknown>) =>
    client.request<Record<string, unknown>>("/manufacturers", { ...(filter ? { filter } : {}), sort: "name", page: p });
  let matches = sameNameRecords((await fetchPage({ size: 100, number: 1 }, { name })).data, name);
  let capped = false;
  if (matches.length === 0) {
    // filter[name] may be exact and case-sensitive, or ignored: compare against the whole list.
    const listing = await walkNameFallbackListing((p) => fetchPage(p));
    matches = sameNameRecords(listing.items, name);
    capped = listing.capped;
  }
  if (matches.length > 0) {
    const existing = compactLookupRecord(matches[0]);
    return {
      ...base,
      canCreate: false,
      existing,
      problems: [
        `A manufacturer with this name already exists (manufacturer_id ${String(existing.id)}, compared ` +
          `case-insensitively). No create is needed: use manufacturer_id ${String(existing.id)}.`,
      ],
    };
  }
  if (capped) return cappedCheck(base, "the manufacturer list");
  return { ...base, canCreate: true, existing: null, problems: [] };
}

/** Note on a lookup result that came from the client-side substring match. */
function lookupNameNote(resource: string, name: string, noServerFilter: boolean, capped: boolean): string {
  return (
    (noServerFilter
      ? `NOTE: IT Glue has no name filter for ${resource}, so "${name}" was matched here`
      : `NOTE: IT Glue's filter[name] found no ${resource} named exactly "${name}", so this result comes from a match`) +
    ` by case-insensitive substring over the listing.` +
    (capped
      ? ` The listing was capped at ${NAME_FALLBACK_MAX_PAGES * NAME_FALLBACK_PAGE_SIZE} records, so there may be ` +
        `further matches; pass manufacturer_id or a longer name to narrow it.`
      : "")
  );
}

/**
 * Advisory note attached when {@link searchByNameWithFallback} produced the
 * result, so the model doesn't mistake a client-side substring match (and a
 * possibly-capped one) for IT Glue's own search.
 */
export function nameFallbackNote(resource: string, name: string, capped: boolean): string {
  return (
    `NOTE: IT Glue's filter[name] matches ${resource} EXACTLY, not partially, so the exact-match ` +
    `query for "${name}" returned nothing and this result comes from a client-side, case-insensitive ` +
    `substring match instead.` +
    (capped
      ? ` The underlying listing was capped at ${NAME_FALLBACK_MAX_PAGES * NAME_FALLBACK_PAGE_SIZE} ` +
        `records before matching, so there may be further matches beyond that not reflected here.`
      : "")
  );
}

/**
 * Enumerate an organization's document folders using API-key auth.
 *
 * IT Glue's public API now documents a Document Folders resource, but the
 * rollout across tenants (2026) means a given tenant may expose it at the
 * organization relationship path, at the top level, or not at all. Tries the
 * relationship path first, then `/document_folders?filter[organization_id]=`
 * if that 404s.
 *
 * Returns the folder listing on success, or null when the API key was
 * rejected (401/403) or the resource is not exposed (404) — the caller should
 * fall back to JWT auth. Any other error propagates unchanged.
 */
export async function listDocumentFoldersViaApiKey(
  client: ITGlueClient,
  organizationId: number | string,
  params: Record<string, unknown>
): Promise<{ data: unknown[]; meta: PaginationMeta } | null> {
  const apiKeyBlocked = (err: unknown) => {
    const status = apiErrorStatus(err);
    return status === 401 || status === 403 || status === 404;
  };

  try {
    return await client.request(
      `/organizations/${organizationId}/relationships/document_folders`,
      params
    );
  } catch (err) {
    if (!apiKeyBlocked(err)) throw err;
    if (apiErrorStatus(err) !== 404) return null;
  }

  // The relationship path 404'd — the tenant may expose the public resource
  // only at the top level. Note this second path is a probe, not a contract:
  // the developer docs document the nested
  // `/organizations/:id/relationships/document_folders` routes and a top-level
  // bulk `PATCH /document_folders`, but no top-level GET index. It is tried
  // only after the documented route 404s, and any 401/403/404 here returns
  // null so the caller falls through to the honest JWT-fallback message rather
  // than surfacing an API error.
  try {
    return await client.request("/document_folders", {
      ...params,
      filter: {
        ...((params.filter as Record<string, unknown>) ?? {}),
        organization_id: organizationId,
      },
    });
  } catch (err) {
    if (!apiKeyBlocked(err)) throw err;
    return null;
  }
}

// Credential extraction from gateway headers
export interface GatewayCredentials {
  apiKey?: string;
  jwt?: string;
  region?: ITGlueRegion;
  baseUrl?: string;
}

// An unresolved MCPB/DXT manifest placeholder, e.g. "${user_config.itglue_jwt}".
// Desktop hosts inject the config template verbatim when its optional user_config
// field is left blank, so the literal string arrives in the env var / header.
const CONFIG_PLACEHOLDER = /^\$\{.*\}$/;

/**
 * Normalise a single credential read from an env var or gateway header.
 *
 * Returns `undefined` for values that are effectively absent, so the auth layer
 * treats them as "no credential" rather than a real secret:
 *   - undefined / empty / whitespace-only
 *   - an unresolved manifest placeholder like `${user_config.itglue_jwt}`
 *
 * Root cause of issue #73: a blank optional JWT field left the literal
 * `${user_config.itglue_jwt}` in ITGLUE_JWT. Because a JWT overrides the API key
 * (see ITGlueClient.authHeaders), every request went out as
 * `Authorization: Bearer ${user_config.itglue_jwt}` and 401'd — even with a valid
 * API key configured. Stripping the placeholder here lets the API key take over.
 */
export function cleanCredential(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || CONFIG_PLACEHOLDER.test(trimmed)) return undefined;
  return trimmed;
}

// Warn at most once per field so a stray placeholder surfaces in the server log
// (a clear diagnostic for the operator) without spamming it on every tool call.
const warnedPlaceholderFields = new Set<string>();
function warnPlaceholderOnce(field: string): void {
  if (warnedPlaceholderFields.has(field)) return;
  warnedPlaceholderFields.add(field);
  console.error(
    `[itglue-mcp] Ignoring ${field}: value is an unresolved config placeholder ` +
      `(e.g. "\${user_config...}"), not a real credential. This usually means an ` +
      `optional field was left blank in your MCP client config. (issue #73)`
  );
}

/**
 * Sanitise every field of a credential set at ingress, dropping empty and
 * unresolved-placeholder values. Applied to both credential sources (env and
 * gateway headers) so a placeholder never reaches the auth layer as a secret.
 */
export function sanitizeCredentials(creds: GatewayCredentials): GatewayCredentials {
  if (creds.jwt && CONFIG_PLACEHOLDER.test(creds.jwt.trim())) {
    warnPlaceholderOnce("ITGLUE_JWT / X-ITGlue-JWT");
  }
  return {
    apiKey: cleanCredential(creds.apiKey),
    jwt: cleanCredential(creds.jwt),
    region: (cleanCredential(creds.region) ?? "us") as ITGlueRegion,
    baseUrl: cleanCredential(creds.baseUrl),
  };
}

export function getCredentialsFromEnv(): GatewayCredentials {
  return sanitizeCredentials({
    apiKey: process.env.ITGLUE_API_KEY || process.env.X_API_KEY,
    jwt: process.env.ITGLUE_JWT,
    region: (process.env.ITGLUE_REGION || "us") as ITGlueRegion,
    baseUrl: process.env.ITGLUE_BASE_URL,
  });
}

export function createClient(credentials: GatewayCredentials): ITGlueClient {
  if (!credentials.apiKey && !credentials.jwt) {
    throw new Error("No IT Glue API key or JWT provided");
  }
  return new ITGlueClient({
    apiKey: credentials.apiKey,
    jwt: credentials.jwt,
    region: credentials.region || "us",
    baseUrl: credentials.baseUrl,
  });
}

/**
 * Create a fresh MCP Server with all tool handlers registered.
 * Called per-request in HTTP (stateless) mode so each initialize gets a clean server.
 *
 * The returned server is NOT registered as "the" server anywhere here —
 * callers are responsible for binding it into the per-request `server-ref`
 * AsyncLocalStorage context (via `runWithServerRef` / `bindServerRef`) so
 * elicitation helpers resolve the right server even after await gaps. See
 * `utils/server-ref.ts` for why this matters.
 */
export function createMcpServer(credentialOverrides?: GatewayCredentials): Server {
  const server = new Server(
    {
      name: "itglue-mcp",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
        prompts: {},
        resources: {},
        // MCP Apps (SEP-1865): explicitly declare the extension capability so
        // clients can negotiate UI support without inferring it from the
        // presence of ui:// resources (SEP-1724 extensions mechanism).
        extensions: {
          "io.modelcontextprotocol/ui": {},
        },
      },
    }
  );

  // Register prompt handlers
  registerPromptHandlers(server);

  // Register resource handlers (MCP Apps document card, SEP-1865)
  registerResourceHandlers(server);

  server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      // Organizations
      {
        name: "search_organizations",
        description:
          "Search for organizations in IT Glue with optional filtering. To find the organization " +
          "linked to a PSA company, pass psa_id (the company's ID in the PSA). IT Glue only accepts " +
          "psa_id together with psa_integration_type; when that is omitted the server's " +
          "ITGLUE_PSA_INTEGRATION_TYPE setting is used, or autotask if it is not set.",
        inputSchema: {
          type: "object",
          properties: {
            name: {
              type: "string",
              description: "Filter by organization name (partial match)",
            },
            organization_type_id: {
              type: "number",
              description: "Filter by organization type ID",
            },
            organization_status_id: {
              type: "number",
              description: "Filter by organization status ID",
            },
            psa_id: {
              type: "string",
              description:
                "Filter by PSA integration ID (the record's ID in the PSA). IT Glue needs the PSA type " +
                "with it: see psa_integration_type, which defaults to the server's setting or autotask.",
            },
            psa_integration_type: {
              type: "string",
              enum: [...PSA_INTEGRATION_TYPES],
              description: PSA_INTEGRATION_TYPE_HINT,
            },
            page_size: {
              type: "number",
              description: "Number of results per page (max 1000, default 50)",
            },
            page_number: {
              type: "number",
              description: "Page number to retrieve (default 1)",
            },
            sort: {
              type: "string",
              description: "Sort field (prefix with - for descending, e.g., '-name')",
            },
          },
          required: [],
        },
      },
      {
        name: "get_organization",
        description: "Get a specific organization by ID from IT Glue",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "The organization ID",
            },
          },
          required: ["id"],
        },
      },
      // Configurations
      {
        name: "search_configurations",
        description:
          "Search for configurations (devices/assets) in IT Glue. IT Glue only accepts psa_id together " +
          "with psa_integration_type (default: the server's ITGLUE_PSA_INTEGRATION_TYPE, else autotask), and " +
          "rmm_id together with rmm_integration_type (default: the server's ITGLUE_RMM_INTEGRATION_TYPE; " +
          "with neither, a call with rmm_id is refused).",
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description: "Filter by organization ID",
            },
            name: {
              type: "string",
              description: "Filter by configuration name (partial match)",
            },
            configuration_type_id: {
              type: "number",
              description: "Filter by configuration type ID",
            },
            configuration_status_id: {
              type: "number",
              description: "Filter by configuration status ID",
            },
            serial_number: {
              type: "string",
              description: "Filter by serial number",
            },
            rmm_id: {
              type: "string",
              description:
                "Filter by RMM integration ID (the device's ID in the RMM). IT Glue needs the RMM type " +
                "with it: see rmm_integration_type.",
            },
            rmm_integration_type: {
              type: "string",
              enum: [...RMM_INTEGRATION_TYPES],
              description: RMM_INTEGRATION_TYPE_HINT,
            },
            psa_id: {
              type: "string",
              description:
                "Filter by PSA integration ID (the record's ID in the PSA). IT Glue needs the PSA type " +
                "with it: see psa_integration_type, which defaults to the server's setting or autotask.",
            },
            psa_integration_type: {
              type: "string",
              enum: [...PSA_INTEGRATION_TYPES],
              description: PSA_INTEGRATION_TYPE_HINT,
            },
            page_size: {
              type: "number",
              description: "Number of results per page (max 1000, default 50)",
            },
            page_number: {
              type: "number",
              description: "Page number to retrieve (default 1)",
            },
            sort: {
              type: "string",
              description: "Sort field (prefix with - for descending)",
            },
          },
          required: [],
        },
      },
      {
        name: "get_configuration",
        description: "Get a specific configuration (device/asset) by ID from IT Glue",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "The configuration ID",
            },
          },
          required: ["id"],
        },
      },
      // Locations
      {
        name: "search_locations",
        description:
          "Search for locations (physical addresses/sites) of an organization in IT Glue. " +
          "Each result includes the address fields and phone number. Locations are a built-in " +
          "IT Glue entity (not a flexible asset), so use this rather than search_flexible_assets " +
          "to look up an organization's address or phone.",
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description: "Filter by organization ID (recommended — locations are scoped to organizations)",
            },
            name: {
              type: "string",
              description: "Filter by location name (partial match)",
            },
            city: {
              type: "string",
              description: "Filter by city",
            },
            region_id: {
              type: "number",
              description: "Filter by region/state ID",
            },
            country_id: {
              type: "number",
              description: "Filter by country ID",
            },
            psa_id: {
              type: "string",
              description:
                "Filter by PSA integration ID (the record's ID in the PSA). IT Glue needs the PSA type " +
                "with it: see psa_integration_type, which defaults to the server's setting or autotask.",
            },
            psa_integration_type: {
              type: "string",
              enum: [...PSA_INTEGRATION_TYPES],
              description: PSA_INTEGRATION_TYPE_HINT,
            },
            page_size: {
              type: "number",
              description: "Number of results per page (max 1000, default 50)",
            },
            page_number: {
              type: "number",
              description: "Page number to retrieve (default 1)",
            },
            sort: {
              type: "string",
              description: "Sort field (prefix with - for descending, e.g., '-name')",
            },
          },
          required: [],
        },
      },
      {
        name: "get_location",
        description: "Get a specific location by ID from IT Glue, including its full address and phone number.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "The location ID",
            },
          },
          required: ["id"],
        },
      },
      {
        name: "create_location",
        description:
          "Create a new location (physical address/site) for an organization in IT Glue. " +
          "IT Glue requires a name and typically a country_id for a location.",
        annotations: {
          title: "Create location",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description: "Organization ID to create the location in",
            },
            name: {
              type: "string",
              description: "Location name/title",
            },
            country_id: {
              type: "number",
              description: "Country ID — IT Glue typically requires this when creating a location. Find country IDs in the IT Glue web UI.",
            },
            region_id: {
              type: "number",
              description: "Region/state ID",
            },
            address_1: {
              type: "string",
              description: "Address line 1",
            },
            address_2: {
              type: "string",
              description: "Address line 2",
            },
            city: {
              type: "string",
              description: "City",
            },
            postal_code: {
              type: "string",
              description: "Postal/ZIP code",
            },
            phone: {
              type: "string",
              description: "Phone number",
            },
            fax: {
              type: "string",
              description: "Fax number",
            },
            notes: {
              type: "string",
              description: "Free-text notes",
            },
            primary: {
              type: "boolean",
              description: "Whether this is the organization's primary location",
            },
          },
          required: ["organization_id", "name"],
        },
      },
      {
        name: "update_location",
        description: "Update an existing location in IT Glue. Only the fields you supply are changed.",
        annotations: {
          title: "Update location",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description: "Organization ID that owns the location",
            },
            id: {
              type: "string",
              description: "The location ID to update",
            },
            name: {
              type: "string",
              description: "Location name/title",
            },
            country_id: {
              type: "number",
              description: "Country ID",
            },
            region_id: {
              type: "number",
              description: "Region/state ID",
            },
            address_1: {
              type: "string",
              description: "Address line 1",
            },
            address_2: {
              type: "string",
              description: "Address line 2",
            },
            city: {
              type: "string",
              description: "City",
            },
            postal_code: {
              type: "string",
              description: "Postal/ZIP code",
            },
            phone: {
              type: "string",
              description: "Phone number",
            },
            fax: {
              type: "string",
              description: "Fax number",
            },
            notes: {
              type: "string",
              description: "Free-text notes",
            },
            primary: {
              type: "boolean",
              description: "Whether this is the organization's primary location",
            },
          },
          required: ["organization_id", "id"],
        },
      },
      // Passwords
      {
        name: "search_passwords",
        description: "Search for password entries in IT Glue (returns metadata only, not actual passwords)",
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description: "Filter by organization ID",
            },
            name: {
              type: "string",
              description: "Filter by password entry name (partial match)",
            },
            password_category_id: {
              type: "number",
              description: "Filter by password category ID",
            },
            url: {
              type: "string",
              description: "Filter by URL",
            },
            username: {
              type: "string",
              description: "Filter by username",
            },
            page_size: {
              type: "number",
              description: "Number of results per page (max 1000, default 50)",
            },
            page_number: {
              type: "number",
              description: "Page number to retrieve (default 1)",
            },
            sort: {
              type: "string",
              description: "Sort field (prefix with - for descending)",
            },
          },
          required: [],
        },
      },
      {
        name: "get_password_metadata",
        description:
          "Get a password entry's metadata by ID: name, username, URL, organization, category, " +
          "archived state and dates. Never returns the password value or the notes (notes often " +
          "hold PINs or recovery codes). Use it to identify an entry, for example before " +
          "archive_password; use get_password only when the secret itself is needed.",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "The password entry ID",
            },
          },
          required: ["id"],
        },
      },
      {
        name: "get_password",
        description: "Get a specific password entry by ID from IT Glue (includes the actual password value)",
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "string",
              description: "The password entry ID",
            },
            show_password: {
              type: "boolean",
              description: "Whether to include the actual password value (default true)",
            },
          },
          required: ["id"],
        },
      },
      // Documents
      {
        name: "search_documents",
        description: "Search for documents in IT Glue (scoped to an organization). Returns document metadata only (name, folder, URL, timestamps) — not the document body. Use get_document or list_document_sections to read a specific document's content.",
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description: "Organization ID (required — documents are scoped to organizations)",
            },
            name: {
              type: "string",
              description: "Filter by document name (partial match)",
            },
            page_size: {
              type: "number",
              description: "Number of results per page (max 1000, default 50)",
            },
            page_number: {
              type: "number",
              description: "Page number to retrieve (default 1)",
            },
            sort: {
              type: "string",
              description: "Sort field (prefix with - for descending)",
            },
            document_folder_id: {
              type: "number",
              description: "Filter by document folder ID to search within a specific folder",
            },
          },
          required: ["organization_id"],
        },
      },
      {
        name: "get_document",
        description:
          "Get a specific document by ID from IT Glue, including its sections, its organization (organizationId and organizationName), folder and published dates. organization_id is optional: without it the document is read by ID alone (GET /documents/:id); with it, through the organization (GET /organizations/:organization_id/relationships/documents/:id). Both return the same fields.",
        _meta: DOCUMENT_CARD_META,
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description:
                "Optional. Organization ID that owns the document. Leave it out when only the document ID is known.",
            },
            id: {
              type: "string",
              description: "The document ID",
            },
          },
          required: ["id"],
        },
      },
      {
        name: "list_document_folders",
        description: "List document folders for an organization in IT Glue, returning their names and IDs. Works with your API key on tenants where IT Glue exposes the Document Folders resource (rolling out across tenants in 2026). If the API key is rejected, a JWT is used as a fallback (configure via ITGLUE_JWT env var or X-ITGlue-JWT header, or paste one when prompted).",
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description: "Organization ID to list folders for",
            },
            name: {
              type: "string",
              description: "Optional name filter (partial match)",
            },
            page_size: {
              type: "number",
              description: "Number of results per page (max 1000, default 50)",
            },
            page_number: {
              type: "number",
              description: "Page number to retrieve (default 1)",
            },
          },
          required: ["organization_id"],
        },
      },
      {
        name: "create_document",
        description: "Create a new document in IT Glue for an organization. If neither document_folder_id nor skip_folder_prompt is supplied, the user is prompted to pick a folder. Folder enumeration for the name-based picker tries the API key first (works on tenants where IT Glue exposes the Document Folders resource), then a configured JWT; if neither can list folders, the prompt accepts a folder URL, a sibling-document URL, or a numeric folder ID. Pass skip_folder_prompt=true to always create at the organization root without prompting. When the call may run without a person to answer the prompt (for example an approval-gated write), pass document_folder_id, or skip_folder_prompt=true for the root, so the request states where the document goes. If the document is created but adding its content fails, the result says so and gives the new document's ID: do not create it again, and check list_document_sections before adding the content, because it may have been saved.",
        annotations: {
          title: "Create document",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description: "Organization ID to create the document in",
            },
            name: {
              type: "string",
              description: "Document name/title",
            },
            content: {
              type: "string",
              description: "Document content (HTML supported)",
            },
            document_folder_id: {
              type: "number",
              description: "Optional folder ID to place the document in. Find folder IDs in the IT Glue web URL (e.g. `/documents/folder/12345/`) or by inspecting `document-folder-id` on an existing document in that folder.",
            },
            skip_folder_prompt: {
              type: "boolean",
              description: "If true, skip the interactive folder picker and create the document at the organization root.",
            },
          },
          required: ["organization_id", "name"],
        },
      },
      {
        name: "update_document",
        description:
          "Rename an IT Glue document. Only the name you supply is changed. This does not move the " +
          "document between folders — IT Glue's Documents API marks document_folder_id as not permitted " +
          "on PUT/PATCH — and it does not change the document body. Use update_document_section / " +
          "create_document_section for content, then publish_document.",
        annotations: {
          title: "Update document",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            document_id: {
              description: "The document ID to rename. A numeric string is accepted.",
              anyOf: [
                { type: "integer", minimum: 1 },
                { type: "string", pattern: "^[1-9][0-9]*$" },
              ],
            },
            name: {
              type: "string",
              description: "New document name/title",
            },
          },
          required: ["document_id", "name"],
        },
      },
      {
        name: "delete_document",
        description:
          "⚠ DESTRUCTIVE — IRREVERSIBLE. Permanently deletes an IT Glue document, including all of " +
          "its sections. This action cannot be undone — prefer archive_document if the document " +
          "may be needed again. Confirm with the user before invoking.",
        annotations: {
          title: "Delete document (irreversible)",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            document_id: {
              description: "The document ID to delete. A numeric string is accepted.",
              anyOf: [
                { type: "integer", minimum: 1 },
                { type: "string", pattern: "^[1-9][0-9]*$" },
              ],
            },
          },
          required: ["document_id"],
        },
      },
      // Document Sections
      {
        name: "list_document_sections",
        description: "List all sections of an IT Glue document in order. Use this to read document content before editing.",
        inputSchema: {
          type: "object",
          properties: {
            document_id: {
              type: "number",
              description: "The document ID",
            },
          },
          required: ["document_id"],
        },
      },
      {
        name: "create_document_section",
        description: "Add a new section to an IT Glue document. Section types: 'heading' (Document::Heading) or 'text' (Document::Text). Call publish_document after editing.",
        annotations: {
          title: "Create document section",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            document_id: {
              type: "number",
              description: "The document ID",
            },
            section_type: {
              type: "string",
              enum: ["heading", "text"],
              description: "Section type: 'heading' for Document::Heading, 'text' for Document::Text",
            },
            content: {
              type: "string",
              description: "HTML content for the section",
            },
          },
          required: ["document_id", "section_type", "content"],
        },
      },
      {
        name: "update_document_section",
        description: "Replace the content of an existing IT Glue document section (the old content is overwritten). Use list_document_sections to get section IDs. Call publish_document after editing.",
        annotations: {
          title: "Update document section",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            document_id: {
              type: "number",
              description: "The document ID",
            },
            section_id: {
              type: "number",
              description: "The section ID (from list_document_sections)",
            },
            content: {
              type: "string",
              description: "New HTML content for the section",
            },
          },
          required: ["document_id", "section_id", "content"],
        },
      },
      {
        name: "delete_document_section",
        description:
          "⚠ DESTRUCTIVE — IRREVERSIBLE. Permanently deletes a section from an IT Glue document. " +
          "This action cannot be undone. Call publish_document after editing. " +
          "Confirm with the user before invoking.",
        annotations: {
          title: "Delete document section (irreversible)",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            document_id: {
              type: "number",
              description: "The document ID",
            },
            section_id: {
              type: "number",
              description: "The section ID to delete (from list_document_sections)",
            },
          },
          required: ["document_id", "section_id"],
        },
      },
      {
        name: "create_attachment",
        description:
          "Attach a file to an IT Glue record, and the only supported way to get a picture into a " +
          "document body: upload here, then reference the returned downloadUrl from an <img src>. " +
          "Pass the file as base64 with no data: prefix.",
        annotations: {
          title: "Create attachment",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            resource_type: {
              type: "string",
              enum: ATTACHABLE_RESOURCE_TYPES,
              description: "The kind of record to attach the file to",
            },
            resource_id: {
              type: "number",
              description: "ID of the record to attach the file to",
            },
            file_name: {
              type: "string",
              description: "File name including extension, e.g. 'network-diagram.png'",
            },
            content: {
              type: "string",
              description:
                "Base64-encoded file contents. Raw base64 only - strip any 'data:...;base64,' prefix first.",
            },
          },
          required: ["resource_type", "resource_id", "file_name", "content"],
        },
      },
      {
        name: "list_attachments",
        description: "List the files attached to an IT Glue record, with their download URLs.",
        inputSchema: {
          type: "object",
          properties: {
            resource_type: {
              type: "string",
              enum: ATTACHABLE_RESOURCE_TYPES,
              description: "The kind of record to list attachments for",
            },
            resource_id: {
              type: "number",
              description: "ID of the record to list attachments for",
            },
          },
          required: ["resource_type", "resource_id"],
        },
      },
      {
        name: "publish_document",
        description: "Publish an IT Glue document to make section changes visible. Always call this after creating, updating, or deleting sections.",
        annotations: {
          title: "Publish document",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            document_id: {
              type: "number",
              description: "The document ID to publish",
            },
          },
          required: ["document_id"],
        },
      },
      {
        name: "archive_document",
        description:
          "⚠ HIGH-IMPACT. Archives an IT Glue document (soft delete — hides it from normal views " +
          "but keeps it recoverable). Use unarchive_document to restore. " +
          "Confirm with the user before invoking.",
        annotations: {
          title: "Archive document (reversible)",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            document_id: {
              type: "number",
              description: "The document ID to archive",
            },
          },
          required: ["document_id"],
        },
      },
      {
        name: "unarchive_document",
        description:
          "⚠ HIGH-IMPACT. Restores a previously archived IT Glue document so it appears in " +
          "normal views again. This makes the document visible to all users. " +
          "Confirm with the user before invoking.",
        annotations: {
          title: "Unarchive document (reversible)",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            document_id: {
              type: "number",
              description: "The document ID to unarchive",
            },
          },
          required: ["document_id"],
        },
      },
      {
        name: "archive_configuration",
        description:
          "⚠ HIGH-IMPACT. Archives an IT Glue configuration (soft delete — hides it from normal " +
          "views but keeps it recoverable). Use unarchive_configuration to restore. " +
          "Configurations synced from a PSA or RMM integration (psaIntegration: enabled / " +
          "syncActive: true on the record) may be restored or updated by the next sync, so tidy " +
          "up the source system (Autotask / Datto RMM) first. Confirm with the user before invoking.",
        annotations: {
          title: "Archive configuration (reversible)",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            configuration_id: {
              type: "number",
              description: "The configuration ID to archive",
            },
          },
          required: ["configuration_id"],
        },
      },
      {
        name: "unarchive_configuration",
        description:
          "⚠ HIGH-IMPACT. Restores a previously archived IT Glue configuration so it appears in " +
          "normal views again. This makes the configuration visible to all users. " +
          "Configurations synced from a PSA or RMM integration (psaIntegration: enabled / " +
          "syncActive: true on the record) may be restored or updated by the next sync, so tidy " +
          "up the source system (Autotask / Datto RMM) first. Confirm with the user before invoking.",
        annotations: {
          title: "Unarchive configuration (reversible)",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            configuration_id: {
              type: "number",
              description: "The configuration ID to unarchive",
            },
          },
          required: ["configuration_id"],
        },
      },
      {
        name: "archive_password",
        description:
          "⚠ HIGH-IMPACT. Archives an IT Glue password entry (soft delete — hides it from normal " +
          "views but keeps it recoverable). Use unarchive_password to restore. Use it to retire an " +
          "out-of-date or duplicate entry. Passwords created by an integration or sync (for example " +
          "an n8n workflow) may be re-created by the next run, so stop or change the source first. " +
          "The password value is never returned. Confirm with the user before invoking.",
        annotations: {
          title: "Archive password (reversible)",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            password_id: {
              type: "number",
              description: "The password entry ID to archive (from search_passwords)",
            },
          },
          required: ["password_id"],
        },
      },
      {
        name: "unarchive_password",
        description:
          "⚠ HIGH-IMPACT. Restores a previously archived IT Glue password entry so it appears in " +
          "normal views again, visible to everyone with access to the organization's passwords. " +
          "The password value is never returned. Confirm with the user before invoking.",
        annotations: {
          title: "Unarchive password (reversible)",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            password_id: {
              type: "number",
              description: "The password entry ID to unarchive",
            },
          },
          required: ["password_id"],
        },
      },
      {
        name: "update_configuration",
        description:
          "Update fields on an IT Glue configuration (device/asset). Only the fields you supply are " +
          "changed; the old values are overwritten. To archive or restore use archive_configuration / " +
          "unarchive_configuration. If the configuration is synced from an RMM/PSA (see " +
          "get_configuration: syncActive: true, psaIntegration: enabled), only these fields can be " +
          "changed: serial_number, asset_tag, notes, warranty_expires_at and purchased_at (IT Glue " +
          "refuses any other attribute of a synced resource with a 422 error); change the rest in the " +
          "source system. The result lists any supplied field IT Glue did not apply.",
        annotations: {
          title: "Update configuration",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            configuration_id: {
              description: "The configuration ID to update. A numeric string is accepted.",
              anyOf: [
                { type: "integer", minimum: 1 },
                { type: "string", pattern: "^[1-9][0-9]*$" },
              ],
            },
            name: { type: "string", description: "Configuration name" },
            hostname: { type: "string", description: "Hostname" },
            primary_ip: { type: "string", description: "Primary IP address" },
            mac_address: { type: "string", description: "MAC address" },
            default_gateway: { type: "string", description: "Default gateway" },
            serial_number: { type: "string", description: "Serial number" },
            asset_tag: { type: "string", description: "Asset tag" },
            position: { type: "string", description: "Position (e.g. rack position)" },
            installed_by: { type: "string", description: "Installed by" },
            purchased_by: { type: "string", description: "Purchased by" },
            notes: { type: "string", description: "Notes (HTML supported). Replaces the existing notes." },
            operating_system_notes: { type: "string", description: "Operating system notes" },
            warranty_expires_at: { type: "string", description: "Warranty expiry date, YYYY-MM-DD" },
            purchased_at: { type: "string", description: "Purchase date, YYYY-MM-DD" },
            configuration_type_id: { type: "number", description: "Configuration type ID" },
            configuration_status_id: { type: "number", description: "Configuration status ID" },
            location_id: { type: "number", description: "Location ID (in the same organization)" },
            contact_id: { type: "number", description: "Contact ID (in the same organization)" },
            manufacturer_id: { type: "number", description: "Manufacturer ID" },
            model_id: { type: "number", description: "Model ID" },
            operating_system_id: { type: "number", description: "Operating system ID" },
          },
          required: ["configuration_id"],
        },
      },
      {
        name: "create_configuration",
        description:
          "Create a new configuration (device/asset) in an IT Glue organization. Requires " +
          "organization_id, configuration_type_id and name; the other fields are optional (find type, " +
          "status, manufacturer, model and location IDs on existing configurations with " +
          "search_configurations / get_configuration). If serial_number is given and the organization " +
          "already has a configuration with that serial number, nothing is created and the existing " +
          "record is named, so update it with update_configuration instead. Devices that an RMM or PSA " +
          "syncs into IT Glue (Datto RMM, Autotask) should be created there, not here. The result lists " +
          "any supplied field IT Glue did not apply.",
        annotations: {
          title: "Create configuration",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            organization_id: { type: "number", description: "Organization ID to create the configuration in" },
            configuration_type_id: { type: "number", description: "Configuration type ID (required)" },
            name: { type: "string", description: "Configuration name (required)" },
            hostname: { type: "string", description: "Hostname" },
            primary_ip: { type: "string", description: "Primary IP address" },
            mac_address: { type: "string", description: "MAC address" },
            default_gateway: { type: "string", description: "Default gateway" },
            serial_number: {
              type: "string",
              description: "Serial number. Checked first: a configuration in the organization with the same serial number stops the create.",
            },
            asset_tag: { type: "string", description: "Asset tag" },
            position: { type: "string", description: "Position (e.g. rack position)" },
            installed_by: { type: "string", description: "Installed by" },
            purchased_by: { type: "string", description: "Purchased by" },
            notes: { type: "string", description: "Notes (HTML supported)" },
            operating_system_notes: { type: "string", description: "Operating system notes" },
            warranty_expires_at: { type: "string", description: "Warranty expiry date, YYYY-MM-DD" },
            purchased_at: { type: "string", description: "Purchase date, YYYY-MM-DD" },
            configuration_status_id: { type: "number", description: "Configuration status ID" },
            location_id: { type: "number", description: "Location ID (in the same organization)" },
            contact_id: { type: "number", description: "Contact ID (in the same organization)" },
            manufacturer_id: { type: "number", description: "Manufacturer ID" },
            model_id: { type: "number", description: "Model ID" },
            operating_system_id: { type: "number", description: "Operating system ID" },
          },
          required: ["organization_id", "configuration_type_id", "name"],
        },
      },
      // Flexible Assets
      {
        name: "list_flexible_asset_types",
        description: "List all flexible asset types defined in IT Glue. Call this first to discover type IDs before using search_flexible_assets.",
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description: "Filter by organization ID (optional — returns global types if omitted)",
            },
          },
          required: [],
        },
      },
      {
        name: "search_flexible_assets",
        description: "Search for flexible assets in IT Glue (requires flexible_asset_type_id filter)",
        inputSchema: {
          type: "object",
          properties: {
            flexible_asset_type_id: {
              type: "number",
              description: "Required: The flexible asset type ID to search within",
            },
            organization_id: {
              type: "number",
              description: "Filter by organization ID",
            },
            name: {
              type: "string",
              description: "Filter by flexible asset name (partial match)",
            },
            page_size: {
              type: "number",
              description: "Number of results per page (max 1000, default 50)",
            },
            page_number: {
              type: "number",
              description: "Page number to retrieve (default 1)",
            },
            sort: {
              type: "string",
              description: "Sort field (prefix with - for descending)",
            },
          },
          required: ["flexible_asset_type_id"],
        },
      },
      {
        name: "list_flexible_asset_fields",
        description:
          "List the fields of one flexible asset type: each field's name_key (the key to use in " +
          "traits for create_flexible_asset and update_flexible_asset), kind (Text, Textbox, Number, " +
          "Date, Checkbox, Select, Tag, Password, Upload, Header ...), whether it is required, the " +
          "record type a Tag field links to, and its hint. Call this before writing a flexible asset.",
        annotations: {
          title: "List flexible asset fields",
          readOnlyHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            flexible_asset_type_id: {
              type: "number",
              description: "The flexible asset type ID (from list_flexible_asset_types)",
            },
          },
          required: ["flexible_asset_type_id"],
        },
      },
      {
        name: "get_flexible_asset_type",
        description:
          "Get one flexible asset type by ID: its name, description, icon, whether it is enabled " +
          "and shown in the menu, and its fields in display order (name_key, kind, required, " +
          "tag_type, hint, Select options, Text max_length). Use list_flexible_asset_types to find the ID.",
        annotations: {
          title: "Get flexible asset type",
          readOnlyHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "The flexible asset type ID (from list_flexible_asset_types)",
            },
          },
          required: ["id"],
        },
      },
      {
        name: "get_flexible_asset_field",
        description:
          "Get one flexible asset field by ID: name, name_key (the key used in traits), kind, " +
          "required, tag_type, hint, default_value, Select options, Text max_length, the type it " +
          "belongs to, and whether it shows in lists, feeds the title or tracks an expiration. " +
          "Field IDs come from list_flexible_asset_fields or get_flexible_asset_type.",
        annotations: {
          title: "Get flexible asset field",
          readOnlyHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "The flexible asset field ID",
            },
          },
          required: ["id"],
        },
      },
      {
        name: "get_flexible_asset",
        description:
          "Get one flexible asset by ID, with its traits keyed by each field's name_key (the same " +
          "keys update_flexible_asset takes). Password field values are redacted. stale_select_values " +
          "lists Select fields whose stored value is no longer one of the field's options; an update " +
          "must set those fields too.",
        annotations: {
          title: "Get flexible asset",
          readOnlyHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "The flexible asset ID",
            },
          },
          required: ["id"],
        },
      },
      {
        name: "create_flexible_asset",
        description:
          "Create a flexible asset of a given type in an organization. traits maps field name_keys " +
          "(from list_flexible_asset_fields) to values: text for Text, Textbox (HTML allowed), Select " +
          "and Date (YYYY-MM-DD); a number for Number; true/false for Checkbox; an array of record IDs " +
          "for Tag. A Text field takes at most 255 characters (max_length in list_flexible_asset_fields); " +
          "put longer text in a Textbox field. A Select field takes exactly one of its options (options " +
          "in list_flexible_asset_fields). Every required field must be set. Unknown keys are refused.",
        annotations: {
          title: "Create flexible asset",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            organization_id: {
              type: "number",
              description: "Organization ID to create the flexible asset in",
            },
            flexible_asset_type_id: {
              type: "number",
              description: "The flexible asset type ID (from list_flexible_asset_types)",
            },
            traits: {
              type: "object",
              description: "Field name_key to value, for example {\"name\": \"Main office\", \"isp\": \"Example ISP\"}",
            },
          },
          required: ["organization_id", "flexible_asset_type_id", "traits"],
        },
      },
      {
        name: "update_flexible_asset",
        description:
          "Change fields of an existing flexible asset. Only the fields in traits change; every other " +
          "field keeps its current value (IT Glue replaces the whole trait set on update, so this tool " +
          "reads the current values and sends them back with your changes). Set a field to null to " +
          "clear it. Values take the same forms and limits as create_flexible_asset (Text fields at most " +
          "255 characters, Select values one of the options). Read the asset with get_flexible_asset " +
          "first: any field in its stale_select_values must be set in this update too, or IT Glue " +
          "refuses it. Refused when the asset holds a Password or Upload value that would have to be " +
          "re-sent unchanged.",
        annotations: {
          title: "Update flexible asset",
          readOnlyHint: false,
          // Overwrites or clears (null) existing field values.
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            id: {
              type: "number",
              description: "The flexible asset ID to update",
            },
            traits: {
              type: "object",
              description: "Field name_key to new value (null clears the field)",
            },
          },
          required: ["id", "traits"],
        },
      },
      // Contacts, domains, configuration interfaces and expirations (read-only)
      {
        name: "search_contacts",
        description:
          "Search contacts (people) in IT Glue, usually within one organization. Returns name, title, " +
          "contact type, location, important flag, notes, and every email and phone with its label.",
        annotations: { title: "Search contacts", readOnlyHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            organization_id: { type: "number", description: "Filter by organization ID" },
            first_name: { type: "string", description: "Filter by first name (exact match)" },
            last_name: { type: "string", description: "Filter by last name (exact match)" },
            title: { type: "string", description: "Filter by job title (exact match)" },
            primary_email: { type: "string", description: "Filter by primary email address" },
            contact_type_id: { type: "number", description: "Filter by contact type ID" },
            important: { type: "boolean", description: "Only contacts marked important (true) or not (false)" },
            page_size: { type: "number", description: "Results per page (max 1000, default 50)" },
            page_number: { type: "number", description: "Page number (default 1)" },
            sort: {
              type: "string",
              description: "first_name, last_name, id, created_at or updated_at (prefix - for descending)",
            },
          },
          required: [],
        },
      },
      {
        name: "get_contact",
        description: "Get one IT Glue contact by ID, with all emails, phones, location and notes.",
        annotations: { title: "Get contact", readOnlyHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { id: { type: "number", description: "The contact ID" } },
          required: ["id"],
        },
      },
      {
        name: "search_domains",
        description:
          "List domains in IT Glue, usually for one organization: domain name, registrar, expiry date " +
          "(expires_on) and notes. For one domain by ID use get_domain. Domains are read-only in IT Glue's API.",
        annotations: { title: "Search domains", readOnlyHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            organization_id: { type: "number", description: "Filter by organization ID" },
            page_size: { type: "number", description: "Results per page (max 1000, default 50)" },
            page_number: { type: "number", description: "Page number (default 1)" },
            sort: { type: "string", description: "created_at or updated_at (prefix - for descending)" },
          },
          required: [],
        },
      },
      {
        name: "get_domain",
        description:
          "Get one IT Glue domain by ID: name, organization, registrar, expiry date (expires_on) and " +
          "notes. Domain IDs come from search_domains. Domains are read-only in IT Glue's API: they " +
          "can be added or changed only in the IT Glue web app or by CSV import.",
        annotations: { title: "Get domain", readOnlyHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { id: { type: "number", description: "The domain ID" } },
          required: ["id"],
        },
      },
      {
        name: "list_configuration_interfaces",
        description:
          "List a configuration's network interfaces: name, IP address, MAC address, whether it is the " +
          "primary interface, and notes. Use for a firewall's or server's per-interface addressing.",
        annotations: { title: "List configuration interfaces", readOnlyHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            configuration_id: { type: "number", description: "The configuration ID" },
            ip_address: { type: "string", description: "Only the interface with this IP address" },
          },
          required: ["configuration_id"],
        },
      },
      {
        name: "search_expirations",
        description:
          "List upcoming and past expirations in IT Glue (for example domains, configuration warranties " +
          "and flexible asset dates): what expires, its organization, and the expiration date. Read-only; " +
          "change a date on the record that owns it.",
        annotations: { title: "Search expirations", readOnlyHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            organization_id: { type: "number", description: "Filter by organization ID" },
            resource_type_name: {
              type: "string",
              description: "Filter by the kind of record, as IT Glue names it (for example Domain)",
            },
            page_size: { type: "number", description: "Results per page (max 1000, default 50)" },
            page_number: { type: "number", description: "Page number (default 1)" },
            sort: {
              type: "string",
              description: "expiration_date, id, organization_id, created_at or updated_at (prefix - for descending)",
            },
          },
          required: [],
        },
      },
      // Lookups for configuration records: type, status, manufacturer and model IDs
      ...(["configuration_types", "configuration_statuses", "manufacturers"] as const).map((resource) => {
        const label = resource.replace(/_/g, " ");
        return {
          name: `list_${resource}`,
          description:
            `List IT Glue ${label} as compact id and name pairs. Use it to find the ID to pass to ` +
            `search_configurations, create_configuration or update_configuration without reading ` +
            `configurations. name matches IT Glue's filter[name]; when that finds nothing, the full ` +
            `list is matched by case-insensitive substring instead (the result then says so).`,
          annotations: { title: `List ${label}`, readOnlyHint: true, openWorldHint: true },
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string", description: "Name to look for (exact first, then partial)" },
              page_size: { type: "number", description: "Results per page (max 1000, default 50)" },
              page_number: { type: "number", description: "Page number (default 1)" },
            },
            required: [] as string[],
          },
        };
      }),
      {
        name: "list_models",
        description:
          "List IT Glue models as compact id, name and manufacturer_id, usually for one manufacturer " +
          "(manufacturer_id from list_manufacturers). Use it to fill in model_id on create_configuration " +
          "or update_configuration. IT Glue has no name filter for models, so name is matched here by " +
          "case-insensitive substring over the listing (capped at 5000 models; the result says so).",
        annotations: { title: "List models", readOnlyHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            manufacturer_id: { type: "number", description: "Only this manufacturer's models" },
            name: { type: "string", description: "Part of the model name (case-insensitive)" },
            page_size: { type: "number", description: "Results per page (max 1000, default 50)" },
            page_number: { type: "number", description: "Page number (default 1)" },
          },
          required: [],
        },
      },
      {
        name: "check_model",
        description:
          "Check, without creating anything, whether create_model would create a model: takes the same " +
          "manufacturer_id and name. Returns data.canCreate, and when it is false data.existing (the model " +
          "that already has this name under the manufacturer, compared case-insensitively, as id, name and " +
          "manufacturer_id), a missing manufacturer, or a model list too long to check in full (over 5000 " +
          "records, so the create is refused rather than risk a duplicate), with the reason in data.problems.",
        annotations: { title: "Check model", readOnlyHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            manufacturer_id: { type: "number", description: "Manufacturer ID (from list_manufacturers)" },
            name: { type: "string", description: "Model name, as create_model would get it" },
          },
          required: ["manufacturer_id", "name"],
        },
      },
      {
        name: "create_model",
        description:
          "Create a model under a manufacturer in IT Glue (for example a printer model read from the device), " +
          "so configurations can be given its model_id. Requires manufacturer_id (from list_manufacturers) " +
          "and name. Checks first: when the manufacturer already has a model with the same name " +
          "(case-insensitive, extra spaces ignored), nothing is created and that model is returned with " +
          "created: false; call check_model to see this before asking for the create. Returns the model as " +
          "id, name and manufacturer_id, like list_models.",
        annotations: {
          title: "Create model",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            manufacturer_id: { type: "number", description: "Manufacturer ID (from list_manufacturers)" },
            name: { type: "string", description: `Model name, as the manufacturer writes it (max ${LOOKUP_NAME_MAX_LENGTH} characters)` },
          },
          required: ["manufacturer_id", "name"],
        },
      },
      {
        name: "check_manufacturer",
        description:
          "Check, without creating anything, whether create_manufacturer would create a manufacturer: takes " +
          "the same name. Returns data.canCreate, and when it is false data.existing (the manufacturer that " +
          "already has this name, compared case-insensitively, as id and name), with the reason in data.problems.",
        annotations: { title: "Check manufacturer", readOnlyHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Manufacturer name, as create_manufacturer would get it" },
          },
          required: ["name"],
        },
      },
      {
        name: "create_manufacturer",
        description:
          "Create a manufacturer in IT Glue, for a maker that list_manufacturers does not have. Requires name. " +
          "Checks first: when a manufacturer with the same name exists (case-insensitive, extra spaces " +
          "ignored), nothing is created and it is returned with created: false; call check_manufacturer to " +
          "see this before asking for the create. Returns the manufacturer as id and name, like list_manufacturers.",
        annotations: {
          title: "Create manufacturer",
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: `Manufacturer name (max ${LOOKUP_NAME_MAX_LENGTH} characters)` },
          },
          required: ["name"],
        },
      },
      // User metrics
      {
        name: "search_user_metrics",
        description:
          "Search IT Glue user activity metrics — per-user, per-organization, per-resource-type " +
          "counts of created/viewed/edited/deleted actions, bucketed by date. This is the raw data " +
          "behind IT Glue's user reputation scores. The date range may span at most 7 days " +
          "end-to-start; end_date requires a start_date (IT Glue rejects an open start).",
        inputSchema: {
          type: "object",
          properties: {
            user_id: {
              type: "number",
              description: "Filter by IT Glue user ID",
            },
            organization_id: {
              type: "number",
              description: "Filter by organization ID",
            },
            resource_type: {
              type: "string",
              description:
                "Filter by resource type the activity was against (e.g. Configuration, Password, Document, FlexibleAsset)",
            },
            start_date: {
              type: "string",
              description:
                "Start of the UTC date range, YYYY-MM-DD. Omit for an open start. The range may not exceed 7 days.",
            },
            end_date: {
              type: "string",
              description:
                "End of the UTC date range, YYYY-MM-DD. Omit for an open end. The range may not exceed 7 days.",
            },
            sort: {
              type: "string",
              description:
                "Sort field: id, created, viewed, edited, deleted, or date. Prefix with - for descending.",
            },
            page_size: {
              type: "number",
              description: "Number of results per page (max 1000, default 50)",
            },
            page_number: {
              type: "number",
              description: "Page number (default 1)",
            },
          },
        },
      },
      // Health check
      {
        name: "itglue_health_check",
        description: "Check connectivity to IT Glue API by fetching organization types",
        inputSchema: {
          type: "object",
          properties: {},
          required: [],
        },
      },
    ],
  };
});

// Session-level JWT slot. Initialised from credentials and mutated by the
// elicitJwt path so a single paste covers the rest of the session (JWTs are
// 2h-TTL). Per-server-instance; in stateless HTTP gateway mode each request
// gets a fresh server, so this is effectively scoped to one request there.
let sessionJwt: string | undefined;

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  // Every case below returns from deep inside a switch, at very different
  // points in the credential/elicitation setup — there is no single `return`
  // at the end of this function to hook into. Running the whole handler as
  // an IIFE and post-processing its settled result here instead gives
  // untrusted-content marking one seam to wire into (see
  // applyUntrustedContentMarkers / utils/untrusted-content.ts) without
  // touching any individual case.
  const result = await (async (): Promise<CallToolResult> => {
  const { name, arguments: args } = request.params;
  const credentials = credentialOverrides
    ? sanitizeCredentials(credentialOverrides)
    : getCredentialsFromEnv();

  // Seed the session JWT slot from credentials on first call (avoids
  // recomputing every tool invocation).
  if (sessionJwt === undefined && credentials.jwt) {
    sessionJwt = credentials.jwt;
  }

  if (!credentials.apiKey && !sessionJwt) {
    return {
      content: [
        {
          type: "text",
          text: "Error: No API credentials provided. Please configure your IT Glue API key (ITGLUE_API_KEY env var or X-ITGlue-API-Key header) or a JWT (ITGLUE_JWT env var or X-ITGlue-JWT header).",
        },
      ],
      isError: true,
    };
  }

  // Effective credentials for this call — JWT, when present, overrides
  // because it carries strictly broader scope on the IT Glue API.
  const effectiveCredentials: GatewayCredentials = {
    ...credentials,
    jwt: sessionJwt ?? credentials.jwt,
  };

  /**
   * Ensure the session has a JWT, eliciting one from the user if needed.
   * Returns the JWT or null if the client doesn't support elicitation /
   * the user declined. Caches successful elicitation in `sessionJwt` so
   * subsequent JWT-only tools don't re-prompt.
   */
  const ensureJwt = async (reason: string): Promise<string | null> => {
    if (sessionJwt) return sessionJwt;
    const elicited = await elicitText(
      `${reason} Your API key could not access this resource (your IT Glue tenant may not expose Document Folders to API keys yet — the rollout runs through 2026), so a JWT is needed as a fallback. Paste your IT Glue JWT — find it in browser DevTools → Network → any request to itg-api-*.itglue.com → Authorization: Bearer <token>. JWT expires in ~2h; you'll be re-prompted on expiry. NOTE: this token will appear in your conversation transcript.`,
      "jwt",
      "IT Glue JWT (e.g. eyJ0eXAiOiJKV1Qi...)"
    );
    if (!elicited || elicited.trim() === "") return null;
    sessionJwt = elicited.trim();
    return sessionJwt;
  };

  /**
   * Build a JWT-authenticated client for tools that need the elevated scope.
   * Returns null when no JWT is available and elicitation didn't yield one.
   */
  const getJwtClient = async (reason: string): Promise<ITGlueClient | null> => {
    const jwt = await ensureJwt(reason);
    if (!jwt) return null;
    return createClient({ ...effectiveCredentials, apiKey: undefined, jwt });
  };

  try {
    const client = createClient(effectiveCredentials);

    switch (name) {
      // Organizations
      case "search_organizations": {
        const params: Record<string, unknown> = {};
        const filter: Record<string, unknown> = {};
        const psaError = addPsaFilter(filter, args);
        if (psaError) return { content: [{ type: "text", text: psaError }], isError: true };

        // If no search term provided, elicit one from the user
        let orgName = args?.name as string | undefined;
        if (!orgName && !args?.organization_type_id && !args?.organization_status_id && !args?.psa_id) {
          const elicited = await elicitText(
            "Which organization are you looking for?",
            "name",
            "Enter an organization name to search for, or leave blank to list all"
          );
          if (elicited) {
            orgName = elicited;
          }
        }

        if (orgName) filter.name = orgName;
        if (args?.organization_type_id) filter.organizationTypeId = args.organization_type_id;
        if (args?.organization_status_id) filter.organizationStatusId = args.organization_status_id;

        if (Object.keys(filter).length > 0) params.filter = filter;
        if (args?.sort) params.sort = args.sort;
        const page = {
          size: (args?.page_size as number) || 50,
          number: (args?.page_number as number) || 1,
        };
        params.page = page;

        let result = await client.request("/organizations", params);
        let note: string | null = null;

        // IT Glue's filter[name] matches organizations exactly, not
        // partially. The query above is the cheap, correct path whenever the
        // caller already has the exact name; only when it comes back empty
        // do we fall back to a broader, unfiltered listing matched
        // client-side as a substring (see searchByNameWithFallback).
        if (orgName && result.data.length === 0) {
          const { name: _droppedNameFilter, ...otherFilters } = filter;
          const fallback = await searchByNameWithFallback(
            (fallbackPage) =>
              client.request<unknown>("/organizations", {
                ...(Object.keys(otherFilters).length > 0 ? { filter: otherFilters } : {}),
                ...(args?.sort ? { sort: args.sort } : {}),
                page: fallbackPage,
              }),
            orgName,
            page,
            {
              cache: organizationListCache,
              key: `${client.cacheScope}:${JSON.stringify({ filter: otherFilters, sort: args?.sort ?? null })}`,
            }
          );
          result = { data: fallback.data, meta: fallback.meta };
          note = nameFallbackNote("organizations", orgName, fallback.capped);
        }

        const text = [note, JSON.stringify(result)].filter(Boolean).join("\n\n");
        return {
          content: [{ type: "text", text }],
        };
      }

      case "get_organization": {
        if (!args?.id) {
          return {
            content: [{ type: "text", text: "Error: Organization ID is required" }],
            isError: true,
          };
        }
        const getOrgIds = pathIds(args, ["id"] as const);
        if ("bad" in getOrgIds) return badIdError(getOrgIds.bad);
        const org = await client.get(`/organizations/${getOrgIds.ids.id}`);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(org),
            },
          ],
        };
      }

      // Configurations
      case "search_configurations": {
        const params: Record<string, unknown> = {};
        const filter: Record<string, unknown> = {};
        const psaError = addPsaFilter(filter, args);
        if (psaError) return { content: [{ type: "text", text: psaError }], isError: true };
        const rmmError = addRmmFilter(filter, args);
        if (rmmError) return { content: [{ type: "text", text: rmmError }], isError: true };

        let configOrgId = args?.organization_id as number | undefined;

        // If no organization_id, elicit an organization name search to find it
        if (!configOrgId) {
          const orgSearch = await elicitText(
            "Configurations are easier to find when scoped to an organization. Which organization?",
            "organization",
            "Enter an organization name to search for"
          );
          if (orgSearch) {
            // Search for the organization to get its ID
            const orgResult = await client.request("/organizations", {
              filter: { name: orgSearch },
              page: { size: 5, number: 1 },
            });
            const orgs = orgResult.data as Array<Record<string, unknown>>;
            if (orgs.length === 1) {
              configOrgId = Number(orgs[0].id);
            } else if (orgs.length > 1) {
              // Return the org list so the LLM can ask the user to pick
              return {
                content: [
                  {
                    type: "text",
                    text: `Multiple organizations match "${orgSearch}". Please re-run with a specific organization_id:\n\n${JSON.stringify(orgs.map((o) => ({ id: o.id, name: o.name })))}`,
                  },
                ],
              };
            }
          }
        }

        if (configOrgId) filter.organizationId = configOrgId;
        if (args?.name) filter.name = args.name;
        if (args?.configuration_type_id) filter.configurationTypeId = args.configuration_type_id;
        if (args?.configuration_status_id) filter.configurationStatusId = args.configuration_status_id;
        if (args?.serial_number) filter.serialNumber = args.serial_number;

        if (Object.keys(filter).length > 0) params.filter = filter;
        if (args?.sort) params.sort = args.sort;
        params.page = {
          size: (args?.page_size as number) || 50,
          number: (args?.page_number as number) || 1,
        };

        const result = await client.request("/configurations", params);
        const configText = [
          unscopedSearchNoteFor("configurations", filter, result.meta),
          JSON.stringify(result),
        ]
          .filter(Boolean)
          .join("\n\n");
        return {
          content: [{ type: "text", text: configText }],
        };
      }

      case "get_configuration": {
        if (!args?.id) {
          return {
            content: [{ type: "text", text: "Error: Configuration ID is required" }],
            isError: true,
          };
        }
        const getCfgIds = pathIds(args, ["id"] as const);
        if ("bad" in getCfgIds) return badIdError(getCfgIds.bad);
        const config = await client.get(`/configurations/${getCfgIds.ids.id}`);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(config),
            },
          ],
        };
      }

      // Locations
      case "search_locations": {
        const params: Record<string, unknown> = {};
        const filter: Record<string, unknown> = {};
        const psaError = addPsaFilter(filter, args);
        if (psaError) return { content: [{ type: "text", text: psaError }], isError: true };

        let locOrgId = args?.organization_id as number | undefined;

        // If no organization_id, elicit an organization name search to find it
        // (mirrors search_configurations / search_passwords).
        if (!locOrgId) {
          const orgSearch = await elicitText(
            "Locations are easier to find when scoped to an organization. Which organization?",
            "organization",
            "Enter an organization name to search for"
          );
          if (orgSearch) {
            const orgResult = await client.request("/organizations", {
              filter: { name: orgSearch },
              page: { size: 5, number: 1 },
            });
            const orgs = orgResult.data as Array<Record<string, unknown>>;
            if (orgs.length === 1) {
              locOrgId = Number(orgs[0].id);
            } else if (orgs.length > 1) {
              return {
                content: [
                  {
                    type: "text",
                    text: `Multiple organizations match "${orgSearch}". Please re-run with a specific organization_id:\n\n${JSON.stringify(orgs.map((o) => ({ id: o.id, name: o.name })))}`,
                  },
                ],
              };
            }
          }
        }

        if (locOrgId) filter.organizationId = locOrgId;
        if (args?.name) filter.name = args.name;
        if (args?.city) filter.city = args.city;
        if (args?.region_id) filter.regionId = args.region_id;
        if (args?.country_id) filter.countryId = args.country_id;

        if (Object.keys(filter).length > 0) params.filter = filter;
        if (args?.sort) params.sort = args.sort;
        params.page = {
          size: (args?.page_size as number) || 50,
          number: (args?.page_number as number) || 1,
        };

        const result = await client.request("/locations", params);
        const locText = [
          unscopedSearchNoteFor("locations", filter, result.meta),
          JSON.stringify(result),
        ]
          .filter(Boolean)
          .join("\n\n");
        return {
          content: [{ type: "text", text: locText }],
        };
      }

      case "get_location": {
        if (!args?.id) {
          return {
            content: [{ type: "text", text: "Error: Location ID is required" }],
            isError: true,
          };
        }
        const getLocIds = pathIds(args, ["id"] as const);
        if ("bad" in getLocIds) return badIdError(getLocIds.bad);
        const location = await client.get(`/locations/${getLocIds.ids.id}`);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(location),
            },
          ],
        };
      }

      case "create_location": {
        if (!args?.organization_id || !args?.name) {
          return {
            content: [{ type: "text", text: "Error: organization_id and name are required" }],
            isError: true,
          };
        }
        const orgIds = pathIds(args, ["organization_id"] as const);
        if ("bad" in orgIds) return badIdError(orgIds.bad);
        if (typeof args.name !== "string" || args.name.trim() === "") {
          return argumentError("name must be a non-empty string");
        }
        // IT Glue accepts snake_case attribute keys on write (same precedent as
        // document creation). The organization is supplied via the relationship
        // path, so it is not repeated in attributes.
        const argv = args as Record<string, unknown>;
        const attributes: Record<string, unknown> = { name: argv.name };
        const writableFields = [
          "country_id", "region_id", "address_1", "address_2",
          "city", "postal_code", "phone", "fax", "notes", "primary",
        ];
        for (const field of writableFields) {
          const value = argv[field];
          if (value !== undefined && value !== null) attributes[field] = value;
        }
        const newLocation = await client.post(
          `/organizations/${orgIds.ids.organization_id}/relationships/locations`,
          { data: { type: "locations", attributes } }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(newLocation) }],
        };
      }

      case "update_location": {
        if (!args?.organization_id || !args?.id) {
          return {
            content: [{ type: "text", text: "Error: organization_id and id are required" }],
            isError: true,
          };
        }
        const locIds = pathIds(args, ["organization_id", "id"] as const);
        if ("bad" in locIds) return badIdError(locIds.bad);
        const argv = args as Record<string, unknown>;
        const attributes: Record<string, unknown> = {};
        const writableFields = [
          "name", "country_id", "region_id", "address_1", "address_2",
          "city", "postal_code", "phone", "fax", "notes", "primary",
        ];
        for (const field of writableFields) {
          const value = argv[field];
          if (value !== undefined && value !== null) attributes[field] = value;
        }
        if (Object.keys(attributes).length === 0) {
          return {
            content: [{ type: "text", text: "Error: provide at least one field to update (e.g. phone, address_1, city)" }],
            isError: true,
          };
        }
        const updatedLocation = await client.patch(
          `/organizations/${locIds.ids.organization_id}/relationships/locations/${locIds.ids.id}`,
          { data: { type: "locations", attributes } }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(updatedLocation) }],
        };
      }

      // Passwords
      case "search_passwords": {
        const params: Record<string, unknown> = {};
        const filter: Record<string, unknown> = {};

        let pwOrgId = args?.organization_id as number | undefined;

        // If no organization_id, elicit an organization name search to find it
        if (!pwOrgId) {
          const orgSearch = await elicitText(
            "Passwords are easier to find when scoped to an organization. Which organization?",
            "organization",
            "Enter an organization name to search for"
          );
          if (orgSearch) {
            // Search for the organization to get its ID
            const orgResult = await client.request("/organizations", {
              filter: { name: orgSearch },
              page: { size: 5, number: 1 },
            });
            const orgs = orgResult.data as Array<Record<string, unknown>>;
            if (orgs.length === 1) {
              pwOrgId = Number(orgs[0].id);
            } else if (orgs.length > 1) {
              // Return the org list so the LLM can ask the user to pick
              return {
                content: [
                  {
                    type: "text",
                    text: `Multiple organizations match "${orgSearch}". Please re-run with a specific organization_id:\n\n${JSON.stringify(orgs.map((o) => ({ id: o.id, name: o.name })))}`,
                  },
                ],
              };
            }
          }
        }

        if (pwOrgId) filter.organizationId = pwOrgId;
        if (args?.name) filter.name = args.name;
        if (args?.password_category_id) filter.passwordCategoryId = args.password_category_id;
        if (args?.url) filter.url = args.url;
        if (args?.username) filter.username = args.username;

        if (Object.keys(filter).length > 0) params.filter = filter;
        if (args?.sort) params.sort = args.sort;
        params.page = {
          size: (args?.page_size as number) || 50,
          number: (args?.page_number as number) || 1,
        };
        // Don't show passwords in search results for security
        params.show_password = false;

        const result = await client.request("/passwords", params);
        const redacted = {
          ...result,
          data: stripPasswordValues(result.data as unknown[]),
        };
        const pwText = [
          unscopedSearchNoteFor("passwords", filter, result.meta),
          JSON.stringify(redacted),
        ]
          .filter(Boolean)
          .join("\n\n");
        return {
          content: [{ type: "text", text: pwText }],
        };
      }

      case "get_password_metadata": {
        if (!args?.id) {
          return {
            content: [{ type: "text", text: "Error: Password ID is required" }],
            isError: true,
          };
        }
        const metaIds = pathIds(args, ["id"] as const);
        if ("bad" in metaIds) return badIdError(metaIds.bad);
        // Ask for no secret, then copy only allow-listed fields: the value and the notes never
        // leave this function, whatever IT Glue sends back.
        const record = await client.get<Record<string, unknown>>(`/passwords/${metaIds.ids.id}`, {
          show_password: false,
        });
        const metadata: Record<string, unknown> = {};
        for (const key of PASSWORD_METADATA_FIELDS) {
          if (record && typeof record === "object" && key in record) metadata[key] = record[key];
        }
        return {
          content: [{ type: "text", text: JSON.stringify(metadata) }],
        };
      }

      case "get_password": {
        if (!args?.id) {
          return {
            content: [{ type: "text", text: "Error: Password ID is required" }],
            isError: true,
          };
        }
        const showPassword = args?.show_password !== false;
        const pwIds = pathIds(args, ["id"] as const);
        if ("bad" in pwIds) return badIdError(pwIds.bad);
        const password = await client.get(`/passwords/${pwIds.ids.id}`, {
          show_password: showPassword,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(password),
            },
          ],
        };
      }

      // Documents
      case "search_documents": {
        if (!args?.organization_id) {
          return {
            content: [{ type: "text", text: "Error: organization_id is required for search_documents" }],
            isError: true,
          };
        }
        const docsOrgIds = pathIds(args, ["organization_id"] as const);
        if ("bad" in docsOrgIds) return badIdError(docsOrgIds.bad);
        const docsOrgId = docsOrgIds.ids.organization_id;

        const docName = args?.name as string | undefined;
        const params: Record<string, unknown> = {};
        const filter: Record<string, unknown> = {};

        if (docName) filter.name = docName;
        if (args?.document_folder_id) filter.documentFolderId = args.document_folder_id;

        if (Object.keys(filter).length > 0) params.filter = filter;
        if (args?.sort) params.sort = args.sort;
        const page = {
          size: (args?.page_size as number) || 50,
          number: (args?.page_number as number) || 1,
        };
        params.page = page;

        try {
          let result: { data: unknown[]; meta: PaginationMeta };
          let note: string | null;

          if (args?.document_folder_id) {
            // Explicit folder scope — single request, result is complete for
            // that folder, no caveat needed.
            result = await client.request(
              `/organizations/${docsOrgId}/relationships/documents`,
              params
            );
            note = null;
          } else {
            // No folder scope — default to the folder-INCLUSIVE listing, with
            // layered degradation down to the legacy root-only call.
            const attempted = await requestDocumentsWithFolderDefault(
              client,
              docsOrgId,
              params
            );
            result = attempted.result;
            note =
              attempted.attempt === "unfiltered"
                ? rootLevelDocumentsNote({
                    folderFiltered: false,
                    haveJwt: Boolean(sessionJwt ?? credentials.jwt),
                  })
                : folderedDocumentsIncludedNote();
          }

          // IT Glue's filter[name] matches documents exactly, not partially.
          // The query above is the cheap, correct path whenever the caller
          // already has the exact name; only when it comes back empty do we
          // fall back to a broader listing matched client-side as a
          // substring (see searchByNameWithFallback). It also runs when IT
          // Glue ignored the filter: with filter[document_folder_id]=null it
          // returns every document regardless of filter[name], which used to
          // be passed back as if it were the search result.
          //
          // The choice between IT Glue's own paging and the fallback's paging
          // is made from PAGE 1 for every page of the same search, so paging
          // through results never mixes the two (a later unfiltered vendor page
          // can happen to contain only matches, which would otherwise switch
          // domains mid-search and repeat or skip documents). Page 1 decides
          // from its own response (one request for an honoured exact match);
          // a later page fetches page 1 once more. "Honoured" means every name
          // EQUALS the filter (an exact match is all IT Glue returns when it
          // applies it), and a non-equal name on either page means ignored, so
          // a known non-matching document is never passed through.
          let nameNote: string | null = null;
          let useNameFallback = false;
          if (docName) {
            let decider = result.data;
            let requestedPageIgnored = false;
            if (page.number > 1) {
              requestedPageIgnored = nameFilterWasIgnored(result.data, docName);
              const probeParams = { ...params, page: { size: page.size, number: 1 } };
              const probe = args?.document_folder_id
                ? await client.request<unknown>(
                    `/organizations/${docsOrgId}/relationships/documents`,
                    probeParams
                  )
                : (await requestDocumentsWithFolderDefault(
                    client,
                    docsOrgId,
                    probeParams
                  )).result;
              decider = probe.data;
            }
            useNameFallback =
              decider.length === 0 || nameFilterWasIgnored(decider, docName) || requestedPageIgnored;
          }
          if (useNameFallback && docName) {
            // Each fallback page re-negotiates the folder filter independently
            // (see requestDocumentsWithFolderDefault) — capture every page's
            // attempt so the scope note below describes what actually
            // produced `result`, not the (now-discarded) primary attempt.
            const fallbackAttempts: DocumentSearchAttempt[] = [];
            const fallback = await searchByNameWithFallback(
              (fallbackPage) =>
                args?.document_folder_id
                  ? client.request<unknown>(
                      `/organizations/${docsOrgId}/relationships/documents`,
                      {
                        filter: { documentFolderId: args.document_folder_id },
                        ...(args?.sort ? { sort: args.sort } : {}),
                        page: fallbackPage,
                      }
                    )
                  : requestDocumentsWithFolderDefault(
                      client,
                      docsOrgId,
                      { ...(args?.sort ? { sort: args.sort } : {}), page: fallbackPage }
                    ).then((attempted) => {
                      fallbackAttempts.push(attempted.attempt);
                      return attempted.result;
                    }),
              docName,
              page
            );
            result = { data: fallback.data, meta: fallback.meta };
            nameNote = nameFallbackNote("documents", docName, fallback.capped);

            if (!args?.document_folder_id) {
              note = fallbackAttempts.includes("unfiltered")
                ? rootLevelDocumentsNote({
                    folderFiltered: false,
                    haveJwt: Boolean(sessionJwt ?? credentials.jwt),
                  })
                : folderedDocumentsIncludedNote();
            }
          }

          // Drop each document's full body — search_documents is a list tool,
          // and IT Glue's list endpoint inlines the entire sectioned body per
          // document, which can balloon the response past the client's limit
          // (issue #55). Bodies stay available via get_document.
          const trimmed = { ...result, data: stripDocumentBodies(result.data) };
          const text = [documentBodyOmittedNote(), nameNote, note, JSON.stringify(trimmed)]
            .filter(Boolean)
            .join("\n\n");
          return {
            content: [{ type: "text", text }],
          };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("404")) {
            return {
              content: [{
                type: "text",
                text: `No documents found for organization ${docsOrgId}. The organization may not have the IT Glue Documents module enabled, or may not have any documents yet. Consider using search_flexible_assets instead, which stores documentation as structured data.`,
              }],
              isError: true,
            };
          }
          throw err;
        }
      }

      case "get_document": {
        // organization_id is optional: IT Glue serves the same document
        // (sections, organization-id and organization-name included) at
        // GET /documents/:id, and only the nested route needs the organization.
        // Both IDs go into the URL path, so each must be a positive integer.
        const docIds = pathIds(args, ["id"] as const);
        if ("bad" in docIds) return badIdError(docIds.bad);
        let docPath = `/documents/${docIds.ids.id}`;
        if (args?.organization_id !== undefined && args?.organization_id !== null) {
          const docOrgIds = pathIds(args, ["organization_id"] as const);
          if ("bad" in docOrgIds) {
            return argumentError("organization_id must be a positive integer when given");
          }
          docPath = `/organizations/${docOrgIds.ids.organization_id}/relationships${docPath}`;
        }
        const doc = await client.get<Record<string, unknown>>(docPath);
        const payload: Record<string, unknown> = { ...doc };

        // The model-facing text carries the document record itself: clients
        // such as Claude read `content`, not `structuredContent`, so a
        // title-only summary left them without the document. It is built
        // before _card is attached, which is a UI-only preview of the same
        // sections. When IT Glue doesn't embed the body, say where it is.
        const docName =
          typeof payload.name === "string" ? payload.name : `document ${docIds.ids.id}`;
        const sectionsHint = Array.isArray(payload.content)
          ? ""
          : "\nThe body isn't embedded in this record; call list_document_sections to read it.";
        const text =
          `Retrieved document "${docName}".${sectionsHint}\n\n` + JSON.stringify(payload);

        // MCP Apps: attach the normalized card payload the ui:// document
        // card renders from. Best-effort — a null card just means no UI
        // surface. structuredContent (SEP-1865) carries the payload with _card.
        const card = await buildDocumentCard(payload, client);
        if (card) payload._card = card;

        return {
          content: [{ type: "text", text }],
          structuredContent: payload,
        };
      }

      case "list_document_folders": {
        if (!args?.organization_id) {
          return {
            content: [{ type: "text", text: "Error: organization_id is required" }],
            isError: true,
          };
        }
        const foldersOrgIds = pathIds(args, ["organization_id"] as const);
        if ("bad" in foldersOrgIds) return badIdError(foldersOrgIds.bad);
        const foldersOrgId = foldersOrgIds.ids.organization_id;
        const params: Record<string, unknown> = {};
        const filter: Record<string, unknown> = {};
        if (args?.name) filter.name = args.name;
        if (Object.keys(filter).length > 0) params.filter = filter;
        params.page = {
          size: (args?.page_size as number) || 50,
          number: (args?.page_number as number) || 1,
        };

        // API-key first: IT Glue is rolling out a public Document Folders
        // resource, so most tenants no longer need a JWT here. Fall back to
        // JWT auth only when the API key is rejected (401/403/404).
        if (effectiveCredentials.apiKey) {
          const apiKeyClient = createClient({ ...effectiveCredentials, jwt: undefined });
          const apiKeyResult = await listDocumentFoldersViaApiKey(
            apiKeyClient,
            foldersOrgId,
            params
          );
          if (apiKeyResult) {
            return {
              content: [{ type: "text", text: JSON.stringify(apiKeyResult) }],
            };
          }
        }

        const jwtClient = await getJwtClient("Listing IT Glue document folders.");
        if (!jwtClient) {
          return {
            content: [{
              type: "text",
              text: "Could not list document folders. API-key access requires your IT Glue tenant's API to expose the Document Folders resource (IT Glue is rolling this out across tenants in 2026; yours does not appear to have it yet), and no JWT was available as a fallback. Configure ITGLUE_JWT (env) or X-ITGlue-JWT (header), or paste one when prompted. See README for how to retrieve a JWT from your browser.",
            }],
            isError: true,
          };
        }
        try {
          const result = await jwtClient.request(
            `/organizations/${foldersOrgId}/relationships/document_folders`,
            params
          );
          return {
            content: [{ type: "text", text: JSON.stringify(result) }],
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("401")) {
            sessionJwt = undefined;
            return {
              content: [{
                type: "text",
                text: "IT Glue rejected the JWT (likely expired — they last ~2h). The cached JWT has been cleared; re-run this tool to be prompted for a fresh one.",
              }],
              isError: true,
            };
          }
          throw err;
        }
      }

      case "create_document": {
        if (!args?.organization_id || !args?.name) {
          return {
            content: [{ type: "text", text: "Error: organization_id and name are required" }],
            isError: true,
          };
        }
        const docOrg = pathIds(args, ["organization_id"] as const);
        if ("bad" in docOrg) return badIdError(docOrg.bad);
        if (typeof args.name !== "string" || args.name.trim() === "") {
          return argumentError("name must be a non-empty string");
        }
        if (args.content !== undefined && args.content !== null && typeof args.content !== "string") {
          return argumentError("content must be a string");
        }
        if (args.document_folder_id !== undefined && args.document_folder_id !== null &&
            positiveInteger(args.document_folder_id) === undefined) {
          return badIdError("document_folder_id");
        }

        let folderId = (args.document_folder_id ?? undefined) as number | string | undefined;
        const skipPrompt = args.skip_folder_prompt === true;

        if (folderId === undefined && !skipPrompt) {
          // Enumerate folders for the name-based picker: API key first (IT
          // Glue is rolling out a public Document Folders resource), then a
          // JWT the caller has already configured. If neither can list
          // folders, fall back to the URL/ID parser as the last resort.
          const pickerParams = { page: { size: 1000, number: 1 } };
          let folders: DocumentFolderResource[] | null = null;

          if (effectiveCredentials.apiKey) {
            const apiKeyClient = createClient({ ...effectiveCredentials, jwt: undefined });
            const apiKeyResult = await listDocumentFoldersViaApiKey(
              apiKeyClient,
              args.organization_id as number | string,
              pickerParams
            );
            if (apiKeyResult) {
              folders = apiKeyResult.data as DocumentFolderResource[];
            }
          }

          if (folders === null && Boolean(sessionJwt ?? credentials.jwt)) {
            const jwtClient = await getJwtClient("Listing folders to pick from.");
            if (jwtClient) {
              try {
                const foldersResp = await jwtClient.request(
                  `/organizations/${args.organization_id}/relationships/document_folders`,
                  pickerParams
                ) as { data?: DocumentFolderResource[] };
                folders = foldersResp?.data ?? [];
              } catch (err) {
                // 401 invalidates the cached JWT and falls through to the URL
                // parser; any other error propagates because something is
                // genuinely wrong.
                const msg = err instanceof Error ? err.message : String(err);
                if (msg.includes("401")) {
                  sessionJwt = undefined;
                } else {
                  throw err;
                }
              }
            }
          }

          let pickerUsed = false;
          if (folders && folders.length > 0) {
            pickerUsed = true;
            const choice = await elicitSelection(
              `Which folder should "${args.name}" go in?`,
              "folder",
              buildFolderPickerOptions(folders)
            );
            if (choice && choice !== "__root__") {
              folderId = choice;
            }
            // null choice (declined/unsupported) or "__root__" → folderId stays undefined.
          }

          if (!pickerUsed) {
            const elicited = await elicitText(
              `Where should "${args.name}" go? Paste one of:\n  • a folder URL (e.g. https://…/documents/folder/12345/)\n  • a sibling document's URL (e.g. https://…/docs/67890)\n  • a folder ID number\nLeave blank to create at the organization root.`,
              "folder",
              "IT Glue folder URL, sibling-document URL, or numeric folder ID"
            );
            const ref = parseFolderReference(elicited);
            if (ref.kind === "invalid") {
              return {
                content: [{
                  type: "text",
                  text: `Could not parse folder reference "${ref.input}". Expected a folder URL, a document URL, a numeric folder ID, or an empty value for root.`,
                }],
                isError: true,
              };
            }
            let siblingAtRoot = false;
            if (ref.kind === "folder") {
              folderId = ref.folderId;
            } else if (ref.kind === "doc") {
              const sibling = await client.get<Record<string, unknown>>(
                `/organizations/${args.organization_id}/relationships/documents/${ref.docId}`
              );
              const siblingFolder = sibling.documentFolderId ?? sibling["document-folder-id"];
              if (siblingFolder != null) {
                folderId = siblingFolder as number | string;
              } else {
                // The user pasted a sibling URL expecting placement; surface
                // that the sibling itself is at root so "created at root"
                // isn't a surprise.
                siblingAtRoot = true;
              }
            }
            // ref.kind === "root" (elicit blank/null/unsupported): fall through with folderId undefined.

            if (siblingAtRoot) {
              const newDoc = await createDocumentWithContent(client, {
                organization_id: args.organization_id as number | string,
                name: args.name as string,
                content: args.content as string | undefined,
                document_folder_id: folderId,
              });
              return {
                content: [
                  {
                    type: "text",
                    text: `Note: the sibling document you referenced lives at the organization root, so the new document was also created at the root.\n\n${JSON.stringify(newDoc)}`,
                  },
                ],
              };
            }
          }
        }

        const newDoc = await createDocumentWithContent(client, {
          organization_id: args.organization_id as number | string,
          name: args.name as string,
          content: args.content as string | undefined,
          document_folder_id: folderId,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(newDoc) }],
        };
      }

      case "update_document": {
        const documentId = positiveInteger(args?.document_id);
        if (documentId === undefined) {
          return {
            content: [{ type: "text", text: "Error: document_id is required and must be a positive integer" }],
            isError: true,
          };
        }
        const name = args?.name;
        if (typeof name !== "string" || name.trim() === "") {
          return {
            content: [{ type: "text", text: "Error: name must be a non-empty string" }],
            isError: true,
          };
        }
        // Name only. IT Glue's developer docs (api.itglue.com/developer, checked
        // 2026-10-07) list attributes[document_folder_id] as "Not permitted in
        // PUT/PATCH, optional in POST" on the document update params, including
        // the bulk PATCH /documents form. A folder id supplied by the caller is
        // ignored so a combined rename-and-move cannot fail the whole request.
        const updatedDoc = await client.patch(`/documents/${documentId}`, {
          data: {
            type: "documents",
            attributes: { name },
          },
        });
        return {
          content: [{ type: "text", text: JSON.stringify(updatedDoc) }],
        };
      }

      case "delete_document": {
        const documentId = positiveInteger(args?.document_id);
        if (documentId === undefined) {
          return {
            content: [{ type: "text", text: "Error: document_id is required and must be a positive integer" }],
            isError: true,
          };
        }
        // IT Glue only exposes bulk destroy for documents: DELETE /documents
        // with the ids in a JSON:API body. There is no DELETE /documents/:id.
        await client.delete("/documents", {
          data: [{ type: "documents", attributes: { id: documentId } }],
        });
        return {
          content: [{ type: "text", text: `Document ${documentId} deleted successfully` }],
        };
      }

      // Document Sections
      case "list_document_sections": {
        if (!args?.document_id) {
          return {
            content: [{ type: "text", text: "Error: document_id is required" }],
            isError: true,
          };
        }
        const sectionDocIds = pathIds(args, ["document_id"] as const);
        if ("bad" in sectionDocIds) return badIdError(sectionDocIds.bad);
        const result = await client.request(
          `/documents/${sectionDocIds.ids.document_id}/relationships/sections`,
          {}
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      }

      case "create_document_section": {
        if (!args?.document_id || !args?.section_type || !args?.content) {
          return {
            content: [{ type: "text", text: "Error: document_id, section_type, and content are required" }],
            isError: true,
          };
        }
        const newSectionIds = pathIds(args, ["document_id"] as const);
        if ("bad" in newSectionIds) return badIdError(newSectionIds.bad);
        if (typeof args.content !== "string") return argumentError("content must be a string");
        // IT Glue's API stores the section-type value in the `resource_type`
        // attribute (values `Document::Text` / `Document::Heading`). The
        // `section-type` field is accepted but ignored, and passing a
        // `relationships.resource` binding triggers a 400 for missing
        // `resource_type`. Verified live 2026-04-23.
        const sectionTypeMap: Record<string, string> = {
          heading: "Document::Heading",
          text: "Document::Text",
        };
        const apiSectionType = sectionTypeMap[args.section_type as string];
        if (!apiSectionType) {
          return {
            content: [{ type: "text", text: "Error: section_type must be 'heading' or 'text'" }],
            isError: true,
          };
        }
        const newSection = await client.post(
          `/documents/${newSectionIds.ids.document_id}/relationships/sections`,
          {
            data: {
              type: "document-sections",
              attributes: {
                resource_type: apiSectionType,
                content: args.content,
              },
            },
          }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(newSection) }],
        };
      }

      case "update_document_section": {
        if (!args?.document_id || !args?.section_id || !args?.content) {
          return {
            content: [{ type: "text", text: "Error: document_id, section_id, and content are required" }],
            isError: true,
          };
        }
        const editIds = pathIds(args, ["document_id", "section_id"] as const);
        if ("bad" in editIds) return badIdError(editIds.bad);
        if (typeof args.content !== "string") return argumentError("content must be a string");
        const updatedSection = await client.patch(
          `/documents/${editIds.ids.document_id}/relationships/sections/${editIds.ids.section_id}`,
          {
            data: {
              type: "document-sections",
              attributes: {
                content: args.content,
              },
            },
          }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(updatedSection) }],
        };
      }

      case "delete_document_section": {
        if (!args?.document_id || !args?.section_id) {
          return {
            content: [{ type: "text", text: "Error: document_id and section_id are required" }],
            isError: true,
          };
        }
        const delIds = pathIds(args, ["document_id", "section_id"] as const);
        if ("bad" in delIds) return badIdError(delIds.bad);
        await client.delete(
          `/documents/${delIds.ids.document_id}/relationships/sections/${delIds.ids.section_id}`
        );
        return {
          content: [{ type: "text", text: `Section ${delIds.ids.section_id} deleted successfully` }],
        };
      }

      case "create_attachment": {
        if (!args?.resource_type || !args?.resource_id || !args?.file_name || !args?.content) {
          return {
            content: [
              {
                type: "text",
                text: "Error: resource_type, resource_id, file_name, and content are required",
              },
            ],
            isError: true,
          };
        }
        if (!ATTACHABLE_RESOURCE_TYPES.includes(args.resource_type as typeof ATTACHABLE_RESOURCE_TYPES[number])) {
          return {
            content: [
              {
                type: "text",
                text: `Error: resource_type must be one of ${ATTACHABLE_RESOURCE_TYPES.join(", ")}`,
              },
            ],
            isError: true,
          };
        }
        const attachIds = pathIds(args, ["resource_id"] as const);
        if ("bad" in attachIds) return badIdError(attachIds.bad);
        if (typeof args.file_name !== "string" || args.file_name.trim() === "" || /[\\/]/.test(args.file_name)) {
          return argumentError("file_name must be a file name with no folder (no / or \\)");
        }
        if (typeof args.content !== "string" || !isBase64(stripDataUriPrefix(args.content))) {
          return argumentError("content must be base64-encoded file contents");
        }
        const attachment = await client.post(
          `/${args.resource_type}/${attachIds.ids.resource_id}/relationships/attachments`,
          {
            data: {
              type: "attachments",
              attributes: {
                attachment: {
                  content: stripDataUriPrefix(args.content as string),
                  file_name: args.file_name,
                },
              },
            },
          }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(attachment) }],
        };
      }

      case "list_attachments": {
        if (!args?.resource_type || !args?.resource_id) {
          return {
            content: [{ type: "text", text: "Error: resource_type and resource_id are required" }],
            isError: true,
          };
        }
        if (!ATTACHABLE_RESOURCE_TYPES.includes(args.resource_type as typeof ATTACHABLE_RESOURCE_TYPES[number])) {
          return {
            content: [
              {
                type: "text",
                text: `Error: resource_type must be one of ${ATTACHABLE_RESOURCE_TYPES.join(", ")}`,
              },
            ],
            isError: true,
          };
        }
        const listAttachIds = pathIds(args, ["resource_id"] as const);
        if ("bad" in listAttachIds) return badIdError(listAttachIds.bad);
        const attachments = await client.get(
          `/${args.resource_type}/${listAttachIds.ids.resource_id}/relationships/attachments`
        );
        return {
          content: [{ type: "text", text: JSON.stringify(attachments) }],
        };
      }

      case "publish_document": {
        if (!args?.document_id) {
          return {
            content: [{ type: "text", text: "Error: document_id is required" }],
            isError: true,
          };
        }
        const pubIds = pathIds(args, ["document_id"] as const);
        if ("bad" in pubIds) return badIdError(pubIds.bad);
        // Publish uses PATCH — POST returns 404
        const published = await client.patch(`/documents/${pubIds.ids.document_id}/publish`);
        return {
          content: [{ type: "text", text: JSON.stringify(published) }],
        };
      }

      case "archive_document":
      case "unarchive_document": {
        if (!args?.document_id) {
          return {
            content: [{ type: "text", text: "Error: document_id is required" }],
            isError: true,
          };
        }
        // IT Glue toggles archive state via PATCH /documents/:id with the
        // standard JSON:API document resource shape. There is no dedicated
        // /archive sub-endpoint — only the `archived` boolean attribute.
        const archDocIds = pathIds(args, ["document_id"] as const);
        if ("bad" in archDocIds) return badIdError(archDocIds.bad);
        const archived = name === "archive_document";
        const result = await client.patch(`/documents/${archDocIds.ids.document_id}`, {
          data: {
            type: "documents",
            attributes: { archived },
          },
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      }

      case "archive_configuration":
      case "unarchive_configuration": {
        if (!args?.configuration_id) {
          return {
            content: [{ type: "text", text: "Error: configuration_id is required" }],
            isError: true,
          };
        }
        // IT Glue toggles archive state via PATCH /configurations/:id with the
        // standard JSON:API document resource shape. There is no dedicated
        // /archive sub-endpoint — only the `archived` boolean attribute.
        const archCfgIds = pathIds(args, ["configuration_id"] as const);
        if ("bad" in archCfgIds) return badIdError(archCfgIds.bad);
        const archived = name === "archive_configuration";
        const result = await client.patch(`/configurations/${archCfgIds.ids.configuration_id}`, {
          data: {
            type: "configurations",
            attributes: { archived },
          },
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      }

      case "archive_password":
      case "unarchive_password": {
        if (!args?.password_id) {
          return {
            content: [{ type: "text", text: "Error: password_id is required" }],
            isError: true,
          };
        }
        // Same PATCH-the-archived-attribute shape as configurations. IT Glue echoes the
        // record back, and a password record can carry its secret: ask for it to be left
        // out (show_password=false) and strip it regardless, so archiving never puts a
        // password value into the conversation.
        const archPwIds = pathIds(args, ["password_id"] as const);
        if ("bad" in archPwIds) return badIdError(archPwIds.bad);
        const archivePw = name === "archive_password";
        const pwResult = await client.patch<Record<string, unknown>>(
          `/passwords/${archPwIds.ids.password_id}?show_password=false`,
          { data: { type: "passwords", attributes: { archived: archivePw } } }
        );
        const [safePw] = stripPasswordValues([pwResult]) as Record<string, unknown>[];
        const pwNote =
          safePw && typeof safePw === "object" && "archived" in safePw && safePw.archived !== archivePw
            ? `Note: IT Glue accepted the request but the entry's archived state is ${String(safePw.archived)}.\n\n`
            : "";
        return {
          content: [{ type: "text", text: pwNote + JSON.stringify(safePw) }],
        };
      }

      case "update_configuration": {
        const cfgIds = pathIds(args, ["configuration_id"] as const);
        if ("bad" in cfgIds) return badIdError(cfgIds.bad);
        const built = configurationUpdateAttributes((args ?? {}) as Record<string, unknown>);
        if ("error" in built) return argumentError(built.error);
        const updated = await client.patch<Record<string, unknown>>(
          `/configurations/${cfgIds.ids.configuration_id}`,
          { data: { type: "configurations", attributes: built.attributes } }
        );
        const notApplied = attributesNotApplied(built.attributes, updated);
        const note = notApplied.length > 0
          ? `Note: IT Glue accepted the request but did not apply: ${notApplied.join(", ")}.\n\n`
          : "";
        return {
          content: [{ type: "text", text: note + JSON.stringify(updated) }],
        };
      }

      case "create_configuration": {
        const newCfgOrg = pathIds(args, ["organization_id"] as const);
        if ("bad" in newCfgOrg) return badIdError(newCfgOrg.bad);
        const newCfg = configurationCreateAttributes((args ?? {}) as Record<string, unknown>);
        if ("error" in newCfg) return argumentError(newCfg.error);
        const orgId = newCfgOrg.ids.organization_id;
        // A serial number already in the organization means the device is
        // documented: refuse rather than create a duplicate.
        const serial = newCfg.attributes.serial_number;
        if (typeof serial === "string" && serial.trim() !== "") {
          const existing = await client.request<Record<string, unknown>>("/configurations", {
            filter: { organizationId: orgId, serialNumber: serial },
            page: { size: 5, number: 1 },
          });
          const rows = Array.isArray(existing.data) ? (existing.data as Array<Record<string, unknown>>) : [];
          if (rows.length > 0) {
            // IDs only: names are IT Glue free text, and an error result does not
            // get the untrusted-content markers.
            const ids = rows.map((r) => `id ${String(r.id)}`).join(", ");
            return argumentError(
              `organization ${orgId} already has a configuration with serial number ${serial} (${ids}). ` +
                "Nothing was created; read it with get_configuration and change it with update_configuration."
            );
          }
        }
        const created = await client.post<Record<string, unknown>>(
          `/organizations/${orgId}/relationships/configurations`,
          { data: { type: "configurations", attributes: newCfg.attributes } }
        );
        const notAppliedNew = attributesNotApplied(newCfg.attributes, created);
        const noteNew = notAppliedNew.length > 0
          ? `Note: IT Glue created the configuration but did not apply: ${notAppliedNew.join(", ")}.\n\n`
          : "";
        return {
          content: [{ type: "text", text: noteNew + JSON.stringify(created) }],
        };
      }

      // Flexible Assets
      case "list_flexible_asset_types": {
        const params: Record<string, unknown> = {};
        if (args?.organization_id) {
          params.filter = { organizationId: args.organization_id };
        }
        params.page = { size: 100, number: 1 };

        // The unfiltered list is the same for an hour at a time; cache it when it is complete.
        const result = args?.organization_id
          ? await client.request<unknown>("/flexible_asset_types", params)
          : (
              await flexibleAssetTypesCache.get(
                client.cacheScope,
                () => client.request<unknown>("/flexible_asset_types", params),
                (listed) => !listed.meta.nextPage
              )
            ).value;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result),
            },
          ],
        };
      }

      case "search_flexible_assets": {
        if (!args?.flexible_asset_type_id) {
          return {
            content: [{ type: "text", text: "Error: flexible_asset_type_id is required" }],
            isError: true,
          };
        }

        const params: Record<string, unknown> = {};
        const filter: Record<string, unknown> = {
          flexibleAssetTypeId: args.flexible_asset_type_id,
        };

        if (args?.organization_id) filter.organizationId = args.organization_id;
        if (args?.name) filter.name = args.name;

        params.filter = filter;
        if (args?.sort) params.sort = args.sort;
        params.page = {
          size: (args?.page_size as number) || 50,
          number: (args?.page_number as number) || 1,
        };

        const result = await client.request("/flexible_assets", params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result),
            },
          ],
        };
      }

      case "list_flexible_asset_fields": {
        const typeId = positiveInteger(args?.flexible_asset_type_id);
        if (typeId === undefined) {
          return {
            content: [{ type: "text", text: "Error: flexible_asset_type_id must be a positive integer" }],
            isError: true,
          };
        }
        const fields = await flexibleAssetFields(client, typeId);
        return {
          content: [{ type: "text", text: JSON.stringify({ flexible_asset_type_id: typeId, fields }) }],
        };
      }

      case "get_flexible_asset_type": {
        const faTypeIds = pathIds(args, ["id"] as const);
        if ("bad" in faTypeIds) return badIdError(faTypeIds.bad);
        const faTypeId = faTypeIds.ids.id;
        const { data: faType, included } = await client.getWithIncluded(`/flexible_asset_types/${faTypeId}`, {
          include: "flexible_asset_fields",
        });
        let faFields = sortFields(
          (included ?? [])
            .filter((r) => r.type === "flexible-asset-fields")
            .map(toField)
            .filter((f): f is FlexibleAssetField => f !== null)
        );
        // Every type has at least one field, so none side-loaded means the include was not
        // honoured: read them from the type's field list instead.
        if (faFields.length === 0) faFields = await flexibleAssetFields(client, faTypeId);
        const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
        const bool = (v: unknown) => (typeof v === "boolean" ? v : null);
        const summary = {
          id: String(faType.id),
          name: str(faType.name),
          description: str(faType.description),
          icon: str(faType.icon),
          enabled: bool(faType.enabled),
          show_in_menu: bool(faType.showInMenu),
          created_at: str(faType.createdAt),
          updated_at: str(faType.updatedAt),
          fields: faFields,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(summary) }],
        };
      }

      case "get_flexible_asset_field": {
        const faFieldIds = pathIds(args, ["id"] as const);
        if ("bad" in faFieldIds) return badIdError(faFieldIds.bad);
        const record = await client.get<Record<string, unknown>>(`/flexible_asset_fields/${faFieldIds.ids.id}`);
        const detail = record ? toFieldDetail(record) : null;
        if (!detail) {
          return {
            content: [{ type: "text", text: `Error: flexible asset field ${faFieldIds.ids.id} has no name_key in the response` }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(detail) }],
        };
      }

      case "get_flexible_asset": {
        const id = positiveInteger(args?.id);
        if (id === undefined) {
          return {
            content: [{ type: "text", text: "Error: id must be a positive integer" }],
            isError: true,
          };
        }
        const raw = await client.getRaw(`/flexible_assets/${id}`);
        const { traits, ...rest } = raw.attributes ?? {};
        const stored = traits as Record<string, unknown> | undefined;
        // Password redaction depends on each field's current kind, and cached fields could be
        // out of date (a field replaced by a Password field under the same key): this read
        // always takes the fields afresh, and refreshes the cache with them.
        const fields = await refreshFlexibleAssetFields(client, typeIdOfAsset(raw));
        const stale = staleSelectValues(stored, fields);
        const asset = {
          ...deserializeResource({ ...raw, attributes: rest }),
          traits: redactTraits(stored, fields),
          ...(stale.length > 0 ? { stale_select_values: stale } : {}),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(asset) }],
        };
      }

      case "create_flexible_asset": {
        const orgId = positiveInteger(args?.organization_id);
        const typeId = positiveInteger(args?.flexible_asset_type_id);
        if (orgId === undefined || typeId === undefined) {
          return {
            content: [{ type: "text", text: "Error: organization_id and flexible_asset_type_id must be positive integers" }],
            isError: true,
          };
        }
        // A refusal that depends on the fields (anything but a traits argument of the wrong
        // shape) may come from stale cached fields; withFlexibleAssetFields then retries once.
        const traitsGiven = traitsObjectGiven(args?.traits);
        const suppliedKeys = traitsGiven ? Object.keys(args?.traits as Record<string, unknown>) : [];
        return await withFlexibleAssetFields(client, typeId, suppliedKeys, async (fields) => {
          const checked = checkSuppliedTraits(args?.traits, fields);
          if ("error" in checked) return { result: writeRefused(checked.error), fieldMismatch: traitsGiven };
          const missing = missingRequired(checked.traits, fields);
          if (missing.length > 0) {
            return { result: writeRefused(`required field(s) not set: ${missing.join(", ")}`), fieldMismatch: true };
          }
          const created = await client.post<Record<string, unknown>>("/flexible_assets", {
            data: {
              type: "flexible-assets",
              attributes: { organization_id: orgId, flexible_asset_type_id: typeId, traits: checked.traits },
            },
          });
          const { traits: _createdTraits, ...summary } = created ?? {};
          return {
            result: {
              content: [{ type: "text", text: JSON.stringify({ ...summary, fields_set: Object.keys(checked.traits) }) }],
            },
            fieldMismatch: false,
          };
        });
      }

      case "update_flexible_asset": {
        const id = positiveInteger(args?.id);
        if (id === undefined) {
          return {
            content: [{ type: "text", text: "Error: id must be a positive integer" }],
            isError: true,
          };
        }
        const raw = await client.getRaw(`/flexible_assets/${id}`);
        const stored = raw.attributes?.traits as Record<string, unknown> | undefined;
        // IT Glue replaces the whole trait set, and the merge decides from each field's kind what
        // is re-sent, cleared or refused (Password, Upload, Header). Cached fields could have the
        // wrong kind, so an update always reads the fields afresh, and refreshes the cache.
        const fields = await refreshFlexibleAssetFields(client, typeIdOfAsset(raw));
        const checked = checkSuppliedTraits(args?.traits, fields);
        if ("error" in checked) return writeRefused(checked.error);
        const merged = mergeTraitsForUpdate(stored, checked.traits, fields);
        if ("error" in merged) return writeRefused(merged.error);
        const updated = await client.patch<Record<string, unknown>>(`/flexible_assets/${id}`, {
          data: { type: "flexible-assets", attributes: { traits: merged.traits } },
        });
        const { traits: _updatedTraits, ...summary } = updated ?? {};
        return {
          content: [{ type: "text", text: JSON.stringify({ ...summary, fields_changed: Object.keys(checked.traits) }) }],
        };
      }

      case "search_contacts":
      case "search_domains":
      case "search_expirations": {
        const filter: Record<string, unknown> = {};
        const orgId = positiveInteger(args?.organization_id);
        if (orgId !== undefined) filter.organizationId = orgId;
        if (name === "search_contacts") {
          for (const [arg, key] of [
            ["first_name", "firstName"], ["last_name", "lastName"], ["title", "title"], ["primary_email", "primaryEmail"],
          ] as const) {
            if (typeof args?.[arg] === "string" && (args[arg] as string).trim() !== "") filter[key] = args[arg];
          }
          const typeId = positiveInteger(args?.contact_type_id);
          if (typeId !== undefined) filter.contactTypeId = typeId;
          if (typeof args?.important === "boolean") filter.important = args.important;
        }
        if (name === "search_expirations" && typeof args?.resource_type_name === "string" && args.resource_type_name.trim() !== "") {
          filter.resourceTypeName = args.resource_type_name;
        }
        const path = name === "search_contacts" ? "/contacts" : name === "search_domains" ? "/domains" : "/expirations";
        const params: Record<string, unknown> = {
          page: { size: (args?.page_size as number) || 50, number: (args?.page_number as number) || 1 },
        };
        if (Object.keys(filter).length > 0) params.filter = filter;
        if (typeof args?.sort === "string" && args.sort.trim() !== "") params.sort = args.sort;
        const result = await client.request(path, params);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      }

      case "get_contact":
      case "get_domain": {
        const id = positiveInteger(args?.id);
        if (id === undefined) {
          return { content: [{ type: "text", text: "Error: id must be a positive integer" }], isError: true };
        }
        const contact = await client.get(`/${name === "get_domain" ? "domains" : "contacts"}/${id}`);
        return {
          content: [{ type: "text", text: JSON.stringify(contact) }],
        };
      }

      case "list_configuration_interfaces": {
        const configurationId = positiveInteger(args?.configuration_id);
        if (configurationId === undefined) {
          return {
            content: [{ type: "text", text: "Error: configuration_id must be a positive integer" }],
            isError: true,
          };
        }
        const params: Record<string, unknown> = { page: { size: 1000, number: 1 } };
        if (typeof args?.ip_address === "string" && args.ip_address.trim() !== "") {
          params.filter = { ipAddress: args.ip_address };
        }
        const result = await client.request(
          `/configurations/${configurationId}/relationships/configuration_interfaces`,
          params
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
        };
      }

      case "list_configuration_types":
      case "list_configuration_statuses":
      case "list_manufacturers":
      case "list_models": {
        const page = lookupPage(args);
        if ("error" in page) return { content: [{ type: "text", text: `Error: ${page.error}` }], isError: true };
        let path = `/${name.slice("list_".length)}`;
        if (name === "list_models" && args?.manufacturer_id !== undefined) {
          const manufacturerId = positiveInteger(args.manufacturer_id);
          if (manufacturerId === undefined) {
            return { content: [{ type: "text", text: "Error: manufacturer_id must be a positive integer" }], isError: true };
          }
          path = `/manufacturers/${manufacturerId}/relationships/models`;
        }
        const lookupName = typeof args?.name === "string" && args.name.trim() !== "" ? args.name.trim() : undefined;
        const fetchPage = (p: { size: number; number: number }, filter?: Record<string, unknown>) =>
          client.request<Record<string, unknown>>(path, { ...(filter ? { filter } : {}), sort: "name", page: p });

        let result: { data: unknown[]; meta: PaginationMeta };
        let note: string | null = null;
        if (!lookupName) {
          result = await fetchPage(page);
        } else {
          // Models have no filter[name]; the other three match it, but may do so exactly.
          const filtered = name === "list_models" ? null : await fetchPage(page, { name: lookupName });
          if (filtered && filtered.data.length > 0 && !nameFilterWasIgnored(filtered.data, lookupName)) {
            result = filtered;
          } else {
            const fallback = await searchByNameWithFallback((p) => fetchPage(p), lookupName, page);
            result = { data: fallback.data, meta: fallback.meta };
            note = lookupNameNote(name.slice("list_".length).replace(/_/g, " "), lookupName, name === "list_models", fallback.capped);
          }
        }
        const compact = { data: result.data.map(compactLookupRecord), meta: result.meta };
        const text = [note, JSON.stringify(compact)].filter(Boolean).join("\n\n");
        return { content: [{ type: "text", text }] };
      }

      case "check_model":
      case "create_model": {
        const ids = pathIds(args, ["manufacturer_id"] as const);
        if ("bad" in ids) return badIdError(ids.bad);
        const modelName = lookupCreateName(args?.name);
        if ("error" in modelName) return argumentError(modelName.error);
        const manufacturerId = ids.ids.manufacturer_id;
        const check = await checkModelCreate(client, manufacturerId, modelName.name);
        if (name === "check_model") {
          return { content: [{ type: "text", text: JSON.stringify({ data: check }) }] };
        }
        if (!check.canCreate) {
          if (!check.existing) return argumentError(`${check.problems.join(" ")} Nothing was created.`);
          return {
            content: [
              {
                type: "text",
                text:
                  `No create needed: manufacturer ${manufacturerId} already has this model (model_id ` +
                  `${String(check.existing.id)}). Nothing was created.\n\n` +
                  JSON.stringify({ created: false, data: check.existing }),
              },
            ],
          };
        }
        const createdModel = await client.post<Record<string, unknown>>(
          `/manufacturers/${manufacturerId}/relationships/models`,
          { data: { type: "models", attributes: { name: modelName.name, manufacturer_id: manufacturerId } } }
        );
        const model = compactLookupRecord(createdModel);
        if (model.manufacturer_id === undefined) model.manufacturer_id = manufacturerId;
        const wrongMaker = String(model.manufacturer_id) !== String(manufacturerId)
          ? `Note: IT Glue returned manufacturer_id ${String(model.manufacturer_id)}, not ${manufacturerId}; check the model.\n\n`
          : "";
        return {
          content: [{ type: "text", text: wrongMaker + JSON.stringify({ created: true, data: model }) }],
        };
      }

      case "check_manufacturer":
      case "create_manufacturer": {
        const makerName = lookupCreateName(args?.name);
        if ("error" in makerName) return argumentError(makerName.error);
        const check = await checkManufacturerCreate(client, makerName.name);
        if (name === "check_manufacturer") {
          return { content: [{ type: "text", text: JSON.stringify({ data: check }) }] };
        }
        if (!check.canCreate) {
          if (!check.existing) return argumentError(`${check.problems.join(" ")} Nothing was created.`);
          return {
            content: [
              {
                type: "text",
                text:
                  `No create needed: this manufacturer already exists (manufacturer_id ${String(check.existing.id)}). ` +
                  `Nothing was created.\n\n` +
                  JSON.stringify({ created: false, data: check.existing }),
              },
            ],
          };
        }
        const createdMaker = await client.post<Record<string, unknown>>("/manufacturers", {
          data: { type: "manufacturers", attributes: { name: makerName.name } },
        });
        return {
          content: [{ type: "text", text: JSON.stringify({ created: true, data: compactLookupRecord(createdMaker) }) }],
        };
      }

      case "search_user_metrics": {
        const dateFilter = buildUserMetricsDateFilter(
          args?.start_date as string | undefined,
          args?.end_date as string | undefined
        );
        if ("error" in dateFilter) {
          return {
            content: [{ type: "text", text: `Error: ${dateFilter.error}` }],
            isError: true,
          };
        }

        if (args?.sort) {
          const field = String(args.sort).replace(/^-/, "");
          if (!(USER_METRIC_SORT_FIELDS as readonly string[]).includes(field)) {
            return {
              content: [
                {
                  type: "text",
                  text:
                    `Error: sort must be one of ${USER_METRIC_SORT_FIELDS.join(", ")} ` +
                    `(optionally prefixed with - for descending); got "${args.sort}"`,
                },
              ],
              isError: true,
            };
          }
        }

        const params: Record<string, unknown> = {};
        const filter: Record<string, unknown> = {};

        if (args?.user_id) filter.userId = args.user_id;
        if (args?.organization_id) filter.organizationId = args.organization_id;
        if (args?.resource_type) filter.resourceType = args.resource_type;
        if (dateFilter.value !== null) filter.date = dateFilter.value;

        if (Object.keys(filter).length > 0) params.filter = filter;
        if (args?.sort) params.sort = args.sort;
        params.page = {
          size: (args?.page_size as number) || 50,
          number: (args?.page_number as number) || 1,
        };

        const result = await client.request("/user_metrics", params);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result),
            },
          ],
        };
      }

      // Health check
      case "itglue_health_check": {
        const result = await client.request("/organization_types", { page: { size: 1 } });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "ok",
                  message: "IT Glue API is reachable",
                  region: credentials.region,
                  organizationTypesFound: result.meta.totalCount,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      default:
        return {
          content: [
            {
              type: "text",
              text: `Unknown tool: ${name}`,
            },
          ],
          isError: true,
        };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // Fleet 429 policy: a rate limit is a typed error so a client can tell it
    // apart and wait. The text keeps "HTTP 429" and "Try again in N s." for the
    // MCP host's cooldown. A write is never replayed (see rate-limit.ts).
    const rateLimit =
      error instanceof ITGlueRateLimitError
        ? error
        : error instanceof Error && error.cause instanceof ITGlueRateLimitError
          ? error.cause
          : undefined;
    if (rateLimit) {
      return {
        content: [{ type: "text", text: `Error: ${errorMessage}` }],
        isError: true,
        structuredContent: {
          error_type: "rate_limited",
          retry_after_seconds: rateLimit.retryAfterSeconds,
          tool: name,
        },
      };
    }
    return {
      content: [
        {
          type: "text",
          text: `Error: ${errorMessage}`,
        },
      ],
      isError: true,
    };
  }
  })();

  return applyUntrustedContentMarkers(request.params.name, result);
});

  return server;
}
