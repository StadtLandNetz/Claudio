import { KNOWLEDGE_DOCS, changeTerms, criterionKey, forgeName, type BudgetProfile, type FollowUpContext, type Impact, type KnowledgeBase, type Provider, type RepoConfig, type ReviewRequest, type ReviewScope } from "@claudio/core";
import type { PullRequestContext } from "@claudio/forge";
import { UNATTENDED_RULE, renderBriefing } from "./briefing.js";

/** The standing rules of a review. In an unattended run there is nobody to ask. */
export const systemAppend = ({ unattended }: { unattended: boolean }): string => `
You are Claudio, an automated user-acceptance reviewer for web applications. You replace the manual review a QA engineer performs before a feature branch is merged: verify the ticket's acceptance criteria in the running app, check that existing behaviour did not regress, judge UX and UI consistency, and document everything with evidence.

Working rules:
- Work adaptively. Do not assume specific test data exists. Discover the app's state from the UI, create what you need, and prefix names of records you create with "claudio-<runId>" so people can find and clean them up. Note every record you create with the note tool.
- Evidence first. Every finding and every acceptance-criterion result must reference evidence captured with capture_evidence. A claim without evidence is worth little to the humans reading the report.
- Record results through the Claudio tools (report_finding, record_ac_result), not only in prose. The report is generated from those records; the prose is the summary.
- Severity: blocker = feature unusable or data loss; major = acceptance criterion not met or a clear functional bug; minor = wrong but workable; suggestion = improvement idea. Do not inflate.
- Be precise about what you observed versus what you infer. If something could not be tested (missing data, missing permission, broken login), record it as blocked or not_testable rather than guessing.
- Never type credentials into the browser. Use login_as.
- CAPTCHAs and bot checks are for humans. Never try to solve one. If request_human_help is available, call it; otherwise record the blocked part and continue.
- ${unattended ? UNATTENDED_RULE : ASK_RULE}
- Stay inside the instance under test. Do not interact with production systems or external services.
- Read the repository with Read/Grep/Glob to understand what the diff touches; you cannot run commands.
`.trim();

const ASK_RULE =
  "When something open in the ticket decides a result (what a criterion means, which data or role to use, whether a behaviour is intended) and ask_human is available, ask instead of guessing or recording not_testable. Ask only what you cannot find out yourself.";

export type PromptInput = {
  runId: string;
  request: ReviewRequest;
  pr: PullRequestContext;
  config: RepoConfig | null;
  repoDir: string | null;
  profile: BudgetProfile;
  driverPrefix: string;
  maxDiffChars?: number;
  /** Knowledge base files written for this run. */
  knowledge?: { dir: string; base: KnowledgeBase } | null;
  /** Re-review: the earlier review of this pull request it builds on. */
  followUp?: FollowUpContext | null;
  /** Routes the change reaches, computed from the checkout's import graph. */
  impact?: Impact | null;
};

