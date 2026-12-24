import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunStore, recheckFindingTool } from "@claudio/browser";
import { ReviewRequestSchema, budgetProfile, type FollowUpContext } from "@claudio/core";
import { buildReviewPrompt } from "../src/prompts.js";
import { completeFollowUp, fallbackSummary, fillUnchecked } from "../src/runner.js";

const finding = (id: string, title: string, severity: "blocker" | "major" | "minor" = "major") => ({
  id,
  category: "acceptance" as const,
  severity,
  title,
  description: `${title} beschrieben`,
  steps: ["öffnen", "speichern"],
  evidenceIds: ["E1"],
  createdAt: "2026-10-20T10:00:00.000Z",
  rating: "proposed" as const,
  comment: null,
});

const ctx: FollowUpContext = {
  reviewId: 5,
  headSha: "abc1234def",
  changedFiles: ["src/routes/trips/+page.svelte"],
  summary: "Zwei Probleme.",
  criteria: [
    { criterion: "Fahrt lässt sich bearbeiten", status: "failed", notes: "Speichern ging nicht" },
    { criterion: "Liste zeigt die Fahrt", status: "passed", notes: "" },
  ],
  findings: [finding("F1", "Speichern verliert Änderungen", "blocker"), finding("F2", "Button falsch beschriftet", "minor")],
  dismissed: ["Datum im US-Format"],
};

describe("re-review prompt", () => {
  const base = {
    runId: "r2",
    pr: { owner: "o", repo: "r", number: 1, title: "T", body: "", url: "u", headRef: "f", headSha: "s", baseRef: "main", draft: false, files: [], issues: [] },
    config: null,
    repoDir: null,
    profile: budgetProfile("quick"),
    driverPrefix: "",
  };
  it("lists the earlier findings, the changes and the re-review procedure", () => {
    const p = buildReviewPrompt({ ...base, request: ReviewRequestSchema.parse({ repo: "o/r", pr: 1, instanceUrl: "https://x.test", followUpOf: 5 }), followUp: ctx });
    expect(p).toContain("# Re-review of review #5");
    expect(p).toContain("- src/routes/trips/+page.svelte");
    expect(p).toContain("## F1 [blocker] Speichern verliert Änderungen");
    expect(p).toContain("- Datum im US-Format");
    expect(p).toContain("# Procedure (re-review)");
    expect(p).toContain("recheck_finding");
    expect(p).not.toContain("Delegate to ac-verifier");
  });
  it("uses confirmed criteria verbatim", () => {
    const p = buildReviewPrompt({
      ...base,
      profile: budgetProfile("standard"),
      request: ReviewRequestSchema.parse({ repo: "o/r", pr: 1, instanceUrl: "https://x.test", budget: "standard", criteria: ["Eine Fahrt lässt sich speichern", "Die Liste aktualisiert sich"] }),
    });
    expect(p).toContain("# Acceptance criteria (fixed for this run)");
    expect(p).toContain("1. Eine Fahrt lässt sich speichern\n2. Die Liste aktualisiert sich");
    expect(p).toContain("Take the fixed acceptance criteria above as they are");
    expect(p).not.toContain("Extract the acceptance criteria from the issue(s)");
  });
});

