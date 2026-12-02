import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createDefaultRexExec, discoverFleet, normalizeEndpoint, parseHostsFilter, type FleetHost,
} from "../src/update/fleet.ts";
import { UpdateError, type ExecResult, type RexExec } from "../src/update/types.ts";

// ---------------------------------------------------------------------------------------------------
// Fixtures

const LOCAL_HOST_ID = "5079365b-83a4-4afe-b216-486226dd7d43";
const AFK_HOST_ID = "fe17455a-d011-4e99-ac84-81e42caa5c90";
const CLAWD_HOST_ID = "11111111-2222-3333-4444-555555555555";

/** Real `rex hosts --json` from Mercury.local, 2026-12-01. */
const REAL_HOSTS = {
  home: {
    label: "",
    endpoint: "unix:///Users/jesse/Library/Application%20Support/rex/server.sock",
    this_machine: true,
    reached: true,
  },
  hosts: [
    {
      host: {
        id: "host:01a23514-81e3-7470-a439-46e45c613c6d",
        label: "afk",
        endpoints: ["https://rex-afk.tail6bbdcb.ts.net", "ssh://boundsj@afk"],
        host_id: AFK_HOST_ID,
        added_from: "Mercury.local",
        updated_at: "2026-12-02T04:49:17.860353Z",
      },
      from: "home",
      held: false,
    },
    {
      host: {
        id: "host:01a22969-4751-71ec-b640-368482c5dbee",
        label: "clawd",
        endpoints: [
          "https://rex-clawd-mac-mini.tail6bbdcb.ts.net",
          "ssh://clawd@clawds-mac-mini.tail6bbdcb.ts.net",
          "ssh://clawd@Clawds-Mac-mini.local",
        ],
        added_from: "Mercury.local",
        updated_at: "2026-11-29T22:44:01.28982Z",
      },
      from: "home",
      held: false,
    },
    {
      host: {
        endpoints: ["https://rex-clawd-mac-mini.tail6bbdcb.ts.net"],
        icon: "macmini",
        id: "host:9a2d92a6-0b51-42a8-9de4-a36bcad63814",
        label: "Clawd Mac Mini",
        updated_at: "2026-11-29T22:57:33.657685Z",
      },
      from: "home",
      held: false,
    },
    {
      host: {
        endpoints: ["https://rex-afk.tail6bbdcb.ts.net"],
        icon: "globe",
        id: "host:9e3db56c-2f6d-4da2-8f4d-7f6988182687",
        label: "rex-afk.tail6bbdcb.ts.net",
        updated_at: "2026-12-02T04:52:48.976368Z",
      },
      from: "home",
      held: false,
    },
  ],
  warnings: [],
};

function status(hostId: string | null, url: string | null = null): string {
  const tailscale = url ? { state: "running", dns_name: new URL(url).hostname, https: { state: "available", url } } : undefined;
  return JSON.stringify({ endpoint: "unix:///tmp/rex.sock", host_id: hostId, rex_version: "0.1.0-preview.25", tailscale });
}

const LOCAL_STATUS = status(LOCAL_HOST_ID, "https://rex-mercury.tail6bbdcb.ts.net");

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, aborted: false, durationMs: 1 });
const fail = (stderr: string, exitCode = 1): ExecResult => ({ exitCode, stdout: "", stderr, timedOut: false, aborted: false, durationMs: 1 });
const missing: ExecResult = {
  exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: false, transportError: "rex CLI not found on PATH", durationMs: 0,
};

/** Fake Rex: answers by joined args; unknown calls fail like an unknown `-S` host. Records every call. */
function fakeRex(answers: Record<string, ExecResult | (() => ExecResult)>): RexExec & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async runRex(args) {
      calls.push(args);
      const answer = answers[args.join(" ")];
      if (answer === undefined) return fail(`error: unknown host ${args[1] ?? ""}`);
      return typeof answer === "function" ? answer() : answer;
    },
  };
}

const LOCAL_KEY = "server status --json --autostart=false";
const remoteKey = (selector: string): string => `-S ${selector} server status --json --autostart=false`;
const probedSelectors = (rex: { calls: string[][] }): string[] => rex.calls.filter((c) => c[0] === "-S").map((c) => c[1]!);