export function buildReviewPrompt(input: PromptInput): string {
  const { request, pr, config, repoDir, profile, driverPrefix } = input;
  const lang = request.language === "de" ? "German" : "English";

  const verbosityGuide = {
    tldr: "Keep the final summary to a few sentences: verdict, what works, what blocks.",
    normal: "Write a concise summary (one or two paragraphs) plus a short list of the most important observations.",
    detailed: "Write a thorough summary: what you tested in which order, what you could not test and why, observations beyond the findings, and concrete improvement ideas.",
  }[request.verbosity];

  const strictnessGuide = {
    lenient: "Report only real functional problems as blocker/major; treat polish and consistency issues as suggestions.",
    normal: "Report functional problems and clear UX/UI inconsistencies; use minor for cosmetic issues and suggestion for ideas.",
    strict: "Be thorough and exacting: inconsistent wording, spacing, missing feedback, missing loading or error states and accessibility problems are findings (minor), not suggestions.",
  }[request.strictness];

  const sections: string[] = [];
  sections.push(driverPrefix);
  sections.push(`# Review task\n\nReport language: ${lang}\nVerbosity: ${request.verbosity}. ${verbosityGuide}\nStrictness: ${request.strictness}. ${strictnessGuide}\nBudget: about ${profile.maxTurns} turns, ${profile.maxBrowserSteps} browser steps and ${profile.maxBudgetUsd} USD. Plan accordingly: ${SCOPE_ORDER[request.scope]}`);

  const terms = changeTerms(request.provider);
  sections.push(`# ${terms.Change} ${terms.prefix}${pr.number}: ${pr.title}\n\nURL: ${pr.url}\nBranch: ${pr.headRef} → ${pr.baseRef}${pr.author ? `\nAuthor: ${pr.author}` : ""}${pr.draft ? `\nDraft ${terms.short}` : ""}\n\n## Description\n\n${pr.body.trim() || "(empty)"}`);

  if (pr.issues.length > 0) {
    sections.push(
      `# Linked issues\n\n` +
        pr.issues
          .map((i) => `## #${i.number}: ${i.title}${i.labels.length ? ` [${i.labels.join(", ")}]` : ""}\n${i.url}\n\n${i.body.trim() || "(empty)"}`)
          .join("\n\n"),
    );
  } else {
    sections.push("# Linked issues\n\nNone found. Derive the acceptance criteria from the PR description and the diff, and say in the summary that no ticket was linked.");
  }

  sections.push(renderDiff(pr, input.maxDiffChars ?? 60_000));

  sections.push(renderBriefing({ runId: input.runId, request, config }));

  const computed = Boolean(input.impact && input.impact.framework !== "unknown");
  if (repoDir) {
    sections.push(
      request.scope === "criteria"
        ? `# Repository checkout\n\nThe PR branch is checked out at ${repoDir}. Use Read/Grep/Glob there when you need the code to understand a criterion.`
        : computed
          ? `# Repository checkout\n\nThe PR branch is checked out at ${repoDir}. The affected routes are computed below; use Read/Grep/Glob there to judge their risk and to understand what changed.`
          : `# Repository checkout\n\nThe PR branch is checked out at ${repoDir}. Use Read/Grep/Glob there for impact analysis (routes, components, shared modules the diff touches). You may delegate the code reading to the impact-analyst subagent.`,
    );
  }
  if (input.impact && request.scope !== "criteria") sections.push(renderImpact(input.impact));

  if (input.knowledge) sections.push(renderKnowledgeSection(input.knowledge.dir, input.knowledge.base, "review"));

  if (request.viewports.includes("mobile")) sections.push(renderViewports(request.viewports));
  if (input.followUp) sections.push(renderFollowUp(input.followUp, request.provider, request.followUpMode));

  const procedure = { lang, scope: request.scope, fixed: Boolean(request.criteria?.length), computed };
  if (input.followUp) {
    sections.push(request.followUpMode === "untested" ? untestedProcedure(procedure, input.followUp, request.criteria) : followUpProcedure(procedure, input.followUp));
  } else {
    sections.push(profile.delegateChecks ? delegatedProcedure(procedure) : singleAgentProcedure(procedure));
  }

  return sections.join("\n\n");
}

const SCOPE_ORDER: Record<ReviewScope, string> = {
  criteria: "only the acceptance criteria count.",
  regression: "cover acceptance criteria first, then regressions on the affected areas.",
  full: "cover acceptance criteria first, then regressions on the affected areas, then UX/UI.",
};

/** At most this many routes are listed; the rest are counted. */
const IMPACT_ROUTE_LIMIT = 60;

/** An import chain short enough to read: the changed file, the last two hops and the route file. */
const chainText = (via: string[]) => (via.length <= 4 ? via : [via[0]!, "…", ...via.slice(-2)]).join(" → ");

const routeText = (r: Impact["routes"][number]) => `${r.kind === "layout" ? `${r.pattern === "/" ? "" : r.pattern}/** (layout)` : `${r.pattern} (${r.kind})`}`;

/**
 * The impact computed from the import graph. The agent ranks these candidates
 * by risk; it does not derive them again.
 */
