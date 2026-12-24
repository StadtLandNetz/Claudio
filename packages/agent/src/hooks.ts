import type { HookCallback, HookCallbackMatcher, PostToolUseHookInput, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { detectCaptcha, maskDeep, type BrowserAttachment } from "@claudio/browser";
import { budgetStage, type BudgetProfile, type BudgetStage } from "@claudio/core";

export type BrowserGuardOptions = {
  allowedHosts: string[];
  maxBrowserSteps: number;
  onStep?: (count: number, toolName: string) => void;
};

export type BrowserGuard = {
  hooks: HookCallbackMatcher[];
  steps(): number;
};

const isBrowserTool = (name: string) => !name.startsWith("mcp__claudio__") && (name.startsWith("mcp__playwright__") || name.includes("chrome"));

const NAVIGATION_TOOLS = new Set(["mcp__playwright__browser_navigate", "mcp__claude-in-chrome__navigate"]);

/**
 * PreToolUse guard for browser tools: keeps navigation on the allowed hosts,
 * blocks javascript: URLs and enforces the budget's browser step limit.
 */
export function createBrowserGuard(opts: BrowserGuardOptions): BrowserGuard {
  let steps = 0;
  const allowed = opts.allowedHosts.map((h) => h.toLowerCase());

  const guard: HookCallback = async (input) => {
    const i = input as PreToolUseHookInput;
    if (i.hook_event_name !== "PreToolUse") return {};
    const name = i.tool_name;
    if (!isBrowserTool(name)) return {};

    steps += 1;
    opts.onStep?.(steps, name);
    if (steps > opts.maxBrowserSteps) {
      return deny(`Browser step budget of ${opts.maxBrowserSteps} exhausted. Stop testing, record what you have with report_finding / record_ac_result, and write the final summary now.`);
    }

    if (NAVIGATION_TOOLS.has(name)) {
      const url = String((i.tool_input as { url?: string })?.url ?? "");
      const verdictMsg = checkUrl(url, allowed);
      if (verdictMsg) return deny(verdictMsg);
    }
    return {};
  };

  return {
    hooks: [{ matcher: "^mcp__", hooks: [guard] }],
    steps: () => steps,
  };
}

function checkUrl(url: string, allowedHosts: string[]): string | null {
  if (!url) return null;
  if (/^javascript:/i.test(url)) return "javascript: URLs are not allowed.";
  if (/^(about:blank|data:)/i.test(url)) return null;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    // Relative URLs resolve against the current page, which is already on an allowed host.
    return null;
  }
  const ok = allowedHosts.some((h) => host === h || host.endsWith(`.${h}`));
  return ok ? null : `Navigation to ${host} is outside the instance under test (allowed: ${allowedHosts.join(", ")}). Stay on the app.`;
}

function deny(reason: string) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse" as const,
      permissionDecision: "deny" as const,
      permissionDecisionReason: reason,
    },
  };
}

/**
 * After every browser action, checks the page for a CAPTCHA or bot check and
 * tells the agent to hand over to a person instead of trying to solve it.
 */
export function createCaptchaHook(page: BrowserAttachment["activePage"], humanAvailable: boolean): HookCallbackMatcher {
  const hook: HookCallback = async () => {
    const captcha = await detectCaptcha(page());
    if (!captcha) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse" as const,
        additionalContext: humanAvailable
          ? `A ${captcha} is on the page. Do not try to solve it. Call request_human_help and continue after the person is done.`
          : `A ${captcha} is on the page. Do not try to solve it. Record the affected checks as blocked and continue with what you can test.`,
      },
    };
  };
  return { matcher: "^mcp__playwright__browser_", hooks: [hook] };
}

/**
 * Soft stop: once the signal fires, every further tool call is denied with an
 * instruction to finish. The agent ends its turn and the SDK still reports the
 * run's real cost, which a hard abort would lose.
 */
export function createStopHook(signal: AbortSignal | undefined): HookCallbackMatcher[] {
  if (!signal) return [];
  const hook: HookCallback = async () => {
    if (!signal.aborted) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "deny" as const,
        permissionDecisionReason: "The run was cancelled by a person. Do not call any more tools. Reply with one short sentence and end your turn now.",
      },
    };
  };
  return [{ matcher: ".*", hooks: [hook] }];
}

/** Subagents without the browser tools (.claude/agents, and the two built-in ones that only read code). */
const READ_ONLY_AGENTS = new Set(["impact-analyst", "code-scanner", "ux-reviewer", "Explore", "Plan"]);

/**
 * Puts the briefing in front of every subagent's prompt, so accounts, rules and criteria reach it
 * whatever the orchestrator writes. The subagents that use the browser share one: a second one is
 * refused until the first has ended, also when both are called in the same message.
 */
