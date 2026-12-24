export type EvidenceKind = "search" | "exact" | "callers" | "callees";
export type EvidenceRole = "match" | "definition" | "call-site";
export type EvidencePreview = "none" | "short" | "full";

export interface EvidenceLocation {
  readonly path: string;
  readonly line: number;
  readonly endLine?: number;
  readonly column?: number;
  readonly role: EvidenceRole;
  readonly symbol?: string;
  readonly symbolKind?: string;
}

export interface EvidenceHit {
  readonly path: string;
  readonly line: number;
  readonly endLine?: number;
  readonly column?: number;
  readonly rank: number;
  readonly text: string;
  readonly group?: string;
  readonly queryIndex?: number;
  readonly queryTotal?: number;
  readonly symbol?: string;
  readonly symbolKind?: string;
  readonly details?: readonly string[];
}

export interface EvidenceGroup {
  readonly query: string;
  readonly hits: readonly EvidenceHit[];
  readonly truncated: boolean;
}

export interface EvidenceTruncation {
  readonly hits: boolean;
  readonly lines: boolean;
  readonly groups: boolean;
  readonly payload: boolean;
  readonly detail: boolean;
}

export interface EvidenceExpansion {
  readonly available: boolean;
  readonly hint: string;
}

export interface Evidence {
  readonly kind: EvidenceKind;
  readonly locations: readonly EvidenceLocation[];
  readonly hits: readonly EvidenceHit[];
  readonly groups: readonly EvidenceGroup[];
  readonly text: string;
  readonly count: number;
  readonly warnings: readonly string[];
  readonly elapsedMs: number;
  readonly truncated: boolean;
  readonly truncation: EvidenceTruncation;
  readonly expansion: EvidenceExpansion;
  readonly inconclusive?: boolean;
  readonly preview?: EvidencePreview;
}

export const DEFAULT_RESULT_LIMIT = 5;
export const MAX_RESULT_LIMIT = 50;
export const MAX_HIT_TEXT_CHARS = 500;
export const MAX_DETAIL_LINES = 60;
export const MAX_EVIDENCE_TEXT_CHARS = 5000;
export const MAX_WARNING_CHARS = 400;

export interface EvidenceDraft {
  readonly kind: EvidenceKind;
  readonly hits: readonly EvidenceHit[];
  readonly locations: readonly EvidenceLocation[];
  readonly groups?: readonly EvidenceGroup[];
  readonly warnings?: readonly string[];
  readonly elapsedMs: number;
  readonly truncation?: Partial<EvidenceTruncation>;
  readonly inconclusive?: boolean;
  readonly preview?: EvidencePreview;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Removes terminal control characters from evidence fields before exposure. */
export function sanitizeText(value: string): string {
  return value.replace(CONTROL_CHARS, "\uFFFD");
}

/** Truncates by Unicode scalar value and marks the cut with an ellipsis. */
export function truncateText(
  value: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxChars <= 0) return { text: value.length === 0 ? "" : "…", truncated: value.length > 0 };
  const characters = Array.from(value);
  if (characters.length <= maxChars) return { text: value, truncated: false };
  return { text: `${characters.slice(0, maxChars).join("")}…`, truncated: true };
}

export function truncateEvidenceText(
  value: string,
  maxChars = MAX_HIT_TEXT_CHARS,
): { readonly text: string; readonly truncated: boolean } {
  return truncateText(value, maxChars);
}

function normalizeTruncation(input: Partial<EvidenceTruncation> | undefined): EvidenceTruncation {
  return Object.freeze({
    hits: input?.hits === true,
    lines: input?.lines === true,
    groups: input?.groups === true,
    payload: input?.payload === true,
    detail: input?.detail === true,
  });
}

function addWarning(warnings: string[], warning: string): void {
  if (!warnings.includes(warning)) warnings.push(warning);
}

function sanitizeWarnings(input: readonly string[] | undefined): string[] {
  const warnings: string[] = [];
  for (const raw of input ?? []) {
    const text = truncateText(sanitizeText(raw), MAX_WARNING_CHARS).text;
    if (text.length > 0) addWarning(warnings, text);
  }
  return warnings;
}

function sanitizeHit(hit: EvidenceHit): EvidenceHit {
  const details = hit.details
    ?.slice(0, MAX_DETAIL_LINES)
    .map((line) => truncateEvidenceText(sanitizeText(line)).text);
  return Object.freeze({
    path: sanitizeText(hit.path),
    line: hit.line,
    ...(hit.endLine !== undefined ? { endLine: hit.endLine } : {}),
    ...(hit.column !== undefined ? { column: hit.column } : {}),
    rank: hit.rank,
    text: truncateEvidenceText(sanitizeText(hit.text)).text,
    ...(hit.group !== undefined ? { group: sanitizeText(hit.group) } : {}),
    ...(hit.queryIndex !== undefined ? { queryIndex: hit.queryIndex } : {}),
    ...(hit.queryTotal !== undefined ? { queryTotal: hit.queryTotal } : {}),
    ...(hit.symbol !== undefined ? { symbol: truncateEvidenceText(sanitizeText(hit.symbol)).text } : {}),
    ...(hit.symbolKind !== undefined ? { symbolKind: truncateEvidenceText(sanitizeText(hit.symbolKind)).text } : {}),
    ...(details && details.length > 0 ? { details: Object.freeze(details) } : {}),
  });
}