function realFleetRex(overrides: Record<string, ExecResult | (() => ExecResult)> = {}) {
  return fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify(REAL_HOSTS)),
    [remoteKey("afk")]: ok(status(AFK_HOST_ID, "https://rex-afk.tail6bbdcb.ts.net")),
    [remoteKey("Clawd Mac Mini")]: ok(status(CLAWD_HOST_ID, "https://rex-clawd-mac-mini.tail6bbdcb.ts.net")),
    ...overrides,
  });
}

const byLabel = (hosts: FleetHost[], label: string): FleetHost => {
  const host = hosts.find((h) => h.label === label);
  assert.ok(host, `no host labeled ${label} in ${hosts.map((h) => h.label).join(", ")}`);
  return host;
};

// ---------------------------------------------------------------------------------------------------
// Flags and endpoints

test("parseHostsFilter splits commas and repeated flags, trimming names", () => {
  assert.deepEqual(parseHostsFilter(["afk, Clawd Mac Mini", "local"]), ["afk", "Clawd Mac Mini", "local"]);
});

test("parseHostsFilter rejects empty values with exit code 2", () => {
  for (const flags of [[""], ["afk,"], [" , "], ["afk,,clawd"], []]) {
    assert.throws(() => parseHostsFilter(flags), (e: unknown) => e instanceof UpdateError && e.exitCode === 2, JSON.stringify(flags));
  }
});

test("normalizeEndpoint lowercases scheme and host and drops credentials, query, fragment and trailing slash", () => {
  assert.equal(normalizeEndpoint("https://REX-AFK.tail6bbdcb.ts.net/"), "https://rex-afk.tail6bbdcb.ts.net");
  assert.equal(normalizeEndpoint("HTTPS://user:pw@Rex-Afk.tail6bbdcb.ts.net/?token=abc#x"), "https://rex-afk.tail6bbdcb.ts.net");
  assert.equal(normalizeEndpoint("ssh://clawd@Clawds-Mac-mini.local"), "ssh://clawds-mac-mini.local");
  assert.equal(normalizeEndpoint("ssh://clawd@clawds-mac-mini.local/"), "ssh://clawds-mac-mini.local");
  assert.equal(normalizeEndpoint("https://host:8443/rex/"), "https://host:8443/rex");
});

// ---------------------------------------------------------------------------------------------------
// Grouping and labels

test("real 4-entry rex hosts list collapses to local, Clawd Mac Mini and afk", async () => {
  const rex = realFleetRex();
  const { hosts, warnings } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury", "afk", "Clawd Mac Mini"]);
  assert.deepEqual(warnings, []);

  const local = hosts[0]!;
  assert.equal(local.isLocal, true);
  assert.equal(local.id, "local");
  assert.equal(local.hostId, LOCAL_HOST_ID);
  assert.equal(local.selector, null);
  assert.equal(local.reachable, true);
  for (const alias of ["local", "this", "Mercury"]) assert.ok(local.aliases.includes(alias), alias);

  const afk = byLabel(hosts, "afk");
  assert.equal(afk.id, AFK_HOST_ID);
  assert.equal(afk.hostId, AFK_HOST_ID);
  assert.equal(afk.selector, "afk");
  assert.equal(afk.reachable, true);
  assert.equal(afk.endpoint, "https://rex-afk.tail6bbdcb.ts.net");
  for (const alias of ["afk", "rex-afk.tail6bbdcb.ts.net"]) assert.ok(afk.aliases.includes(alias), alias);

  const clawd = byLabel(hosts, "Clawd Mac Mini");
  assert.equal(clawd.isLocal, false);
  assert.equal(clawd.selector, "Clawd Mac Mini");
  assert.equal(clawd.hostId, CLAWD_HOST_ID);
  assert.equal(clawd.id, CLAWD_HOST_ID, "id adopts the live host_id when Rex Settings had none");
  assert.equal(clawd.reachable, true);
  for (const alias of ["clawd", "Clawd Mac Mini", "clawds-mac-mini.local", "rex-clawd-mac-mini.tail6bbdcb.ts.net"]) {
    assert.ok(clawd.aliases.includes(alias), alias);
  }
  // One probe per remote host when the friendly label works.
  assert.deepEqual(probedSelectors(rex).sort(), ["Clawd Mac Mini", "afk"]);
});

