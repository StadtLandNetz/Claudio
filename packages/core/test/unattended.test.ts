import { describe, expect, it } from "vitest";
import {
  PROMPT_TEXT_LIMIT,
  RepoConfigSchema,
  ReviewReportSchema,
  ReviewRequestSchema,
  budgetProfile,
  budgetStage,
  clipText,
  renderCommitStatus,
  renderMarkdown,
  renderPrComment,
  uncheckedCriteria,
  verdict,
  withTests,
} from "../src/index.js";

type Status = "passed" | "failed" | "blocked" | "not_testable";
const report = (statuses: Status[], over: Record<string, unknown> = {}) =>
  ReviewReportSchema.parse({
    runId: "r",
    status: "completed",
    request: { repo: "o/r", pr: 1, instanceUrl: "https://pr-1.example.test", language: "de" },
    pr: { number: 1, title: "T", url: "u", headRef: "f", baseRef: "main" },
    issues: [],
    summary: "S",
    acceptanceCriteria: statuses.map((status, k) => ({ criterion: `K${k + 1}`, status, notes: "", evidenceIds: [], createdAt: "t" })),
    findings: [],
    evidence: [],
    cost: { usd: 1, inputTokens: 1, outputTokens: 1, turns: 1, durationMs: 1, browserSteps: 1 },
    createdAt: "t",
    ...over,
  });

describe("stored requests and reports from before", () => {
  it("load with today's behaviour", () => {
    expect(ReviewRequestSchema.parse({ repo: "o/r", pr: 1, instanceUrl: "https://x.test", criteria: ["a"] })).toMatchObject({
      criteria: ["a"],
      scope: "full",
      laterState: false,
      unattended: false,
      followUpMode: "changes",
    });
    expect(report(["passed"]).acceptanceCriteria[0]!.number).toBeUndefined();
    const config = RepoConfigSchema.parse({ repo: "o/r", roles: { a: { usernameEnv: "U", passwordEnv: "P" } } });
    expect([config.testInstanceHosts, config.roles["a"]!.hosts]).toEqual([[], []]);
  });
});

describe("verdict with unchecked criteria", () => {
  it("does not approve what was not checked", () => {
    expect(verdict(report(["passed", "passed"]))).toBe("approve");
    expect(verdict(report(["passed", "blocked"]))).toBe("inconclusive");
    expect(verdict(report(["passed", "not_testable"]))).toBe("inconclusive");
    expect(verdict(report(["failed", "not_testable"]))).toBe("request_changes");
    expect(verdict(report(["failed"], { status: "max_turns" }))).toBe("inconclusive");
    expect(verdict(report([]))).toBe("approve");
    expect(uncheckedCriteria(report(["passed", "blocked", "not_testable", "failed"]))).toEqual({ unchecked: 2, total: 4 });
  });

  it("lets a failed test decide only over a completed run", () => {
    const failed = [{ name: "t", outcome: "failed" as const }];
    expect(withTests("inconclusive", failed, "completed")).toBe("request_changes");
    expect(withTests("inconclusive", failed, "budget_exceeded")).toBe("inconclusive");
    expect(withTests("inconclusive", failed)).toBe("inconclusive");
    expect(withTests("inconclusive", [{ name: "t", outcome: "passed" as const }], "completed")).toBe("inconclusive");
  });
});

describe("wording of an incomplete review", () => {
  const incomplete = report(["passed", "passed", "blocked"]);

  it("names the count in the report and the comment", () => {
    expect(renderMarkdown(incomplete, "normal")).toContain("Review unvollständig: 1 von 3 ungeprüft");
    expect(renderPrComment(incomplete)).toContain("Review unvollständig: 1 von 3 ungeprüft");
    const en = { ...incomplete, request: { ...incomplete.request, language: "en" as const } };
    expect(renderPrComment(en)).toContain("Review incomplete: 1 of 3 not checked");
    expect(renderPrComment(report(["passed", "passed"]))).not.toContain("ungeprüft");
  });

  it("counts failed tests in the Markdown report", () => {
    expect(renderMarkdown(report(["passed"]), "normal", { tests: [{ name: "Login", outcome: "failed" }] })).toContain("Änderungen nötig");
  });

  it("keeps the commit status within GitHub's limit", () => {
    const done = { kind: "done", verdict: "inconclusive", acPassed: 9, acTotal: 12, unchecked: 3, blocking: 0, tests: { passed: 1, total: 2 } } as const;
    expect(renderCommitStatus("de", done)).toBe("Review unvollständig: 3 von 12 ungeprüft, 9/12 Kriterien, 0 blockierend, Tests 1/2");
    expect(renderCommitStatus("en", done)).toBe("Review incomplete: 3 of 12 not checked, 9/12 criteria, 0 blocking, Tests 1/2");
    const large = { ...done, acPassed: 1000, acTotal: 1000, unchecked: 1000, blocking: 1000, tests: { passed: 1000, total: 1000 } };
    for (const language of ["de", "en"] as const) expect(renderCommitStatus(language, large).length).toBeLessThanOrEqual(140);
    expect(renderCommitStatus("de", { ...done, verdict: "request_changes" })).not.toContain("ungeprüft");
  });

  it("keeps the table intact with multi-line criteria and pipes, and uses the stored numbers", () => {
    const criterion = { criterion: "A | B wählen\nErwartet: C", status: "passed", notes: "x | y", evidenceIds: [], createdAt: "t" };
    const md = renderMarkdown(report([], { acceptanceCriteria: [{ ...criterion, number: 4 }, criterion] }), "normal");
    expect(md).toMatch(/\| 4 \| A \\\| B wählen<br>Erwartet: C \|.*x \\\| y/);
    expect(md).toMatch(/\| 2 \| A \\\| B/);
  });
});

describe("budget stages", () => {
  const profile = { ...budgetProfile("standard"), maxBudgetUsd: 10, maxTurns: 100, maxBrowserSteps: 100 };
  it("follows the scarcest part", () => {
    expect(budgetStage({ usd: 1, turns: 10, steps: 10 }, profile)).toBe("ok");
    expect(budgetStage({ usd: 5, turns: 10, steps: 10 }, profile)).toBe("half");
    expect(budgetStage({ usd: 1, turns: 75, steps: 10 }, profile)).toBe("low");
    expect(budgetStage({ usd: 9, turns: 10, steps: 10 }, profile)).toBe("wrap_up");
    expect(budgetStage({ usd: null, turns: 90, steps: 0 }, profile)).toBe("wrap_up");
  });
  it("does not end a run because of browser steps", () => {
    expect(budgetStage({ usd: null, turns: 0, steps: 100 }, profile)).toBe("low");
  });
});

describe("clipText", () => {
  it("leaves texts within the limit alone and says where it cut", () => {
    expect(clipText("a".repeat(PROMPT_TEXT_LIMIT))).toEqual({ text: "a".repeat(PROMPT_TEXT_LIMIT), cut: false });
    const clipped = clipText("abcdef", 4);
    expect(clipped.cut).toBe(true);
    expect(clipped.text).toMatch(/^abcd\s+\[… cut here: 4 of 6 characters shown\]$/);
  });
});
