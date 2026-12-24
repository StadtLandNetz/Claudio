#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAnalysis, runReview, runTest, type RunHandle } from "@claudio/agent";
import { budgetProfile, capBudget, changeRef, verdict, type Provider, type ReviewScope, type TestSelection } from "@claudio/core";
import {
  appendEvent,
  claimNextAnalysis,
  claimNextReview,
  claimNextTestRun,
  closeDb,
  failStaleRuns,
  finishAnalysis,
  finishReview,
  finishTestRun,
  getDb,
  getRepoById,
  getTestScript,
  getUser,
  isAbortRequested,
  isAnalysisAbortRequested,
  isTestRunAbortRequested,
  latestKnowledge,
  listRoles,
  repoAnthropicKey,
  saveTestSteps,
  saveTouchedPaths,
  testNamesForAnalysis,
  setAnalysisRunId,
  setReviewRunId,
  setTestRunStarted,
  toRepoConfig,
  addLearning,
  listLearnings,
  LEARNINGS_IN_PROMPT,
  toTestScript,
  tokenFor,
  claimNotification,
  budgetState,
  claimBudgetWarning,
  BUDGET_WARN_AT,
  getTestRun,
  listTestRuns,
  notify,
  type Analysis,
  type Db,
  type EventTarget,
  type Review,
  type ReviewStatus,
  type TestRun,
} from "@claudio/db";
import { persistArtifacts, persistTrace, purgeOldArtifacts } from "./artifacts.js";
import { botForge, forgeFor } from "@claudio/forge";
import { finalizeReview } from "./finalize.js";
import { followUpContext } from "./follow-up.js";
import { humanBridge } from "./human.js";
import { purgeOldRuns } from "./retention.js";
import { queueReviewTests } from "./review-tests.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
if (existsSync(resolve(projectRoot, ".env"))) process.loadEnvFile(resolve(projectRoot, ".env"));

const runsRoot = resolve(projectRoot, process.env.CLAUDIO_RUNS_DIR ?? "runs");
const concurrency = Math.max(1, Number(process.env.CLAUDIO_WORKER_CONCURRENCY ?? 1));
const pollMs = 2000;
/** Base URL of the web UI, for links in PR comments. */
const publicBaseUrl = (process.env.PUBLIC_BASE_URL ?? "").replace(/\/$/, "");

/** Offline fixtures a run may use instead of GitHub (CLAUDIO_DEV_FIXTURES=1 only). */
const FIXTURES: Record<string, { prContextFile: string; repoDir: string }> = {
  demo: {
    prContextFile: resolve(projectRoot, "apps/demo-target/fixtures/pr-context.json"),
    repoDir: resolve(projectRoot, "apps/demo-target"),
  },
};

/** The offline demo may use the machine's own Claude login on the dev server; every real repo needs its own key. */
const DEMO_REPO = "vanderlars/dispo-demo";
/** Becomes the run's error, which also reaches the commit status, so it follows the run's report language. */
const NO_KEY = {
  de: "Für dieses Repository ist kein Anthropic-API-Key hinterlegt. Ein Admin kann ihn in den Repo-Einstellungen eintragen.",
  en: "No Anthropic API key is stored for this repository. An admin can add it in the repository settings.",
};

/** Becomes the run's error when the repository's monthly budget is used up. */
const BUDGET_STOP = {
  de: (spent: string, limit: string) => `Das Monatsbudget dieses Repositories ist aufgebraucht (${spent} von ${limit} USD). Ein Admin kann es in den Einstellungen erhöhen.`,
  en: (spent: string, limit: string) => `This repository's monthly budget is used up (${spent} of ${limit} USD). An admin can raise it in the settings.`,
};

/** Soft-stop handles of the runs in progress, so a shutdown (deploy) can end them cleanly. */
const runningStops = new Set<AbortController>();
/** Run directories (traces, checkouts) and stored screenshots and trace frames are deleted after this many days. */
const retentionDays = Number(process.env.CLAUDIO_RUN_RETENTION_DAYS ?? 14);
const artifactRetentionDays = Number(process.env.CLAUDIO_ARTIFACT_RETENTION_DAYS ?? 14);

const log = (msg: string) => console.log(`[worker] ${new Date().toISOString()} ${msg}`);

type Job =
  | { kind: "review"; row: Review }
  | { kind: "analysis"; row: Analysis }
  | { kind: "test"; row: TestRun & { fixture?: null } };