test("entries sharing an endpoint but disagreeing on host_id are not merged and report a conflict", async () => {
  const hostsJson = {
    hosts: [
      { host: { label: "afk", endpoints: ["https://rex-afk.tail6bbdcb.ts.net", "ssh://afk"], host_id: AFK_HOST_ID } },
      { host: { label: "afk-old", endpoints: ["https://REX-AFK.tail6bbdcb.ts.net/"], host_id: "99999999-old" } },
    ],
    warnings: [],
  };
  const rex = fakeRex({ [LOCAL_KEY]: ok(LOCAL_STATUS), "hosts --json": ok(JSON.stringify(hostsJson)) });
  const { hosts, warnings } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.equal(hosts.length, 3);
  for (const label of ["afk", "afk-old"]) {
    const host = byLabel(hosts, label);
    assert.equal(host.reachable, false);
    assert.equal(host.unreachableReason, "host identity conflict");
    assert.match(host.conflictError ?? "", /different host IDs/);
  }
  assert.notEqual(byLabel(hosts, "afk").id, byLabel(hosts, "afk-old").id);
  assert.ok(warnings.some((w) => /different host IDs/.test(w)));
  assert.deepEqual(probedSelectors(rex), [], "conflicting hosts are never contacted");
});

test("a recycled endpoint answering with a different host_id is rejected as an identity mismatch", async () => {
  const imposter = ok(status("deadbeef-new-machine", "https://rex-afk.tail6bbdcb.ts.net"));
  const rex = realFleetRex({
    [remoteKey("afk")]: imposter,
    [remoteKey("rex-afk.tail6bbdcb.ts.net")]: imposter,
    [remoteKey("https://rex-afk.tail6bbdcb.ts.net")]: imposter,
    [remoteKey("ssh://boundsj@afk")]: imposter,
  });
  const { hosts, warnings } = await discoverFleet({ hosts: ["afk"] }, rex);
  assert.equal(hosts.length, 1);
  const afk = hosts[0]!;
  assert.equal(afk.reachable, false);
  assert.equal(afk.unreachableReason, "host identity mismatch (recycled endpoint)");
  assert.equal(afk.selector, null);
  assert.equal(afk.hostId, AFK_HOST_ID, "keeps the expected id, never adopts the imposter's");
  assert.ok(warnings.some((w) => w.includes("deadbeef-new-machine")));
});

test("a down friendly label falls back to a working SSH alias but keeps the friendly label", async () => {
  const rex = realFleetRex({
    [remoteKey("Clawd Mac Mini")]: fail("error: https://rex-clawd-mac-mini.tail6bbdcb.ts.net: connection refused"),
    [remoteKey("clawd")]: ok(status(CLAWD_HOST_ID)),
  });
  const { hosts } = await discoverFleet({ hosts: ["clawd"] }, rex);
  assert.equal(hosts.length, 1);
  const clawd = hosts[0]!;
  assert.equal(clawd.label, "Clawd Mac Mini");
  assert.equal(clawd.selector, "clawd");
  assert.equal(clawd.reachable, true);
  assert.equal(clawd.hostId, CLAWD_HOST_ID);
  assert.deepEqual(probedSelectors(rex), ["Clawd Mac Mini", "clawd"]);
});

test("a host whose every route fails is unreachable with a short, redacted reason", async () => {
  const rex = realFleetRex({
    [remoteKey("afk")]: fail("error: dial https://user:hunter2@rex-afk.tail6bbdcb.ts.net: connection refused\nstack..."),
  });
  // Every other candidate falls through to the fake's default "unknown host" failure.
  const { hosts } = await discoverFleet({ hosts: ["afk"] }, rex);
  const afk = hosts[0]!;
  assert.equal(afk.reachable, false);
  assert.ok(afk.unreachableReason);
  assert.doesNotMatch(afk.unreachableReason, /hunter2|\n/);
  assert.deepEqual(probedSelectors(rex), ["afk", "rex-afk.tail6bbdcb.ts.net", "https://rex-afk.tail6bbdcb.ts.net", "ssh://boundsj@afk"]);
});

// ---------------------------------------------------------------------------------------------------
// Self host