export function createBriefingHook(briefing: string): { pre: HookCallbackMatcher; end: HookCallbackMatcher } {
  let running: { call: string; agent: string } | null = null;
  const pre: HookCallback = async (input) => {
    const i = input as PreToolUseHookInput;
    const toolInput = i.tool_input as { prompt?: string; subagent_type?: string };
    const agent = toolInput.subagent_type ?? "general-purpose";
    if (!READ_ONLY_AGENTS.has(agent)) {
      if (running && running.call !== i.tool_use_id) return deny(`${running.agent} is using the browser, and there is only one. Call ${agent} again after it has ended.`);
      running = { call: i.tool_use_id, agent };
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "allow" as const,
        updatedInput: { ...toolInput, prompt: `${briefing}\n\n# Your task\n\n${toolInput.prompt ?? ""}`, run_in_background: false },
      },
    };
  };
  const end: HookCallback = async (input) => {
    if (running?.call === (input as PostToolUseHookInput).tool_use_id) running = null;
    return {};
  };
  const matcher = "^(Agent|Task)$";
  return { pre: { matcher, hooks: [pre] }, end: { matcher, hooks: [end] } };
}

/** Masks the passwords of the roles in what the agent reads of the browser, should a page show one after all. */
export function createSecretHook(attachment: BrowserAttachment): HookCallbackMatcher {
  const hook: HookCallback = async (input) => {
    const { tool_response: response } = input as PostToolUseHookInput;
    const masked = maskDeep(response, (text) => attachment.capture.mask(text));
    if (JSON.stringify(masked) === JSON.stringify(response)) return {};
    return { hookSpecificOutput: { hookEventName: "PostToolUse" as const, updatedToolOutput: masked } };
  };
  // Large snapshots are answered as a file, which the agent then reads.
  return { matcher: "^(Read|Grep|mcp__playwright__.*)$", hooks: [hook] };
}

export type BudgetUse = { usd: number | null; turns: number; steps: number };

/** `6.10 of 8 USD, 110 of 150 turns, …`; without the money while the running cost is unknown. */
export function budgetLine(used: BudgetUse, profile: BudgetProfile, language: "de" | "en"): string {
  const number = (n: number) => new Intl.NumberFormat(language, { maximumFractionDigits: 2, minimumFractionDigits: Number.isInteger(n) ? 0 : 2, useGrouping: false }).format(n);
  const [of, turns, steps] = language === "de" ? ["von", "Zügen", "Browser-Schritten"] : ["of", "turns", "browser steps"];
  return [
    used.usd !== null && `${number(used.usd)} ${of} ${number(profile.maxBudgetUsd)} USD`,
    `${used.turns} ${of} ${profile.maxTurns} ${turns}`,
    `${used.steps} ${of} ${profile.maxBrowserSteps} ${steps}`,
  ]
    .filter(Boolean)
    .join(", ");
}

const STAGE_ADVICE: Record<Exclude<BudgetStage, "ok">, string> = {
  half: "Record every result right after its check.",
  low: "Record results now, most important open criteria first.",
  wrap_up: "The run ends soon: record the open criteria and write the summary.",
};

/**
 * Tells each agent once per stage how much of the budget is used, and near the end leaves only
 * the tools that record results. Otherwise the hard limit cuts the run before it wrote anything down.
 */
export function createBudgetHook(opts: {
  profile: BudgetProfile;
  used: () => BudgetUse;
  onStage?: (stage: BudgetStage, used: BudgetUse) => void;
}): { pre: HookCallbackMatcher; post: HookCallbackMatcher } {
  const told = new Map<string, BudgetStage>();
  const reached = new Set<BudgetStage>();
  const stageNow = () => {
    const used = opts.used();
    const stage = budgetStage(used, opts.profile);
    if (stage !== "ok" && !reached.has(stage)) {
      reached.add(stage);
      opts.onStage?.(stage, used);
    }
    return { stage, used };
  };

  const pre: HookCallback = async (input) => {
    const { tool_name: name } = input as PreToolUseHookInput;
    if (!isBrowserTool(name) && name !== "Agent" && name !== "Task") return {};
    return stageNow().stage === "wrap_up" ? deny("The budget of this run is almost used up: record the open criteria and write the summary.") : {};
  };
  const post: HookCallback = async (input) => {
    const agent = (input as { agent_id?: string }).agent_id ?? "main";
    const { stage, used } = stageNow();
    if (stage === "ok" || told.get(agent) === stage) return {};
    told.set(agent, stage);
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse" as const,
        additionalContext: `Budget: ${budgetLine(used, opts.profile, "en")} used. ${STAGE_ADVICE[stage]}`,
      },
    };
  };
  return { pre: { matcher: ".*", hooks: [pre] }, post: { matcher: ".*", hooks: [post] } };
}