/** Live log, abort polling and the shared repo/user context of one run. */
async function prepare(db: Db, job: Job) {
  const target: EventTarget =
    job.kind === "review" ? { reviewId: job.row.id } : job.kind === "analysis" ? { analysisId: job.row.id } : { testRunId: job.row.id };
  let seq = 0;
  let pending: Promise<unknown> = Promise.resolve();
  // onProgress is synchronous; chain the inserts so the live log keeps its order.
  const emit = (line: string) => {
    const n = ++seq;
    pending = pending.then(() => appendEvent(db, target, n, line)).catch((e) => log(`event write failed: ${(e as Error).message}`));
  };
  const after = (fn: () => Promise<unknown>) => {
    pending = pending.then(fn).catch((e) => log(`write failed: ${(e as Error).message}`));
  };

  // Cancelling first asks the agent to stop (soft), so the SDK still reports the cost;
  // only if it does not finish within a minute is the process killed (hard).
  const abort = new AbortController();
  const stop = new AbortController();
  runningStops.add(stop);
  let hardAbort: ReturnType<typeof setTimeout> | undefined;
  const abortRequested = job.kind === "review" ? isAbortRequested : job.kind === "analysis" ? isAnalysisAbortRequested : isTestRunAbortRequested;
  const abortPoll = setInterval(() => {
    abortRequested(db, job.row.id)
      .then((yes) => {
        if (yes && !stop.signal.aborted) {
          emit("Abbruch angefordert, Claudio beendet den Lauf …");
          stop.abort();
          hardAbort = setTimeout(() => abort.abort(), 60_000);
        }
      })
      .catch(() => undefined);
  }, pollMs);

  const repo = await getRepoById(db, job.row.repoId);
  if (!repo) throw new Error(`Repo ${job.row.repoId} existiert nicht mehr.`);
  // Queued before the cap was reached: nothing starts beyond it, and a run may spend only what is left.
  const budget = await budgetState(db, repo);
  if (budget.exhausted) throw new Error(BUDGET_STOP[runLanguage(job)](budget.spent.toFixed(2), budget.limit!.toFixed(2)));
  const user = await getUser(db, job.row.startedBy);
  // Claudio's own identity (GitHub App, GitLab bot) where it has one; otherwise the starting person's token.
  const bot = await botForge(repo).catch((e) => {
    log(`bot access to ${repo.fullName} failed: ${(e as Error).message}`);
    return null;
  });
  const { token: userToken } = user ? await tokenFor(db, user.id, repo.provider) : { token: null };
  const forge = bot ?? (userToken ? forgeFor(repo.provider, userToken) : null);
  const learnings = (await listLearnings(db, repo.id, LEARNINGS_IN_PROMPT)).map((l) => l.text);
  const { config, roleEnv } = toRepoConfig(repo, await listRoles(db, repo.id), undefined, learnings);
  const knowledge = await latestKnowledge(db, repo.id);
  const anthropicApiKey = repoAnthropicKey(repo) ?? undefined;
  const keyOptional = process.env.CLAUDIO_DEV_FIXTURES === "1" && repo.fullName === DEMO_REPO;
  // Reviews and analyses always need the model; test replays may run without it.
  if (!anthropicApiKey && !keyOptional && job.kind !== "test") throw new Error(NO_KEY[(job.row.request as { language?: string }).language === "en" ? "en" : "de"]);

  let fixture: (typeof FIXTURES)[string] | undefined;
  if (job.row.fixture) {
    if (process.env.CLAUDIO_DEV_FIXTURES !== "1") throw new Error("Fixture-Runs sind nur mit CLAUDIO_DEV_FIXTURES=1 erlaubt.");
    fixture = FIXTURES[job.row.fixture];
    if (!fixture) throw new Error(`Unbekannte Fixture "${job.row.fixture}".`);
  }

  return {
    emit,
    after,
    flush: () => pending,
    abort,
    stop: () => {
      clearInterval(abortPoll);
      clearTimeout(hardAbort);
      runningStops.delete(stop);
    },
    stopped: () => stop.signal.aborted || abort.signal.aborted,
    common: {
      runsRoot,
      projectRoot,
      config,
      roleEnv,
      forge,
      repoExternalId: repo.externalId,
      abortController: abort,
      stopSignal: stop.signal,
      remainingBudgetUsd: budget.remaining,
      anthropicApiKey,
      requireApiKey: !keyOptional,
      onProgress: emit,
      human: humanBridge(db, { kind: job.kind, id: job.row.id, repoId: job.row.repoId, repo, what: runLabel(job, repo.provider), language: runLanguage(job) }, emit, stop.signal, publicBaseUrl),
      onLearning: (text: string) => {
        emit(`Gelernt: ${text}`);
        void addLearning(db, { repoId: job.row.repoId, text, runKind: job.kind, runRefId: job.row.id }).catch((e) => log(`learning not saved: ${(e as Error).message}`));
      },
    },
    knowledge,
    fixture,
    repo,
  };
}

