import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RULES, compileRepoRules, readChange, scanLines } from "../scripts/rules.mjs";
import { git, initGit, tmpDir, write } from "./helpers.mjs";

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
      ["src/a.ts", j("const apiKey", ` = "${value}";`)],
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
      ["ci.yml", "url: postgres://postgres:postgres@db/test"],
      ["ci.yml", "npm_config_build_from_source: true"],
      ["de.json", '"password": "Passwort"'],
      ["es.yml", "password: Contraseña"],
      ["de.properties", "login.password=Kennwort"],
      ["ci.yml", "token: CODECOV_TOKEN"],
      ["a.yaml", "imagePullSecret: regcred2024"],
      ["package.json", '"my-design-token": "^12.10.3"'],
    ];
    for (const [path, text] of fine) assert.deepEqual(hits(path, text), [], `${path}: ${text}`);
  });

  it("tells generated values from words, whatever the letter case", () => {
    let seed = 11;
    const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
    const sets = { lower: ["abcdefghijklmnopqrstuvwxyz", 16], "lower and digits": ["abcdefghijklmnopqrstuvwxyz0123456789", 16], hex: ["0123456789abcdef", 32], base32: ["ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", 16], base62: ["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", 24] };
    for (const [name, [letters, size]] of Object.entries(sets)) {
      let missed = 0;
      for (let i = 0; i < 500; i++) {
        const random = Array.from({ length: size }, () => letters[next(letters.length)]).join("");
        if (!hits("a.ts", j("const pass", `word = "${random}"`)).length) missed++;
      }
      assert.ok(missed <= 25, `${name}: ${missed} of 500 missed`);
    }
    const words = "ForgotPassword ResetPasswordScreen AuthTokenRepository TOKEN_REPOSITORY AccessTokenGuard auth.password.reset.title #/components/schemas/TokenResponse my-release-postgres CODECOV_TOKEN CsrfTokenInterceptor passwordResetEmailTemplate x-csrf-token OAuth2ClientSecretPost Kennwort Wachtwoord Zugangsdaten contraseña lösenord kubernetes.io/service-account-token".split(" ");
    for (const word of words) assert.deepEqual(hits("a.ts", j("const pass", `word = "${word}"`)), [], word);
  });

  it("accepts one exact known-safe value by its hash, never by a comment", () => {
    const row = [{ path: "a.ts", line: 3, text: j("const apiKey", ` = "${value}"; // reason: test key`) }];
    const [finding] = scanLines(row, { rules: RULES }).findings;
    assert.equal(finding.line, 3);
    assert.match(finding.safe_id, /^[0-9a-f]{16}$/);
    assert.doesNotMatch(JSON.stringify(finding), new RegExp(value));
    assert.deepEqual(scanLines(row, { rules: RULES, knownSafe: [finding.safe_id] }).findings, []);
  });
});

describe("nothing on a line hides behind something else", () => {
  const value = j("q9Zt7", "Lm2Xr4", "Tk1Vb6");
  it("judges every match, and takes a reason only from a comment", () => {
    assert.ok(hits("a.ts", j("{ password", ": 'changeme', token", `: '${value}' }`)).includes("assigned-secret"));
    assert.deepEqual(hits("a.ts", j("p.catch((reason: an", "y) => log(reason))")), ["ts-any"]);
    assert.deepEqual(hits("a.ts", j("function f(x: an", "y, reason: string) {}")), ["ts-any"]);
    assert.deepEqual(hits("a.ts", j('export const reason = "none" as an', "y;")), ["ts-any"]);
    assert.deepEqual(hits("a.ts", j('window.open("https://x.test/?reason=expired") as an', "y;")), ["ts-any"]);
  });

  it("reads the real name of a file that git quotes", () => {
    const dir = tmpDir("quoted-");
    initGit(dir);
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    for (const name of ['we"ird.ts', "tab\there.ts", "naïve ünï.ts"]) write(dir, name, j("const x: an", "y = 1;\n"));
    git(dir, ["add", "-A"]);
    const paths = readChange(dir, base).fresh.map((r) => r.path).filter((p) => p.endsWith(".ts")).sort();
    assert.deepEqual(paths, ["naïve ünï.ts", "tab\there.ts", 'we"ird.ts'].sort());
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
    assert.deepEqual(hits("README.md", j("Rule: a", "ny change needs a test.")), []);
    assert.deepEqual(hits("model.py", "model.fit(x, y)"), []);
  });

  it("lets a written reason through as a visible warning", () => {
    const out = scanLines([{ path: "a.ts", line: 1, text: j("// @ts-", "ignore reason: upstream types are wrong, issue 12") }], { rules: RULES });
    assert.deepEqual(out.findings, []);
    assert.equal(out.warnings.length, 1);
    const written = [
      ["a.test.js", j('test.sk', 'ip("c", () => {}); // reason: "needs a server"')], ["a.ts", j("// @ts-", 'ignore reason: "legacy types"')], ["a.ts", j("// @ts-", "ignore - doesn't type-check, reason: can't change it")],
      ["a.rs", j("#[ig", 'nore] // reason: "needs network"')], ["a.go", j("x() //no", "lint:errcheck // reason: `Close` never fails")], ["a.py", j("import x  # no", "qa: F401  it's fine, reason: can't remove")],
      ["test_a.py", j('@pytest.mark.sk', 'ip(reason="fails since May")')],
    ];
    for (const [path, text] of written) assert.deepEqual(hits(path, text), [], `${path}: ${text}`);
    assert.deepEqual(hits("a.js", j("// eslint-", "disable-next-line no-new -- the call registers itself")), [], "eslint's own form");
    const sql = compileRepoRules([{ id: "raw-sql", files: "\\.ts$", pattern: "query\\(`", fix: "Use the builder in db.ts", bad: "query(`x`)", good: "query(x)" }]);
    assert.deepEqual(hits("a.ts", "query(`select 3 -- all rows`)", sql), ["raw-sql"], "a comment in the text is not a reason");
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
