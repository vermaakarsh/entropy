#!/usr/bin/env node
/**
 * Read-only skill overlap scanner. Never mutates user config.
 *
 *   node scripts/doctor.mjs --dirs <dir> [<dir>...] [--json]
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { jaccard } from "./check-skills.mjs";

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

export function parseArgs(argv) {
  const out = { dirs: [], json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dirs") {
      while (argv[i + 1] && !argv[i + 1].startsWith("--")) out.dirs.push(resolve(argv[++i]));
    } else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else out.unknown = (out.unknown || []).concat(a);
  }
  return out;
}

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

export function loadSkills(dirs) {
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

function printHelp() {
  console.log(`doctor.mjs — read-only overlap scanner

  node scripts/doctor.mjs --dirs <dir> [<dir>...] [--json]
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
  if (args.dirs.length === 0) {
    console.error("doctor: pass --dirs <skill-root> [...]. This command never mutates config.");
    return 2;
  }
  const report = scanOverlap(args.dirs);
  const unread = report.skills.filter((s) => s.error);
  const blind = unread.length > 0 || report.skills.length === 0;
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`doctor: scanned ${report.skills.length} skill(s) in ${args.dirs.length} dir(s)`);
    for (const s of unread) console.log(`- unread: ${s.file}: ${s.error}`);
    if (blind) console.log("doctor: ERROR, some or all input could not be read, so this is not a clean result");
    else if (report.findings.length === 0) console.log("doctor: no overlap findings");
    for (const f of report.findings) {
      console.log(`- ${f.kind}: ${f.detail}`);
      if (f.a) console.log(`    ${f.a}`);
      if (f.b) console.log(`    ${f.b}`);
    }
    console.log("");
    for (const line of report.guidance) console.log(line);
  }
  return blind ? 2 : 0;
}

const isDirect = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) process.exit(main());