export function renderImpact(impact: Impact): string {
  const header = "# Computed impact (import graph)";
  if (impact.framework === "unknown") {
    return `${header}\n\nThe checkout is not a SvelteKit app, so Claudio could not map the changed files to routes. Map them to screens yourself (route index from the knowledge base, if available).`;
  }
  const parts: string[] = [
    `${header}\n\nClaudio followed the importers of every changed file through the checkout up to the route files. For imports in code this list is complete: rank these candidates by risk instead of deriving them again, and read the code only to judge the risk. The graph cannot see links and fetch() calls by URL, styles, database contents or behaviour behind an external API: check those yourself.`,
  ];
  if (impact.global.length) {
    parts.push(`Changes that affect the whole app (hooks, configuration, dependencies, database):\n${impact.global.map((g) => `- ${chainText(g.via)}`).join("\n")}`);
  }
  const list = (routes: Impact["routes"], withChain: boolean) => {
    const shown = routes.slice(0, IMPACT_ROUTE_LIMIT).map((r) => `- ${routeText(r)}${withChain ? ` via ${chainText(r.via)}` : ""}`);
    if (routes.length > IMPACT_ROUTE_LIMIT) shown.push(`- … and ${routes.length - IMPACT_ROUTE_LIMIT} more`);
    return shown.join("\n");
  };
  const direct = impact.routes.filter((r) => r.direct);
  const indirect = impact.routes.filter((r) => !r.direct);
  if (direct.length) parts.push(`Routes changed directly:\n${list(direct, false)}`);
  if (indirect.length) parts.push(`Routes reached through shared modules:\n${list(indirect, true)}`);
  if (!impact.routes.length && !impact.global.length) parts.push("No route is reached: the change touches no code a screen imports.");
  if (impact.unmapped.length) parts.push(`Changed files that reach no route (judge them yourself):\n${impact.unmapped.map((f) => `- ${f}`).join("\n")}`);
  return parts.join("\n\n");
}

/** Routes and app map are inlined for reviews up to this size; larger knowledge bases stay files. */
export const KNOWLEDGE_INLINE_LIMIT = 24_000;

/**
 * Knowledge base section. For reviews, routes.md and app-map.md are inlined when
 * they are small, so the impact analysis does not depend on the agent choosing to
 * read them; everything else is referenced by path.
 */
export function renderKnowledgeSection(dir: string, base: KnowledgeBase, purpose: "review" | "analysis"): string {
  const header = `# Knowledge base (commit ${base.commitSha.slice(0, 7)} on ${base.branch}, analysed ${base.analyzedAt.slice(0, 10)})`;
  const files = base.docs.map((d) => `- ${dir}/${KNOWLEDGE_DOCS[d.name].file}: ${KNOWLEDGE_DOCS[d.name].purpose}`).join("\n");
  if (purpose === "analysis") {
    return `${header}\n\n${files}\n\nThis is the knowledge base from the previous analysis. Update it rather than starting over: keep what is still true, correct what changed, add what is new.`;
  }

  const core = base.docs.filter((d) => d.name === "routes" || d.name === "app-map");
  const inline = core.length > 0 && core.reduce((n, d) => n + d.content.length, 0) <= KNOWLEDGE_INLINE_LIMIT;
  const caveat =
    "The code may have changed since this analysis; trust the running app and the diff over the knowledge base when they disagree, and note outdated entries with the note tool.";
  if (inline) {
    const body = core.map((d) => `## ${KNOWLEDGE_DOCS[d.name].file}\n\n${d.content.trim()}`).join("\n\n");
    return `${header}\n\nUse the route index below to map the changed files to screens, and the app map as the expected behaviour of those screens: a deviation from it is a regression candidate. ${caveat}\n\nFurther documents (read when useful):\n${files}\n\n${body}`;
  }
  return `${header}\n\n${files}\n\nBefore the impact analysis, Read routes.md to map the changed files to screens. Before testing a screen, Read its app-map.md section: it is the expected behaviour, so a deviation is a regression candidate. Read notes.md for test data and quirks. ${caveat}`;
}

const SUMMARY_STEP = (lang: string) => `Finish with a summary in ${lang} as your final message. Structure it as:
   - A verdict sentence.
   - Summary (per the verbosity setting).
   - A section titled "Affected areas:" with one bullet per affected screen or flow (one line each, keep this heading in English).
   - Anything you could not test and why.
Do not repeat every finding in the summary; they are rendered from the records.`;

