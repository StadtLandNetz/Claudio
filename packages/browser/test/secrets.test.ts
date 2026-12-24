import { describe, expect, it } from "vitest";
import { maskSecrets } from "../src/secrets.js";

const SECRET = 'Ge"heim 4711!';
const mask = (text: string) => maskSecrets(text, [SECRET]);

describe("maskSecrets", () => {
  it.each(["&x=1", "\n- Page Title: Login", ")", "#top", '"', "'", " ", ""])("masks a password in an address, whatever follows (%j)", (after) => {
    for (const form of ["Ge%22heim%204711!", "Ge%22heim+4711%21"]) expect(mask(`https://x.test/login?password=${form}${after}`)).toBe(`https://x.test/login?password=***${after}`);
  });

  it("masks a password in JSON, also inside a string of the JSON", () => {
    const query = `mutation { login(password: ${JSON.stringify(SECRET)}) }`;
    expect(mask(JSON.stringify({ password: SECRET }))).toBe('{"password":"***"}');
    expect(mask(JSON.stringify({ query }))).toBe(JSON.stringify({ query: 'mutation { login(password: "***") }' }));
    expect(mask(JSON.stringify({ body: JSON.stringify({ query }) }))).not.toContain("heim");
  });

  it("leaves the same word alone where it is part of something else", () => {
    const text = "Die demo-Fahrt: https://demo.example.test/demo?view=demos, demo";
    expect(maskSecrets(text, ["demo"])).toBe(text);
  });
});
