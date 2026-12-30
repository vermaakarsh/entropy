#!/usr/bin/env node
/**
 * Deterministic skill packaging gate. Zero dependencies.
 *
 * Usage:
 *   node scripts/check-skills.mjs [--root <dir>]
 *   node scripts/check-skills.mjs --negative <dir>
 *   node scripts/check-skills.mjs --classify <files...>
 *   node scripts/check-skills.mjs --clashes <skill folders...>   other packs that want the same work; only reads
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./rules.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(SCRIPT_DIR, "..");

export const BUDGETS = {
  skillBodyMaxLines: 90,
  skillBodyMaxBytes: 6000,
  skillFileMaxLines: 110,
  skillDirMaxBytes: 24000,
  canonMaxLines: 25,
  prBodyMaxLines: 39,
  descriptionMaxChars: 1024,
  jaccardMax: 0.3,
  // The whole surface. Adding one means merging or removing another in the same change.
  skillsMax: 4,
  scriptsMax: 6,
};

const STANDARD_KEYS = new Set(["name", "description", "license"]);
const PRUNE_ONLY_KEY = "disable-model-invocation";

const NEVER = [/fixed because it compiles/i, /safe to skip tests/i, /may declare fixed if it compiles/i];
// Phrases a skill cannot lose without changing its job. They show the words are there, not that they work.
const CONTRACTS = {
  shape: [/recommended answer/, /Write no production code until the answers arrive/, /deep modules/i, /illegal states unrepresentable/i, /throwaway prototype/i, /Do not implement the full feature/, /verification or falsification/],
  prove: [/\bVERIFIED\b/, /\bNOT VERIFIED\b/, /\bINCONCLUSIVE\b/, /NOT RUN/, /implementation-coupled/, /tautological/, /mock drift/, /vacuously true/, /Attack the Premise/, /Never weaken a test/, /climb\.mjs/],
  vet: [/Layer 0/, /red, error, or inconclusive/, /UNPROVEN-HIGH/, /SHOULD-FIX/, /\bNOTE\b/, /BLOCKER/, /sequential/i, /Code Judo/, /WARN/, /after three rounds/, /handoff note for `prune`/, /Do not load `prune`/, /No silent code edits/],
  prune: [/explicit user request/i, /explicitly requested/, /Never delete an operational or security guardrail/, /failing-then-passing fixture/, /< 5%/, /disable-model-invocation: true/],
};

export function parseArgs(argv) {
  const out = {
    root: DEFAULT_ROOT,
    classify: null,
    negative: null,
    clashes: null,
    json: false,
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") out.root = resolve(argv[++i]);
    else if (a === "--negative") out.negative = resolve(argv[++i]);
    else if (a === "--json") out.json = true;
    else if (a === "--classify") {
      out.classify = [];
    } else if (a === "--clashes") out.clashes = [];
    else if (a === "--help" || a === "-h") out.help = true;
    else if (out.clashes) out.clashes.push(resolve(a));
    else if (out.classify) out.classify.push(a);
    else rest.push(a);
  }
  if (rest.length) out.unknown = rest;
  return out;
}

export function parseScalar(raw) {
  const s = raw.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~" || s === "") return s === "" ? "" : null;
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseStrictYaml(text, { nested = false } = {}) {
  const data = {};
  const seen = new Set();
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let currentMap = null;
  let currentKey = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (/\t/.test(line)) {
      throw new Error(`tab indentation on line ${i + 1}`);
    }
    const nestedMatch = nested ? line.match(/^  ([A-Za-z0-9_-]+):\s*(.*)$/) : null;
    if (nestedMatch) {
      if (!currentMap) throw new Error(`unexpected nested key on line ${i + 1}`);
      const key = nestedMatch[1];
      if (Object.prototype.hasOwnProperty.call(currentMap, key)) {
        throw new Error(`duplicate key "${key}"`);
      }
      currentMap[key] = parseScalar(nestedMatch[2]);
      continue;
    }
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) throw new Error(`invalid YAML on line ${i + 1}: ${line}`);
    const key = m[1];
    if (seen.has(key)) throw new Error(`duplicate key "${key}"`);
    seen.add(key);
    if (nested && m[2].trim() === "") {
      currentMap = {};
      currentKey = key;
      data[key] = currentMap;
    } else {
      currentMap = null;
      currentKey = null;
      data[key] = parseScalar(m[2]);
    }
  }
  void currentKey;
  return data;
}

export function parseFrontmatter(markdown) {
  const text = markdown.replace(/^\uFEFF/, "");
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    throw new Error("missing frontmatter block");
  }
  const end = text.indexOf("\n---", 4);
  if (end === -1) throw new Error("unterminated frontmatter block");
  const yaml = text.slice(text.startsWith("---\r\n") ? 5 : 4, end);
  const body = text.slice(end + 4).replace(/^\r?\n/, "");
  const data = parseStrictYaml(yaml, { nested: false });
  return { data, body, yaml };
}

export function tokenize(text) {
  return new Set(
    String(text)
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 1),
  );
}

export function jaccard(a, b) {
  const A = tokenize(a);
  const B = tokenize(b);
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  const union = A.size + B.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function loadDenylist(root) {
  const path = join(root, "scripts", "denylist.json");
  if (!existsSync(path)) {
    return JSON.parse(readFileSync(join(SCRIPT_DIR, "denylist.json"), "utf8"));
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

export function scanDenylist(text, denylist) {
  const hits = [];
  const groups = [
    ["model_slug", denylist.model_slug_patterns || []],
    ["private_path", denylist.private_path_patterns || []],
    ["token", denylist.token_patterns || []],
    ["email", denylist.email_patterns || []],
  ];
  for (const [kind, patterns] of groups) {
    for (const pattern of patterns) {
      const re = new RegExp(pattern, "gi");
      let m;
      while ((m = re.exec(text))) {
        hits.push({ kind, match: m[0], pattern });
      }
    }
  }
  return hits;
}

function walkFiles(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, acc);
    else acc.push(path);
  }
  return acc;
}

function dirBytes(dir) {
  return walkFiles(dir).reduce((n, f) => n + statSync(f).size, 0);
}

function lineCount(text) {
  if (text.length === 0) return 0;
  return text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0);
}

function extractLinks(markdown) {
  const links = [];
  const re = /\[[^\]]*]\(([^)]+)\)/g;
  let m;
  while ((m = re.exec(markdown))) {
    const href = m[1].trim();
    if (!href || href.startsWith("http://") || href.startsWith("https://") || href.startsWith("mailto:")) {
      continue;
    }
    links.push(href.split("#")[0]);
  }
  return links.filter(Boolean);
}

export function listSkillDirs(skillsRoot) {
  if (!existsSync(skillsRoot)) return [];
  return readdirSync(skillsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(skillsRoot, e.name))
    .filter((d) => existsSync(join(d, "SKILL.md")));
}

function readOpenai(skillDir) {
  const path = join(skillDir, "agents", "openai.yaml");
  if (!existsSync(path)) return { path, missing: true, data: null };
  const data = parseStrictYaml(readFileSync(path, "utf8"), { nested: true });
  return { path, missing: false, data };
}

/** Every canon rule names what holds it, and each name must exist: a script, or a code a script reports. */
export function checkHeldBy(canon, root, scripts) {
  const failures = [];
  const source = scripts.map((n) => readFileSync(join(root, "scripts", n), "utf8")).join("\n");
  for (const rule of canon.split("\n").filter((l) => /^\d+\. /.test(l))) {
    const label = rule.slice(0, 50);
    const holder = /Held by: (.+)$/.exec(rule)?.[1];
    const names = [...(holder || "").matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    if (!holder || (!names.length && holder.trim() !== "judgement")) failures.push(`CANON.md: "${label}..." does not say what holds it`);
    for (const name of names) {
      if (!scripts.includes(name) && !source.includes(`"${name}"`)) failures.push(`CANON.md: "${label}..." names \`${name}\`, which no script has`);
    }
  }
  return failures;
}

export function checkSkillTree(root, options = {}) {
  const failures = [];
  const skillsRoot = join(root, "skills");
  const denylist = options.denylist || loadDenylist(root);
  const skillDirs = listSkillDirs(skillsRoot);

  if (skillDirs.length === 0) failures.push("no skills found under skills/");
  if (skillDirs.length > BUDGETS.skillsMax) failures.push(`surface: ${skillDirs.length} skills exceeds ${BUDGETS.skillsMax}; merge or remove one`);
  const scripts = existsSync(join(root, "scripts")) ? readdirSync(join(root, "scripts")).filter((n) => n.endsWith(".mjs")) : [];
  if (scripts.length > BUDGETS.scriptsMax) failures.push(`surface: ${scripts.length} scripts exceeds ${BUDGETS.scriptsMax}; merge or remove one`);

  const descriptions = [];

  for (const skillDir of skillDirs) {
    const name = skillDir.split(sep).pop();
    const skillPath = join(skillDir, "SKILL.md");
    const rel = relative(root, skillPath);
    let parsed;
    try {
      parsed = parseFrontmatter(readFileSync(skillPath, "utf8"));
    } catch (err) {
      failures.push(`${rel}: ${err.message}`);
      continue;
    }
    const { data, body } = parsed;
    const raw = readFileSync(skillPath, "utf8");

    for (const key of Object.keys(data)) {
      if (STANDARD_KEYS.has(key)) continue;
      if (key === PRUNE_ONLY_KEY) {
        if (name !== "prune") {
          failures.push(`${rel}: ${PRUNE_ONLY_KEY} is allowlisted only on prune`);
        } else if (data[key] !== true) {
          failures.push(`${rel}: ${PRUNE_ONLY_KEY} must be true`);
        }
        continue;
      }
      failures.push(`${rel}: unknown frontmatter key "${key}"`);
    }

    if (typeof data.name !== "string" || !data.name.trim()) {
      failures.push(`${rel}: missing name`);
    } else if (data.name !== name) {
      failures.push(`${rel}: name "${data.name}" must match directory "${name}"`);
    } else if (!/^[a-z][a-z0-9]*$/.test(data.name)) {
      failures.push(`${rel}: name must be a single lowercase word`);
    }

    if (typeof data.description !== "string" || !data.description.trim()) {
      failures.push(`${rel}: missing description`);
    } else if (data.description.length > BUDGETS.descriptionMaxChars) {
      failures.push(`${rel}: description exceeds ${BUDGETS.descriptionMaxChars} chars`);
    } else {
      descriptions.push({ name, description: data.description });
    }

    if (data.license !== undefined && typeof data.license !== "string") {
      failures.push(`${rel}: license must be a string`);
    }

    if (name === "prune" && data[PRUNE_ONLY_KEY] !== true) {
      failures.push(`${rel}: prune must set disable-model-invocation: true`);
    }

    const bodyLines = lineCount(body);
    const fileLines = lineCount(raw);
    if (!body.trim()) failures.push(`${rel}: empty body`);
    if (bodyLines > BUDGETS.skillBodyMaxLines) {
      failures.push(`${rel}: body ${bodyLines} lines exceeds ${BUDGETS.skillBodyMaxLines}`);
    }
    if (Buffer.byteLength(body, "utf8") > BUDGETS.skillBodyMaxBytes) {
      failures.push(`${rel}: body exceeds ${BUDGETS.skillBodyMaxBytes} bytes`);
    }
    if (fileLines > BUDGETS.skillFileMaxLines) {
      failures.push(`${rel}: file ${fileLines} lines exceeds ${BUDGETS.skillFileMaxLines}`);
    }
    const bytes = dirBytes(skillDir);
    if (bytes > BUDGETS.skillDirMaxBytes) {
      failures.push(`${relative(root, skillDir)}: folder ${bytes} bytes exceeds ${BUDGETS.skillDirMaxBytes}`);
    }

    let openai;
    try {
      openai = readOpenai(skillDir);
    } catch (err) {
      failures.push(`${relative(root, join(skillDir, "agents", "openai.yaml"))}: ${err.message}`);
      openai = { missing: true, data: null };
    }
    if (openai.missing) {
      failures.push(`${name}: missing agents/openai.yaml`);
    } else {
      const implicit = openai.data?.policy?.allow_implicit_invocation;
      const disabled = data[PRUNE_ONLY_KEY] === true;
      if (disabled && implicit !== false) {
        failures.push(`${name}: openai.yaml must set policy.allow_implicit_invocation: false`);
      }
      if (!disabled && implicit === false) {
        failures.push(`${name}: allow_implicit_invocation false requires disable-model-invocation: true`);
      }
    }

    const contract = CONTRACTS[name];
    for (const re of contract || []) if (!re.test(raw)) failures.push(`${rel}: missing contract ${re}`);
    for (const re of NEVER) if (re.test(raw)) failures.push(`${rel}: forbidden phrase ${re}`);

    for (const file of walkFiles(skillDir)) {
      if (!/\.(md|yaml|yml|txt)$/.test(file)) continue;
      const text = readFileSync(file, "utf8");
      for (const hit of scanDenylist(text, denylist)) {
        failures.push(`${relative(root, file)}: denylist ${hit.kind} matched ${JSON.stringify(hit.match)}`);
      }
      if (file.endsWith(".md")) {
        for (const href of extractLinks(text)) {
          const target = resolve(dirname(file), href);
          if (!existsSync(target)) {
            failures.push(`${relative(root, file)}: broken link ${href}`);
          }
        }
      }
    }
  }

  for (let i = 0; i < descriptions.length; i++) {
    for (let j = i + 1; j < descriptions.length; j++) {
      const score = jaccard(descriptions[i].description, descriptions[j].description);
      if (score >= BUDGETS.jaccardMax) {
        failures.push(
          `trigger overlap ${descriptions[i].name}/${descriptions[j].name} Jaccard ${score.toFixed(3)} >= ${BUDGETS.jaccardMax}`,
        );
      }
    }
  }

  const canon = join(root, "CANON.md");
  if (existsSync(canon)) {
    const lines = lineCount(readFileSync(canon, "utf8"));
    if (lines > BUDGETS.canonMaxLines) {
      failures.push(`CANON.md: ${lines} lines exceeds ${BUDGETS.canonMaxLines}`);
    }
    if (scripts.length) failures.push(...checkHeldBy(readFileSync(canon, "utf8"), root, scripts));
  } else if (!options.allowMissingCanon) {
    failures.push("CANON.md missing");
  }

  const prBody = join(root, "skills", "vet", "references", "pr-body.md");
  if (existsSync(prBody)) {
    const lines = lineCount(readFileSync(prBody, "utf8"));
    if (lines > BUDGETS.prBodyMaxLines) {
      failures.push(`skills/vet/references/pr-body.md: ${lines} lines is not < 40`);
    }
  }

  const scanRoots = options.scanRoots || [
    "skills",
    "README.md",
    "CANON.md",
    "SCOPE.md",
    "SOURCES.md",
    ".out-of-scope",
  ];
  for (const entry of scanRoots) {
    const path = join(root, entry);
    if (!existsSync(path)) continue;
    const files = statSync(path).isDirectory() ? walkFiles(path) : [path];
    for (const file of files) {
      if (!/\.(md|json|yml|yaml|txt|tsv)$/.test(file)) continue;
      if (file.includes(`${sep}bad-skills${sep}`)) continue;
      const text = readFileSync(file, "utf8");
      for (const hit of scanDenylist(text, denylist)) {
        failures.push(`${relative(root, file)}: denylist ${hit.kind} matched ${JSON.stringify(hit.match)}`);
      }
    }
  }

  return { ok: failures.length === 0, failures, skillCount: skillDirs.length };
}

// Only these exact files may merge without a person. Text that instructs an agent, or
// records a decision, is not "just docs", so everything else is class G.
const D_EXACT = new Set(["README.md", "SOURCES.md"]);
const M_EXACT = new Set(["LICENSE", ".gitignore", ".gitattributes"]);

export function linkedDocsFromSkills(root) {
  const linked = new Set();
  const skillsRoot = join(root, "skills");
  for (const file of walkFiles(skillsRoot)) {
    if (!file.endsWith(".md")) continue;
    const text = readFileSync(file, "utf8");
    for (const href of extractLinks(text)) {
      const abs = resolve(dirname(file), href);
      const rel = relative(root, abs).split(sep).join("/");
      if (!rel.startsWith("..")) linked.add(rel);
    }
  }
  return linked;
}

export function classifyPath(filePath, { linkedDocs = new Set() } = {}) {
  const p = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (p.startsWith("skills/") || linkedDocs.has(p)) return "B";
  if (M_EXACT.has(p)) return "M";
  return D_EXACT.has(p) ? "D" : "G";
}

export function classifyFiles(files, root) {
  const linkedDocs = existsSync(join(root, "skills"))
    ? linkedDocsFromSkills(root)
    : new Set();
  return files.map((file) => ({ path: file, class: classifyPath(file, { linkedDocs }) }));
}

export function runNegativeSuite(negativeRoot, denylist) {
  const results = [];
  if (!existsSync(negativeRoot)) {
    return { ok: false, results: [{ name: negativeRoot, ok: false, error: "missing negative suite" }] };
  }
  for (const entry of readdirSync(negativeRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(negativeRoot, entry.name);
    const expectPass = existsSync(join(dir, "EXPECT_PASS"));
    const report = checkSkillTree(dir, {
      denylist,
      allowMissingCanon: existsSync(join(dir, "CANON.md")) ? false : true,
    });
    const passed = report.ok;
    // Failing is not enough: it must fail for the fault that was planted.
    const reason = expectPass ? null : readFileSync(join(dir, "EXPECT_FAIL"), "utf8").trim();
    const ok = expectPass ? passed : report.failures.some((f) => f.includes(reason));
    results.push({
      name: entry.name,
      expect: expectPass ? "pass" : "fail",
      passed,
      ok,
      failures: report.failures,
    });
  }
  return { ok: results.every((r) => r.ok) && results.length > 0, results };
}

// ------------------------------------------------- clashes with other skill packs

/** Other packs write ordinary YAML, so read only the few keys needed, and leniently. */
function readHeader(text) {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (!block) throw new Error("no frontmatter");
  const get = (key) => {
    const m = new RegExp(`^${key}:[ \\t]*(?:[>|][+-]?[ \\t]*)?(.*(?:\\r?\\n[ \\t]+.*)*)`, "m").exec(block);
    return m ? m[1].replace(/\s+/g, " ").trim().replace(/^(["'])(.*)\1$/, "$2") : "";
  };
  if (!get("description")) throw new Error("no description");
  return { name: get("name"), description: get("description"), disable: get("disable-model-invocation") === "true" };
}

const ENTROPY_NAMES = new Set(["shape", "prove", "vet", "prune"]);
const TRIGGER_HINTS = [
  { skill: "shape", words: ["design", "architect", "domain", "prototype", "module"] },
  { skill: "prove", words: ["test", "tdd", "verify", "diagnos", "bug"] },
  { skill: "vet", words: ["review", "pull request", "pr "] },
  { skill: "prune", words: ["deslop", "prune", "cleanup", "refactor", "dead code"] },
];

function findSkillFiles(dir, acc = []) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return acc;
  const skill = join(dir, "SKILL.md");
  if (existsSync(skill)) {
    acc.push(skill);
    return acc;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git") {
      findSkillFiles(join(dir, entry.name), acc);
    }
  }
  return acc;
}

function loadSkills(dirs) {
  const skills = [];
  for (const dir of dirs) {
    for (const file of findSkillFiles(dir)) {
      try {
        const header = readHeader(readFileSync(file, "utf8"));
        skills.push({ file, dir, ...header, name: header.name || basename(resolve(file, "..")) });
      } catch (err) {
        skills.push({
          file,
          dir,
          name: basename(resolve(file, "..")),
          description: "",
          error: err.message,
        });
      }
    }
  }
  return skills;
}

function hintHits(description, skillName) {
  const text = `${skillName} ${description}`.toLowerCase();
  return TRIGGER_HINTS.filter((h) => h.words.some((w) => text.includes(w))).map((h) => h.skill);
}

export function scanOverlap(dirs) {
  const skills = loadSkills(dirs);
  const findings = [];

  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const a = skills[i];
      const b = skills[j];
      if (a.name === b.name) {
        findings.push({
          kind: "name-collision",
          a: a.file,
          b: b.file,
          detail: `duplicate skill name "${a.name}"`,
        });
      }
      if (a.description && b.description) {
        const score = jaccard(a.description, b.description);
        if (score >= 0.3) {
          findings.push({
            kind: "description-overlap",
            a: a.file,
            b: b.file,
            jaccard: Number(score.toFixed(3)),
            detail: `Jaccard ${score.toFixed(3)} >= 0.3`,
          });
        }
      }
    }
  }

  for (const skill of skills) {
    if (ENTROPY_NAMES.has(skill.name)) continue;
    if (skill.disable) continue;
    const hits = hintHits(skill.description, skill.name);
    for (const owned of hits) {
      findings.push({
        kind: "trigger-quarantine",
        a: skill.file,
        detail: `"${skill.name}" looks model-invoked and overlaps entropy "${owned}"`,
        owned,
      });
    }
  }

  const guidance = [
    "This scan is read-only. It never edits harness config.",
    "If another pack auto-triggers on design, test, review, or cleanup:",
    "  1. Disable those model-invoked skills in the harness skill settings.",
    "  2. Disable any parent orchestrator that loads the overlapping pack.",
    "  3. If the team will not disable the other pack, invoke entropy skills by name only.",
    "Never leave two model-invoked skills enabled for the same trigger moment.",
    "Harness notes:",
    "  - Claude Code / compatible: disable the skill or set disable-model-invocation on the other pack.",
    "  - OpenAI-style agents: set policy.allow_implicit_invocation: false on the overlapping skill.",
    "  - Cursor-style agents: disable the overlapping skill or its parent rule/plugin.",
  ];

  return { skills: skills.map((s) => ({ name: s.name, file: s.file, disable: !!s.disable, error: s.error })), findings, guidance };
}

/** Prints what clashes. Input that could not be read is an error, never a clean result. */
function clashes(dirs, json) {
  const report = scanOverlap(dirs);
  const unread = report.skills.filter((s) => s.error);
  const blind = unread.length > 0 || report.skills.length === 0;
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`clashes: scanned ${report.skills.length} skill(s) in ${dirs.length} folder(s)`);
    for (const s of unread) console.log(`- unread: ${s.file}: ${s.error}`);
    if (blind) console.log("clashes: ERROR, some or all input could not be read, so this is not a clean result");
    else if (!report.findings.length) console.log("clashes: none found");
    for (const f of report.findings) console.log([`- ${f.kind}: ${f.detail}`, f.a, f.b].filter(Boolean).join("\n    "));
    console.log(`\n${report.guidance.join("\n")}`);
  }
  return blind ? 2 : 0;
}

