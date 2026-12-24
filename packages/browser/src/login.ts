import type { BrowserContext, Locator, Page } from "playwright";
import type { Credentials, RoleConfig } from "@claudio/core";
import type { BrowserAttachment } from "./driver.js";
import { hideEverywhere, maskSecrets } from "./secrets.js";

export type LoginResult = { ok: true; finalUrl: string; page: Page } | { ok: false; error: string; finalUrl?: string };

const SIGN_IN_TIMEOUT_MS = 20_000;

/** Ends the session of the current role and logs another one in, without leaving its password anywhere the run records. */
export async function switchRole(attachment: BrowserAttachment, instanceUrl: string, role: RoleConfig, creds: Credentials): Promise<LoginResult> {
  attachment.capture.hideSecret(creds.password);
  const login = () =>
    attachment.capture.duringLogin(async () => {
      await attachment.context.clearCookies().catch(() => undefined);
      return loginWithRole(attachment.context, instanceUrl, role, creds);
    });
  return attachment.trace ? attachment.trace.pausedDuring(login) : login();
}

/**
 * Logs a role in. Uses the explicit recipe when the config has one, otherwise
 * an adaptive heuristic that works for most username/password forms.
 * Credentials never appear in returned messages, nor in the page afterwards.
 */
export async function loginWithRole(
  context: BrowserContext,
  instanceUrl: string,
  role: RoleConfig,
  creds: Credentials,
): Promise<LoginResult> {
  const page = context.pages().filter((p) => !p.isClosed()).at(-1) ?? (await context.newPage());
  const result = await signIn(page, instanceUrl, role, creds);
  // A failed login leaves the filled form open, and a snapshot of the page prints what is in its fields.
  const fieldsClean = await clearPassword(page, creds.password).catch(() => false);
  const addressClean = await clearAddress(page, creds.password).catch(() => false);
  if ((!result.ok && !fieldsClean) || !addressClean) await page.goto("about:blank").catch(() => undefined);
  return result;
}

/** A form without a method puts the password into the address. False when it is still there. */
async function clearAddress(page: Page, password: string): Promise<boolean> {
  const clean = () => maskSecrets(page.url(), [password]) === page.url();
  if (clean()) return true;
  // Not history.replaceState: the app's router may have replaced that with its own.
  await page.evaluate((url) => History.prototype.replaceState.call(history, history.state, "", url), maskSecrets(page.url(), [password]));
  return clean();
}

async function signIn(page: Page, instanceUrl: string, role: RoleConfig, creds: Credentials): Promise<LoginResult> {
  const recipe = Boolean(role.recipe?.length);
  try {
    if (recipe) await runRecipe(page, instanceUrl, role, creds);
    else await autoLogin(page, instanceUrl, role, creds);

    const problem = await waitUntilSignedIn(page, role, { formMustBeGone: !recipe });
    const finalUrl = scrub(page.url(), creds);
    if (problem) {
      const shown = await visibleErrorText(page);
      return { ok: false, error: scrub(`${problem}${shown ? `: ${shown}` : ""}`, creds), finalUrl };
    }
    await dismissConsent(page);
    return { ok: true, finalUrl: scrub(page.url(), creds), page };
  } catch (e) {
    return { ok: false, error: scrub((e as Error).message, creds), finalUrl: safeUrl(page, creds) };
  }
}

/** Empties every field that still holds the password. False when one could not be emptied. */
async function clearPassword(page: Page, password: string): Promise<boolean> {
  const holds = (el: Element, secret: string) => (el as HTMLInputElement).value === secret;
  let clean = true;
  for (const frame of page.frames()) {
    for (const input of await frame.locator("input").all()) {
      try {
        if (!(await input.evaluate(holds, password))) continue;
        if (await input.isVisible()) await input.fill("", { timeout: 2_000 });
        else await input.evaluate((el) => void ((el as HTMLInputElement).value = ""));
        if (await input.evaluate(holds, password)) clean = false;
      } catch {
        clean = false;
      }
    }
  }
  return clean;
}

async function runRecipe(page: Page, instanceUrl: string, role: RoleConfig, creds: Credentials): Promise<void> {
  const subst = (v: string) => v.replace(/\$USER\b/g, () => creds.username).replace(/\$PASSWORD\b/g, () => creds.password);
  for (const step of role.recipe ?? []) {
    switch (step.action) {
      case "goto":
        await page.goto(new URL(step.url, instanceUrl).toString(), { waitUntil: "domcontentloaded" });
        await dismissConsent(page);
        break;
      case "fill":
        await page.locator(step.selector).first().fill(subst(step.value));
        break;
      case "click":
        await page.locator(step.selector).first().click();
        break;
      case "press":
        await page.keyboard.press(step.key);
        break;
      case "waitForUrl":
        await page.waitForURL((u) => u.toString().includes(step.pattern), { timeout: 20_000 });
        break;
      case "waitForSelector":
        await page.locator(step.selector).first().waitFor({ timeout: 20_000 });
        break;
    }
  }
}

