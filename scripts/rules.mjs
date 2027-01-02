/**
 * One table of line rules, and the reader that feeds it. No dependencies, no model.
 *
 * A rule is trusted only because it proves itself: `bad` must be caught, `good`
 * must not. The tests loop over RULES; a repo's own rules are proven on every load.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Joined at run time, so this file never contains the text its own rules look for.
const j = (...parts) => parts.join("");
const SAMPLE = j("q9Zt7", "Lm2Xr4", "Tk1Vb6");

const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kts?|rb|php|cs|swift|scala)$/;
const JS = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const TS = /\.(?:[cm]?tsx?|vue|svelte)$/;
const PY = /\.pyi?$/;
const TEST = new RegExp(
  [
    /(?:^|\/)(?:tests?|__tests__|spec|androidTest|Tests|(?:unit|integration|functional|acceptance|system|smoke|regression|contract|e2e|api|ui)(?:[-_]?tests?|Tests?))\/|(?:^|\/)[^/]*Tests\/.*\.(?:cs|fs|vb|swift|mm?|php)$/, // folders
    /\.(?:(?:[\w-]+-)?(?:test|spec)(?:-d)?|cy)\.[cm]?[jt]sx?$/, // a.test.ts, a.e2e-spec.ts, a.test-d.ts, a.cy.ts
    /(?:^|\/)(?:test_[^/]+\.\w+|(?:tests|conftest)\.py)$|_(?:test|spec|unittest)\.\w+$/,
    /(?:[a-z0-9]Tests?\d*|TestCase|TestSuite|Spec)\.(?:java|kts?|cs|swift|scala|php|mm?|c|cc|cpp|cxx)$|Suite\.scala$/,
  ].map((re) => re.source).join("|"),
);
const CONFIG = /(?:^|\/)\.env[^/]*$|\.(?:ya?ml|ini|properties|toml|conf|cfg|env|sh|tfvars)$/;
const ANY = /./;

// The word that marks a secret. What stands before it is asked for only where a line begins, since a pattern that can
// begin anywhere and then run on takes time that grows with the square of the line.
const MARK = "(?:[aA][pP][iI][_-]?[kK][eE][yY]|(?:[aA][cC][cC][eE][sS][sS]|[pP][rR][iI][vV][aA][tT][eE]|[eE][nN][cC](?:[rR][yY][pP][tT][iI][oO][nN])?)[_-]?[kK][eE][yY]|[sS][eE][cC][rR][eE][tT]|[tT][oO][kK][eE][nN]|[pP][aA][sS][sS][wW](?:[oO][rR])?[dD])";
const NAME = `[A-Za-z0-9_.-]*${MARK}`;
const PLACEHOLDER =
  /^(?:x{3,}.*|\*{3,}|\.{3,}|<.*|[$%{].*|your[-_ ]?.*|.*change[-_]?me.*|.*example.*|.*placeholder.*|dummy.*|.*redacted.*|password|passwd|secret|none|null|true|false|undefined|process\.env.*|os\.environ.*|\[.*)$/i;

const SECRET_FIX = "Remove the value, rotate it, and read it from the environment or a secret store.";

export const RULES = [
  {
    id: "aws-access-key", kind: "secret", files: ANY, fix: SECRET_FIX,
    re: /\b(A(?:KIA|SIA)[0-9A-Z]{16})\b/,
    bad: [["a.txt", j("AK", "IA", "Q7ZP4LMN8RTVW2XY")]],
    good: [["a.txt", "AKIA is the prefix of an access key id"]],
  },
  {
    id: "private-key", kind: "secret", files: ANY, fix: SECRET_FIX,
    re: /(-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----)/,
    bad: [["k.pem", j("-----BEGIN OPENSSH ", "PRIVATE KEY-----")]],
    good: [["k.pem", "-----BEGIN PUBLIC KEY-----"]],
  },
  {
    id: "vendor-token", kind: "secret", files: ANY, fix: SECRET_FIX,
    re: /\b((?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|sk-(?:[a-z]+-)*)[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}\b|AIza[A-Za-z0-9_-]{35})/,
    bad: [["a.txt", j("gh", "p_", SAMPLE, SAMPLE)]],
    good: [["a.txt", "ghp_ marks a personal token"]],
  },
  {
    id: "url-password", kind: "secret", files: ANY, fix: SECRET_FIX,
    re: /\b[a-z][a-z0-9+.-]{0,30}:\/\/([^\s:@/'"`]+):(?!\1@)([^\s@/'"`]{4,})@(?!localhost|127\.0\.0\.1)/i, value: 2,
    bad: [["a.ts", j("postgres://app:", SAMPLE, "@db/x")]],
    good: [["a.ts", "postgres://user:password@localhost/db"], ["a.ts", "https://host:8080/a@b"]],
  },
  {
    id: "bearer-token", kind: "secret", files: ANY, fix: SECRET_FIX,
    re: /\bBearer\s+([A-Za-z0-9._~+/-]{24,}=*)/,
    bad: [["a.ts", j("Bearer ", SAMPLE, SAMPLE)]],
    good: [["a.ts", "Authorization: Bearer ${token}"]],
  },
  {
    id: "assigned-secret", kind: "secret", files: ANY, fix: SECRET_FIX, words: true,
    re: new RegExp(`${MARK}["'\`]?\\s*(?::=|=>|[:=])\\s*["'\`]([^"'\`\\s]{8,})["'\`]`, "i"),
    bad: [["a.json", j('"client_secret": "', SAMPLE, '"')]],
    good: [["a.ts", "function login(token: string) {}"], ["a.ts", j("const apiKey", ' = "changeme-please"')]],
  },
  {
    id: "assigned-secret-config", kind: "secret", files: CONFIG, fix: SECRET_FIX, words: true,
    re: new RegExp(`^\\s*(?:export\\s+|-\\s+)?(?!existing|imagePull)${NAME}\\s*[:=]\\s*([^\\s"'\`#]{8,})\\s*(?:#.*)?$`),
    bad: [[".env", j("DB_PASSWORD=", SAMPLE)], ["a.yaml", j("  JWT_SECRET: ", SAMPLE)]],
    good: [["a.yaml", "password: ${DB_PASSWORD}"], [".env.example", "API_KEY=your-key-here"], ["a.yaml", "existingSecret: my-release-postgres"], ["a.yaml", "token: my-token-name"]],
  },
  {
    id: "js-lint-off", kind: "suppression", files: JS, reason: /\breason\s*[:=]\s*\S{3,}|(?:eslint|oxlint)-disable.*\s--\s+\S{3,}/i,
    fix: "Fix the cause, or add `reason: <why>` on the same line.",
    re: /@ts-(?:ignore|nocheck|expect-error)\b|(?:eslint|oxlint)-(?:disable)|biome-(?:ignore)/,
    bad: [["a.ts", j("// @ts-", "ignore")], ["a.js", j("// eslint-", "disable-next-line")]],
    good: [["README.md", j("Avoid @ts-", "ignore")], ["a.ts", "// ignore blank lines"]],
  },
  {
    id: "ts-any", kind: "suppression", files: TS,
    fix: "Name the real type, or use `unknown` and narrow it.",
    re: /(?::\s*any\b|\bas\s+any\b|<any>)(?!\s+[a-z])/,
    bad: [["a.ts", j("const x: an", "y = 1")], ["a.ts", j("y as an", "y")]],
    good: [["README.md", j("Rule: a", "ny change needs a test.")], ["a.ts", j("// note: a", "ny caller may retry")]],
  },
  {
    id: "py-lint-off", kind: "suppression", files: PY,
    fix: "Fix the cause, or add `reason: <why>` on the same line.",
    re: /#\s*(?:noqa|type:\s*ignore|pyright:\s*ignore|pylint:\s*disable|pragma:\s*no\s*cover)\b/,
    bad: [["a.py", j("import x  # no", "qa")]],
    good: [["a.py", "# ignore blank lines"]],
  },
  {
    id: "native-lint-off", kind: "suppression", files: /\.(?:rs|go|java|kts?|cs|swift)$/,
    fix: "Fix the cause, or add `reason: <why>` on the same line.",
    re: /#!?\[allow\(|\/\/\s*nolint\b|@Suppress(?:Warnings)?\b|#pragma\s+warning\s+disable|swiftlint:disable/,
    bad: [["a.rs", j("#[al", "low(dead_code)]")], ["a.go", j("x() // no", "lint")]],
    good: [["a.rs", "fn allow(x: u8) {}"]],
  },
  {
    id: "test-off", kind: "suppression", files: CODE,
    fix: "Run the test, or add `reason: <why>` here. If it ran before, a commit line `Tests-Removed: <why>` must say so too.",
    // Only marks that turn a test off by themselves. What an option such as `{ skip: … }` comes to is known
    // once the tests run, so the gate compares how many were skipped.
    re: /\b(?:it|test|describe|context|suite)\.(?:skip|todo|fixme)\b|(?<![.\w])x(?:it|describe|test)\(|@pytest\.mark\.(?:skip|skipif|xfail)\b|\bpytestmark\s*=\s*\[?\s*pytest\.mark\.skip\b(?!\($)|@unittest\.skip|\bt\.Skip\w*\(|#\[ignore\b|@(?:Disabled|Ignore)\b/,
    bad: [["a.test.ts", j("it.sk", 'ip("x")')], ["a.rs", j("#[ig", "nore]")]],
    good: [["a.ts", "list.skip(1)"], ["a.rs", '#[ignore = "needs a device"]'], ["a.test.mjs", 'it("x", { skip: !hasDocker }, () => {']],
  },
  {
    id: "test-focus", kind: "suppression", files: JS,
    fix: "Remove the focus so the whole suite runs.",
    re: /\b(?:it|test|describe|context|suite)\.only\b|(?<![.\w])f(?:it|describe)\(/,
    bad: [["a.test.ts", j("it.on", 'ly("x")')]],
    good: [["a.ts", "model.fit(x)"], ["a.ts", "outfit(x)"]],
  },
  {
    id: "always-true", kind: "suppression", files: { test: (path) => TEST.test(path) && CODE.test(path) },
    fix: "Assert the exact expected value, so the test can fail.",
    re: /\bassert\s+True\b|\bor\s+True\b|expect\(true\)\.to(?:Be|Equal)\(true\)|assert(?:\.ok)?\(true\)|\|\|\s*true\s*\)/,
    bad: [["test_a.py", j("assert x or Tr", "ue")], ["a.test.ts", j("expect(tr", "ue).toBe(true)")]],
    good: [["a.test.ts", "expect(done).toBe(true)"], ["tests/stop.sh", "kill $PID || true"]],
  },
];

// Code nobody here wrote is not held to our style. It is still searched for secrets.
// The ledgers quote faults, so they are treated the same way.
const VENDORED = /(?:^|\/)(?:node_modules|vendor|third_party|dist|target)\/|\.min\.js$|^\.entropy\/(?:review\.jsonl|climb\.tsv)$/;
// The 160 commonest letter pairs of a dictionary cover 85% of the pairs in words, and a quarter of random ones.
const PAIRS = new Set(
  ("abacadaeagaialamanaparasataubabebiblbobrcacechcickcocrctcudadedidodreaecedeeelemeneoeperesetexfifogagegiglgrhahehihohyiaicidieifigiliminioipirisitivizkelalelilllolulymamemimompnancndnengninonsntocodogoiolomonoooporosotouovpapephpiplpoprqurarcrdrerirmrorrrsrtrurysascseshsismsospssstsutatethtitotrtutyubulumunurusutvevize"
  ).match(/../g),
);

// Abbreviations and small words, whose letter pairs say nothing.
const SMALL = /^(?:api|app|aqua|aws|bg|csrf|cyan|db|fuchsia|gcp|github|http|https|id|in|is|it|jwt|my|navy|no|oauth|of|on|or|rsa|sky|sql|ssh|ssl|smtp|tls|to|ui|xsrf)$/;
// Terms that hold a digit, as in OAuth2ClientSecretPost.
const TERMS = /(?<![a-z])(?:o?auth[02]|sha(?:1|256|384|512)|md5|[he]s(?:256|384|512)|rs256|base64|utf8|s3|ec2|k8s|http2|x509|v\d{1,2})(?![a-z\d])|(?:OAuth2|Auth0|Sha(?:1|256|512)|SHA(?:1|256|512)|Md5|MD5|Base64|Utf8|S3|EC2|K8s|X509|V\d{1,2})(?![a-z\d])/g;
// A number that stands apart, in one letter case: test-token-123, --gray-500, AWS_SESSION_TOKEN_2.
const LABEL = /^[-_]*(?:[a-z]+(?:[-_.:](?:[a-z]+|\d{1,4}))+|[A-Z]+(?:_(?:[A-Z]+|\d{1,4}))+)$/;
// Says where a secret is kept, is the version of a package, or is a variable's name.
const REFERENCE = /^(?:arn|op|vault|ssm|secretsmanager|gcp-?sm|sops|env|file):|^projects\/|^[~^v]?\d+(?:\.\d+)+(?:-[a-z]+[.\d]*)?$/i;
// A CSS variable or a command line flag: --cyan-950, var(--radius-2xl), --token-file.
const DASHED = /^(?:var\()?--[a-z][a-z0-9-]*\)?$/;
const VARIABLE = /^_?(?:[A-Z]+(?:_[A-Z]+)+|[a-z]+(?:_[a-z]+)+)$/;

/**
 * Is this clearly words: a label, a route, a variable's name? Those also follow a name such as
 * "token". Everything else is reported. Words, in whatever letter case, are made of common letter
 * pairs, with nothing but separators between, and a number only where it stands apart from them.
 */
