// Guards against dead file-path references left behind by a move (#911): comments and docs name
// files that coding agents and people navigate by; a stale one costs a failed read and a search.
// Scans comments/JSDoc in src/, bin/, ui/src/, test/*.js plus prose in docs/internals/*.md and
// CLAUDE.md for path-shaped tokens and fails when the named file does not exist on disk.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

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
 * True when a `/` at content[i] opens a regex literal rather than division: the last
 * non-whitespace character before it is a punctuation mark that can't end an expression
 * (`(`, `,`, `=`, `:`, `[`, `!`, `&`, `|`, `?`, `{`, `;`), it's preceded by the `return`
 * keyword, or it's the start of the file. `}` is excluded: after it a `/` is almost always
 * division, a JSX self-close (`/>`), or a path inside a nested template.
 */
function isRegexContext(content, i) {
  let j = i - 1;
  while (j >= 0 && /\s/.test(content[j])) j--;
  if (j < 0) return true;
  if ("(,=:[!&|?{;".includes(content[j])) return true;
  return /\breturn$/.test(content.slice(Math.max(0, j - 5), j + 1));
}

/**
 * Blank out string/template/regex literals and non-comment code, keep comment text (and its
 * newlines) verbatim — the inverse of test/any-ratchet.test.js's reduceTsText. One
 * escape-aware left-to-right pass so an apostrophe in a line comment never opens a phantom
 * string, and the result stays line-aligned with the input (every `\n` is preserved) so a
 * match's line number can be read straight off `out.split("\n")`. Regex literals are blanked
 * like strings so a quote inside one (e.g. `/pipeline step "([^"]*)"/`) never opens a phantom
 * string that swallows a later comment. A regex literal can never span a line, so a false
 * regex start (e.g. after `(` that's actually division or a template) stops at the next
 * newline rather than scanning ahead for a `/` that may be lines away, in a later comment.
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
    } else if (c === "/" && c2 !== "*" && c2 !== "/" && isRegexContext(content, i)) {
      out += " ";
      i++;
      let inClass = false;
      while (i < n && content[i] !== "\n" && (inClass || content[i] !== "/")) {
        if (content[i] === "\\") {
          out += " ";
          i++;
          if (i < n) {
            out += content[i] === "\n" ? "\n" : " ";
            i++;
          }
          continue;
        }
        if (content[i] === "[") inClass = true;
        else if (content[i] === "]") inClass = false;
        out += content[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < n && content[i] === "/") {
        out += " ";
        i++;
        while (i < n && /[a-z]/i.test(content[i])) {
          out += " ";
          i++;
        }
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

test("commentsOnly keeps a comment after a regex literal containing a quote", () => {
  const snippet = [
    'const byId = /pipeline step "([^"]*)"/.exec(e);',
    "// src/does-not-exist.js",
  ].join("\n");
  const scanned = commentsOnly(snippet);
  assert.deepEqual(findPaths(scanned), [{ line: 2, path: "src/does-not-exist.js" }]);
});

test("commentsOnly stops a false regex start at its own line, not at a later comment's slash", () => {
  const snippet = ["foo(/", "b);", "// src/does-not-exist.js"].join("\n");
  const scanned = commentsOnly(snippet);
  assert.deepEqual(findPaths(scanned), [{ line: 3, path: "src/does-not-exist.js" }]);
});

test("commentsOnly keeps a comment after a JSX self-closing tag", () => {
  // Same line on purpose: a false regex start ends at the newline anyway, so only a same-line
  // comment proves `}` is not treated as a regex context.
  const snippet = "const el = <A b={c} />; // src/does-not-exist.js";
  const scanned = commentsOnly(snippet);
  assert.deepEqual(findPaths(scanned), [{ line: 1, path: "src/does-not-exist.js" }]);
});

test("commentsOnly keeps a comment after a nested template literal", () => {
  const snippet = "const cmd = `x ${f(`${d}/v.json`)}`; // src/does-not-exist.js";
  const scanned = commentsOnly(snippet);
  assert.deepEqual(findPaths(scanned), [{ line: 1, path: "src/does-not-exist.js" }]);
});

test("no dead file-path references in comments/docs", () => {
  const dead = collectDeadRefs();
  assert.deepEqual(
    dead.map((d) => `${d.file}:${d.line} → ${d.path}`),
    [],
    "stale path reference(s) found — fix the comment/doc or add a one-line allowlist reason if deliberately fictional",
  );
});
