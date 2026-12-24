/**
 * Login against small local pages in a real headless Chromium.
 * Runs only when CLAUDIO_INTEGRATION=1 (needs a Chromium: bundled or CLAUDIO_CHROMIUM_PATH).
 */
import { createServer, type Server } from "node:http";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { RoleConfig } from "@claudio/core";
import { CaptureBuffer } from "../src/capture.js";
import { dismissConsent, loginWithRole } from "../src/login.js";

const enabled = process.env.CLAUDIO_INTEGRATION === "1";
const creds = { username: "anna@example.test", password: "geheim & sicher" };
const FIELDS = `<input name="email" type="email"><input name="password" type="password">`;

/** A single-page app: logs in with fetch-like delay and swaps the page without a navigation. */
const spa = (extra = "", { to = "/home", delayMs = 300 } = {}) => `<!doctype html><body>
<div id="app"><form id="login">${FIELDS}<div id="msg"></div><button type="submit">Anmelden</button></form></div>${extra}
<script>
document.getElementById("login").addEventListener("submit", (e) => {
  e.preventDefault();
  const data = new FormData(e.target);
  setTimeout(() => {
    if (data.get("password") !== ${JSON.stringify(creds.password)}) {
      document.getElementById("msg").innerHTML = '<span role="alert">Passwort ' + data.get("password") + ' ist falsch</span>';
      return;
    }
    history.pushState({}, "", ${JSON.stringify(to)});
    document.getElementById("app").innerHTML = "<h1>Start</h1>";
  }, ${delayMs});
});
</script></body>`;

/** Covers the whole page, like a consent dialog with a backdrop. Remembers in the title which button was pressed. */
const banner = (delayMs = 0) => `<script>
setTimeout(() => {
  document.body.insertAdjacentHTML("beforeend", '<div id="banner" style="position:fixed;inset:0;z-index:9;background:#0008"><p>Wir verwenden Cookies. Ich willige ein, dass meine Daten verarbeitet werden.</p><button type="button">Akzeptieren</button><button type="button">Ablehnen</button></div>');
  for (const b of document.querySelectorAll("#banner button")) b.onclick = () => { document.title = b.textContent; document.getElementById("banner").remove(); };
}, ${delayMs});
</script>`;

const PAGES: Record<string, string> = {
  "/login": spa(banner()),
  "/late-banner": spa(`<script>document.querySelector("[name=password]").addEventListener("input", () => {${/<script>([\s\S]*)<\/script>/.exec(banner())![1]}}, { once: true })</script>`),
  "/slow": spa("", { delayMs: 2500 }),
  "/": spa("", { to: "/" }),
  "/two-forms": `<!doctype html><body><form onsubmit="document.title='searched';return false"><input type="text" name="q"><button type="submit">Suchen</button></form>${spa().replace("<!doctype html><body>", "")}`,
  "/code": `<!doctype html><body><form onsubmit="this.outerHTML='<input autocomplete=one-time-code>';return false">${FIELDS}<button>Login</button></form></body>`,
  "/server-down": `<!doctype html><body><form onsubmit="document.getElementById('m').textContent='Server nicht erreichbar';return false">${FIELDS}<p id="m" role="alert"></p><button>Login</button></form></body>`,
  "/show-password": `<!doctype html><body><form action="/home">${FIELDS}<button onclick="event.preventDefault();document.querySelector('[name=password]').type='text'">Passwort anzeigen</button><button type="submit">Weiter</button></form></body>`,
  "/long-banner": spa(banner().replace("Ich willige", `${"Ein langer Text über Partner. ".repeat(200)}<table hidden><tr><td>_ga</td></tr></table> Ich willige`).replace('id="banner"', 'id="banner" role="dialog"')),
  "/two-factor": `<!doctype html><body><form action="/two-factor/code">${FIELDS}<button>Login</button></form></body>`,
  "/two-factor/code": `<!doctype html><body><form><input name="code" inputmode="numeric" maxlength="6"><button>Weiter</button></form></body>`,
  "/named-code": `<!doctype html><body><form action="/check">${FIELDS}<button>Login</button></form></body>`,
  "/check": `<!doctype html><body><form><input type="text" name="user_otp"><button>Weiter</button></form></body>`,
  "/area": `<!doctype html><body><form action="/area/trips">${FIELDS}<button>Login</button></form></body>`,
  "/area/trips": `<!doctype html><body><h1>Fahrten</h1><input type="search" name="q"><input name="zip" inputmode="numeric" maxlength="5"></body>`,
  // Loads the next page itself once the server has answered.
  "/reload": `<!doctype html><body><form onsubmit="event.preventDefault();fetch('/home').then(() => (location.href = '/home'))">${FIELDS}<button>Login</button></form></body>`,
  // The submit handler is missing, so the browser puts the fields into the address.
  "/plain": `<!doctype html><body><form>${FIELDS}<button>Login</button></form></body>`,
  "/home": "<!doctype html><body><h1>Start</h1></body>",
  "/requests": `<!doctype html><body><nav>Cookies</nav><main><p>Urlaub von Anna</p><button onclick="document.title='rejected'">Ablehnen</button></main></body>`,
};