/** What a review was started with, for the live log. */
function runSettings(request: Review["request"], remainingUsd: number | null | undefined): string {
  const profile = capBudget(budgetProfile(request.budget, request.modelOverride), remainingUsd);
  return [
    `Umfang: ${SCOPE_LABEL[request.scope ?? "full"]}`,
    request.followUpMode === "untested" && request.followUpOf ? "nur ungeprüfte Kriterien" : "",
    request.unattended ? "ohne Rückfragen" : "",
    request.laterState ? "Instanz mit späterem Stand" : "",
    `Budget: ${Number(profile.maxBudgetUsd.toFixed(2)).toLocaleString("de")} USD, ${profile.maxTurns} Züge, ${profile.maxBrowserSteps} Browser-Schritte.`,
  ]
    .filter(Boolean)
    .join(" · ");
}

const SCOPE_LABEL: Record<ReviewScope, string> = { criteria: "nur die Akzeptanzkriterien", regression: "dazu Regressionen", full: "dazu Regressionen und UX" };

/** How a run is named in a notification. */
function runLabel(job: Job, provider: Provider): string {
  if (job.kind === "review") return `${changeRef(provider, job.row.prNumber)} ${job.row.prTitle ?? ""}`.trim();
  if (job.kind === "analysis") return job.row.request.repo;
  return `#${job.row.id}`;
}

const runLanguage = (job: Job): "de" | "en" => ((job.row.request as { language?: string }).language === "en" ? "en" : "de");