const passwordField = (scope: Page | Locator) => scope.locator('input[type="password"]').filter({ visible: true }).first();

const USER_FIELDS = [
  'input[autocomplete="username"]',
  'input[type="email"]',
  'input[name*="user" i]',
  'input[name*="mail" i]',
  'input[name*="login" i]',
  'input[type="text"]',
];
const SIGN_IN_LABEL = /^\s*(anmelden|einloggen|login|log in|sign in)\s*$/i;

async function autoLogin(page: Page, instanceUrl: string, role: RoleConfig, creds: Credentials): Promise<void> {
  const url = new URL(role.loginPath, instanceUrl).toString();
  await openLoginPage(page, url);
  if (!(await loginFormShown(page, role))) {
    // Still signed in as another role: some apps keep their session outside the cookies.
    await page.evaluate("localStorage.clear(); sessionStorage.clear()").catch(() => undefined);
    await openLoginPage(page, url);
    await passwordField(page).waitFor({ timeout: 15_000 });
  }

  const password = passwordField(page);
  const form = password.locator("xpath=ancestor::form[1]");
  const hasForm = (await form.count()) > 0;
  const username = (hasForm ? await firstVisible(USER_FIELDS.map((s) => form.locator(s))) : null) ?? (await firstVisible(USER_FIELDS.map((s) => page.locator(s))));
  if (!username) throw new Error("Could not find a username/email field on the login page");
  await username.fill(creds.username);
  await password.fill(creds.password);

  const submit = await firstVisible([
    // A button without a type submits as well, but it may be the one that shows the password.
    ...(hasForm ? [form.locator('button[type="submit"], input[type="submit"]'), form.getByRole("button", { name: SIGN_IN_LABEL }), form.locator("button:not([type])")] : []),
    page.getByRole("button", { name: SIGN_IN_LABEL }),
  ]);
  const clicked = submit ? await clickPastConsent(page, submit) : false;
  if (!clicked) await password.press("Enter", { timeout: 5_000 }).catch(() => undefined);
}

async function openLoginPage(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
  await dismissConsent(page);
}

/** False once the app has left the login page without showing a form, or shows none in time. */
async function loginFormShown(page: Page, role: RoleConfig): Promise<boolean> {
  const deadline = Date.now() + 15_000;
  let away = 0;
  while (Date.now() < deadline) {
    if (await passwordField(page).isVisible()) return true;
    away = onLoginPath(page.url(), role) === false ? away + 1 : 0;
    if (away > 10) return false;
    await page.waitForTimeout(300);
  }
  return false;
}

async function firstVisible(candidates: Locator[]): Promise<Locator | null> {
  for (const candidate of candidates) {
    const visible = candidate.filter({ visible: true }).first();
    if ((await visible.count()) > 0) return visible;
  }
  return null;
}

/** Clicks; when something lies over the button, closes a consent banner that came up late and tries again. */
async function clickPastConsent(page: Page, button: Locator): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await button.click({ timeout: 5_000 });
      return true;
    } catch {
      await dismissConsent(page);
    }
  }
  return false;
}

/** Labels that refuse what is not necessary. Never one that accepts. */
const NECESSARY = "(?:technisch )?(?:notwendige[ns]?|erforderliche[ns]?|essenzielle[ns]?|essentielle[ns]?)";
const REFUSE_LABEL = new RegExp(
  `^\\s*(?:(?:alle |cookies |alle cookies |optionale cookies )?ablehnen|nur ${NECESSARY}(?: cookies)?(?: (?:akzeptieren|erlauben|zulassen|verwenden))?|` +
    "(?:reject|decline)(?: all)?(?: cookies)?|(?:(?:accept|allow|use) )?only (?:strictly )?(?:necessary|essential)(?: cookies)?|(?:necessary|essential)(?: cookies)? only)\\s*$",
  "i",
);

/**
 * Closes a cookie or privacy banner with its most restrictive button. A plain "Ablehnen" can also
 * belong to the app (reject a request), so the button must sit in an overlay that is about consent.
 */
export async function dismissConsent(page: Page): Promise<void> {
  try {
    const buttons = page.getByRole("button", { name: REFUSE_LABEL }).filter({ visible: true });
    for (const button of await buttons.all()) {
      if (!(await button.evaluate(inConsentOverlay))) continue;
      await button.click({ timeout: 2_000 });
      await button.waitFor({ state: "hidden", timeout: 2_000 }).catch(() => undefined);
      return;
    }
  } catch {
    // No banner, or one that is just disappearing: the login goes on either way.
  }
}

