/**
 * Plants one small bug at a time in the lines a change adds, and runs the tests on each, to see
 * whether any test notices. All of it happens in a private copy. Started by `gate.mjs mutate`.
 *
 * It asks and never judges: a bug that nobody notices may be harmless, so it cannot fail a change.
 * There is no parser here. What the patterns below do not know is left alone, not guessed at.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, isOurCode, isSource, readChange } from "./rules.mjs";
import { bad, resolveBase, readRules, runCheck, topOf, treeId, withCopy } from "./gate.mjs";

const MAX_BUGS = 20;
const MINUTES = 10;
const BIG = 500_000; // Nobody wrote a file of this size by hand.

// ------------------------------------------------------------------- languages

// Stands for every character of a string, a comment or a pattern. It is no letter, no sign and no space.
const HIDDEN = "\x01";
const C_COMMENT = String.raw`\/\/.*|\/\*[^]*?\*\/`;
const QUOTED = String.raw`"(?:\\[^]|[^"\\\n])*"`;

/** Replace what `find` matches in the code of a line. `$1` stands for a group, as the author wrote it. */
function swap(find, to) {
  const re = new RegExp(find.source, "d");
  return ({ code, text }) => {
    const at = re.exec(code);
    if (!at) return null;
    const part = (n) => text.slice(...at.indices[n]);
    const now = to.replace(/\$(\d)/g, (_, n) => part(n));
    return { from: part(0).trim(), to: now.trim(), text: text.slice(0, at.index) + now + text.slice(at.indices[0][1]) };
  };
}

const closed = (code) => {
  let depth = 0;
  for (const c of code) if ("([{".includes(c)) depth++; else if (")]}".includes(c) && --depth < 0) return false;
  return depth === 0;
};

/** Replace a statement that stands alone on its line, as `find` describes it, by `to`. */
const statement = (find, to) => ({ code, text, above, below }) => {
  if (!find.test(code) || !closed(code) || /[,([=+\\]\s*$/.test(above) || /^\s*[.)\]?:]/.test(below)) return null;
  return { from: text.trim(), to, text: /^\s*/.exec(text)[0] + to };
};
const CALL = /^\s*(?:await )?(?!(?:if|for|while|switch|catch|return|super|with|match|elif|go|defer|yield|assert|new)\b)[\w$.:]+\(.*\)\??;?\s*$/;

// Slips that any language allows: a limit off by one, half a condition, a condition turned round.
const COMPARE = [swap(/(?<=\S )>=(?= )/, ">"), swap(/(?<=\S )<=(?= )/, "<"), swap(/(?<=\S )>(?= )/, ">="), swap(/(?<=\S )<(?= )/, "<=")];
const LOGIC = [swap(/(?<=[\w)\]\x01] )&&(?= )/, "||"), swap(/(?<=[\w)\]\x01] )\|\|(?= )/, "&&")];
const EQUAL = [swap(/(?<=\S )==(?= )/, "!="), swap(/(?<=\S )!=(?= )/, "==")];

/**
 * For each language: what in a file is not code, a command that shows whether it still builds, and
 * the slips to try, first those that only this language has.
 */
