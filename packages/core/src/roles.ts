import type { RoleConfig } from "./schemas.js";

type BoundRole = { hosts?: readonly string[] | null };

/**
 * Host patterns a person typed: exact hosts or with * as wildcard (*.review.example.com).
 * Scheme and path are dropped; a port stays and then has to match, too. What cannot be a host
 * comes back in `invalid`: ignoring it silently would leave a role valid everywhere.
 */
export function parseHostPatterns(input: string): { patterns: string[]; invalid: string[] } {
  const patterns = new Set<string>();
  const invalid: string[] = [];
  for (const typed of input.split(/[\s,;]+/).filter(Boolean)) {
    const host = typed.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "");
    if (/^(?:localhost|(?=[^:]*[a-z0-9])[a-z0-9*-]+(?:\.[a-z0-9*-]+)+)(?::\d{1,5})?$/.test(host)) patterns.add(host);
    else invalid.push(typed);
  }
  return { patterns: [...patterns], invalid };
}

/** Not a regular expression: several wildcards in one would take seconds on a long host name. */
export function hostMatches(host: string, pattern: string): boolean {
  const name = host.toLowerCase();
  const parts = pattern.toLowerCase().split("*");
  const start = parts.shift()!;
  const end = parts.pop();
  if (end === undefined) return name === start;
  if (!name.startsWith(start) || !name.endsWith(end) || name.length < start.length + end.length) return false;

  const last = name.length - end.length;
  let at = start.length;
  for (const part of parts) {
    const found = name.indexOf(part, at);
    if (found < 0 || found + part.length > last) return false;
    at = found + part.length;
  }
  return true;
}

/** Whether the instance is one of these hosts, on any port unless the pattern names one. Without patterns, or with an address that is none: no. */
export function instanceMatches(instanceUrl: string, patterns?: readonly string[] | null): boolean {
  if (!patterns?.length || !URL.canParse(instanceUrl)) return false;
  const { hostname, protocol, port } = new URL(instanceUrl);
  const actualPort = port || (protocol === "http:" ? "80" : "443");
  return patterns.some((pattern) => {
    const [host, wantedPort] = pattern.split(":");
    return hostMatches(hostname, host!) && (!wantedPort || wantedPort === actualPort);
  });
}

/** Whether a role may be used on the instance: bound roles only on their hosts, the others everywhere. */
export function roleFitsInstance(role: BoundRole, instanceUrl: string): boolean {
  return !role.hosts?.length || instanceMatches(instanceUrl, role.hosts);
}

/** Roles ticked before a person chose any: all that are bound to the instance, else the first unbound one. */
export function preselectedRoles(roles: readonly ({ name: string } & BoundRole)[], instanceUrl: string): string[] {
  const bound = roles.filter((role) => instanceMatches(instanceUrl, role.hosts));
  return (bound.length ? bound : roles.filter((role) => !role.hosts?.length).slice(0, 1)).map((role) => role.name);
}

/**
 * The roles a run may log in with. Selected ones are never replaced by others: those that do not
 * fit the instance (or do not exist) come back in `dropped`. Without a selection, the roles bound
 * to the instance; only if there are none, the unbound ones.
 */
export function rolesForInstance(
  roles: Record<string, RoleConfig>,
  instanceUrl: string,
  selected: readonly string[] = [],
): { roles: Record<string, RoleConfig>; dropped: string[] } {
  const entries = Object.entries(roles);
  if (selected.length) {
    const fitting = entries.filter(([name, role]) => selected.includes(name) && roleFitsInstance(role, instanceUrl));
    return { roles: Object.fromEntries(fitting), dropped: selected.filter((name) => !fitting.some(([n]) => n === name)) };
  }
  const bound = entries.filter(([, role]) => instanceMatches(instanceUrl, role.hosts));
  return { roles: Object.fromEntries(bound.length ? bound : entries.filter(([, role]) => !role.hosts?.length)), dropped: [] };
}
