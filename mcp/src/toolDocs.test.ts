/**
 * Generated tool docs stay in step with TOOL_DEFINITIONS (#680).
 *
 * `toolDescriptions.test.ts` checks that every name and description is
 * present. These tests hold the stronger property the CI step enforces: the
 * committed files are byte-for-byte what the generator writes after the
 * repository's prettier pass, so a reordered group, a changed "Structured"
 * column, a dropped tool, or a hand edit all fail here and in CI alike.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as prettier from "prettier";
import { afterEach, describe, expect, it } from "vitest";

import { READ_ONLY_ENV_VAR } from "./readOnlyMode.js";
import { advertisedTools } from "./toolSurface.js";
import {
  GENERATED_MARKER,
  groupOf,
  renderToolReference,
  renderToolSummary,
  resolveDocTools,
  TOOL_DOC_TARGETS,
  TOOL_REFERENCE_PATH,
  TOOL_SUMMARY_PATH,
  toolDocFreshness,
} from "./toolDocs.js";
import { TOOL_DEFINITIONS } from "./tools.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

async function formatted(content: string, relativePath: string): Promise<string> {
  const filepath = join(repoRoot, relativePath);
  const options = (await prettier.resolveConfig(filepath)) ?? {};
  return prettier.format(content, { ...options, filepath });
}

describe("renderers", () => {
  it("are deterministic", () => {
    expect(renderToolReference(TOOL_DEFINITIONS)).toBe(renderToolReference(TOOL_DEFINITIONS));
    expect(renderToolSummary(TOOL_DEFINITIONS)).toBe(renderToolSummary(TOOL_DEFINITIONS));
  });

  it("list every tool with its exact description", () => {
    const reference = renderToolReference(TOOL_DEFINITIONS);
    const summary = renderToolSummary(TOOL_DEFINITIONS);
    for (const tool of TOOL_DEFINITIONS) {
      expect(reference).toContain(`\`${tool.name}\``);
      expect(summary).toContain(`- \`${tool.name}\`: ${tool.description}`);
    }
    expect(reference).toContain(`**${TOOL_DEFINITIONS.length} tools**`);
    expect(summary).toContain(`(${TOOL_DEFINITIONS.length} tools)`);
  });

  it("mark both files as generated", () => {
    for (const target of TOOL_DOC_TARGETS) {
      expect(target.render(TOOL_DEFINITIONS)).toContain(GENERATED_MARKER);
    }
    expect(TOOL_DOC_TARGETS.map((t) => t.relativePath)).toEqual([
      TOOL_REFERENCE_PATH,
      TOOL_SUMMARY_PATH,
    ]);
  });

  it("place every tool in a named group", () => {
    const ungrouped = TOOL_DEFINITIONS.map((t) => t.name).filter((n) => groupOf(n) === "Other");
    // The catalog-cache recovery tool predates the grouping; nothing newer may
    // land in "Other" unnoticed.
    expect(ungrouped).toEqual(["mindvault_recover_catalog_cache"]);
  });
});

describe("toolDocFreshness", () => {
  it("distinguishes fresh, stale and missing", () => {
    expect(toolDocFreshness("a", "a")).toBe("fresh");
    expect(toolDocFreshness("a", "b")).toBe("stale");
    expect(toolDocFreshness(null, "b")).toBe("missing");
  });
});

describe.each(TOOL_DOC_TARGETS.map((t) => [t.relativePath, t] as const))(
  "%s",
  (relativePath, target) => {
    const absolute = join(repoRoot, relativePath);

    it.skipIf(!existsSync(absolute))(
      "is byte-for-byte what the generator writes (run: pnpm generate-tool-docs)",
      async () => {
        const expected = await formatted(
          target.render(TOOL_DEFINITIONS, { readOnly: false }),
          relativePath,
        );
        expect(readFileSync(absolute, "utf-8")).toBe(expected);
      },
    );
  },
);

describe("read-only mode doc rendering (#212)", () => {
  afterEach(() => {
    delete process.env[READ_ONLY_ENV_VAR];
  });

  it("matches the advertised ListTools surface in both full and read-only modes", () => {
    const fullDocs = resolveDocTools(TOOL_DEFINITIONS, { env: {} });
    expect(fullDocs.readOnly).toBe(false);
    expect(fullDocs.tools.map((t) => t.name)).toEqual(advertisedTools({}).map((t) => t.name));

    const roEnv = { [READ_ONLY_ENV_VAR]: "1" };
    const roDocs = resolveDocTools(TOOL_DEFINITIONS, { env: roEnv });
    expect(roDocs.readOnly).toBe(true);
    expect(roDocs.tools.map((t) => t.name)).toEqual(advertisedTools(roEnv).map((t) => t.name));
    expect(roDocs.tools.length).toBeLessThan(fullDocs.tools.length);
  });

  it("omits mutating tools and empty groups from renderToolReference when read-only mode is active", () => {
    const roEnv = { [READ_ONLY_ENV_VAR]: "1" };
    const reference = renderToolReference(TOOL_DEFINITIONS, { env: roEnv });
    const readOnlyTools = TOOL_DEFINITIONS.filter((t) => t.annotations.readOnlyHint);
    const mutatingTools = TOOL_DEFINITIONS.filter((t) => !t.annotations.readOnlyHint);

    expect(reference).toContain("Read-only mode active");
    expect(reference).toContain(`**${readOnlyTools.length} tools**`);
    expect(reference).not.toContain("## On-chain Management");

    for (const tool of readOnlyTools) {
      expect(reference, `${tool.name} should appear in read-only reference`).toContain(
        `\`${tool.name}\``,
      );
    }
    for (const tool of mutatingTools) {
      expect(reference, `${tool.name} must be omitted from read-only reference`).not.toContain(
        `| \`${tool.name}\` |`,
      );
    }
  });

  it("omits mutating tools from renderToolSummary when read-only mode is active", () => {
    const summary = renderToolSummary(TOOL_DEFINITIONS, { readOnly: true });
    const readOnlyTools = TOOL_DEFINITIONS.filter((t) => t.annotations.readOnlyHint);
    const mutatingTools = TOOL_DEFINITIONS.filter((t) => !t.annotations.readOnlyHint);

    expect(summary).toContain(`in read-only mode (${readOnlyTools.length} tools`);
    for (const tool of readOnlyTools) {
      expect(summary).toContain(`- \`${tool.name}\`: `);
    }
    for (const tool of mutatingTools) {
      expect(summary).not.toContain(`- \`${tool.name}\`: `);
    }
  });

  it("reflects process.env.MINDVAULT_READ_ONLY when options are omitted", () => {
    process.env[READ_ONLY_ENV_VAR] = "1";
    const reference = renderToolReference(TOOL_DEFINITIONS);
    const summary = renderToolSummary(TOOL_DEFINITIONS);

    expect(reference).toContain("Read-only mode active");
    expect(reference).not.toContain("| `mindvault_buy` |");
    expect(summary).not.toContain("- `mindvault_buy`: ");
  });
});
