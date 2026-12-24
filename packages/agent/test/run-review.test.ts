import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { RepoConfigSchema, verdict } from "@claudio/core";

// The model session is replaced: these tests cover what the runner does around it, without any model call.
const session = vi.hoisted(() => ({ messages: [] as unknown[], error: null as Error | null, calls: [] as { prompt: string; options: Options }[] }));
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({
  ...(await original<typeof import("@anthropic-ai/claude-agent-sdk")>()),
  query: (call: { prompt: string; options: Options }) => {
    session.calls.push(call);
    return (async function* () {
      yield* session.messages;
      if (session.error) throw session.error;
    })();
  },
}));
const { runReview } = await import("../src/runner.js");

const result = (over: Record<string, unknown>) => ({ type: "result", subtype: "success", result: "Fertig.", total_cost_usd: 0, num_turns: 1, duration_ms: 1, usage: { input_tokens: 0, output_tokens: 0 }, ...over });
const config = RepoConfigSchema.parse({
  repo: "o/r",
  roles: {
    planner: { usernameEnv: "PLANNER_USER", passwordEnv: "PLANNER_PASSWORD", hosts: ["*.preview.example.test"] },
    live: { usernameEnv: "LIVE_USER", passwordEnv: "LIVE_PASSWORD", hosts: ["app.example.test"] },
  },
});
const BODY = "## Checkliste für Tester\n\n> Nur Testdaten verwenden.\n\n### Das ist zu testen\n\n1. [ ] Fahrt anlegen<br>**Erwartet:** Sie steht in der Liste\n2. [ ] Fahrt löschen<br>**Erwartet:** Sie fehlt\n";

function run(request: Record<string, unknown> = {}, body = BODY) {
  const dir = mkdtempSync(join(tmpdir(), "claudio-run-"));
  const prContextFile = join(dir, "pr.json");
  writeFileSync(prContextFile, JSON.stringify({ owner: "o", repo: "r", number: 1, title: "T", body, url: "u", headRef: "f", headSha: "s", baseRef: "main", draft: false, files: [], issues: [] }));
  const log: string[] = [];
  const base = { repo: "o/r", pr: 1, instanceUrl: "https://pr-1.preview.example.test", driver: "chrome" as const, cloneRepo: false };
  const report = runReview({ ...base, ...request }, { runsRoot: dir, prContextFile, config, forge: null, roleEnv: { PLANNER_USER: "p", PLANNER_PASSWORD: "geheim" }, onProgress: (l) => log.push(l) });
  return report.then((r) => ({ report: r, log, dir }));
}

describe("runReview", () => {
  beforeEach(() => {
    session.calls.length = 0;
    session.error = null;
    session.messages = [result({ subtype: "error_max_turns", errors: ["max turns"], result: undefined })];
  });

  it("takes the checklist of the change, and reports what the run did not reach", async () => {
    const { report, dir } = await run();
    expect(report.request.criteria).toEqual(["Fahrt anlegen\nErwartet: Sie steht in der Liste", "Fahrt löschen\nErwartet: Sie fehlt"]);
    expect(report.request.setup).toContain("Nur Testdaten verwenden.");
    expect(report.acceptanceCriteria.map((a) => [a.number, a.status])).toEqual([[1, "not_testable"], [2, "not_testable"]]);
    expect(report.summary).toContain("Ungeprüft: 1, 2.");
    expect(verdict(report)).toBe("inconclusive");
    expect(session.calls[0]!.prompt).toContain("1. Fahrt anlegen\n   Erwartet: Sie steht in der Liste");
    expect(readFileSync(join(dir, report.runId, "report.md"), "utf8")).toContain("Fahrt anlegen<br>Erwartet: Sie steht in der Liste");
  });

  it.each([
    ["error_max_budget_usd", "budget_exceeded", "weil das Budget aufgebraucht war"],
    ["error_max_turns", "max_turns", "an der Höchstzahl der Züge"],
  ])("knows a run that was cut (%s), although the SDK throws after its result", async (subtype, status, text) => {
    session.messages = [result({ subtype, errors: ["Reached the limit"], result: undefined, total_cost_usd: 8 })];
    session.error = new Error("Claude Code returned an error result: Reached the limit");
    const { report } = await run();
    expect([report.status, report.errors, report.cost.usd]).toEqual([status, ["Reached the limit"], 8]);
    expect(report.summary).toContain(text);
  });

  it("reports a session that broke without a result as failed", async () => {
    session.messages = [];
    session.error = new Error("spawn failed");
    const { report } = await run();
    expect([report.status, report.errors]).toEqual(["failed", ["agent error: spawn failed"]]);
  });

  it("keeps what the start already set", async () => {
    const { report } = await run({ criteria: ["Nur das"], setup: "" });
    expect(report.request.criteria).toEqual(["Nur das"]);
    expect(report.request.setup).toBe("");
  });

  it("leaves the criteria to the agent without a checklist", async () => {
    session.messages = [result({})];
    const { report } = await run({}, "Kleine Änderung.");
    expect(report.request.criteria).toBeUndefined();
    expect(report.acceptanceCriteria).toEqual([]);
    expect([report.status, report.summary]).toEqual(["completed", "Fertig."]);
  });

  it("names a role that does not fit, offers no other one and keeps passwords from the session", async () => {
    const { report, log } = await run({ roles: ["live"] });
    const message = 'Rolle "live" ist für diese Instanz nicht hinterlegt.';
    expect(report.errors).toContain(message);
    expect(log).toContain(message);
    expect(session.calls[0]!.prompt).toContain("No role is set up for this instance.");
    expect(JSON.stringify(session.calls[0]!.options.env)).not.toContain("geheim");
    expect(session.calls[0]!.prompt).not.toContain("geheim");
  });

  it("gives every subagent the briefing", async () => {
    await run();
    const hooks = session.calls[0]!.options.hooks!.PreToolUse!;
    const briefing = hooks.find((h) => h.matcher === "^(Agent|Task)$")!;
    const out = (await briefing.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { prompt: "Los" } } as never, "t", { signal: new AbortController().signal })) as any;
    expect(out.hookSpecificOutput.updatedInput.prompt).toContain("- planner");
    expect(out.hookSpecificOutput.updatedInput.prompt).toContain("2. Fahrt löschen");
  });
});
