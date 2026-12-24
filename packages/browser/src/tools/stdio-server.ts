/**
 * Stand-alone MCP server exposing the Claudio tools over stdio.
 * Used by the Claude Code CLI live mode (see .mcp.json). Configuration comes
 * from environment variables so the same server works for any run:
 *
 *   CLAUDIO_RUN_DIR       directory for findings/evidence/notes (default: runs/live-<timestamp>)
 *   CLAUDIO_INSTANCE_URL  base URL of the app under test (default: unset; login_as then reports it)
 *   CLAUDIO_CONFIG        path to claudio.config.json (optional)
 *   CLAUDIO_DRIVER        playwright | chrome (default chrome)
 *   CLAUDIO_CDP_ENDPOINT  attach to a running Chromium for screenshots/capture (optional)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { chromium } from "playwright";
import { z } from "zod";
import { resolve } from "node:path";
import { newRunId, rolesForInstance } from "@claudio/core";
import { loadRepoConfig } from "@claudio/core/config-file";
import { CaptureBuffer } from "../capture.js";
import type { BrowserAttachment } from "../driver.js";
import { RunStore } from "../run-store.js";
import { createClaudioTools, type ToolContext } from "./definitions.js";

async function main(): Promise<void> {
  // Stay up even when unconfigured (Claude Code loads .mcp.json for every session in this repo);
  // the tools then explain what is missing instead of the server dying at startup.
  const runDir = process.env.CLAUDIO_RUN_DIR ?? resolve("runs", `live-${newRunId("session")}`);
  const instanceUrl = process.env.CLAUDIO_INSTANCE_URL ?? "";
  let config = null as ReturnType<typeof loadRepoConfig>;
  try {
    config = loadRepoConfig(process.env.CLAUDIO_CONFIG);
  } catch (e) {
    console.error(`claudio: could not load config: ${(e as Error).message}`);
  }
  const driver = process.env.CLAUDIO_DRIVER === "playwright" ? "playwright" : "chrome";

  let attachment: BrowserAttachment | null = null;
  if (process.env.CLAUDIO_CDP_ENDPOINT) {
    const browser = await chromium.connectOverCDP(process.env.CLAUDIO_CDP_ENDPOINT);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const capture = new CaptureBuffer();
    capture.attach(context);
    attachment = {
      browser,
      context,
      capture,
      cdpEndpoint: process.env.CLAUDIO_CDP_ENDPOINT,
      activePage: () => context.pages().filter((p) => !p.isClosed()).at(-1),
    };
  }

  const ctx: ToolContext = {
    runDir,
    store: new RunStore(runDir),
    attachment,
    instanceUrl,
    roles: rolesForInstance(config?.roles ?? {}, instanceUrl).roles,
    driver,
  };

  const server = new McpServer({ name: "claudio", version: "0.1.0" });
  for (const t of createClaudioTools(ctx)) {
    server.registerTool(
      t.name,
      { description: t.description, inputSchema: z.object(t.schema).shape, annotations: { readOnlyHint: t.readOnly ?? false } },
      async (args: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: await t.handler(args as never) }] }),
    );
  }
  await server.connect(new StdioServerTransport());
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