async function execute(db: Db, job: Job): Promise<void> {
  let ctx: Awaited<ReturnType<typeof prepare>> | undefined;
  // Set once the runner has created the run directory; its screenshots and trace are stored after the run.
  let run: RunHandle | undefined;
  const finish = (status: ReviewStatus, error: string | null) =>
    job.kind === "review"
      ? finishReview(db, job.row.id, { status, report: null, verdict: null, error })
      : job.kind === "analysis"
        ? finishAnalysis(db, job.row.id, { status, report: null, error })
        : finishTestRun(db, job.row.id, { status, report: null, error });
  try {
    ctx = await prepare(db, job);
    const c = ctx;
    if (job.kind === "review") {
      if (c.knowledge) c.emit(`Wissensbasis von Commit ${c.knowledge.commitSha.slice(0, 7)} wird mitgegeben.`);
      const followUp = await followUpContext(db, job.row, c.common.forge, c.emit);
      if (followUp) c.emit(`Nachprüfung von Review #${followUp.reviewId}: ${followUp.findings.length} offene Findings, ${followUp.changedFiles ? `${followUp.changedFiles.length} geänderte Dateien` : "Änderungen unbekannt"}.`);
      c.emit(runSettings(job.row.request, c.common.remainingBudgetUsd));
      // Regression tests are picked once the checkout shows what the change reaches, and run while the review goes on.
      let testSelection: TestSelection | null = null;
      const review = { ...job.row, request: { ...job.row.request, provider: c.repo.provider } };
      // The comment is posted by finalizeReview once the regression tests are done, so it can include them.
      const report = await runReview({ ...review.request, postComment: false }, {
        ...c.common,
        knowledge: c.knowledge,
        followUp,
        onImpact: async (impact) => {
          testSelection = await queueReviewTests(db, review, impact, c.emit);
        },
        reportUrl: publicBaseUrl ? `${publicBaseUrl}/reviews/${job.row.id}` : undefined,
        prContextFile: c.fixture?.prContextFile,
        repoDir: c.fixture?.repoDir,
        onRunStarted: (h: RunHandle) => {
          run = h;
          c.after(() => setReviewRunId(db, job.row.id, h.runId));
        },
      });
      if (testSelection) report.testSelection = testSelection;
      await c.flush();
      await finishReview(db, job.row.id, {
        status: report.status,
        report,
        verdict: verdict(report),
        error: report.errors.length ? report.errors.join("\n") : null,
      });
      log(`review ${job.row.id} finished: ${report.status}, ${report.cost.usd.toFixed(2)} USD`);
      await finalizeReview(db, job.row.id, publicBaseUrl, log);
    } else if (job.kind === "test") {
      const row = await getTestScript(db, job.row.scriptId);
      if (!row) throw new Error("Der Test existiert nicht mehr.");
      const script = toTestScript(row);
      const report = await runTest(script, { ...job.row.request, provider: c.repo.provider }, {
        ...c.common,
        knowledge: c.knowledge,
        onRunStarted: (h: RunHandle) => {
          run = h;
          c.after(() => setTestRunStarted(db, job.row.id, h.runId, script.steps?.length && !job.row.request.rerecord ? row.stepsVersion : 0));
        },
      });
      await c.flush();
      await finishTestRun(db, job.row.id, { status: report.status, report, error: report.errors.length ? report.errors.join("\n") : null });
      // A new recording or a healed replay becomes the script's next version. A phone run of a test that
      // also runs on the desktop keeps its steps to itself: the desktop recording stays the script.
      const keepsSteps = job.row.request.viewport !== "mobile" || !script.viewports.includes("desktop");
      if (report.compiledSteps?.length && !keepsSteps) c.emit("Mobil-Lauf: aufgezeichnete Schritte werden nicht als Testablauf gespeichert (der Desktop-Ablauf bleibt).");
      if (report.compiledSteps?.length && keepsSteps) {
        // A new recording brings its own classification; a healed replay keeps the script's.
        const determinism = report.mode === "record" ? (report.determinismProposal ?? "deterministic") : undefined;
        await saveTestSteps(db, script.id, report.compiledSteps, determinism);
        c.emit(`Ablauf gespeichert (${report.compiledSteps.length} Schritte, Version ${row.stepsVersion + 1}).`);
        await c.flush();
      }
      // The pages and endpoints the test used decide which reviews run it; a new recording starts the list afresh.
      if (report.touchedPaths?.length) await saveTouchedPaths(db, script.id, report.touchedPaths, Boolean(report.compiledSteps?.length && keepsSteps));
      log(`test run ${job.row.id} (${script.name}) finished: ${report.outcome}, ${report.mode}, ${report.cost.usd.toFixed(2)} USD`);
      if (job.row.reviewId) await finalizeReview(db, job.row.reviewId, publicBaseUrl, log);
      else await notifyTestRun(db, job.row.id, c.repo, log);
    } else {
      if (c.knowledge) c.emit(`Aktualisiert die Wissensbasis von Commit ${c.knowledge.commitSha.slice(0, 7)}.`);
      const report = await runAnalysis({ ...job.row.request, provider: c.repo.provider }, {
        ...c.common,
        previous: c.knowledge,
        repoDir: c.fixture?.repoDir,
        commitSha: c.fixture ? "demo" : undefined,
        // The analysis proposes tests for core flows that have none yet; a person accepts them on the repository's test tab.
        existingTests: await testNamesForAnalysis(db, job.row.repoId),
        onRunStarted: (h: RunHandle) => {
          run = h;
          c.after(() => setAnalysisRunId(db, job.row.id, h.runId));
        },
      });
      await c.flush();
      await finishAnalysis(db, job.row.id, {
        status: report.status,
        report,
        error: report.errors.length ? report.errors.join("\n") : null,
      });
      log(`analysis ${job.row.id} finished: ${report.status}, ${report.docs.length} docs, ${report.testProposals.length} test proposals, ${report.cost.usd.toFixed(2)} USD`);
      await notify(
        c.repo,
        { kind: "analysis", id: job.row.id, status: report.status, docs: report.docs.length, proposals: report.testProposals.length, error: report.errors[0] ?? null },
        { language: runLanguage(job), baseUrl: publicBaseUrl, log },
      );
    }
  } catch (e) {
    const message = (e as Error).message;
    ctx?.emit(`Fehler: ${message}`);
    await ctx?.flush();
    await finish(ctx?.stopped() ? "aborted" : "failed", message);
    log(`${job.kind} ${job.row.id} failed: ${message}`);
    const reviewId = job.kind === "review" ? job.row.id : job.kind === "test" ? job.row.reviewId : null;
    if (reviewId) await finalizeReview(db, reviewId, publicBaseUrl, log).catch(() => undefined);
    else if (job.kind === "test" && ctx) await notifyTestRun(db, job.row.id, ctx.repo, log).catch(() => undefined);
    else if (job.kind === "analysis" && ctx) await notify(ctx.repo, { kind: "analysis", id: job.row.id, status: "failed", docs: 0, error: message }, { language: runLanguage(job), baseUrl: publicBaseUrl, log });
  } finally {
    if (ctx) await warnAboutBudget(db, ctx.repo, runLanguage(job), log).catch(() => undefined);
    ctx?.stop();
    if (run) {
      await persistArtifacts(db, run, log).catch((e) => log(`storing screenshots failed: ${(e as Error).message}`));
      await persistTrace(db, run, log).catch((e) => log(`storing trace failed: ${(e as Error).message}`));
    }
  }
}