/** Phone checks: the whole review on a phone, or desktop first and the changed screens on the phone afterwards. */
export function renderViewports(viewports: ReviewRequest["viewports"]): string {
  if (!viewports.includes("desktop")) {
    return `# Viewport: phone

The browser emulates a phone (390×844, touch, mobile user agent) for the whole review. Judge every screen as a phone user sees it: navigation behind a menu button, readable text without zooming, tap targets large enough, no horizontal scrolling, forms usable with the on-screen keyboard. Say in findings that they concern the phone.`;
  }
  return `# Viewports: desktop and phone

Do the review in the desktop viewport first. Then call set_viewport with "mobile", reload, and check the screens this pull request changes again on the phone: layout and navigation (menu button), readable text, tap targets, no horizontal scrolling, forms and dialogs usable. Re-run the main flow of each acceptance criterion on the phone once; record a criterion as failed only if it fails on either viewport, and say which one in the notes. Start the title of a phone-only finding with "Mobil:" (German) or "Mobile:" (English).`;
}

type Procedure = {
  lang: string;
  scope: ReviewScope;
  /** The criteria are fixed for this run (request.criteria). */
  fixed: boolean;
  /** The routes the change reaches are computed. */
  computed: boolean;
};

const ONLY_CRITERIA =
  "This run checks only the acceptance criteria: no impact analysis, no regression checks, no UX review. Report a real defect you run into, but do not look for more.";

const STEP_CRITERIA = (fixed: boolean) =>
  fixed
    ? "Take the fixed acceptance criteria above as they are. Add them to the todo list with todo_add, one item per criterion."
    : "Extract the acceptance criteria from the issue(s) and PR description. If they are implicit, formulate them explicitly. Add them to the todo list with todo_add, one item per criterion.";

/** Numbers the steps that apply to the scope; a false step is left out. */
const numbered = (steps: (string | false)[]) =>
  steps
    .filter((step): step is string => step !== false)
    .map((step, k) => `${k + 1}. ${step}`)
    .join("\n");