test("a self entry matching the local host_id folds onto the local host", async () => {
  const hostsJson = {
    hosts: [
      ...REAL_HOSTS.hosts,
      { host: { label: "self-ssh", endpoints: ["ssh://jesse@self-ssh.example"], host_id: LOCAL_HOST_ID } },
    ],
  };
  const rex = realFleetRex({ "hosts --json": ok(JSON.stringify(hostsJson)) });
  const { hosts } = await discoverFleet({ hosts: ["SELF-SSH", "this"], localLabel: "This Mac" }, rex);
  assert.equal(hosts.length, 1, "selected once");
  assert.equal(hosts[0]!.isLocal, true);
  assert.equal(hosts[0]!.label, "This Mac");
  assert.ok(hosts[0]!.aliases.includes("self-ssh"));
  assert.deepEqual(probedSelectors(rex), []);
});

test("a self entry matching the local Tailscale URL folds onto the local host", async () => {
  const hostsJson = {
    hosts: [...REAL_HOSTS.hosts, { host: { label: "Mercury Studio", icon: "macbook", endpoints: ["https://REX-MERCURY.tail6bbdcb.ts.net/"] } }],
  };
  const rex = realFleetRex({ "hosts --json": ok(JSON.stringify(hostsJson)) });
  const all = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(all.hosts.map((h) => h.label), ["Mercury", "afk", "Clawd Mac Mini"]);
  assert.ok(all.hosts[0]!.aliases.includes("Mercury Studio"));

  const only = await discoverFleet({ hosts: ["mercury studio"], localLabel: "Mercury" }, realFleetRex({ "hosts --json": ok(JSON.stringify(hostsJson)) }));
  assert.equal(only.hosts.length, 1);
  assert.equal(only.hosts[0]!.isLocal, true);
});

test("a remote entry that proves live to be this machine folds onto the local host", async () => {
  const hostsJson = { hosts: [{ host: { label: "me-over-ssh", endpoints: ["ssh://jesse@mercury.local"] } }] };
  const rex = fakeRex({
    [LOCAL_KEY]: ok(LOCAL_STATUS),
    "hosts --json": ok(JSON.stringify(hostsJson)),
    [remoteKey("me-over-ssh")]: ok(status(LOCAL_HOST_ID)),
  });
  const { hosts } = await discoverFleet({ hosts: ["me-over-ssh"], localLabel: "Mercury" }, rex);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0]!.isLocal, true);
  assert.ok(hosts[0]!.aliases.includes("me-over-ssh"));
});

// ---------------------------------------------------------------------------------------------------
// Selection

