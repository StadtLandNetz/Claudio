import { describe, expect, it } from "vitest";
import { hostMatches, instanceMatches, parseHostPatterns, preselectedRoles, roleFitsInstance, rolesForInstance, type RoleConfig } from "../src/index.js";

const role = (hosts: string[] = []): RoleConfig => ({ usernameEnv: "U", passwordEnv: "P", loginPath: "/login", hosts }) as RoleConfig;
const PREVIEW = "https://pr-12.preview.example.com/app";

describe("host patterns", () => {
  it("keeps host and port of an address and names what is no host", () => {
    expect(parseHostPatterns("https://App.example.com:8443/login?x=1, *.preview.example.com; localhost\n*.preview.example.com")).toEqual({
      patterns: ["app.example.com:8443", "*.preview.example.com", "localhost"],
      invalid: [],
    });
    expect(parseHostPatterns("* *.* preview exa_mple.com")).toEqual({ patterns: [], invalid: ["*", "*.*", "preview", "exa_mple.com"] });
    expect(parseHostPatterns("  ")).toEqual({ patterns: [], invalid: [] });
    // The host would be the user name.
    expect(parseHostPatterns("https://claudio.test:pw@preview.example.com app.example.com:x")).toEqual({
      patterns: [],
      invalid: ["https://claudio.test:pw@preview.example.com", "app.example.com:x"],
    });
  });

  it("matches the whole host", () => {
    expect(hostMatches("PR-12.preview.example.com", "*.preview.example.com")).toBe(true);
    expect(hostMatches("preview.example.com", "*.preview.example.com")).toBe(false);
    expect(hostMatches("preview.example.com.evil.test", "*.example.com")).toBe(false);
    expect(hostMatches("appXexample.com", "app.example.com")).toBe(false);
    expect(hostMatches("pr-12.eu.example.com", "pr-*.*.example.com")).toBe(true);
    expect(hostMatches("a.example.com", "a.*.example.com")).toBe(false);
    expect(hostMatches("ab.c", "ab*b.c")).toBe(false);
  });

  it("compares a pattern of many wildcards at once", () => {
    const start = performance.now();
    expect(hostMatches("a".repeat(250), "*a*a*a*a*a*a*.b")).toBe(false);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("needs a pattern and a readable address to match an instance", () => {
    expect(instanceMatches(PREVIEW, ["*.preview.example.com"])).toBe(true);
    expect(instanceMatches(PREVIEW, [])).toBe(false);
    expect(instanceMatches(PREVIEW, null)).toBe(false);
    expect(instanceMatches("pr-12", ["*.preview.example.com"])).toBe(false);
  });

  it("compares the port only when the pattern names one", () => {
    const test = parseHostPatterns("https://app.example.com:8443").patterns;
    expect(instanceMatches("https://app.example.com:8443/trips", test)).toBe(true);
    expect(instanceMatches("https://app.example.com", test)).toBe(false);
    expect(instanceMatches("https://app.example.com:8443", ["app.example.com"])).toBe(true);
    expect(instanceMatches("https://app.example.com", ["app.example.com:443"])).toBe(true);
    expect(instanceMatches("http://app.example.com", ["*.example.com:80"])).toBe(true);
  });

  it("lets only unbound roles in when the address is unreadable", () => {
    expect(roleFitsInstance(role(), "nonsense")).toBe(true);
    expect(roleFitsInstance(role(["*.example.com"]), "nonsense")).toBe(false);
  });
});

describe("roles for an instance", () => {
  const roles = { live: role(), planner: role(["*.preview.example.com"]), billing: role(["*.preview.example.com"]), staging: role(["staging.example.com"]) };
  const names = (r: { roles: Record<string, RoleConfig> }) => Object.keys(r.roles);

  it("offers all bound roles that fit, and unbound ones only without a bound one", () => {
    expect(names(rolesForInstance(roles, PREVIEW))).toEqual(["planner", "billing"]);
    expect(names(rolesForInstance(roles, "https://other.example.com"))).toEqual(["live"]);
  });

  it("never replaces a selected role by another", () => {
    expect(rolesForInstance(roles, PREVIEW, ["staging"])).toEqual({ roles: {}, dropped: ["staging"] });
    expect(rolesForInstance(roles, PREVIEW, ["gone"])).toEqual({ roles: {}, dropped: ["gone"] });
    const mixed = rolesForInstance(roles, PREVIEW, ["live", "planner", "staging"]);
    expect([names(mixed), mixed.dropped]).toEqual([["live", "planner"], ["staging"]]);
  });

  it("preselects the bound roles, else the first unbound one", () => {
    const list = Object.entries(roles).map(([name, r]) => ({ name, hosts: r.hosts }));
    expect(preselectedRoles(list, PREVIEW)).toEqual(["planner", "billing"]);
    expect(preselectedRoles([...list, { name: "second", hosts: null }], "https://other.example.com")).toEqual(["live"]);
    expect(preselectedRoles(list, "")).toEqual(["live"]);
  });
});
