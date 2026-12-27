import { lintServer, parseToolDefinitions } from "mcp-tdqs";
import { describe, expect, it } from "vitest";

import { surface, surfaceVariants } from "../support/tool-list.js";

/**
 * Tools that need much more input than a sibling. The lint compares only the shape of the input, so it
 * reports them next to unrelated tools without required parameters, such as homebox_get_statistics.
 * Before adding a name, check that no simpler tool does the same task.
 */
const COSTLY_ON_PURPOSE = ["homebox_update_item", "homebox_upsert_items_bulk"];

describe("Tool Definition Quality Score lint", () => {
  it.each(surfaceVariants)("finds no error and no unexpected warning: $label", async ({ config, oauth }) => {
    const { tools } = parseToolDefinitions({ tools: (await surface(config, oauth)).tools });
    expect(tools.length).toBeGreaterThan(0);

    const report = lintServer({ serverName: "homebox-mcp", tools });
    const problems = report.findings.filter((finding) => finding.severity !== "info").map((finding) => `${finding.tool}: ${finding.rule}`);
    const accepted = COSTLY_ON_PURPOSE.filter((name) => tools.some((tool) => tool.name === name)).map((name) => `${name}: shadow-candidate`);
    expect(problems.sort()).toEqual(accepted.sort());
  });
});