/**
 * A test run outside a review: its own result, or, once the last run of its suite
 * has finished, the suite's. Each goes to Slack once.
 */
async function notifyTestRun(db: Db, testRunId: number, repo: Parameters<typeof notify>[0], log: (msg: string) => void): Promise<void> {
  const run = await getTestRun(db, testRunId);
  if (!run) return;
  const language = run.request.language === "en" ? "en" : "de";
  if (!run.batchId) {
    if (!(await claimNotification(db, { testRunId }))) return;
    await notify(repo, { kind: "test", id: run.id, name: run.scriptName, outcome: run.outcome, status: run.status, summary: run.report?.summary ?? run.error ?? "" }, { language, baseUrl: publicBaseUrl, log });
    return;
  }
  const batch = await listTestRuns(db, { batchId: run.batchId, repoId: run.repoId }, 500);
  if (batch.some((r) => r.status === "queued" || r.status === "running")) return;
  // The suite's message is claimed on its first run, so it goes out once even if two runs finish together.
  const first = batch.reduce((a, b) => (a.id < b.id ? a : b));
  if (!(await claimNotification(db, { testRunId: first.id }))) return;
  await notify(
    repo,
    { kind: "suite", batchId: run.batchId, total: batch.length, passed: batch.filter((r) => r.outcome === "passed").length, failed: batch.filter((r) => r.outcome !== "passed").map((r) => r.scriptName) },
    { language, baseUrl: publicBaseUrl, log },
  );
}

/** Once a month, when a repository has used most of its budget (or all of it), its Slack channel hears about it. */
async function warnAboutBudget(db: Db, repo: Parameters<typeof notify>[0] & { id: number; monthlyBudgetUsd: string | null }, language: "de" | "en", log: (msg: string) => void): Promise<void> {
  const state = await budgetState(db, repo);
  if (state.limit === null || state.ratio < BUDGET_WARN_AT) return;
  if (!(await claimBudgetWarning(db, repo.id, state.month))) return;
  log(`${repo.fullName}: ${Math.round(state.ratio * 100)} % of the monthly budget used`);
  await notify(repo, { kind: "budget", spent: state.spent, limit: state.limit, exhausted: state.exhausted }, { language, baseUrl: publicBaseUrl, log });
}

/** Reviews first: they block a merge, an analysis can wait. */
async function claimNext(db: Db): Promise<Job | null> {
  const review = await claimNextReview(db);
  if (review) return { kind: "review", row: review };
  const test = await claimNextTestRun(db);
  if (test) return { kind: "test", row: test };
  const analysis = await claimNextAnalysis(db);
  if (analysis) return { kind: "analysis", row: analysis };
  return null;
}

async function main(): Promise<void> {
  const db = getDb();
  const stale = await failStaleRuns(db);
  if (stale) log(`marked ${stale} interrupted run(s) as failed`);
  log(`polling for reviews and analyses (concurrency ${concurrency}, runs in ${runsRoot})`);

  const active = new Set<Promise<void>>();
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    // On SIGTERM (Kubernetes deploy) running agents are asked to finish now, so their cost is still
    // recorded; the pod's termination grace period covers that. Ctrl+C locally lets them finish.
    if (signal === "SIGTERM") for (const s of runningStops) s.abort();
    log(signal === "SIGTERM" ? `stopping ${runningStops.size} running run(s) for shutdown` : "stopping after the current run(s); press Ctrl+C again to force");
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  const housekeeping = async () => {
    await purgeOldRuns(runsRoot, retentionDays, log);
    await purgeOldArtifacts(db, artifactRetentionDays, log);
  };
  await housekeeping();
  const purge = setInterval(() => void housekeeping(), 6 * 3_600_000);

  while (!stopping) {
    if (active.size < concurrency) {
      const job = await claimNext(db).catch((e) => {
        log(`poll failed: ${(e as Error).message}`);
        return null;
      });
      if (job) {
        const what = job.kind === "review" ? `${job.row.request.repo}${changeRef(job.row.request.provider, job.row.prNumber)}` : job.kind === "test" ? `test script ${job.row.scriptId}` : job.row.request.repo;
        log(`${job.kind} ${job.row.id}: ${what} → ${job.row.instanceUrl}`);
        const run = execute(db, job).finally(() => active.delete(run));
        active.add(run);
        continue;
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  await Promise.all(active);
  clearInterval(purge);
  await closeDb();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