const LANGUAGES = [
  {
    files: /\.[cm]?[jt]sx?$/,
    text: new RegExp(String.raw`${C_COMMENT}|${QUOTED}|'(?:\\[^]|[^'\\\n])*'|\`(?:\\[^]|[^\`\\])*\`|(?<=[=(,:[!&|?{};>]\s{0,9}|\breturn )\/(?![*/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*`, "g"),
    builds: (file) => /\.[cm]?js$/.test(file) && [process.execPath, "--check", file],
    slips: [
      swap(/\?\?(?!=)(?!\s*(?:0\b(?!\.)|false\b|null\b|undefined\b|\[\]|\x01\x01(?!\x01)))/, "||"), // also replaces 0 and ""
      swap(/(?<!\bfor )\bawait (?!import\b)/, ""), // nobody waits for it, or sees it fail
      swap(/\[\.\.\.([\w$.]+)\](?=\.(?:sort|reverse|splice)\()/, "$1"), // changes the caller's list
      swap(/(?<=\.sort)\((?:\(?\w+, ?\w+\)? => [^(){}]*|\w+)\)/, "()"), // puts 10 before 2
      ...COMPARE, swap(/===/, "!=="), swap(/!==/, "==="), ...LOGIC, statement(CALL, ""),
    ],
  },
  {
    files: /\.py$/,
    text: new RegExp(String.raw`"""[^]*?"""|'''[^]*?'''|#.*|${QUOTED}|'(?:\\[^]|[^'\\\n])*'`, "g"),
    builds: (file) => ["python3", "-c", "import ast,sys; ast.parse(open(sys.argv[1], encoding='utf-8').read())", file],
    slips: [
      swap(/(?<=\b(?:if|while|and|or|not) [\w.]+) is not None\b/, ""), // also leaves out 0 and ""
      swap(/(?<=\S )\/\/(?= )/, "/"),
      swap(/\brange\(([\w.]+|len\([\w.]+\))\)/, "range($1 - 1)"),
      statement(/^\s*raise (?!NotImplementedError|AssertionError)\w/, "pass"),
      ...COMPARE, ...EQUAL, swap(/(?<=\S )and(?= )/, "or"), swap(/(?<=\S )or(?= )/, "and"), statement(CALL, "pass"),
    ],
  },
  {
    files: /\.go$/,
    text: new RegExp(String.raw`${C_COMMENT}|${QUOTED}|\`[^\`]*\`|'(?:\\[^]|[^'\\\n])*'`, "g"),
    builds: () => ["go", "test", "-run", "^$", "./..."],
    env: { GOFLAGS: "-vet=off" }, // Vet refuses some slips that compile, and that would pass for a test that noticed.
    slips: [
      swap(/(?<=\breturn (?:.*, )?)err(?=\s*$)/, "nil"), // the caller never hears of it
      swap(/(?<=\w, ok :?= )([\w.]+\[[^\]]+\])(?=\s*(?:;|$))/, "$1, true"), // a missing key passes for zero
      swap(/\b(?:slices|maps)\.Clone\(([\w.]+)\)/, "$1"), // both share one list
      ...COMPARE, ...EQUAL, ...LOGIC, statement(CALL, ""),
    ],
  },
  {
    files: /\.rs$/,
    text: new RegExp(String.raw`${C_COMMENT}|\br(#*)"[^]*?"\1|"(?:\\[^]|[^"\\])*"|'(?:\\[^']+|[^'\\])'`, "g"),
    builds: () => ["cargo", "test", "--no-run", "--quiet"],
    slips: [
      swap(/\.\.=/, ".."),
      swap(/(?<=[\w)])\.\.(?=[\w(])/, "..="),
      swap(/\b(?:saturating|checked)_(?=(?:add|sub|mul)\()/, "wrapping_"),
      swap(/\b([iu](?:8|16|32|64|128|size))::try_from\(([\w.]+)\)\?/, "$2 as $1"), // cuts off what does not fit
      swap(/^(\s*)((?!return\b|let\b)[\w:.]+\(.*\))\?;\s*$/, "$1let _ = $2;"), // the error is dropped
      ...COMPARE, ...EQUAL, ...LOGIC, statement(CALL, ""),
    ],
  },
];
const languageOf = (path) => LANGUAGES.find((l) => l.files.test(path));

// Lines that only report, wait or size something are not worth a test. Lines that delete or stop things must
// not go wrong here: the copy is private, but what the tests reach from it is not.
const ASIDE = new RegExp(
  [
    /\b(?:console|log(?:ger|ging)?|print(?:ln|f)?|debug|info|warn|trace|fmt\.Print\w*|metrics?|stats)\b *[.!(]/,
    /\b(?:sleep|setTimeout|setInterval)\b|time_?out|deadline|capacity|__main__|version_info|sys\.platform|GOOS/,
    /\b(?:rm|rmSync|rmdir|unlink|remove(?:All|_dir_all|_file)?|rmtree|delete|drop\w*|truncate|kill\w*|exit|exec\w*|spawn\w*|system|popen)\b/,
  ].map((re) => re.source).join("|"),
  "i",
);

/** The same text, with everything that is no code hidden. Every character keeps its place. */
export function codeOnly(path, text) {
  return text.replace(languageOf(path).text, (hidden) => hidden.replace(/[^\n]/g, HIDDEN));
}

/**
 * Which bugs to plant: one per line, in the first way that fits, with the other ways to try if that
 * one does not build. If there are more lines than `max`, they are spread over the change.
 */
export function plan(rows, read, max) {
  const code = new Map();
  const bugs = [];
  for (const { path, line, text } of rows) {
    const language = languageOf(path);
    if (!language || !isOurCode(path)) continue;
    if (!code.has(path)) code.set(path, codeOnly(path, read(path)).split("\n"));
    const lines = code.get(path);
    const here = { code: lines[line - 1] ?? "", text, above: lines[line - 2] ?? "", below: lines[line] ?? "" };
    if (ASIDE.test(here.code)) continue;
    const tries = language.slips.map((slip) => slip(here)).filter(Boolean);
    if (tries.length) bugs.push({ path, line, was: text, tries });
  }
  const chosen = bugs.length <= max ? bugs : Array.from({ length: max }, (_, i) => bugs[Math.floor((i * bugs.length) / max)]);
  return { bugs: chosen, left: bugs.length - chosen.length };
}

// --------------------------------------------------------------------- running

/** The tests to run: the command given, or every test check of gate.json. */
function testsOf(config, command) {
  const checks = config.checks.filter((c) => c.kind === "test");
  if (!command.length) return checks;
  return [{ ...checks[0], id: "tests", kind: "test", argv: command }];
}

/** Run all tests on the copy as it is: "green", "red", "slow", or "broken" if nothing could run. */
async function ask(tests, config, dir, env, timeout) {
  for (const test of tests) {
    const ran = await runCheck({ ...test, ...(timeout ? { timeout_ms: timeout } : {}) }, config, dir, env);
    if (ran.status === "PASS") continue;
    if (ran.status === "TIMEOUT") return { is: "slow", ran };
    // Tests that all vanish at once did not judge the bug: the code did not load.
    if (ran.status === "ERROR" || ran.total === 0) return { is: "broken", ran };
    return { is: "red", ran };
  }
  return { is: "green" };
}

const works = (argv, dir, env) => {
  try {
    execFileSync(argv[0], argv.slice(1), { cwd: dir, env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

/** Change the file for as long as `body` runs. */
async function meanwhile(file, change, body) {
  const whole = readFileSync(file, "utf8");
  try {
    writeFileSync(file, change(whole));
    return await body();
  } finally {
    writeFileSync(file, whole);
  }
}

/** Plant one bug, look, and put the line back. Returns how it went and which way it was planted. */
async function tryBug(bug, { dir, builds, look }) {
  const file = join(dir, bug.path);
  const lines = readFileSync(file, "utf8").split("\n");
  if (lines[bug.line - 1]?.replace(/\r$/, "") !== bug.was) throw bad("copy_differs", `${bug.path}:${bug.line} is not the same in the copy; a filter or a hook may change files on checkout`);
  const end = lines[bug.line - 1].endsWith("\r") ? "\r" : "";
  for (const way of bug.tries) {
    const is = await meanwhile(file, () => lines.with(bug.line - 1, way.text + end).join("\n"), async () => (builds(bug.path) ? (await look()).is : "broken"));
    if (is !== "broken") return { is, way };
  }
  return { is: "broken" };
}

export async function runMutate({ cwd: from, base: named, command = [], max = MAX_BUGS, minutes = MINUTES, say = () => {} }) {
  const cwd = topOf(from);
  const report = { reason: "ok", head: null, tree: null, planted: 0, noticed: 0, broken: 0, left: 0, missed: [], unloaded: [], seconds: 0 };
  const base = resolveBase(cwd, named);
  const { config } = readRules(cwd, base, []);
  const change = readChange(cwd, base.commit);
  const rows = change.fresh.filter((r) => isSource(r.path));
  Object.assign(report, { head: git(cwd, ["rev-parse", "HEAD"]).trim(), tree: treeId(cwd, change.untracked) });
  const small = new Map();
  const read = (path) => small.get(path) ?? small.set(path, existsSync(join(cwd, path)) ? readFileSync(join(cwd, path), "utf8") : "").get(path);
  const { bugs, left } = plan(rows.filter((r) => read(r.path).length < BIG), read, max);
  report.left = left;
  if (!bugs.length) {
    const unknown = [...new Set(rows.map((r) => r.path).filter((p) => isOurCode(p) && !languageOf(p)))];
    if (unknown.length && unknown.length === new Set(rows.map((r) => r.path).filter(isOurCode)).size) throw bad("language_unknown", `it can plant bugs in JavaScript, TypeScript, Python, Go and Rust, not in ${unknown.join(", ")}`);
    return report;
  }
  const tests = testsOf(config, command);
  if (!tests.length) throw bad("no_tests", "gate.json has no check of kind \"test\"; name a command after --");
  // The files as they are now, committed or not, as a commit that no branch points to.
  const commit = git(cwd, ["commit-tree", report.tree, "-p", "HEAD", "-m", "entropy mutate"], { GIT_AUTHOR_NAME: "entropy", GIT_AUTHOR_EMAIL: "entropy@localhost", GIT_COMMITTER_NAME: "entropy", GIT_COMMITTER_EMAIL: "entropy@localhost" }).trim();
  const started = Date.now();
  await withCopy(cwd, commit, { setup: config.setup, commands: tests.map((t) => t.argv) }, async (dir, plain) => {
    const env = Object.assign({}, plain, ...LANGUAGES.map((l) => l.env));
    const clean = Date.now();
    const first = await ask(tests, config, dir, env);
    if (first.is !== "green") throw bad(first.ran.reason === "tool_missing" ? "tool_missing" : "tests_red", `without any bug the tests are not green: ${first.ran.says || first.ran.tail || first.ran.reason}`);
    const timeout = Math.max(10_000, 5 * (Date.now() - clean));
    const look = () => ask(tests, config, dir, env, timeout);
    const building = (path) => languageOf(path).builds(join(dir, path));
    // A command that cannot build the code as it is, say because it lies in a subfolder, says nothing about a bug.
    const able = new Map();
    const builds = (path) => !able.get(path) || works(building(path), dir, env);
    for (const [i, bug] of bugs.entries()) {
      if (Date.now() - started > minutes * 60_000) {
        report.left += bugs.length - i;
        break;
      }
      say(`${i + 1} of ${bugs.length}: ${bug.path}:${bug.line}`);
      if (!able.has(bug.path)) {
        const argv = building(bug.path);
        able.set(bug.path, Boolean(argv) && works(argv, dir, env));
        // If the tests stay green although the file is nonsense, none of them ever reads it.
        if ((await meanwhile(join(dir, bug.path), (whole) => `${whole}\n)]}\n`, look)).is === "green") report.unloaded.push(bug.path);
      }
      if (report.unloaded.includes(bug.path)) continue; // One line about the file says it all.
      const { is, way } = await tryBug(bug, { dir, builds, look });
      report.planted++;
      if (is === "broken") report.broken++;
      else if (is === "green") report.missed.push({ path: bug.path, line: bug.line, from: way.from, to: way.to, was: bug.was.trim(), now: way.text.trim() });
      else report.noticed++;
    }
    if ((await ask(tests, config, dir, env)).is !== "green") throw bad("tests_unstable", "the tests were green before the first bug and are red after the last one was taken out, so they depend on something else, and what they said means nothing");
  });
  report.seconds = Math.round((Date.now() - started) / 1000);
  return report;
}

export async function mutateMain(args) {
  const say = args.json || !process.stderr.isTTY ? undefined : (text) => process.stderr.write(`\r\x1b[K${text}`);
  let report;
  try {
    report = await runMutate({ ...args, say });
  } catch (err) {
    report = { reason: err.code && /^[a-z_]+$/.test(err.code) ? err.code : "mutate_broke", message: err.message };
  }
  if (say) process.stderr.write("\r\x1b[K");
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else if (report.message) console.log(`mutate: ERROR (${report.reason}) ${report.message}`);
  else print(report);
  return report.message ? 2 : 0;
}

function print(r) {
  for (const m of r.missed) console.log(`  NOT NOTICED ${m.path}:${m.line}  ${m.from} became ${m.to || "nothing"}\n      was  ${m.was}\n      now  ${m.now}`);
  if (r.missed.length) console.log("  No test failed on these. Add the case that would, or say why the difference does not matter.");
  for (const path of r.unloaded) console.log(`  NOT LOADED ${path}  no test reads this file, so no bug in it can be noticed`);
  if (!r.planted && !r.unloaded.length) return console.log("mutate: this change adds no line that it knows how to break");
  const rest = [r.broken && `${r.broken} did not build and say nothing`, r.left && `${r.left} more lines were not tried`].filter(Boolean).map((t) => `, ${t}`).join("");
  console.log(`mutate: ${r.noticed} of ${r.planted - r.broken} bugs noticed${rest}, in ${r.seconds}s head=${r.head.slice(0, 12)} tree=${r.tree.slice(0, 12)}`);
}