function printHelp() {
  console.log(`check-skills.mjs — packaging, contracts, classifier

  node scripts/check-skills.mjs [--root <dir>] [--json]
  node scripts/check-skills.mjs --negative <dir>
  node scripts/check-skills.mjs --classify <files...>
  node scripts/check-skills.mjs --clashes <skill folders...>
`);
}

export function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return 0;
  }
  if (args.unknown) {
    console.error(`unknown arguments: ${args.unknown.join(" ")}`);
    return 2;
  }
  if (args.clashes) {
    if (args.clashes.length) return clashes(args.clashes, args.json);
    console.error("--clashes needs the folders where your agent finds skills");
    return 2;
  }
  if (args.classify) {
    const rows = classifyFiles(args.classify, args.root);
    for (const row of rows) console.log(`${row.class}\t${row.path}`);
    return 0;
  }
  if (args.negative) {
    const denylist = loadDenylist(args.root);
    const report = runNegativeSuite(args.negative, denylist);
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else {
      for (const r of report.results) {
        const mark = r.ok ? "OK" : "BAD";
        console.log(`${mark} ${r.name} expect=${r.expect} passed=${r.passed}`);
        if (!r.ok) for (const f of r.failures.slice(0, 8)) console.log(`    ${f}`);
      }
    }
    return report.ok ? 0 : 1;
  }
  const report = checkSkillTree(args.root);
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else if (report.ok) {
    console.log(`check-skills: ${report.skillCount} skills OK`);
  } else {
    for (const f of report.failures) console.error(f);
    console.error(`check-skills: ${report.failures.length} failure(s)`);
  }
  return report.ok ? 0 : 1;
}

if (isMain(import.meta.url)) process.exit(main());
