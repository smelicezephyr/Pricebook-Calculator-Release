import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const APP_ROOT = path.resolve(import.meta.dirname, "..");

const PROHIBITED_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "inherited corporate brand name (Z)", regex: /\bzephyr/i },
  { label: "inherited affiliate brand (MB)", regex: /\bbonsby\b/i },
  { label: "inherited affiliate brand (IAQM)", regex: /\bindoor\s+air\s+quality\s+medics\b/i },
  { label: "inherited affiliate brand (DHC)", regex: /\bdegree\s+heating\b/i },
  { label: "inherited affiliate brand (SKD)", regex: /\bstephen\s+k\.?\s*denny\b/i },
  { label: "inherited affiliate brand (PSI)", regex: /\bplumbing\s+systems\s+inc\b/i },
  { label: "inherited affiliate brand (CN)", regex: /\bcooper\s*(&|and)\s*newby\b/i },
  { label: "inherited affiliate brand (BV)", regex: /\bblue\s+valley\b/i },
];

const IGNORED_DIRS = new Set(["node_modules", ".git", ".local"]);
const SCANNABLE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".html", ".css", ".md", ".sql", ".svg", ".txt", ".env", ".toml",
]);

function collectFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile()) {
      // Skip this validator file itself
      if (path.resolve(full) === path.resolve(import.meta.filename)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (SCANNABLE_EXTS.has(ext)) {
        out.push(full);
      }
    }
  }
  return out;
}

test("Commercial product identity check: no prohibited inherited corporate identifiers in source, assets, docs, or dist bundles", () => {
  const files = collectFiles(APP_ROOT);
  assert.ok(files.length > 20, "Expected to scan commercial application files");

  const violations: Array<{ file: string; category: string }> = [];
  for (const filePath of files) {
    const content = fs.readFileSync(filePath, "utf8");
    const relPath = path.relative(APP_ROOT, filePath);
    for (const rule of PROHIBITED_PATTERNS) {
      if (rule.regex.test(content)) {
        violations.push({ file: relPath, category: rule.label });
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found prohibited inherited corporate identifiers (redacted): ${JSON.stringify(violations)}`,
  );
});
