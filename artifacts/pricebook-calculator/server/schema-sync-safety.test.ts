/**
 * Keeps automatic and manual schema synchronization from returning. Database-free:
 * static file scans, mocked targets, a stubbed pnpm, and a local listener that only counts
 * connections. Run alone with `pnpm run test:schema-safety`; also part of the regression suite.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { assertSchemaPushTarget } from "./testDbGuard";

const APP = path.resolve(import.meta.dirname, "..");
const ROOT = path.resolve(APP, "../..");
const read = (p: string) => fs.readFileSync(p, "utf8");

const UNSAFE = [
  /drizzle-kit["'`,\s]+(?:push|migrate|drop|up)\b/,
  /\bdb:push\b/,
  /\bpush-force\b/,
  /\bpnpm\b[^\n]*(?:--filter|-F)[=\s]+\S*db\S*\s+(?:run\s+)?push\b/,
  /\b(?:pnpm|npm|yarn)\b[^\n]*\brun\s+push\b/,
];
// Hooks and launch configuration may not run any database tooling at all.
const HOOK_FORBIDDEN = /drizzle|psql|pg_restore|\bpush\b|migrat/i;
// The one legitimate push: the regression runner against its own disposable template database.
const ALLOWED = new Set([path.join(APP, "script/run-regression-tests.ts")]);

function walk(dir: string, keep: (file: string) => boolean, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", ".git", ".local", ".cache", ".config", "attached_assets"].includes(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, keep, out);
    else if (keep(full)) out.push(full);
  }
  return out;
}

const automationFiles = () =>
  walk(ROOT, (f) => {
    const rel = path.relative(ROOT, f);
    if (/\.test\.[cm]?tsx?$/.test(rel) || ALLOWED.has(f)) return false;
    return (
      /(^|\/)(package\.json|artifact\.toml|\.replit|Procfile|Makefile)$/.test(rel) ||
      /\.(sh|yml|yaml)$/.test(rel) && !rel.endsWith("pnpm-lock.yaml") ||
      /(^|\/)(script|scripts|server)\/.*\.[cm]?[jt]s$/.test(rel) ||
      /(^|\/)(build\.mjs|[^/]+\.config\.[cm]?[jt]s)$/.test(rel)
    );
  });

test("no automation, package script, or workflow contains a schema push", () => {
  const files = automationFiles();
  for (const required of [".replit", "scripts/post-merge.sh", "package.json", "lib/db/package.json"]) {
    assert.ok(files.includes(path.join(ROOT, required)), `scan must cover ${required}`);
  }
  const hits = files.flatMap((f) => {
    const text = read(f);
    return UNSAFE.filter((re) => re.test(text)).map((re) => `${path.relative(ROOT, f)} matches ${re}`);
  });
  assert.deepEqual(hits, []);
});

test("the detector catches the removed and equivalent commands", () => {
  for (const bad of [
    "pnpm --filter db push",
    "pnpm --filter @workspace/db run push-force",
    "drizzle-kit push --force",
    'spawn("pnpm", ["exec", "drizzle-kit", "push"])',
    "pnpm run db:push",
  ]) {
    assert.ok(UNSAFE.some((re) => re.test(bad)), bad);
  }
});

const commands = (file: string) =>
  read(file).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

test("post-merge hook only installs dependencies (executed with a stubbed pnpm)", () => {
  const hook = path.join(ROOT, "scripts/post-merge.sh");
  // Assert the content BEFORE executing anything.
  assert.deepEqual(commands(hook), ["set -e", "pnpm install --frozen-lockfile"]);
  assert.match(read(path.join(ROOT, ".replit")), /\[postMerge\]\s*\npath = "scripts\/post-merge\.sh"/);
  for (const line of read(path.join(ROOT, ".replit")).split("\n")) {
    if (/^\s*(args|run|build|postBuild)\b/.test(line)) assert.doesNotMatch(line, HOOK_FORBIDDEN);
  }

  const stub = fs.mkdtempSync(path.join(os.tmpdir(), "post-merge-"));
  try {
    const log = path.join(stub, "calls");
    fs.writeFileSync(path.join(stub, "pnpm"), `#!/bin/sh\necho "$@" >> "${log}"\n`, { mode: 0o755 });
    execFileSync("bash", [hook], { env: { PATH: `${stub}:${process.env.PATH}` }, stdio: "pipe" });
    assert.equal(read(log), "install --frozen-lockfile\n");
  } finally {
    fs.rmSync(stub, { recursive: true, force: true });
  }
});

test("the only remaining push is confined to the isolated disposable environment", () => {
  const runner = read(path.join(APP, "script/run-regression-tests.ts"));
  assert.equal(runner.match(/"drizzle-kit", "push"/g)?.length, 1);
  assert.match(runner, /buildIsolatedTestEnv\(\{\s*runId: params\.runId,\s*databaseUrl: params\.tplDbUrl/);
  assert.match(read(path.join(APP, "drizzle.config.ts")), /^assertSchemaPushTarget\(process\.env\.DATABASE_URL\);$/m);
  assert.match(read(path.join(ROOT, "lib/db/drizzle.config.ts")), /^throw new Error/m);
});

const RUN = "abcdef123456";
const disposableUrl = `postgresql://pbc_test_role_${RUN}:x@helium:5432/pbc_test_${RUN}_tpl?sslmode=disable`;
const markers = { PBC_TEST_DB_ISOLATED: "1", PBC_TEST_RUN_ID: RUN } as NodeJS.ProcessEnv;

test("persistent, unknown, and ambiguous targets are rejected (mocked)", () => {
  assert.doesNotThrow(() => assertSchemaPushTarget(disposableUrl, markers));
  const rejected: Array<[string, string | undefined, NodeJS.ProcessEnv]> = [
    ["missing URL", undefined, { ...markers, DATABASE_URL: disposableUrl }],
    ["persistent development", "postgresql://postgres:x@helium:5432/heliumdb", {}],
    ["persistent development with markers", "postgresql://postgres:x@helium:5432/heliumdb", markers],
    ["production host", "postgresql://u:x@db.example.invalid:5432/neondb", { NODE_ENV: "production" }],
    ["unrecognized host", disposableUrl.replace("@helium", "@other.invalid"), markers],
    ["name alone", disposableUrl, {}],
    ["NODE_ENV alone", disposableUrl, { NODE_ENV: "test" }],
    ["boolean flag alone", disposableUrl, { PBC_TEST_DB_ISOLATED: "1" }],
    ["persistent role on disposable name", disposableUrl.replace(`pbc_test_role_${RUN}`, "postgres"), markers],
    ["other run's database", disposableUrl.replace(`pbc_test_${RUN}_tpl`, "pbc_test_zzzzzz999999_tpl"), markers],
    ["redirect override", disposableUrl, { ...markers, PGHOST: "helium" }],
    ["deployment", disposableUrl, { ...markers, REPLIT_DEPLOYMENT: "1" }],
  ];
  for (const [label, url, env] of rejected) {
    assert.throws(() => assertSchemaPushTarget(url, env), /SCHEMA_PUSH_BLOCKED/, label);
  }
});

test("drizzle-kit push is refused before it opens any connection", async () => {
  let connections = 0;
  const listener = net.createServer((socket) => { connections++; socket.destroy(); });
  await new Promise<void>((r) => listener.listen(0, "127.0.0.1", r));
  const { port } = listener.address() as net.AddressInfo;
  // Even if the guard regressed, the only reachable target is this local listener.
  const target = `postgresql://u:x@127.0.0.1:${port}/heliumdb`;
  const bin = path.join(APP, "node_modules/drizzle-kit/bin.cjs");
  try {
    for (const [cwd, args] of [
      [APP, ["push"]],
      [APP, ["push", "--force"]],
      [path.join(ROOT, "lib/db"), ["push", "--force", "--config", "./drizzle.config.ts"]],
    ] as const) {
      const result = await new Promise<{ code: number | null; output: string }>((resolve) => {
        const child = spawn(process.execPath, [bin, ...args], {
          cwd,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: target },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 60_000,
        });
        let output = "";
        child.stdout.on("data", (d) => (output += d));
        child.stderr.on("data", (d) => (output += d));
        child.on("close", (code) => resolve({ code, output }));
      });
      assert.match(result.output, /SCHEMA_PUSH_BLOCKED|drizzle-kit is disabled/);
      assert.notEqual(result.code, 0);
    }
    assert.equal(connections, 0);
  } finally {
    await new Promise<void>((r) => listener.close(() => r()));
  }
});