test("--hosts selects in requested order, deduped, case-insensitively by label or alias", async () => {
  const rex = realFleetRex();
  const { hosts } = await discoverFleet({ hosts: ["CLAWD", "afk", "Clawd Mac Mini", "local", "rex-afk.tail6bbdcb.ts.net"], localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Clawd Mac Mini", "afk", "Mercury"]);
});

test("--hosts filters before probing, so an unselected offline host is never contacted", async () => {
  const rex = realFleetRex({
    [remoteKey("Clawd Mac Mini")]: () => {
      throw new Error("offline host must not be probed");
    },
  });
  const { hosts } = await discoverFleet({ hosts: ["afk"] }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["afk"]);
  assert.deepEqual(probedSelectors(rex), ["afk"]);
});

test("--hosts with an unknown name fails with exit code 2 and lists available hosts", async () => {
  const rex = realFleetRex();
  await assert.rejects(discoverFleet({ hosts: ["afk", "nope"], localLabel: "Mercury" }, rex), (e: unknown) => {
    assert.ok(e instanceof UpdateError);
    assert.equal(e.exitCode, 2);
    assert.match(e.message, /nope/);
    assert.match(e.message, /Mercury, afk, Clawd Mac Mini/);
    return true;
  });
  assert.deepEqual(probedSelectors(rex), [], "nothing is probed when the filter is invalid");
});

test("--hosts with an empty value fails with exit code 2", async () => {
  await assert.rejects(discoverFleet({ hosts: ["afk,"] }, realFleetRex()), (e: unknown) => e instanceof UpdateError && e.exitCode === 2);
});

test("--local skips rex hosts entirely and returns only the local host", async () => {
  const rex = realFleetRex();
  const { hosts } = await discoverFleet({ localOnly: true, localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury"]);
  assert.equal(hosts[0]!.hostId, LOCAL_HOST_ID);
  assert.ok(!rex.calls.some((c) => c[0] === "hosts"));
  assert.deepEqual(probedSelectors(rex), []);
});

test("--local with --hosts is a usage error", async () => {
  await assert.rejects(discoverFleet({ localOnly: true, hosts: ["afk"] }, realFleetRex()), (e: unknown) => e instanceof UpdateError && e.exitCode === 2);
});

// ---------------------------------------------------------------------------------------------------
// Missing or broken Rex

test("missing rex CLI under --local still returns a usable local host", async () => {
  const rex = fakeRex({ [LOCAL_KEY]: missing });
  const { hosts, warnings } = await discoverFleet({ localOnly: true, localLabel: "Mercury" }, rex);
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0]!.isLocal, true);
  assert.equal(hosts[0]!.reachable, true);
  assert.equal(hosts[0]!.hostId, null);
  assert.deepEqual(warnings, []);
});

test("missing rex CLI in fleet mode returns the local host with clear warnings", async () => {
  const rex = fakeRex({ [LOCAL_KEY]: missing, "hosts --json": missing });
  const { hosts, warnings } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury"]);
  assert.ok(warnings.some((w) => /Could not list Rex hosts \(rex CLI not found on PATH\)/.test(w)), warnings.join("\n"));
});

test("missing rex CLI with a remote --hosts name fails cleanly with exit code 1", async () => {
  const rex = fakeRex({ [LOCAL_KEY]: missing, "hosts --json": missing });
  await assert.rejects(discoverFleet({ hosts: ["afk"], localLabel: "Mercury" }, rex), (e: unknown) => {
    assert.ok(e instanceof UpdateError);
    assert.equal(e.exitCode, 1);
    assert.match(e.message, /rex CLI not found/);
    return true;
  });
});

test("local server down still allows fleet discovery, without self folding", async () => {
  const rex = realFleetRex({ [LOCAL_KEY]: fail("error: Rex server is not running") });
  const { hosts, warnings } = await discoverFleet({ localLabel: "Mercury" }, rex);
  assert.deepEqual(hosts.map((h) => h.label), ["Mercury", "afk", "Clawd Mac Mini"]);
  assert.equal(hosts[0]!.hostId, null);
  assert.ok(warnings.some((w) => /local Rex server status \(Rex server is not running\)/.test(w)));
});

test("rex hosts warnings are passed through redacted", async () => {
  const rex = realFleetRex({
    "hosts --json": ok(JSON.stringify({ ...REAL_HOSTS, warnings: ["peer https://bob:s3cret@x.example unreachable"] })),
  });
  const { warnings } = await discoverFleet({}, rex);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0]!, /s3cret/);
});

test("an already aborted signal stops discovery before any Rex call", async () => {
  const rex = realFleetRex();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(discoverFleet({ signal: controller.signal }, rex));
  assert.equal(rex.calls.length, 0);
});

// ---------------------------------------------------------------------------------------------------
// Default runner

test("default runner reports a missing binary as a transport error", async () => {
  const exec = createDefaultRexExec({ bin: "rex-pack-definitely-not-installed" });
  const result = await exec.runRex(["version"]);
  assert.equal(result.exitCode, null);
  assert.match(result.transportError ?? "", /not found/);
});

test("default runner captures output and exit code", async () => {
  const exec = createDefaultRexExec({ bin: process.execPath });
  const result = await exec.runRex(["-e", "process.stdout.write('hi'); process.stderr.write('err'); process.exit(3)"]);
  assert.equal(result.exitCode, 3);
  assert.equal(result.stdout, "hi");
  assert.equal(result.stderr, "err");
  assert.equal(result.timedOut, false);
});

test("default runner gives the child no stdin", async () => {
  const exec = createDefaultRexExec({ bin: process.execPath });
  const result = await exec.runRex(["-e", "let n=0;process.stdin.on('data',d=>n+=d.length).on('end',()=>console.log(n))"], { timeoutMs: 5_000 });
  assert.equal(result.stdout.trim(), "0");
});

test("default runner enforces its timeout and honors abort", async () => {
  const exec = createDefaultRexExec({ bin: process.execPath });
  const timed = await exec.runRex(["-e", "setTimeout(() => {}, 60_000)"], { timeoutMs: 200 });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.exitCode, null);
  assert.ok(timed.durationMs < 5_000);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const aborted = await exec.runRex(["-e", "setTimeout(() => {}, 60_000)"], { timeoutMs: 30_000, signal: controller.signal });
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.exitCode, null);
});
