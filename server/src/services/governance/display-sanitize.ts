/**
 * Display sanitizer shared by organizational history and the owner request view: credential-shaped keys and values
 * removed by the native sanitizer, strings, lists and depth bounded. Kept free of service imports so any governance
 * module can use it without an import cycle.
 */
import { sanitizeRecord } from "../../redaction.js";

const STRING_MAX = 300;
const ARRAY_MAX = 50;
const DEPTH_MAX = 4;

/** Credential-shaped keys and values removed (native sanitizer), strings and lists truncated, depth bounded. */
export function summarizeForHistory(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > STRING_MAX ? `${value.slice(0, STRING_MAX)}…` : value;
  if (value === null || typeof value !== "object") return value;
  if (depth >= DEPTH_MAX) return "[truncated]";
  if (Array.isArray(value)) {
    const items = value.slice(0, ARRAY_MAX).map(item => summarizeForHistory(item, depth + 1));
    return value.length > ARRAY_MAX ? [...items, `[${value.length - ARRAY_MAX} more]`] : items;
  }
  const sanitized = sanitizeRecord(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(sanitized)) {
    // Soft-retirement impact plans list task ids per status; history keeps the counts only.
    if (key === "openIssues" && entry && typeof entry === "object" && !Array.isArray(entry)) {
      const plan = entry as { total?: unknown; byStatus?: Record<string, { count?: unknown }> };
      out[key] = { total: plan.total ?? null, byStatus: Object.fromEntries(Object.entries(plan.byStatus ?? {})
        .map(([status, item]) => [status, { count: item?.count ?? 0 }])) };
      continue;
    }
    out[key] = summarizeForHistory(entry, depth + 1);
  }
  return out;
}
