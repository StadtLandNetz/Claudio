import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunStore } from "../src/run-store.js";
import { createClaudioTools } from "../src/tools/definitions.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "claudio-test-"));
}

describe("RunStore", () => {
  it("persists findings, evidence, AC results and todos", () => {
    const dir = tmp();
    const s = new RunStore(dir);
    s.addFinding({ category: "ux", severity: "minor", title: "t", description: "d", steps: [], evidenceIds: [] });
    s.addEvidence({ id: s.nextEvidenceId(), kind: "note", label: "l" });
    s.recordAcResult({ criterion: "c", status: "passed", notes: "", evidenceIds: [] });
    s.recordAcResult({ criterion: "c", status: "failed", notes: "later", evidenceIds: [] });
    s.todoAdd(["a", "b"]);
    expect(s.todoNext()?.text).toBe("a");
    s.todoDone(1, "ok");
    expect(s.todoNext()?.text).toBe("b");

    const reopened = new RunStore(dir);
    expect(reopened.findings()).toHaveLength(1);
    expect(reopened.evidence()[0]!.id).toBe("E1");
    expect(reopened.acResults()).toEqual([expect.objectContaining({ criterion: "c", status: "failed" })]);
    expect(reopened.addFinding({ category: "ui", severity: "minor", title: "t2", description: "d", steps: [], evidenceIds: [] }).id).toBe("F2");
  });
});

describe("claudio tools without a browser attachment", () => {
  it("handles login, evidence and todo flows", async () => {
    const dir = tmp();
    const store = new RunStore(dir);
    const tools = createClaudioTools({
      runDir: dir,
      store,
      attachment: null,
      instanceUrl: "https://app.test",
      roles: { admin: { usernameEnv: "U", passwordEnv: "P", loginPath: "/login" } },
      driver: "chrome",
    });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(await byName.login_as!.handler({ role: "nope" })).toMatch(/Unknown role/);
    expect(await byName.login_as!.handler({ role: "admin" })).toMatch(/Live mode/);
    expect(await byName.capture_evidence!.handler({ label: "x" })).toMatch(/E1 recorded as a note/);
    expect(await byName.get_console!.handler({ level: "error", limit: 10 })).toMatch(/not available/);
    expect(await byName.todo_add!.handler({ items: ["eins", "zwei"] })).toMatch(/Added 2/);
    expect(await byName.todo_done!.handler({ id: 1, result: "r", status: "done" })).toMatch(/Next: #2/);
    expect(await byName.report_finding!.handler({ category: "ux", severity: "major", title: "T", description: "D", steps: [], evidenceIds: ["E1"] })).toMatch(/F1 recorded/);
    expect(store.findings()[0]!.evidenceIds).toEqual(["E1"]);
  });
});

describe("criteria fixed for the run", () => {
  const setup = (criteria?: string[]) => {
    const dir = tmp();
    const store = new RunStore(dir);
    const tools = createClaudioTools({ runDir: dir, store, attachment: null, instanceUrl: "https://app.test", roles: {}, criteria, driver: "chrome" });
    const record = tools.find((t) => t.name === "record_ac_result")!;
    return { store, record: (args: Record<string, unknown>) => record.handler({ status: "passed", notes: "", evidenceIds: [], ...args }) };
  };
  const criteria = ["Fahrt anlegen\nErwartet: Sie steht in der Liste", "Fahrt löschen", "Fahrt suchen"];

  it("stores the text of the request under its number, whatever the agent writes", async () => {
    const { store, record } = setup(criteria);
    await record({ number: 3, criterion: "Suche geht" });
    await record({ number: 1, criterion: "Anlegen", status: "failed" });
    await record({ number: 1, criterion: "Anlegen einer Fahrt", status: "passed" });
    expect(store.acResults().map((a) => [a.number, a.criterion, a.status])).toEqual([
      [1, criteria[0], "passed"],
      [3, criteria[2], "passed"],
    ]);
  });

  it("finds the number by the text, and refuses what is not in the list", async () => {
    const { store, record } = setup(criteria);
    expect(await record({ criterion: "1. Fahrt anlegen Erwartet: Sie steht in der Liste" })).toMatch(/criterion 1/);
    expect(await record({ criterion: "Etwas anderes" })).toMatch(/Not recorded.*1 to 3/);
    expect(await record({ number: 4 })).toMatch(/Not recorded: there is no criterion 4/);
    expect(store.acResults()).toHaveLength(1);
  });

  it("keeps the numbers of the earlier review for its criteria", async () => {
    const store = new RunStore(mkdtempSync(join(tmpdir(), "claudio-store-")));
    const followUp = { reviewId: 5, findings: [], criteria: [{ number: 1, criterion: "Alt" }, { number: 2, criterion: "Zwei" }] };
    const record = createClaudioTools({ runDir: store.runDir, store, attachment: null, instanceUrl: "https://x.test", roles: {}, driver: "chrome", followUp }).find((t) => t.name === "record_ac_result")!;
    const base = { status: "passed" as const, notes: "", evidenceIds: [] };
    expect(await record.handler({ ...base, number: 1, criterion: "Neu" })).toContain('1 is the number of "Alt"');
    await record.handler({ ...base, criterion: "Zwei" });
    await record.handler({ ...base, number: 1, criterion: "Alt" });
    await record.handler({ ...base, number: 3, criterion: "Neu" });
    expect(store.acResults().map((a) => [a.number, a.criterion])).toEqual([[1, "Alt"], [2, "Zwei"], [3, "Neu"]]);
  });

  it("keeps the recording order without a list, numbered results first", async () => {
    const { store, record } = setup();
    await record({ criterion: "b" });
    await record({ criterion: "a" });
    await record({ number: 2, criterion: "zwei" });
    await record({ number: 1, criterion: "eins" });
    expect(store.acResults().map((a) => a.criterion)).toEqual(["eins", "zwei", "b", "a"]);
  });
});

describe("login_as", () => {
  it("offers only the roles handed to the run, with their descriptions", async () => {
    const dir = tmp();
    const role = { usernameEnv: "U", passwordEnv: "P", loginPath: "/login", hosts: [] };
    const tools = createClaudioTools({ runDir: dir, store: new RunStore(dir), attachment: null, instanceUrl: "https://app.test", roles: { planner: { ...role, description: "plant Fahrten" } }, driver: "chrome" });
    const login = tools.find((t) => t.name === "login_as")!;
    expect(login.description).toContain("planner (plant Fahrten)");
    expect(await login.handler({ role: "live" })).toMatch(/Unknown role/);
  });
});