export function isWords(value, password = false) {
  if (REFERENCE.test(value) || VARIABLE.test(value) || /^(.)\1+$/u.test(value)) return true;
  if (!password && DASHED.test(value)) return true;
  if (/[^\x00-\x7f]/.test(value)) {
    // Chinese, Russian and the like: only a longer part in ASCII can be a generated value.
    if (/(?!\p{Script=Latin})\p{L}/u.test(value)) return value.split(/[^\x00-\x7f]+/).every((part) => part.length < 8 || isWords(part, password));
    if (/[^\x00-\x7f\P{L}]/u.test(value) && /^(?:[A-Za-z._/:()-]|[^\x00-\x7f\p{N}\p{S}])+$/u.test(value)) return true; // Käyttäjätunnus
  }
  // Accents go. A letter such as ß, or a mark such as …, ends a word here.
  const latin = value.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\x00-\x7f]/gu, (c) => (/[\p{L}\p{P}]/u.test(c) ? "-" : c));
  const fixed = latin.replace(/[$%]?\{[^{}]*\}/g, "/");
  if (fixed !== latin && fixed.replace(/[^A-Za-z0-9]/g, "").length < 8) return true; // mostly a template
  const text = fixed.replace(/^https?:\/\//i, "").replace(/(?<![:.*()])[:.*()]+$/, "").replace(TERMS, password ? "$&" : "-");
  if (/[^A-Za-z0-9._\-/:#()]/.test(text)) return false;
  const digits = text.replace(/\D/g, "").length;
  const apart = LABEL.test(text) || (text.includes("/") && !/[A-Za-z]\d|\d[A-Za-z]/.test(text));
  if (digits && (password || digits > 4 || !apart)) return false;
  const all = text.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/);
  const small = all.filter((w) => SMALL.test(w));
  const words = all.filter((w) => w.length > 2 && !SMALL.test(w));
  if ([...small, ...words].join("").length < 0.8 * all.join("").length) return false;
  const pairs = words.flatMap((w) => [...w].slice(1).map((c, i) => PAIRS.has(w[i] + c)));
  return pairs.filter(Boolean).length >= 0.55 * pairs.length;
}

/** What follows the first comment marker that is not inside a string. */
function commentOf(path, text) {
  const marker = JS.test(path) || /\.(?:rs|go|java|kts?|cs|swift|scala|php)$/.test(path) ? /^(?:\/\/|\/\*|<!--)/ : /^(?:#|\/\/|\/\*|<!--|--\s)/;
  for (let i = 0; i < text.length; i++) {
    if (marker.test(text.slice(i, i + 4))) return text.slice(i);
    const end = /["'`]/.test(text[i]) ? text.indexOf(text[i], i + 1) : -1;
    if (end > 0) i = end;
  }
  return "";
}

// A reason counts in a comment, or as the text a marker itself prints. Never in another string or as a variable.
const REASON = /\breason\s*[:=]\s*\S{3,}/i;
const PRINTED = /#\[ignore\s*=\s*"[^"]{3,}/;
const gaveReason = (rule, { path, text }) => (rule.reason || REASON).test(commentOf(path, text)) || (PY.test(path) && /^[^(]*\(.*\breason\s*=\s*["'][^"']{3,}/.test(text)) || (rule.id === "test-off" && PRINTED.test(text));
export const hash16 = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** Apply rules to added lines. Secrets are reported by hash and never by value. */
export function scanLines(rows, { rules = RULES, knownSafe = [] } = {}) {
  const findings = [];
  const warnings = [];
  const safe = new Set(knownSafe);
  for (const row of rows) {
    for (const rule of rules) {
      if (!rule.files.test(row.path)) continue;
      if (rule.kind !== "secret" && VENDORED.test(row.path)) continue;
      // Tools write lockfiles. A package may be called auth-token there, so only a value that looks like a key counts.
      if ((rule.kind !== "secret" || rule.words) && LOCKFILE.test(row.path)) continue;
      const hit = { check: "diff", rule: rule.id, path: row.path, line: row.line, message: `${rule.kind}: ${rule.id}`, fix: rule.fix };
      if (rule.kind === "secret") {
        // Every match on the line, so that a placeholder cannot stand in front of a real value.
        for (const match of row.text.matchAll(new RegExp(rule.re.source, `g${rule.re.flags}`))) {
          const value = match[rule.value || 1];
          const id = hash16(value);
          if (PLACEHOLDER.test(value) || safe.has(id) || (rule.words && isWords(value, /passw(?:or)?d["'`]?\s*(?::=|=>|[:=])/i.test(match[0])))) continue;
          findings.push({ ...hit, safe_id: id, message: row.commit ? `${hit.message} (in history, commit ${row.commit.slice(0, 7)})` : hit.message });
        }
      } else if (rule.re.test(row.text)) {
        if (gaveReason(rule, row)) warnings.push({ code: "reasoned-exception", rule: rule.id, path: row.path, line: row.line, message: `${rule.id} allowed with a written reason` });
        else findings.push(hit);
      }
    }
  }
  return { findings, warnings };
}

/** Turn gate.json `rules` into rules, refusing any that cannot prove itself. */
export function compileRepoRules(list = []) {
  return list.map((raw) => {
    const id = raw?.id || "(no id)";
    const fail = (why) => {
      throw Object.assign(new Error(`rule ${id} ${why}`), { code: "unproven_rule" });
    };
    for (const key of ["id", "files", "pattern", "fix", "bad", "good"]) {
      if (typeof raw?.[key] !== "string" || !raw[key].trim()) fail(`needs a non-empty "${key}"`);
    }
    if (RULES.some((r) => r.id === id)) fail("reuses the id of a built-in rule");
    const rule = { id, kind: "repo rule", fix: raw.fix, files: new RegExp(raw.files), re: new RegExp(raw.pattern) };
    if (!rule.re.test(raw.bad)) fail("does not catch its own bad example");
    if (rule.re.test(raw.good)) fail("also flags its own good example");
    return rule;
  });
}

/** Git sets these inside hooks. Left in place, they would point our helpers at the wrong repository. */
export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "NODE_TEST_CONTEXT", "NODE_CHANNEL_FD"]) delete env[key];
  return { ...env, ...extra };
}

export function git(cwd, args, env) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 2 ** 30, env: cleanEnv(env) });
}

// Every option that personal git settings could change is pinned.
const DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "-U0"];
const PIN = ["-c", "core.quotepath=off", "-c", "log.showSignature=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "core.bigFileThreshold=50m"];
const HUGE = 50 * 2 ** 20; // Git calls a file binary from there on, too.

const LOCKFILE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|packages\.lock\.json|pnpm-lock\.yaml|bun\.lockb?|go\.sum|\.terraform\.lock\.hcl)$|\.lock$/;

/** Git still quotes a path that holds a quote, a tab or a line break. */
function realPath(field) {
  if (!field.startsWith('"')) return field.replace(/\t$/, "");
  const escapes = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };
  return field.slice(1, field.lastIndexOf('"')).replace(/\\([0-7]{3}|.)/g, (_, c) => (/^[0-7]{3}$/.test(c) ? String.fromCharCode(parseInt(c, 8)) : escapes[c] ?? c));
}

function addedLines(diff, { commitMark = null, unread = new Set() } = {}) {
  const rows = [];
  let path = null;
  let line = 0;
  let commit = null;
  for (const text of diff.split("\n")) {
    if (commitMark && text.startsWith(commitMark)) commit = text.slice(commitMark.length);
    else if (text.startsWith("+++ ")) path = text === "+++ /dev/null" ? null : realPath(text.slice(4)).slice(2);
    else if (text.startsWith("Binary files ") && !text.endsWith(" and /dev/null differ")) unread.add(realPath(/^.* and (.+) differ$/.exec(text)[1]).slice(2));
    else if (text.startsWith("@@")) line = Number(/\+(\d+)/.exec(text)?.[1] || 0);
    else if (text.startsWith("+") && path) {
      rows.push(commit ? { path, line, text: text.slice(1), commit } : { path, line, text: text.slice(1) });
      line++;
    }
  }
  return rows;
}

/** Store the files as they are now, with the user's own settings, as a tree that no branch points to. */
export function snapshot(cwd, more = [], without = []) {
  const dir = mkdtempSync(join(tmpdir(), "entropy-index-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    // Start from the real index, so that a file only staged or marked with `add -N` counts too.
    const index = resolve(cwd, git(cwd, ["rev-parse", "--git-path", "index"]).trim());
    if (existsSync(index)) {
      copyFileSync(index, env.GIT_INDEX_FILE);
      // Git trusts a file's timestamp only if the index is newer. A copy is, so give it the old time back.
      const { atime, mtime } = statSync(index);
      utimesSync(env.GIT_INDEX_FILE, atime, new Date(Math.floor(mtime.getTime()) - 1));
    } else git(cwd, ["read-tree", "HEAD"], env);
    git(cwd, ["add", "-u", "--", ":/"], env);
    const present = more.filter((p) => existsSync(join(cwd, p)));
    if (present.length) git(cwd, ["add", "--", ...present], env);
    if (without.length) git(cwd, ["rm", "-q", "--cached", "--ignore-unmatch", "--", ...without], env);
    return git(cwd, ["write-tree"], env).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run `body` with settings for git under which no attribute hides a file from a diff, so that only
 * its content can make it binary. They name a git folder of our own that borrows the objects. Only
 * stored content may be compared there: what a file on disk means depends on the user's settings.
 */
function unhidden(cwd, body) {
  const real = (name) => resolve(cwd, git(cwd, ["rev-parse", "--git-path", name]).trim());
  const dir = mkdtempSync(join(tmpdir(), "entropy-git-"));
  try {
    for (const folder of ["info", "refs", "objects"]) mkdirSync(join(dir, folder));
    if (existsSync(real("shallow"))) copyFileSync(real("shallow"), join(dir, "shallow"));
    writeFileSync(join(dir, "HEAD"), git(cwd, ["rev-parse", "HEAD"]));
    writeFileSync(join(dir, "info/attributes"), "* !diff\n");
    const sha256 = git(cwd, ["rev-parse", "--show-object-format"]).trim() === "sha256";
    writeFileSync(join(dir, "config"), sha256 ? "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n" : "");
    git(cwd, ["config", "--file", join(dir, "config"), "include.path", real("config")]); // A partial clone fetches what it lacks.
    return body({ GIT_DIR: dir, GIT_OBJECT_DIRECTORY: real("objects") });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Everything the change adds: committed, uncommitted and untracked, against `base`.
 * `added` treats a renamed file as new, for secrets; `fresh` holds only lines really written.
 * `history` holds lines added by any commit on the branch, so a removed secret is
 * still seen. `unread` names files that cannot be searched, being binary or huge.
 * Throws when git cannot answer; the caller reports that as an error.
 */
export function readChange(cwd, base) {
  const [from, head] = [base, "HEAD"].map((ref) => git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]).trim());
  const unread = new Set();
  const names = git(cwd, [...PIN, "diff", "--no-ext-diff", "--no-color", "--no-renames", "--name-status", "-z", base]).split("\0");
  const files = [];
  for (let i = 0; i + 1 < names.length; i += 2) files.push({ status: names[i], path: names[i + 1] });
  const mark = "entropy-commit ";
  // Files that .gitattributes hides are often generated, so they are searched for secrets but not held to our style.
  const now = snapshot(cwd);
  const [added, history] = unhidden(cwd, (env) => {
    const look = (args, commitMark) => addedLines(git(cwd, [...PIN, ...args], env), { commitMark, unread });
    return [look(["diff", "--no-renames", ...DIFF, from, now]), look(["log", "-p", "--no-merges", "--no-renames", `--format=${mark}%H`, ...DIFF, `${from}..${head}`], mark)];
  });
  const fresh = addedLines(git(cwd, [...PIN, "diff", "--find-renames", ...DIFF, base]));
  const untracked = git(cwd, [...PIN, "ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  for (const path of untracked) {
    files.push({ status: "A", path });
    const abs = join(cwd, path);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const bytes = statSync(abs).size < HUGE ? readFileSync(abs) : null;
    if (!bytes || bytes.subarray(0, 8000).includes(0)) {
      unread.add(path); // The start is where git looks as well.
      continue;
    }
    bytes.toString("utf8").split("\n").forEach((text, i) => [added, fresh].forEach((rows) => rows.push({ path, line: i + 1, text })));
  }
  return { files, added, fresh, history, untracked, unread };
}

export const isTestFile = (path) => TEST.test(path);
export const isSource = (path) => CODE.test(path);
// Not kept up by a person, or not part of what runs. Every other file counts.
const ASIDE = [
  TEST, VENDORED, LOCKFILE,
  /^\.entropy\/|\.(?:generated|g|freezed|designer|pb(?:\.\w+)?)\.\w+$|_pb2(?:_grpc)?\.pyi?$|(?:^|\/)(?:generated|__generated__|__snapshots__|fixtures|docs?)\//i,
  /(?:^|\/)(?:README|CHANGELOG|LICENSE|CONTRIBUTING)[^/]*$|\.(?:csv|tsv|jsonl|geojson|snap|svg|ipynb|map|pot?)$|(?:^|\/)data\/.*\.(?:json|ya?ml|xml|txt)$/i,
];
/** A file that a person has to look after: code in any language, scripts, prompts, settings. */
export const isOurCode = (path) => !ASIDE.some((re) => re.test(path));

/**
 * Was this file started directly? Real paths are compared, because a project reached
 * through a symlink would otherwise run nothing at all and still exit 0.
 */
export const isMain = (url) => !!process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
