import { describe, expect, it } from "vitest";
import { Octokit } from "octokit";
import { GithubForge } from "../src/github/forge.js";

/** A GitHub that answers for one collaborator name each: with a permission, or with an error status. */
function forgeWith(answers: Record<string, string | number>): GithubForge {
  const fetcher = async (url: string | URL | Request) => {
    const login = /\/repos\/o\/r\/collaborators\/([^/]+)\/permission$/.exec(new URL(String(url)).pathname)?.[1] ?? "";
    const answer = answers[login] ?? 404;
    const body = typeof answer === "string" ? { permission: answer } : { message: "error" };
    return new Response(JSON.stringify(body), { status: typeof answer === "string" ? 200 : answer, headers: { "content-type": "application/json" } });
  };
  return new GithubForge(new Octokit({ auth: "t", request: { fetch: fetcher }, retry: { enabled: false } }), "user", async () => "t");
}

describe("GitHub client", () => {
  it("reads the role of somebody else; a stranger has none and an unanswered question is an error", async () => {
    const forge = forgeWith({ anna: "write", chef: "admin", gast: "read", fremd: "none", kaputt: 403 });
    const level = (login: string) => forge.getUserAccessLevel({ fullName: "o/r" }, { login });
    expect(await Promise.all(["anna", "chef", "gast", "fremd", "unbekannt"].map(level))).toEqual(["write", "admin", "read", "none", "none"]);
    await expect(level("kaputt")).rejects.toThrow();
  });
});
