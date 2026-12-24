/** The ways a browser writes a value into addresses and forms: raw, percent-encoded, form-encoded. */
export function encodings(secret: string): string[] {
  const percent = encodeURIComponent(secret);
  return [...new Set([secret, percent, percent.replace(/%20/g, "+"), new URLSearchParams({ v: secret }).toString().slice(2)])];
}

/** Replaces a secret wherever it stands, also inside a longer word. */
export function hideEverywhere(text: string, secret: string, by = "***"): string {
  return encodings(secret).reduce((out, form) => out.split(form).join(by), text);
}

/** What can follow a value in an address, a form body or a text that quotes one. */
const VALUE_END = /^(?:$|[&#\s"'`()<>\],;\\])/;
const insideJsonString = (text: string) => JSON.stringify(text).slice(1, -1);

/** Replaces passwords where they stand as a whole value: a password can also be an ordinary word of the app. */
export function maskSecrets(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const secret of secrets) {
    let quoted = JSON.stringify(secret);
    let hidden = '"***"';
    // A JSON string can hold JSON or a GraphQL query again, with its quotes escaped.
    for (let depth = 0; depth < 3; depth++) {
      out = out.split(quoted).join(hidden);
      [quoted, hidden] = [insideJsonString(quoted), insideJsonString(hidden)];
    }
    for (const form of encodings(secret)) {
      out = out.split(`=${form}`).reduce((before, after) => `${before}=${VALUE_END.test(after) ? "***" : form}${after}`);
    }
    // A field in a snapshot of Playwright MCP: `- textbox "Password" [ref=e4]: …`
    out = out.replaceAll(`]: ${secret}\n`, "]: ***\n");
    if (out.endsWith(`]: ${secret}`)) out = `${out.slice(0, -secret.length)}***`;
  }
  return out;
}

/** The same value with every text in it masked. */
export function maskDeep(value: unknown, mask: (text: string) => string): unknown {
  if (typeof value === "string") return mask(value);
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, mask));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, mask)]));
  return value;
}