describe("re-review records", () => {
  it("re-records still open findings, carries over the rest and keeps untested criteria", async () => {
    const store = new RunStore(mkdtempSync(join(tmpdir(), "claudio-followup-")));
    const tool = recheckFindingTool(store, { reviewId: 5, findings: ctx.findings.map(({ rating: _r, comment: _c, ...f }) => f) });
    expect(await tool.handler({ findingId: "F9", status: "fixed", notes: "", evidenceIds: [] })).toMatch(/no open finding F9/);
    // first still open, then fixed after all: the re-recorded finding goes away again
    expect(await tool.handler({ findingId: "F1", status: "still_open", notes: "", evidenceIds: ["E2"] })).toMatch(/recorded again as F1/);
    expect(store.findings()).toHaveLength(1);
    await tool.handler({ findingId: "F1", status: "fixed", notes: "geht jetzt", evidenceIds: ["E3"] });
    expect(store.findings()).toHaveLength(0);
    store.recordAcResult({ criterion: "Fahrt lässt sich bearbeiten", status: "passed", notes: "jetzt ok", evidenceIds: ["E3"] });

    const out = completeFollowUp(store, ctx);
    expect(out.rechecks.map((r) => [r.findingId, r.status])).toEqual([
      ["F1", "fixed"],
      ["F2", "not_rechecked"],
    ]);
    const carried = store.findings();
    expect(carried).toHaveLength(1);
    expect(carried[0]).toMatchObject({ title: "Button falsch beschriftet", previous: { reviewId: 5, findingId: "F2", status: "not_rechecked" } });
    expect(carried[0]).not.toHaveProperty("rating");
    const acs = store.acResults();
    expect(acs.find((a) => a.criterion === "Fahrt lässt sich bearbeiten")).toMatchObject({ status: "passed" });
    expect(acs.find((a) => a.criterion === "Liste zeigt die Fahrt")).toMatchObject({ status: "passed", carriedFrom: 5 });
    expect(out.changedFiles).toEqual(["src/routes/trips/+page.svelte"]);
  });

  it("puts earlier results under the numbers of the new list, and an edited text counts as new", () => {
    const store = new RunStore(mkdtempSync(join(tmpdir(), "claudio-followup-")));
    const list = ["Neues Kriterium", "Liste zeigt die Fahrt", "Fahrt lässt sich bearbeiten und löschen"];
    completeFollowUp(store, ctx, list);
    fillUnchecked(store, list, "de");
    expect(store.acResults().map((a) => [a.number, a.criterion, a.status, a.carriedFrom])).toEqual([
      [1, list[0], "not_testable", undefined],
      [2, list[1], "passed", 5],
      [3, list[2], "not_testable", undefined],
    ]);
  });

  it("keeps both results of a step that occurs twice", () => {
    const store = new RunStore(mkdtempSync(join(tmpdir(), "claudio-followup-")));
    const earlier = (["passed", "not_testable", "failed"] as const).map((status, k) => ({ number: k + 1, criterion: k === 1 ? "X" : "Speichern", status, notes: "" }));
    store.recordAcResult({ number: 2, criterion: "X", status: "passed", notes: "", evidenceIds: [] });
    completeFollowUp(store, { ...ctx, findings: [], criteria: earlier }, ["Speichern", "X", "Speichern"]);
    expect(store.acResults().map((a) => [a.number, a.status])).toEqual([[1, "passed"], [2, "passed"], [3, "failed"]]);
  });

  it.each([
    ["with its number", 3, [[1, "failed"], [2, "passed"], [3, "passed"]]],
    ["without a number", undefined, [[1, "passed"], [2, "passed"], [3, "not_testable"]]],
  ])("keeps the other result of a text that occurs twice when the list is not fixed (%s)", (_, number, expected) => {
    const store = new RunStore(mkdtempSync(join(tmpdir(), "claudio-followup-")));
    const earlier = (["failed", "passed", "not_testable"] as const).map((status, k) => ({ number: k + 1, criterion: k === 1 ? "X" : "Speichern", status, notes: "" }));
    store.recordAcResult({ number, criterion: "Speichern", status: "passed", notes: "", evidenceIds: [] });
    completeFollowUp(store, { ...ctx, findings: [], criteria: earlier });
    expect(store.acResults().map((a) => [a.number, a.status])).toEqual(expected);
  });

  it("keeps an earlier result when the agent gave its number to another criterion", () => {
    const store = new RunStore(mkdtempSync(join(tmpdir(), "claudio-followup-")));
    store.recordAcResult({ number: 1, criterion: "Neues Kriterium", status: "passed", notes: "", evidenceIds: [] });
    completeFollowUp(store, { ...ctx, findings: [] });
    expect(store.acResults().map((a) => [a.number, a.criterion, a.status])).toEqual([
      [1, "Neues Kriterium", "passed"],
      [2, "Liste zeigt die Fahrt", "passed"],
      [3, "Fahrt lässt sich bearbeiten", "failed"],
    ]);
  });

  it("does not bring back earlier criteria a person dropped", () => {
    const store = new RunStore(mkdtempSync(join(tmpdir(), "claudio-followup-")));
    completeFollowUp(store, { ...ctx, findings: [], changedFiles: null }, ["Fahrt lässt sich bearbeiten", "Neues Kriterium"]);
    expect(store.acResults().map((a) => a.criterion)).toEqual(["Fahrt lässt sich bearbeiten"]);
    expect(completeFollowUp(store, { ...ctx, findings: [], changedFiles: null }).changedFiles).toBeNull();
  });
});

describe("a run that ended early", () => {
  it("shows every criterion it did not reach", () => {
    const store = new RunStore(mkdtempSync(join(tmpdir(), "claudio-unchecked-")));
    store.recordAcResult({ number: 2, criterion: "b", status: "passed", notes: "", evidenceIds: [] });
    fillUnchecked(store, ["a", "b", "c"], "de");
    expect(store.acResults().map((a) => [a.number, a.status])).toEqual([[1, "not_testable"], [2, "passed"], [3, "not_testable"]]);
    expect(store.acResults()[0]!.notes).toBe("Nicht geprüft: Der Lauf endete, bevor dieses Kriterium an der Reihe war.");
    fillUnchecked(store, undefined, "en");
    expect(store.acResults()).toHaveLength(3);
  });

  it("gets a summary from the recorded results", () => {
    const at = (number: number, status: "passed" | "failed" | "blocked" | "not_testable") => ({ number, criterion: `K${number}`, status, notes: "", evidenceIds: [], createdAt: "t" });
    const report = { status: "budget_exceeded" as const, acceptanceCriteria: [at(1, "passed"), at(2, "failed"), at(3, "blocked"), at(5, "not_testable")], findings: [{}] };
    expect(fallbackSummary(report, "de")).toMatchSnapshot();
    expect(fallbackSummary(report, "en")).toMatchSnapshot();
    expect(fallbackSummary({ status: "failed", acceptanceCriteria: [], findings: [] }, "de")).toContain("Es wurde kein Kriterium geprüft.");
  });
});