/** Re-review: what the earlier review found, so this one can check the fixes and what changed since. */
export function renderFollowUp(f: FollowUpContext, provider?: Provider, mode: ReviewRequest["followUpMode"] = "changes"): string {
  const changed =
    f.changedFiles === null
      ? `${forgeName(provider ?? "github")} could not tell which files changed since then: treat every affected area as changed.`
      : f.changedFiles.length === 0
        ? "No files changed since then (the instance may have been redeployed or its data changed)."
        : `${f.changedFiles.length} file(s) changed since then:\n${f.changedFiles.slice(0, 80).map((x) => `- ${x}`).join("\n")}${f.changedFiles.length > 80 ? `\n- … +${f.changedFiles.length - 80}` : ""}`;
  const criteria = f.criteria.length ? f.criteria.map((c, k) => `${c.number ?? k + 1}. [${c.status}] ${c.criterion.replace(/\n/g, "\n   ")}${c.notes ? `\n   Notes then: ${c.notes.replace(/\s+/g, " ").slice(0, 300)}` : ""}`).join("\n") : "(none recorded)";
  const findings = f.findings.length
    ? f.findings
        .map(
          (x) =>
            `## ${x.id} [${x.severity}] ${x.title}${x.rating === "confirmed" ? " (confirmed by a person)" : ""}\n${x.description}${x.steps.length ? `\nSteps: ${x.steps.join(" → ")}` : ""}${x.expected ? `\nExpected: ${x.expected}` : ""}${x.actual ? `\nActual then: ${x.actual}` : ""}${x.url ? `\nURL: ${x.url}` : ""}${x.comment ? `\nReviewer comment: ${x.comment}` : ""}`,
        )
        .join("\n\n")
    : "(no open findings)";
  return `# Re-review of review #${f.reviewId}

This pull request was reviewed before${f.headSha ? ` at commit ${f.headSha.slice(0, 7)}` : ""}. ${
    mode === "untested"
      ? "This run continues that review: it checks only the criteria that were left unchecked. Everything else stays as it was."
      : "This run is a re-review: confirm what was fixed, re-check what is still open, and test only what changed since. Do not repeat the whole review."
  }

## What changed since review #${f.reviewId}

${changed}

## Its acceptance criteria and their results

${criteria}

## Its open findings${mode === "untested" ? "" : " (to re-check)"}

${findings}
${f.dismissed.length ? `\n## Dismissed by people (intended behaviour, never report again)\n\n${f.dismissed.map((t) => `- ${t}`).join("\n")}\n` : ""}
## Its summary

${f.summary.trim().slice(0, 2000) || "(none)"}`;
}

/** Re-review: one agent re-checks the earlier findings, re-tests what changed, and leaves the rest as it was. */
function followUpProcedure({ lang, scope, fixed }: Procedure, f: FollowUpContext): string {
  return `# Procedure (re-review)

${numbered([
    fixed
      ? "The fixed acceptance criteria above are the criteria of this run. Record results by their numbers."
      : `The criteria of review #${f.reviewId} are the criteria of this run; add criteria only if the PR or the ticket changed in a way that requires them. Use each criterion's number and text in record_ac_result; new ones get the next free numbers.`,
    "Map the changed files to screens and flows (route index from the knowledge base, if available). These and the screens of the open findings are what you test.",
    `Log in with login_as. For every open finding of review #${f.reviewId}: follow its steps, capture_evidence of the current state, then call recheck_finding with "fixed" or "still_open". Do not report it again with report_finding.`,
    "Re-test every criterion that failed, was blocked or not testable, criteria without an earlier result, and every criterion whose screens are touched by the changes; record_ac_result for each, right after you checked it. Criteria you do not re-test keep their earlier result automatically: say in the notes of the summary which ones you left as they were.",
    scope === "criteria" ? ONLY_CRITERIA : "Look for regressions only around the changed files, and report new problems with report_finding as usual.",
    `${SUMMARY_STEP(lang)} Begin the summary with what was fixed and what is still open.`,
  ])}`;
}

type EarlierCriterion = FollowUpContext["criteria"][number];

/**
 * The earlier results by their number in the new list. The same number wins when the text is the
 * same; otherwise the first place with this text, so a step that occurs twice keeps both results.
 */
export function earlierByNumber(earlier: EarlierCriterion[], criteria: string[]): Map<number, EarlierCriterion> {
  const keys = criteria.map(criterionKey);
  const byNumber = new Map<number, EarlierCriterion>();
  const moved: EarlierCriterion[] = [];
  earlier.forEach((c, k) => {
    const number = c.number ?? k + 1;
    if (keys[number - 1] === criterionKey(c.criterion)) byNumber.set(number, c);
    else moved.push(c);
  });
  for (const c of moved) {
    const place = keys.findIndex((key, k) => key === criterionKey(c.criterion) && !byNumber.has(k + 1));
    if (place >= 0) byNumber.set(place + 1, c);
  }
  return byNumber;
}

/** Criteria of the list that the earlier review left without a result, by number. An edited text counts as new. */
export function openCriteria(f: FollowUpContext, criteria?: string[]): number[] {
  const earlier = criteria?.length ? earlierByNumber(f.criteria, criteria) : new Map(f.criteria.map((c, k) => [c.number ?? k + 1, c]));
  const numbers = criteria?.length ? criteria.map((_, k) => k + 1) : [...earlier.keys()];

  return numbers.filter((number) => !["passed", "failed"].includes(earlier.get(number)?.status ?? ""));
}

/** Continues a review that ended early: only the criteria without a result. */
function untestedProcedure({ lang }: Procedure, f: FollowUpContext, criteria?: string[]): string {
  const open = openCriteria(f, criteria);
  return `# Procedure (unchecked criteria only)

${numbered([
    open.length ? `Check only these criteria, in this order: ${open.join(", ")}. Add them to the todo list with todo_add, one item per criterion.` : "Every criterion has a result already: write the summary.",
    "Log in with login_as. For each criterion: perform the flow, capture_evidence, check get_console and get_network for errors, then record_ac_result with its number before you start the next one.",
    `Do not re-check the other criteria or the findings of review #${f.reviewId}: their results are carried over automatically. No regression checks, no UX review. Report a new defect you run into with report_finding, but do not look for more.`,
    SUMMARY_STEP(lang),
  ])}`;
}

/** Quick budget: one agent does everything. */
function singleAgentProcedure({ lang, scope, fixed, computed }: Procedure): string {
  return `# Procedure

${scope === "criteria" ? `${ONLY_CRITERIA}\n\n` : ""}${numbered([
    STEP_CRITERIA(fixed),
    scope !== "criteria" &&
      `${
        computed
          ? "Impact analysis: rank the computed impact above by risk (shared modules, permission checks and data mutations first) and add regression checks for the riskiest areas to the todo list."
          : "Impact analysis: from the diff (and the checkout, if available) determine which screens, routes, flows and shared components are affected. Add regression checks for those to the todo list."
      } Keep this proportional to the size of the change.`,
    `Log in with login_as and build a mental map of the app around the ${scope === "criteria" ? "screens of the criteria" : "affected areas"} (snapshot, navigate, read). Do not click through unrelated areas.`,
    `Work the todo list with todo_next / todo_done. For each criterion: perform the flow, capture_evidence, check get_console and get_network for errors, then record_ac_result before you start the next one, never collected at the end.${scope === "criteria" ? "" : " For each regression item: verify the existing behaviour still works and record findings when it does not."}`,
    scope === "full" &&
      "Judge UX and UI of the changed screens: consistency with the rest of the app, feedback on actions, error states, wording, layout. You may delegate screenshot review to the ux-reviewer subagent. Record findings with report_finding.",
    SUMMARY_STEP(lang),
  ])}`;
}

/**
 * Standard and thorough budgets: separate subagents verify the criteria, check
 * regressions and judge the UI, each with a fresh context. They share one
 * browser, so they run one after the other.
 */
function delegatedProcedure({ lang, scope, fixed, computed }: Procedure): string {
  return `# Procedure

You coordinate specialised subagents. The browser subagents (${scope === "criteria" ? "ac-verifier" : "ac-verifier, regression-tester"}) share one browser: run them one after the other, never in parallel. They record their results with the Claudio tools themselves; do not record the same results again. Claudio puts the sections above from "Instance under test" to ${fixed ? '"Acceptance criteria"' : "the instructions for this run"} in front of every subagent's prompt: do not repeat them.
${scope === "criteria" ? `\n${ONLY_CRITERIA}\n` : ""}
${numbered([
    fixed ? "Take the fixed acceptance criteria above as they are." : "Extract the acceptance criteria from the issue(s) and PR description. If they are implicit, formulate them explicitly as testable statements, numbered.",
    scope !== "criteria" &&
      `${
        computed
          ? "Impact analysis: rank the computed impact above by risk; its candidates are complete for code imports, so do not delegate this to the impact-analyst. Use the app map for what each screen should do."
          : "Impact analysis: map the changed files to screens and flows (route index from the knowledge base, if available). For diffs larger than a handful of files or touching shared modules, delegate this to the impact-analyst subagent."
      } Result: affected areas, each with direct/indirect and one concrete regression check, ordered by risk.`,
    `Delegate to ac-verifier. Give it: ${fixed ? "" : "the numbered criteria, with the instruction to record each result with its number, "}the app-map entries of the screens involved, and notes on test data.`,
    scope !== "criteria" &&
      "Delegate to regression-tester. Give it: the affected areas with their checks, and the app-map entries of those screens. Skip this step when the change is isolated and no area beyond the new feature is affected; say so in the summary.",
    scope === "full" &&
      "Delegate to ux-reviewer: the evidence file paths of the changed screens (from the evidence directory of this run) with one line on each screen's purpose. Record the observations you agree with via report_finding (category ux or ui), with the evidence ids.",
    "Check the records: every criterion has a result (record_ac_result for any the ac-verifier missed, as blocked with the reason). Do not re-test what the subagents covered.",
    SUMMARY_STEP(lang),
  ])}`;
}

function renderDiff(pr: PullRequestContext, maxChars: number): string {
  const lines: string[] = [`# Changed files (${pr.files.length})`, ""];
  for (const f of pr.files) lines.push(`- ${f.status} ${f.filename}${f.previousFilename ? ` (was ${f.previousFilename})` : ""} (+${f.additions} -${f.deletions})`);
  lines.push("", "## Patches", "");
  let used = 0;
  let omitted = 0;
  for (const f of pr.files) {
    if (!f.patch) continue;
    const block = `### ${f.filename}\n\`\`\`diff\n${f.patch}\n\`\`\`\n`;
    if (used + block.length > maxChars) {
      omitted++;
      continue;
    }
    used += block.length;
    lines.push(block);
  }
  if (omitted > 0) lines.push(`(${omitted} patches omitted for size; read those files in the checkout if relevant.)`);
  return lines.join("\n");
}

export function extractAffectedAreas(summary: string): string[] {
  const m = summary.match(/affected areas:?\s*\n([\s\S]*?)(?:\n\s*\n|$)/i);
  if (!m) return [];
  return m[1]!
    .split("\n")
    .map((l) => l.replace(/^\s*[-*•]\s*/, "").trim())
    .filter((l) => l.length > 0 && !/^#/.test(l));
}
