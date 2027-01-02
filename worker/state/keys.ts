// specs/029-findings-state-model research.md §1 — how one finding row maps to an entity and to an
// alert. Keys are JSON arrays of the registry's columns, in registry order: JSON.stringify here and
// json_array() in migration 0019 produce the same text, so state written by either matches.
import type { AuditSource } from "../modules/audit/sources.ts";

export type Row = Record<string, string | number | null>;

export function entityKey(source: AuditSource, row: Row): string {
  return JSON.stringify(source.findingIdentityColumns.map((c) => row[c] ?? null));
}

export function alertKey(source: AuditSource, row: Row): string {
  return JSON.stringify(source.alertKeyColumns.map((c) => row[c] ?? null));
}

// Identity and alert columns of the entity, for display and for writing an alert row.
export function identityJson(source: AuditSource, row: Row): string {
  const obj: Row = {};
  for (const c of new Set([...source.findingIdentityColumns, ...source.alertColumns])) {
    obj[c] = row[c] ?? null;
  }
  return JSON.stringify(obj);
}

// Every module writes rows that are not entities: a failed listing ("(unavailable)", DNS "(zone)"
// for a zone whose records could not be listed, exposure "<name>.<unknown>.workers.dev" when the
// account subdomain could not be read) and markers of a successful empty listing (DNS "(empty)",
// exposure "(no public hostnames)"). Each puts a value in parentheses, or "<unknown>", into an alert
// key column, which no real hostname, record name, id or project name can contain. Migration 0019
// uses the same rule (`NOT LIKE '(%)' AND NOT LIKE '%<unknown>%'`).
function isPlaceholderValue(value: unknown): boolean {
  return typeof value === "string" &&
    ((value.startsWith("(") && value.endsWith(")")) || value.includes("<unknown>"));
}

export function isPlaceholderRow(source: AuditSource, row: Row): boolean {
  return source.alertKeyColumns.some((c) => isPlaceholderValue(row[c]));
}

// A placeholder that reports a failure rather than an empty listing: it could not be evaluated.
export function isFailureMarkerRow(source: AuditSource, row: Row): boolean {
  return isPlaceholderRow(source, row) && row.status === "not_evaluated";
}
