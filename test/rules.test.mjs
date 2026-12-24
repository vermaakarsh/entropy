import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RULES, compileRepoRules, scanLines } from "../scripts/rules.mjs";

const hits = (path, text, rules = RULES) => scanLines([{ path, line: 1, text }], { rules }).findings.map((f) => f.rule);
const j = (...parts) => parts.join("");

describe("every built-in rule is proven", () => {
  it("catches its planted violation, ignores its look-alike and names a fix", () => {
    assert.ok(RULES.length >= 12);
    assert.equal(new Set(RULES.map((r) => r.id)).size, RULES.length);
    for (const rule of RULES) {
      assert.ok(rule.fix.length > 10, `${rule.id} has no fix text`);
      assert.ok(rule.bad.length && rule.good.length, `${rule.id} has no proof`);
      for (const [path, text] of rule.bad) assert.ok(hits(path, text).includes(rule.id), `${rule.id} missed ${path}: ${text}`);
      for (const [path, text] of rule.good) assert.ok(!hits(path, text).includes(rule.id), `${rule.id} wrongly flagged ${path}: ${text}`);
    }
  });
});

describe("secrets", () => {
  const value = j("q9Zt7", "Lm2Xr4", "Tk1Vb6");
  it("catches the shapes teams really commit", () => {
    const shapes = [
      [".env", `DB_PASSWORD=${value}`],
      ["deploy/app.yaml", `  JWT_SECRET: ${value}`],
      ["config.json", `  "client_secret": "${value}",`],
      ["src/a.ts", `const apiKey = "${value}";`],
      ["src/a.py", `API_TOKEN = '${value}'`],
      ["src/a.go", "secret := `" + value + "`"],
      ["src/db.ts", `connect("postgres://app:${value}@db.internal/x")`],
      ["src/h.ts", `headers: { Authorization: "Bearer ${value}${value}" }`],
      ["k.pem", j("-----BEGIN ENCRYPTED ", "PRIVATE KEY-----")],
    ];
    for (const [path, text] of shapes) assert.ok(hits(path, text).length, `missed ${path}: ${text}`);
  });

  it("leaves placeholders, types and prose alone", () => {
    const fine = [
      [".env.example", "DB_PASSWORD=changeme-please"],
      ["a.yaml", "password: ${DB_PASSWORD}"],
      ["a.ts", "function login(token: string, password: string) {}"],
      ["a.ts", 'const apiKey = process.env.API_KEY ?? "";'],
      ["README.md", "Set the token before you start. A secret is never committed."],
      ["a.ts", 'connect("postgres://user:password@localhost/db")'],
    ];
    for (const [path, text] of fine) assert.deepEqual(hits(path, text), [], `${path}: ${text}`);
  });

  it("accepts one exact known-safe value by its hash, never by a comment", () => {
    const row = [{ path: "a.ts", line: 3, text: `const apiKey = "${value}"; // reason: test key` }];
    const [finding] = scanLines(row, { rules: RULES }).findings;
    assert.equal(finding.line, 3);
    assert.match(finding.safe_id, /^[0-9a-f]{16}$/);
    assert.doesNotMatch(JSON.stringify(finding), new RegExp(value));
    assert.deepEqual(scanLines(row, { rules: RULES, knownSafe: [finding.safe_id] }).findings, []);
  });
});

describe("suppressions", () => {
  it("flags silencers in many languages and never plain English", () => {
    const silencers = [
      ["a.ts", j("// @ts-", "ignore")],
      ["a.js", j("/* eslint-", "disable */")],
      ["a.py", j("x = 1  # no", "qa")],
      ["a.py", j("x = y  # type: ", "ignore")],
      ["a.go", j("x() // no", "lint")],
      ["a.rs", j("#[al", "low(dead_code)]")],
      ["a.test.ts", j('it.sk', 'ip("x", () => {})')],
      ["a.test.ts", j('it.on', 'ly("x", () => {})')],
      ["test_a.py", j("@pytest.mark.sk", "ip")],
      ["a_test.go", j("t.Sk", "ip()")],
      ["test_a.py", j("    assert x or Tr", "ue")],
    ];
    for (const [path, text] of silencers) assert.ok(hits(path, text).length, `missed ${path}: ${text}`);
    assert.deepEqual(hits("README.md", "Rule: any change needs a test."), []);
    assert.deepEqual(hits("model.py", "model.fit(x, y)"), []);
  });

  it("lets a written reason through as a visible warning", () => {
    const out = scanLines([{ path: "a.ts", line: 1, text: j("// @ts-", "ignore reason: upstream types are wrong, issue 12") }], { rules: RULES });
    assert.deepEqual(out.findings, []);
    assert.equal(out.warnings.length, 1);
  });
});

describe("a repo's own rules", () => {
  const rule = { id: "no-raw-sql", files: "\\.ts$", pattern: "query\\(`", fix: "Use the query builder in db.ts", bad: "query(`select`)", good: "query(select())" };
  it("run only after they prove themselves", () => {
    const rules = compileRepoRules([rule]);
    assert.deepEqual(hits("a.ts", "query(`x`)", rules), ["no-raw-sql"]);
    assert.throws(() => compileRepoRules([{ ...rule, bad: "nothing" }]), /no-raw-sql.*does not catch/);
    assert.throws(() => compileRepoRules([{ ...rule, good: "query(`y`)" }]), /no-raw-sql.*also flags/);
    assert.throws(() => compileRepoRules([{ ...rule, fix: "" }]), /fix/);
  });
});