function sanitizeLocation(location: EvidenceLocation): EvidenceLocation {
  return Object.freeze({
    path: sanitizeText(location.path),
    line: location.line,
    ...(location.endLine !== undefined ? { endLine: location.endLine } : {}),
    ...(location.column !== undefined ? { column: location.column } : {}),
    role: location.role,
    ...(location.symbol !== undefined ? { symbol: truncateEvidenceText(sanitizeText(location.symbol)).text } : {}),
    ...(location.symbolKind !== undefined ? { symbolKind: truncateEvidenceText(sanitizeText(location.symbolKind)).text } : {}),
  });
}

export interface EvidenceRenderInput {
  readonly kind: EvidenceKind;
  readonly hits: readonly EvidenceHit[];
  readonly groups: readonly EvidenceGroup[];
  readonly locations: readonly EvidenceLocation[];
}

/** Renders bounded, sanitized agent-visible evidence text from structured fields. */
export function renderEvidenceText(input: EvidenceRenderInput): { readonly text: string; readonly truncated: boolean } {
  const lines: string[] = [];
  const pushHit = (hit: EvidenceHit): void => {
    const column = hit.column !== undefined ? `:${hit.column}` : "";
    lines.push(sanitizeText(`${hit.path}:${hit.line}${column}: ${hit.text}`));
    if (hit.details) {
      for (const detail of hit.details) lines.push(sanitizeText(`  ${detail}`));
    }
  };

  if (input.kind === "callers" || input.kind === "callees") {
    for (const location of input.locations) {
      if (location.role !== "definition") continue;
      const symbol = location.symbol ?? "(unknown)";
      const kind = location.symbolKind !== undefined ? ` [${location.symbolKind}]` : "";
      lines.push(sanitizeText(`${location.path}:${location.line}: definition ${symbol}${kind}`));
    }
    for (const hit of input.hits) {
      const column = hit.column !== undefined ? `:${hit.column}` : "";
      lines.push(sanitizeText(`${hit.path}:${hit.line}${column}: call site ${hit.text}`));
    }
    if (input.hits.length === 0) {
      for (const location of input.locations) {
        if (location.role !== "call-site") continue;
        const column = location.column !== undefined ? `:${location.column}` : "";
        const symbol = location.symbol !== undefined ? ` ${location.symbol}` : "";
        lines.push(sanitizeText(`${location.path}:${location.line}${column}: call site${symbol}`));
      }
    }
  } else {
    const grouped =
      input.kind === "search" &&
      input.groups.length > 0 &&
      (input.groups.length > 1 ||
        input.groups.some((group) => group.hits.some((hit) => (hit.queryTotal ?? 1) > 1)));
    if (grouped) {
      input.groups.forEach((group, index) => {
        const first = group.hits[0];
        const queryIndex = first?.queryIndex ?? index + 1;
        const queryTotal = first?.queryTotal ?? input.groups.length;
        const marker = group.truncated ? " (truncated)" : "";
        lines.push(sanitizeText(`-- query ${queryIndex}/${queryTotal}: ${group.query}${marker} --`));
        for (const hit of group.hits) pushHit(hit);
      });
    } else {
      for (const hit of input.hits) pushHit(hit);
    }
  }

  const bounded = truncateText(lines.join("\n"), MAX_EVIDENCE_TEXT_CHARS);
  return { text: bounded.text, truncated: bounded.truncated };
}

/** Builds bounded, sanitized evidence and records truncation and expansion state. */
export function buildEvidence(draft: EvidenceDraft): Evidence {
  const flags = { ...normalizeTruncation(draft.truncation) };
  const warnings = sanitizeWarnings(draft.warnings);
  if (flags.hits) addWarning(warnings, "Result limit truncated matches; refine the query or increase the limit.");
  if (flags.lines) addWarning(warnings, "Some evidence lines were truncated for length.");
  if (flags.groups) addWarning(warnings, "Some query groups were omitted; reduce the number of query groups.");
  if (flags.payload) addWarning(warnings, "Query output was truncated for size; narrow the query.");
  if (flags.detail) addWarning(warnings, "Preview detail was bounded; narrow the request for complete source.");

  const hits = draft.hits.map(sanitizeHit);
  const locations = draft.locations.map(sanitizeLocation);
  const groups = (draft.groups ?? []).map((group) =>
    Object.freeze({
      query: truncateText(sanitizeText(group.query), MAX_WARNING_CHARS).text,
      hits: Object.freeze(group.hits.map(sanitizeHit)),
      truncated: group.truncated,
    }),
  );

  const rendered = renderEvidenceText({ kind: draft.kind, hits, groups, locations });
  if (rendered.truncated) {
    flags.payload = true;
    addWarning(warnings, "Query output was truncated for size; narrow the query.");
  }
  const truncation: EvidenceTruncation = Object.freeze(flags);
  const truncated =
    truncation.hits || truncation.lines || truncation.groups || truncation.payload || truncation.detail;
  const expandsHits = truncation.hits;
  const expandsPreview = draft.kind === "search" && draft.preview === "none" && hits.length > 0;
  let hint: string;
  if (expandsHits) hint = "Increase the limit or refine the query for more results.";
  else if (expandsPreview) hint = "Request preview 'full' or increase the limit for more source detail.";
  else hint = "No further expansion is available.";
  return Object.freeze({
    kind: draft.kind,
    locations: Object.freeze(locations),
    hits: Object.freeze(hits),
    groups: Object.freeze(groups),
    text: rendered.text,
    count: hits.length,
    warnings: Object.freeze(warnings),
    elapsedMs: draft.elapsedMs,
    truncated,
    truncation,
    expansion: Object.freeze({ available: expandsHits || expandsPreview, hint }),
    ...(draft.inconclusive !== undefined ? { inconclusive: draft.inconclusive } : {}),
    ...(draft.preview !== undefined ? { preview: draft.preview } : {}),
  });
}