describe.skipIf(!enabled)("login (integration)", () => {
  let server: Server;
  let browser: Browser;
  let context: BrowserContext;
  let instanceUrl: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const page = PAGES[new URL(req.url ?? "/", "http://x").pathname];
      res.statusCode = page ? 200 : 404;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(page ?? "nope");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    instanceUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CLAUDIO_CHROMIUM_PATH });
  }, 60_000);
  beforeEach(async () => {
    context = await browser.newContext();
  });
  afterEach(() => context.close());
  afterAll(async () => {
    await browser?.close();
    server?.close();
  });

  const role = (loginPath: string, over: Partial<RoleConfig> = {}): RoleConfig => ({ usernameEnv: "U", passwordEnv: "P", loginPath, hosts: [], ...over });
  const title = () => context.pages().at(-1)!.title();

  it("refuses the cookie banner over the form and signs in", async () => {
    const result = await loginWithRole(context, instanceUrl, role("/login"), creds);
    expect(result).toMatchObject({ ok: true, finalUrl: `${instanceUrl}/home` });
    expect(await title()).toBe("Ablehnen");
  }, 60_000);

  it("signs in when the banner appears only while the form is filled", async () => {
    expect(await loginWithRole(context, instanceUrl, role("/late-banner"), creds)).toMatchObject({ ok: true });
    expect(await title()).toBe("Ablehnen");
  }, 60_000);

  it("waits for a single-page app that changes the address late", async () => {
    expect(await loginWithRole(context, instanceUrl, role("/slow", { successUrlContains: "/home" }), creds)).toMatchObject({ ok: true, finalUrl: `${instanceUrl}/home` });
  }, 60_000);

  it("accepts a login page at the root path", async () => {
    expect(await loginWithRole(context, instanceUrl, role("/"), creds)).toMatchObject({ ok: true });
  }, 60_000);

  it("uses the button of the login form when the page has another form", async () => {
    expect(await loginWithRole(context, instanceUrl, role("/two-forms"), creds)).toMatchObject({ ok: true });
    expect(await title()).not.toBe("searched");
  }, 60_000);

  it("signs in while the app is just loading the next page", async () => {
    for (let run = 0; run < 8; run++) {
      expect(await loginWithRole(context, instanceUrl, role("/reload"), creds)).toMatchObject({ ok: true, finalUrl: `${instanceUrl}/home` });
    }
  }, 60_000);

  it.each([
    ["/plain", false],
    ["/show-password", true],
  ])("takes the password out of the address that a form without a method leaves (%s)", async (path, ok) => {
    const result = await loginWithRole(context, instanceUrl, role(path), creds);
    const page = context.pages().at(-1)!;
    expect(result).toMatchObject({ ok, finalUrl: expect.stringContaining("password=***") });
    expect(page.url()).toContain("password=***");
    expect(await page.evaluate(() => location.href)).toBe(page.url());
  }, 60_000);

  it("reports the app's message for a wrong password, without the credentials", async () => {
    const result = await loginWithRole(context, instanceUrl, role("/login"), { ...creds, password: "falsch-123" });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("Passwort *** ist falsch") });
    expect(JSON.stringify(result)).not.toMatch(/falsch-123|anna@/);
  }, 60_000);

  it("reports a one-time code at once", async () => {
    expect(await loginWithRole(context, instanceUrl, role("/code"), creds)).toMatchObject({ ok: false, error: expect.stringContaining("asks for a one-time code") });
  }, 60_000);

  it.each(["/two-factor", "/named-code"])("recognises a code page without the autocomplete hint (%s)", async (path) => {
    expect(await loginWithRole(context, instanceUrl, role(path), creds)).toMatchObject({ ok: false, error: expect.stringContaining("asks for a one-time code") });
  }, 60_000);

  it("takes an app below the login path for the app, also with a short number field", async () => {
    expect(await loginWithRole(context, instanceUrl, role("/area"), creds)).toMatchObject({ ok: true, finalUrl: expect.stringContaining("/area/trips") });
  }, 60_000);

  it("empties the password field after a failed login", async () => {
    expect(await loginWithRole(context, instanceUrl, role("/server-down"), creds)).toMatchObject({ ok: false, error: expect.stringContaining("Server nicht erreichbar") });
    const page = context.pages().at(-1)!;
    expect(new URL(page.url()).pathname).toBe("/server-down");
    expect(await page.locator("input").evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value))).toEqual([creds.username, ""]);
  }, 60_000);

  it("prefers the submit button to one that shows the password", async () => {
    expect(await loginWithRole(context, instanceUrl, role("/show-password"), creds)).toMatchObject({ ok: true, finalUrl: expect.stringContaining("/home") });
  }, 60_000);

  it("closes a banner with a long text and a cookie list", async () => {
    expect(await loginWithRole(context, instanceUrl, role("/long-banner"), creds)).toMatchObject({ ok: true });
    expect(await title()).toBe("Ablehnen");
  }, 60_000);

  it("closes the banner in a login recipe, too", async () => {
    const recipe: RoleConfig["recipe"] = [
      { action: "goto", url: "/login" },
      { action: "fill", selector: "[name=email]", value: "$USER" },
      { action: "fill", selector: "[name=password]", value: "$PASSWORD" },
      { action: "click", selector: "button[type=submit]" },
      { action: "waitForUrl", pattern: "/home" },
    ];
    expect(await loginWithRole(context, instanceUrl, role("/login", { recipe }), creds)).toMatchObject({ ok: true });
    expect(await title()).toBe("Ablehnen");
  }, 60_000);

  it("leaves a button of the app with the same label alone", async () => {
    const page = await context.newPage();
    await page.goto(`${instanceUrl}/requests`);
    await dismissConsent(page);
    expect(await page.title()).toBe("");
  }, 60_000);

  it("keeps the password out of the captured requests", async () => {
    const capture = new CaptureBuffer();
    capture.attach(context);
    capture.hideSecret(creds.password);
    const page = await context.newPage();
    await page.goto(`${instanceUrl}/login?password=${encodeURIComponent(creds.password)}&x=1`);
    await page.evaluate((password) => fetch("/api", { method: "POST", body: JSON.stringify({ password, note: "sicher" }) }), creds.password);
    const captured = JSON.stringify(capture.network);
    expect(captured).not.toContain("geheim");
    expect(captured).toContain("password=***&x=1");
    expect(captured).toContain("sicher");
  }, 60_000);

  it("recognises a password that a form encodes differently than an address", async () => {
    const secret = "Test123!(x)~'";
    const capture = new CaptureBuffer();
    capture.attach(context);
    capture.hideSecret(secret);
    const page = await context.newPage();
    await page.goto(`${instanceUrl}/home`);
    await page.evaluate((password) => fetch("/api", { method: "POST", body: new URLSearchParams({ password, stay: "1" }) }), secret);
    expect(capture.network.find((e) => e.url.endsWith("/api"))?.requestBody).toBe("password=***&stay=1");
  }, 60_000);
});
