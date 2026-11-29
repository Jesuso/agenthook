// Guards against dead file-path references left behind by a move (#911): comments and docs name
// files that coding agents and people navigate by; a stale one costs a failed read and a search.
// Scans comments/JSDoc in src/, bin/, ui/src/, test/*.js plus prose in docs/internals/*.md and
// CLAUDE.md for path-shaped tokens and fails when the named file does not exist on disk.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";

const __dirname = join(fileURLToPath(import.meta.url), "..");
const ROOT = join(__dirname, "..");

/**
 * Deliberately fictional paths that will never exist on disk — test fixtures and example paths,
 * not forgotten moves. A path that used to exist and got renamed does NOT belong here: fix the
 * reference instead. Keyed by the file the fictional path appears in; one reason each.
 */
const ALLOWLIST = new Set([
  // src/overlap.js's pathsOverlap doc example is a throwaway illustration, not a real file.
  "src/overlap.js:src/a.js",
]);

function walk(dir, exts) {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walk(full, exts));
    } else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      files.push(full);
    }
  }
  return files;
}

/**
 * Blank out string/template literals and non-comment code, keep comment text (and its
 * newlines) verbatim — the inverse of test/any-ratchet.test.js's reduceTsText. One
 * escape-aware left-to-right pass so an apostrophe in a line comment never opens a phantom
 * string, and the result stays line-aligned with the input (every `\n` is preserved) so a
 * match's line number can be read straight off `out.split("\n")`.
 */
function commentsOnly(content) {
  let out = "";
  let i = 0;
  const n = content.length;
  while (i < n) {
    const c = content[i];
    const c2 = content[i + 1];
    if (c === "/" && c2 === "*") {
      while (i < n && !(content[i] === "*" && content[i + 1] === "/")) {
        out += content[i] === "\n" ? "\n" : content[i];
        i++;
      }
      if (i < n) {
        out += content[i] + (content[i + 1] ?? "");
        i += 2;
      }
    } else if (c === "/" && c2 === "/") {
      while (i < n && content[i] !== "\n") {
        out += content[i];
        i++;
      }
    } else if (c === "'" || c === '"' || c === "`") {
      const quote = c;
      i++;
      while (i < n && content[i] !== quote) {
        if (content[i] === "\\") {
          out += " ";
          i++;
          if (i < n) {
            out += content[i] === "\n" ? "\n" : " ";
            i++;
          }
          continue;
        }
        out += content[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < n) {
        out += " ";
        i++;
      }
    } else {
      out += c === "\n" ? "\n" : " ";
      i++;
    }
  }
  return out;
}

// src/..., test/..., bin/..., docs/..., ui/src/... ending in a recognized extension.
const PATH_RE = /\b(?:src|test|bin|docs|ui\/src)\/[A-Za-z0-9_\-./]+\.(?:js|mjs|ts|tsx|md)\b/g;

/** @returns {{line: number, path: string}[]} */
function findPaths(text) {
  const hits = [];
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const matches = lines[idx].match(PATH_RE);
    if (!matches) continue;
    for (const m of matches) hits.push({ line: idx + 1, path: m });
  }
  return hits;
}

function collectDeadRefs() {
  const dead = [];
  const targets = [
    { dir: join(ROOT, "src"), exts: [".js", ".mjs"], scanProse: false },
    { dir: join(ROOT, "bin"), exts: [".js"], scanProse: false },
    { dir: join(ROOT, "ui", "src"), exts: [".ts", ".tsx"], scanProse: false },
  ];

  const files = [];
  for (const t of targets) files.push(...walk(t.dir, t.exts).map((f) => ({ file: f, scanProse: t.scanProse })));

  // test/*.js — top level only (not test/fixtures/, test/conformance/, matching what `npm test` globs).
  for (const name of readdirSync(join(ROOT, "test"), { withFileTypes: true })) {
    if (name.isFile() && name.name.endsWith(".js")) files.push({ file: join(ROOT, "test", name.name), scanProse: false });
  }

  // docs/internals/*.md — top level only.
  for (const name of readdirSync(join(ROOT, "docs", "internals"), { withFileTypes: true })) {
    if (name.isFile() && name.name.endsWith(".md")) files.push({ file: join(ROOT, "docs", "internals", name.name), scanProse: true });
  }

  files.push({ file: join(ROOT, "CLAUDE.md"), scanProse: true });

  for (const { file, scanProse } of files) {
    const content = readFileSync(file, "utf8");
    const scanned = scanProse ? content : commentsOnly(content);
    const relFile = relative(ROOT, file).split(sep).join("/");
    for (const { line, path: p } of findPaths(scanned)) {
      if (ALLOWLIST.has(`${relFile}:${p}`)) continue;
      if (!existsSync(join(ROOT, p))) dead.push({ file: relFile, line, path: p });
    }
  }
  return dead;
}

test("no dead file-path references in comments/docs", () => {
  const dead = collectDeadRefs();
  assert.deepEqual(
    dead.map((d) => `${d.file}:${d.line} → ${d.path}`),
    [],
    "stale path reference(s) found — fix the comment/doc or add a one-line allowlist reason if deliberately fictional",
  );
});