/** Runs in the page. No inner functions: tsx wraps those in a helper the page does not have. */
const inConsentOverlay = (button: Element): boolean => {
  let about = false;
  let large = false;
  for (let el: Element | null = button; el && el !== document.body; el = el.parentElement ?? ((el.getRootNode() as ShadowRoot).host || null)) {
    const text = (el as HTMLElement).innerText ?? "";
    if (el.querySelector("main, nav")) return false;
    large ||= text.length > 4_000 || Boolean(el.querySelector("table"));
    about ||= /cookie|consent|einwillig|willige ein|datenschutz|privacy|tracking|dsgvo|gdpr/i.test(text);
    const banner = el.matches('dialog, [role="dialog"], [role="alertdialog"], [id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i]');
    // A long text or a table can be the banner's own cookie list, or the app itself in a positioned wrapper.
    if (about && (banner || (!large && ["fixed", "sticky", "absolute"].includes(getComputedStyle(el).position)))) return true;
  }
  return false;
};

const ONE_TIME_CODE = "The login asks for a one-time code";

/** What speaks against a finished login right now, or null. */
async function signInProblem(page: Page, role: RoleConfig, formMustBeGone: boolean): Promise<string | null> {
  if (await page.locator('input[autocomplete="one-time-code"]').filter({ visible: true }).count()) return ONE_TIME_CODE;
  if (await asksForCode(page, role)) return ONE_TIME_CODE;
  if (onLoginPath(page.url(), role) || (formMustBeGone && (await passwordField(page).isVisible()))) return "Still on the login page after submitting";
  if (role.successUrlContains && !page.url().includes(role.successUrlContains)) return `Login did not reach a URL containing "${role.successUrlContains}"`;
  return null;
}

const CODE_FIELD_NAME = /(?:^|[^a-z])(?:t?otp|2fa|mfa)(?:[^a-z]|$)/i;

/**
 * A code page without autocomplete="one-time-code": a field named like one, or, on the login page or
 * below it, nothing to fill in but short numbers. Elsewhere a short number may be the app's own field.
 */
async function asksForCode(page: Page, role: RoleConfig): Promise<boolean> {
  const fields = await page
    .locator('input:is(:not([type]), [type="text"], [type="tel"], [type="number"], [type="password"], [type="email"], [type="search"])')
    .filter({ visible: true })
    .evaluateAll((inputs) =>
      (inputs as HTMLInputElement[]).map((el) => ({
        name: `${el.name} ${el.id}`,
        shortNumber: el.maxLength > 0 && el.maxLength <= 8 && (el.inputMode === "numeric" || el.type === "tel" || el.type === "number" || el.pattern.includes("[0-9]") || el.pattern.includes("\\d")),
      })),
    );
  if (fields.some((f) => CODE_FIELD_NAME.test(f.name))) return true;
  const loginPath = pathOfLogin(role);
  return loginPath.length > 1 && new URL(page.url()).pathname.startsWith(loginPath) && fields.length > 0 && fields.every((f) => f.shortNumber);
}

/** Waits until the app has signed the role in. Returns what is wrong when it does not. */
async function waitUntilSignedIn(page: Page, role: RoleConfig, { formMustBeGone }: { formMustBeGone: boolean }): Promise<string | null> {
  const deadline = Date.now() + SIGN_IN_TIMEOUT_MS;
  // A page that is just being replaced by the next one cannot be read: nothing is decided yet.
  const check = () => signInProblem(page, role, formMustBeGone).catch((e: Error) => `The page after the login could not be read: ${e.message}`);
  for (;;) {
    let problem = await check();
    if (!problem) {
      // A form that is only replaced by a spinner, or a code page that is still loading, looks like success at first.
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
      await page.waitForTimeout(500);
      problem = await check();
      if (!problem) return null;
    }
    if (problem === ONE_TIME_CODE || Date.now() > deadline) return problem;
    await page.waitForTimeout(250);
  }
}

const pathOfLogin = (role: RoleConfig) => role.loginPath.replace(/[?#].*$/, "").replace(/\/+$/, "");

/** Whether the page is the login page. Null when the login lives at "/": then the path says nothing. */
function onLoginPath(url: string, role: RoleConfig): boolean | null {
  const loginPath = pathOfLogin(role);
  return loginPath.length > 1 ? new URL(url).pathname.replace(/\/+$/, "") === loginPath : null;
}

async function visibleErrorText(page: Page): Promise<string> {
  const candidates = page.locator('[role="alert"], .error, .alert, [class*="error" i], [data-testid*="error" i]').filter({ visible: true });
  const texts = new Set<string>();
  for (const candidate of (await candidates.all().catch(() => [])).slice(0, 3)) {
    const t = (await candidate.innerText().catch(() => "")).trim();
    if (t) texts.add(t.slice(0, 200));
  }
  return [...texts].join(" | ");
}

function scrub(text: string, { username, password }: Credentials): string {
  return hideEverywhere(hideEverywhere(text, password), username, "<user>");
}

function safeUrl(page: Page, creds: Credentials): string | undefined {
  try {
    return scrub(page.url(), creds);
  } catch {
    return undefined;
  }
}
