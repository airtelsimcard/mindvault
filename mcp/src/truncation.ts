/**
 * Shared response truncation for MindVault MCP tool outputs.
 *
 * Tool handlers build a single text string with no size ceiling, so one long
 * description or a large registry listing can dominate an agent's context window.
 * This module provides a configurable byte budget with safe truncation.
 *
 * ⚠️  IMPORTANT: Use `truncateResponse` only on tool *call results* (the text
 * returned from a handler).  Never apply it to tool *definition descriptions*
 * (the `description` field in `tools.ts`).  Some MCP clients key tools by the
 * exact description string for routing — truncating it changes the advertised
 * contract and silently breaks those clients.  The `assertToolDescriptionSafe`
 * guard below can be called in tests to verify that no tool description is so
 * long it looks like a response that needs truncating.
 */

/** Default max bytes for tool responses (32 KiB). */
export const DEFAULT_RESPONSE_BUDGET_BYTES = 32 * 1024;

export const RESPONSE_TRUNCATION_NOTICE =
  "\n\n[Truncated — response exceeded budget. Use limit/offset pagination or narrow your query to get smaller results.]";

const TRUNCATION_NOTICE = RESPONSE_TRUNCATION_NOTICE;

/** Distinguishes truncatable tool outputs from immutable tool definitions (#214). */
export type TruncationTarget = "tool-result" | "tool-description";

export interface TruncateResponseOptions {
  /**
   * What kind of text is being processed. `"tool-description"` is never trimmed
   * because MCP clients may key tools by exact description text for routing (#214).
   */
  kind?: TruncationTarget;
  /** Explicit opt-out that returns the text verbatim without trimming. */
  allowTruncation?: boolean;
}

/**
 * Truncate a text response to fit within a byte budget.
 *
 * - Never splits a multi-byte UTF-8 character (uses TextEncoder/TextDecoder).
 * - Appends a clear truncation notice explaining how to fetch the rest.
 * - Returns the original text verbatim when it already fits, or when
 *   `options.kind === "tool-description"` / `options.allowTruncation === false`.
 *
 * @param text      The full response text.
 * @param maxBytes  Maximum byte budget (default 32 KiB).
 * @param options   Optional targeting/opt-out controls.
 * @returns The (possibly truncated) response.
 */
export function truncateResponse(
  text: string,
  maxBytes: number = DEFAULT_RESPONSE_BUDGET_BYTES,
  options: TruncateResponseOptions = {},
): string {
  // Never truncate tool definition descriptions: some MCP clients key tools
  // by exact description text for routing, so trimming alters the contract (#214).
  if (options.kind === "tool-description" || options.allowTruncation === false) {
    return text;
  }

  const encoder = new TextEncoder();
  const encoded = encoder.encode(text);

  if (encoded.length <= maxBytes) {
    return text;
  }

  // Reserve space for the truncation notice
  const noticeBytes = encoder.encode(TRUNCATION_NOTICE);
  const targetBytes = maxBytes - noticeBytes.length;

  if (targetBytes <= 0) {
    return TRUNCATION_NOTICE.trim();
  }

  // Find a safe cut point — we need to avoid splitting multi-byte chars.
  // TextEncoder gives us UTF-8 bytes; we decode up to targetBytes.
  // We use a binary-search-like approach: decode an increasingly smaller
  // slice until it succeeds without replacement characters.
  let cutLength = targetBytes;
  const decoder = new TextDecoder("utf-8", { fatal: false });

  // Start from targetBytes and work backwards if we land mid-character.
  // A simpler approach: just slice the Uint8Array and decode — TextDecoder
  // with fatal:false will handle partial chars by replacing them, but we
  // want clean truncation. Use fatal:true to detect the boundary.
  const strictDecoder = new TextDecoder("utf-8", { fatal: true });

  while (cutLength > 0) {
    try {
      strictDecoder.decode(encoded.slice(0, cutLength));
      break; // Valid UTF-8 at this boundary
    } catch {
      cutLength--;
    }
  }

  if (cutLength <= 0) {
    return TRUNCATION_NOTICE.trim();
  }

  const truncated = decoder.decode(encoded.slice(0, cutLength));
  return truncated + TRUNCATION_NOTICE;
}

/** True when `text` carries the response truncation marker. */
export function isTruncatedResponse(text: string): boolean {
  return text.includes(RESPONSE_TRUNCATION_NOTICE.trim());
}

/**
 * Return a tool definition's description verbatim for ListTools advertisement (#214).
 *
 * Unlike `truncateResponse`, this helper NEVER trims or shortens long
 * descriptions — some MCP SDK clients key tools by exact description text.
 * If a description already contains the truncation notice, it throws rather
 * than advertising a silently altered contract.
 */
export function preserveToolDescription(toolName: string, description: string): string {
  if (isTruncatedResponse(description)) {
    throw new Error(
      `Tool "${toolName}" description was truncated; tool definitions must be advertised verbatim ` +
        `because MCP clients may key tools by exact description text.`,
    );
  }
  return description;
}

/**
 * Assert that an advertised tool description matches its canonical definition
 * byte-for-byte and has not been truncated (#214).
 */
export function assertToolDescriptionIntact(
  toolName: string,
  advertisedDescription: string,
  canonicalDescription: string,
): void {
  preserveToolDescription(toolName, advertisedDescription);
  if (advertisedDescription !== canonicalDescription) {
    throw new Error(
      `Tool "${toolName}" advertised description drifted from its canonical definition ` +
        `(advertised ${Buffer.byteLength(advertisedDescription, "utf-8")} bytes vs ` +
        `canonical ${Buffer.byteLength(canonicalDescription, "utf-8")} bytes).`,
    );
  }
}

/**
 * Maximum byte length for a tool definition description.
 *
 * MCP clients that key tools by exact description text will break if the
 * description is mutated (e.g. by `truncateResponse`).  This constant sets a
 * soft ceiling so descriptions stay well below any truncation threshold.
 *
 * The MCP protocol itself does not impose a hard limit, but the SDK's
 * `ListTools` response is typically rendered inline by clients, so keeping
 * descriptions concise is good practice anyway.  1 KiB is generous — any
 * description longer than this is almost certainly a documentation block that
 * belongs in a separate doc, not in the wire-level tool surface.
 */
export const MAX_TOOL_DESCRIPTION_BYTES = 1024;

/**
 * Assert that a tool description string is safe to advertise verbatim.
 *
 * Throws when the description exceeds {@link MAX_TOOL_DESCRIPTION_BYTES}.
 * Call this from tests (e.g. in `toolDescriptions.test.ts`) to ensure no
 * tool definition ever grows large enough to look like a truncation candidate.
 *
 * @param toolName   The `name` field — included in the error message.
 * @param description The `description` field to check.
 */
export function assertToolDescriptionSafe(toolName: string, description: string): void {
  const bytes = new TextEncoder().encode(description).length;
  if (bytes > MAX_TOOL_DESCRIPTION_BYTES) {
    throw new Error(
      `Tool "${toolName}" description is ${bytes} bytes, which exceeds the ` +
        `${MAX_TOOL_DESCRIPTION_BYTES}-byte limit.  Move verbose documentation ` +
        `to docs/ and keep the description concise.`,
    );
  }
}
