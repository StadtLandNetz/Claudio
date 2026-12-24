/**
 * Integration test for the Playwright driver against a throwaway local app.
 * Runs only when CLAUDIO_INTEGRATION=1 (needs a Chromium: bundled or CLAUDIO_CHROMIUM_PATH).
 */
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlaywrightDriver } from "../src/playwright-driver.js";
import { RunStore } from "../src/run-store.js";
import { encodings } from "../src/secrets.js";
import { buildTraceIndex, readZipEntry } from "../src/trace/index.js";
import { createClaudioTools, type ClaudioTool } from "../src/tools/definitions.js";
import type { DriverSession } from "../src/driver.js";

const PASSWORD = "Geheim-4711!";
const enabled = process.env.CLAUDIO_INTEGRATION === "1";

describe.skipIf(!enabled)("PlaywrightDriver (integration)", () => {
  let server: Server;
  let instanceUrl: string;
  let session: DriverSession;
  let runDir: string;
  let tools: Record<string, ClaudioTool<any>>;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/login" && req.method === "GET") {
        res.setHeader("content-type", "text/html");
        res.end(`<form method="post" action="/login"><input name="email" type="email"><input name="password" type="password"><button type="submit">Login</button></form>`);
      } else if (url.pathname === "/login" && req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const p = new URLSearchParams(body);
          if (p.get("email") === "u@test" && p.get("password") === PASSWORD) {
            res.statusCode = 302;
            res.setHeader("location", "/dashboard");
            res.end();
          } else {
            res.setHeader("content-type", "text/html");
            res.end(`<div role="alert">Falsche Zugangsdaten</div><form method="post"><input name="email" type="email"><input name="password" type="password"><button>Login</button></form>`);
          }
        });
      } else if (url.pathname === "/plain") {
        // Sends the login as multipart and logs it, then the form goes into the address: it has no method.
        res.setHeader("content-type", "text/html");
        res.end(`<form onsubmit="const f = new FormData(this); console.log('sent', Object.fromEntries(f)); fetch('/api/login', { method: 'POST', body: f, keepalive: true })"><input name="email" type="email"><input name="password" type="password"><button>Login</button></form>`);
      } else if (url.pathname === "/dashboard") {
        res.setHeader("content-type", "text/html");
        res.end(`<h1>Dashboard</h1><script>fetch('/api/broken'); console.error('boom');</script>`);
      } else if (url.pathname === "/api/broken") {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: "kaputt" }));
      } else {
        res.statusCode = 404;
        res.end("nope");
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    instanceUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    runDir = mkdtempSync(join(tmpdir(), "claudio-it-"));
    session = await new PlaywrightDriver().start({ runDir, instanceUrl, headed: false });
    process.env.IT_USER = "u@test";
    process.env.IT_PASS = PASSWORD;
    process.env.IT_BAD = "Falsch-0815!";
    const store = new RunStore(runDir);
    tools = Object.fromEntries(
      createClaudioTools({
        runDir,
        store,
        attachment: session.attachment,
        instanceUrl,
        driver: "playwright",
        roles: {
          admin: { usernameEnv: "IT_USER", passwordEnv: "IT_PASS", loginPath: "/login", successUrlContains: "/dashboard" },
          plain: { usernameEnv: "IT_USER", passwordEnv: "IT_PASS", loginPath: "/plain" },
          wrong: { usernameEnv: "IT_USER", passwordEnv: "IT_BAD", loginPath: "/login" },
        },
      }).map((t) => [t.name, t]),
    );
  }, 60_000);

  afterAll(async () => {
    await session?.close();
    server?.close();
  });

  it("logs in with the adaptive heuristic and captures evidence, console and network", async () => {
    expect(await tools.login_as!.handler({ role: "admin" })).toMatch(/Logged in as "admin"/);
    await new Promise((r) => setTimeout(r, 800));
    expect(await tools.capture_evidence!.handler({ label: "Dashboard" })).toMatch(/Evidence E1 captured/);
    expect(await tools.get_console!.handler({ level: "error", limit: 10 })).toMatch(/boom/);
    expect(await tools.get_network!.handler({ onlyErrors: true, onlyApi: true, limit: 10, includeBodies: true })).toMatch(/api\/broken → 500/);
  }, 60_000);

  it("reports a failed login without leaking credentials", async () => {
    const msg = await tools.login_as!.handler({ role: "wrong" });
    expect(msg).toMatch(/failed/);
    expect(msg).toMatch(/Falsche Zugangsdaten/);
    expect(msg).not.toContain("Falsch-0815");
  }, 60_000);

  it("keeps the password of a login form without a method out of everything the agent reads", async () => {
    const said = [
      await tools.login_as!.handler({ role: "plain" }),
      await tools.capture_evidence!.handler({ label: "Login" }),
      await tools.get_network!.handler({ onlyErrors: false, onlyApi: true, limit: 40, includeBodies: true }),
      await tools.get_console!.handler({ level: "all", limit: 40 }),
    ].join("\n");
    expect(said).toContain("/api/login");
    expect(said).toContain("[log] sent");
    for (const form of encodings(PASSWORD)) expect(said).not.toContain(form);
  }, 60_000);

  it("writes console, network and trace files on close", async () => {
    await session.close();
    expect(existsSync(join(runDir, "console.json"))).toBe(true);
    expect(existsSync(join(runDir, "network.json"))).toBe(true);
    expect(readdirSync(runDir).filter((name) => name.startsWith("trace"))).toEqual(["trace.zip"]);
    for (const name of ["console.json", "network.json", "evidence.json"]) {
      const content = readFileSync(join(runDir, name), "utf8");
      for (const form of encodings(PASSWORD)) expect(content, name).not.toContain(form);
    }
  }, 60_000);

  it("keeps the passwords out of the trace, which still shows what came after the logins", async () => {
    const { dir, index } = (await buildTraceIndex(join(runDir, "trace.zip"), null))!;
    expect([...dir.entries.keys()].filter((name) => name.endsWith(".trace")).length).toBeGreaterThan(1);
    for (const name of dir.entries.keys()) {
      const content = (await readZipEntry(dir, name))!.toString("latin1");
      for (const secret of [PASSWORD, "Falsch-0815!"]) for (const form of encodings(secret)) expect(content, name).not.toContain(form);
    }
    expect(index.navigations.map((n) => new URL(n.url).pathname)).toContain("/dashboard");
    expect(index.frames.length).toBeGreaterThan(0);
  }, 60_000);
});
