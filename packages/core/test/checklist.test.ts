import { describe, expect, it } from "vitest";
import { parseChecklist } from "../src/index.js";

// Built like the descriptions people write: a filled template, then a checklist for testers.
const TEMPLATE = `Closes #12. Based on \`11-invoices\`.

## User-facing impact

- [ ] None
- [x] UI change
- [x] Behavior change

## What changed (bullets)

- New list of drafts
- Migration \`0042\`

## How to test (reviewer)

### Test steps (happy path)

1. Open the preview of a draft.
2. Finalize it, then open the invoice.

### Not included or not tested

- EUR only.
`;

const CHECKLIST = `
<!-- tester-checklist -->
## Checkliste für Tester

**Tester:** Anna und Claudio (automatischer Test)

> Bitte am obersten Stand testen (zurzeit #20), nicht in der Preview dieses PRs.

### Das ist drin

- Rechnungen als Entwurf

### Das wird gebraucht

- Modul eingeschaltet
- Für Schritt 1: Recht „Rechnungen sehen“

### Das ist zu testen

1. [ ] „Rechnungen“ öffnen und einen Entwurf anlegen.<br>**Erwartet:** Unten steht „Netto 3,06 €“.
2. [ ] Den Entwurf öffnen:
   - „Menge“ auf 2 setzen
   - speichern

   **Erwartet:** Der Betrag verdoppelt sich.
3. [ ] **Löschen:** den Entwurf löschen.<br>**Erwartet:** Er fehlt in der Liste.

**Hinweis:** Gerechnet wird nur in Euro.
<!-- /tester-checklist -->

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`;

describe("parseChecklist", () => {
  it("takes every step with its expected result, and nothing from the rest of the template", () => {
    const checklist = parseChecklist(TEMPLATE + CHECKLIST)!;
    expect(checklist.criteria).toHaveLength(3);
    expect(checklist.criteria[0]).toBe("„Rechnungen“ öffnen und einen Entwurf anlegen.\nErwartet: Unten steht „Netto 3,06 €“.");
    expect(checklist.criteria[1]).toContain("„Menge“ auf 2 setzen");
    expect(checklist.criteria[1]).toMatch(/\nErwartet: Der Betrag verdoppelt sich\.$/);
    expect(checklist.criteria[2]).toBe("**Löschen:** den Entwurf löschen.\nErwartet: Er fehlt in der Liste.");
  });

  it("collects the prerequisites around the list", () => {
    const { setup } = parseChecklist(TEMPLATE + CHECKLIST)!;
    expect(setup).toContain("Bitte am obersten Stand testen");
    expect(setup).toContain("Modul eingeschaltet");
    expect(setup).toContain("Gerechnet wird nur in Euro.");
    expect(setup).not.toContain("Rechnungen als Entwurf");
    expect(setup).not.toContain("Generated with");
  });

  it("reads Windows line breaks the same", () => {
    expect(parseChecklist((TEMPLATE + CHECKLIST).replace(/\n/g, "\r\n"))).toEqual(parseChecklist(TEMPLATE + CHECKLIST));
  });

  it("keeps a step whose expected result is missing", () => {
    const body = "### Test steps\n\n1. [ ] Open the list\n   Expected: it loads\n2. [ ] Sort it\n3. [ ] Filter it\n   **Expected result:** fewer rows\n";
    expect(parseChecklist(body)?.criteria).toEqual(["Open the list\nExpected: it loads", "Sort it", "Filter it\nExpected result: fewer rows"]);
  });

  it("finds a setup heading next to a checklist without a parent heading", () => {
    const body = "## Prerequisites\n\n- a trip exists\n\n## Test steps\n\n1. Open the trip\n   Expected: it shows\n";
    expect(parseChecklist(body)?.setup).toContain("a trip exists");
  });

  it("finds nothing in descriptions without a checklist for testers", () => {
    expect(parseChecklist("")).toBeNull();
    expect(parseChecklist(TEMPLATE)).toBeNull();
    expect(parseChecklist("## Test plan\n\n- [ ] pnpm test\n- [x] pnpm build\n")).toBeNull();
    expect(parseChecklist("## How to test\n\n1. Open the list\n2. Sort it\n")).toBeNull();
    expect(parseChecklist("```\n## Test\n\n1. [ ] a\n   Expected: b\n```\n")).toBeNull();
    expect(parseChecklist("## Checkliste für Tester\n\n### Das ist drin\n\n- Nur Dokumentation\n\n**Hinweis:** Es gibt nichts zu testen.\n")).toBeNull();
  });

  it("does not take a bug report for test steps", () => {
    expect(parseChecklist("## Steps to reproduce\n\n1. Open the page\n2. Click save\n   Expected: saved\n   Actual: 500\n")).toBeNull();
    expect(parseChecklist("## Notes\n\n1. Click save\n   Expected: saved\n   **Actual:** 500\n")).toBeNull();
    expect(parseChecklist("## Fehlerbericht\n\n1. Speichern\n   Erwartet: gespeichert\n")).toBeNull();
    expect(parseChecklist("## Changes\n\n- Endpoint returns 404\n  Expected: 200 before\n")).toBeNull();
    expect(parseChecklist("## How to test\n\n- Open the page\n  Expected: it loads\n")?.criteria).toHaveLength(1);
    expect(parseChecklist("## Bug\n\n1. [ ] Open the page\n   Expected: it loads\n")?.criteria).toHaveLength(1);
  });

  it("reads endless lines without blocking the process", () => {
    const n = 60_000;
    const spaces = " ".repeat(n);
    const bodies = [`# a${spaces}x`, `# ${"# ".repeat(n)}x`, `# a${"#".repeat(n)}x`, `${spaces}x`, `1. [ ] ${spaces}x`, `1. a${spaces}\u2028${spaces}`, "<!--".repeat(n), `<br${spaces}`.repeat(5)];
    const start = performance.now();
    for (const body of bodies) parseChecklist(body);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
