import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { delimiter, join } from "node:path";
import { RULES, compileRepoRules, isOurCode, isTestFile, readChange, scanLines } from "../scripts/rules.mjs";
import { git, initGit, tmpDir, write } from "./helpers.mjs";

const hits = (path, text, rules = RULES) => scanLines([{ path, line: 1, text }], { rules }).findings.map((f) => f.rule);
const j = (...parts) => parts.join("");

describe("every built-in rule is proven", () => {
  it("searches one very long line, as in a minified file, in time that grows with its length", () => {
    const started = Date.now();
    const fill = (part) => part.repeat(30_000 / part.length);
    for (const part of ["-", ".", "ab-", "a.b=", "x_"]) scanLines([{ path: "a.js", line: 1, text: fill(part) }, { path: "a.yaml", line: 1, text: fill(part) }]);
    scanLines([{ path: "a.js", line: 1, text: `token = "${fill(".")}a"` }, { path: "a.py", line: 1, text: `x = 1  # ${"no"}qa ${fill("(")}` }]);
    assert.ok(Date.now() - started < 1_000, `${Date.now() - started} ms`);
    const value = ["q9Zt7", "Lm2Xr4", "Tk1Vb6"].join("");
    const long = [["a.js", `${"service".repeat(20)}ApiKey = "${value}"`], ["application.properties", `spring.cloud.${"gateway.route.".repeat(8)}client-secret=${value}`], ["values.yaml", `${"SERVICE_".repeat(11)}PASSWORD: ${value}`]];
    for (const [path, text] of long) assert.equal(scanLines([{ path, line: 1, text }]).findings.length, 1, `the name in ${path} is long, and the key is still found`);
  });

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
      ["ja.json", '"password": "パスワードを忘れた?"'],
      ["ja.json", '"invalidPassword": "パスワードは8文字以上で入力してください"'],
      ["zh.json", '"password": "密码长度为8-16位字符"'],
      ["ko.json", '"password": "비밀번호는8자이상,50%"'],
      ["th.json", '"password": "รหัสผ่านต้องมี8ตัวขึ้นไป"'],
      ["fi.json", '"password": "Käyttäjätunnus"'],
      ["pl.json", '"password": "Hasło_użytkownika"'],
      ["es.json", '"password": "Contraseña(s)"'],
      ...["--color-gray-500", "--cyan-950", "var(--fuchsia-950)", "--radius-2xl", "text-sky-500", "bg-cyan-50"].map((name) => ["theme.ts", j("const tok", `en = "${name}"`)]),
      ["a.ts", j("const pass", 'word = "●●●●●●●●"')],
      ["en.json", '"password": "Password…"'],
      ["fr.json", '"password": "Mot-de-passe-oublié"'],
    ];
    for (const [path, text] of fine) assert.deepEqual(hits(path, text), [], `${path}: ${text}`);
  });

  it("tells generated values from words, whatever the letter case", () => {
    let seed = 11;
    const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
    const lower = "abcdefghijklmnopqrstuvwxyz";
    const upper = lower.toUpperCase();
    const all = `${lower}${upper}0123456789`;
    const sets = [[lower, 12], [lower, 16], [`${lower}0123456789`, 12], [`${lower}0123456789`, 16], [`${lower}${upper}`, 10], [`${lower}${upper}`, 12], [`${lower}${upper}`, 16], [all, 10], [all, 12], [all, 16], [all, 24], [`${all}!@%^&*-_`, 12], [`${all}+/`, 12], ["0123456789abcdef", 32], [`${upper}234567`, 16], ["0123456789", 14]];
    for (const [letters, size] of sets) {
      const name = `${size} of ${letters.slice(0, 40)}`;
      let missed = 0;
      for (let i = 0; i < 500; i++) {
        const random = Array.from({ length: size }, () => letters[next(letters.length)]).join("");
        if (!hits("a.ts", j("const pass", `word = "${random}"`)).length) missed++;
      }
      assert.ok(missed <= 25, `${name}: ${missed} of 500 missed`);
    }
    const words = "ForgotPassword ResetPasswordScreen AuthTokenRepository TOKEN_REPOSITORY AccessTokenGuard auth.password.reset.title #/components/schemas/TokenResponse my-release-postgres CODECOV_TOKEN CsrfTokenInterceptor passwordResetEmailTemplate x-csrf-token OAuth2ClientSecretPost Kennwort Wachtwoord Zugangsdaten contraseña lösenord kubernetes.io/service-account-token my-secret id_token Пароль test-token-123 AWS_SESSION_TOKEN_2 AccessTokenV2 Sha256TokenHasher Straßenname https://login.example.test/common/oauth2/v2.0/token arn:aws:secretsmanager:us-east-1:123456789012:secret:app-AbCdEf MATRIX_${token}_ACCESS_TOKEN QWEN_CLI_API_KEY github_webhook tok-${suffix}".split(" ");
    for (const word of words) assert.deepEqual(hits("a.ts", j("const tok", `en = "${word}"`)), [], word);
    const labels = ["ForgotPassword", "auth.password.reset.title", "Passwort", "Password:", "/reset-password/:token"];
    for (const word of labels) assert.deepEqual(hits("a.ts", j("pass", `word: "${word}"`)), [], word);
    // Under the name password, a digit or a symbol among the words is enough to report it.
    for (const chosen of ["Winter2024!Sale", "S3cure!Pass", "MyCompany2024!", "Company2024", "84129465730218", "SummerHoliday!", "SummerHoliday?", "Zürich!2024x9K", "Kx9£vQ2mTz7Lp4", "Straße!Haus", "PostgresV15", "BlueOrangeV2", "MonkeyS3Banana", "blue-orange-77", j("Пароль:q9Zt7", "Lm2Xr4"), j("“xKqvT", "zWprGbnJ")]) {
      assert.ok(hits("a.ts", j("const pass", `word = "${chosen}"`)).length, chosen);
      assert.ok(hits(".env", j("ADMIN_PASS", `WORD=${chosen}`)).length, chosen);
    }
    // Under the other names, words joined with a number are. Words set apart from it look like a label.
    for (const chosen of ["SuperSecret2024", "MonkeyBanana42", "BlueOrange7788", "trustno1trustno1", "SuperSecret2024/", "Super/Secret2024", "Zürich!2024x9K", "Kx9£vQ2mTz7Lp4", "Monkey-Banana-2024x", j("Пароль:q9Zt7", "Lm2Xr4")]) {
      for (const name of ["JWT_SEC\0RET", "webhookTok\0en", "api\0Key"]) {
        assert.ok(hits("a.ts", `const ${name.replace("\0", "")} = "${chosen}"`).length, chosen);
        if (name[0] !== "a") assert.ok(hits(".env", `${name.replace("\0", "")}=${chosen}`).length, chosen);
      }
    }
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

it("reads a change through a stand-in for git that expects a whole git folder", () => {
  // Agents run in sandboxes that wrap git. Claude Code's enters the objects folder of every GIT_DIR.
  const dir = tmpDir("wrapped-");
  initGit(dir);
  const base = git(dir, ["rev-parse", "HEAD"]).trim();
  write(dir, "a.txt", "one\n");
  git(dir, ["add", "-A"]);
  const bin = tmpDir("bin-");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  write(bin, "git", `#!/bin/sh\n[ -z "$GIT_DIR" ] || [ -d "$GIT_DIR/objects" ] || exit 1\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  try {
    assert.deepEqual(readChange(dir, base).added.map((r) => r.text), ["one"]);
  } finally {
    process.env.PATH = path;
  }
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
    for (const [path, text] of [["a.test.mjs", j('it("runs", { sk', "ip: false }, () => {")], ["query.ts", j("db.find({ sk", "ip: 10, take: 5 })")], ["a.test.ts", j('it("pages", async () => expect(await db.find({ sk', "ip: 10 })).toEqual([]));")]]) assert.deepEqual(hits(path, text), [], text);
  });

  it("asks a reason for a test that is always off, and nothing for one that is on or decided while running", () => {
    // Spelled here, so that this file does not hold what the rule looks for.
    const seen = (path, sample) => {
      const text = sample.replaceAll("S~", "skip").replaceAll("T~", "todo");
      const { findings, warnings } = scanLines([{ path, line: 1, text }], { rules: RULES });
      return `${findings.map((f) => f.rule)}/${warnings.length}`;
    };
    const cases = {
      "test-off/0": [
        ["a.test.mjs", 'it.S~("handles the device", () => {});'], ["a.test.mjs", "describe.T~(name, () => {"],
        ["test_a.py", "pytestmark = pytest.mark.S~"], ["test_a.py", "pytestmark = [pytest.mark.S~]"],
      ],
      "/1": [
        ["a.test.mjs", 'describe.S~("old", () => { // reason: fails since May'],
        ["test_a.py", 'pytestmark = pytest.mark.S~(reason="fails since May")'],
      ],
      "/0": [
        // What an option says is known only once the tests run, so the gate counts instead.
        ["a.test.mjs", 'it("x", { S~: true }, () => {'], ["a.test.mjs", 'it("x", { S~: "CI" in process.env }, () => {'], ["a.test.mjs", 'it("x", { S~: false }, () => {});'],
        ["a.test.mjs", 'it("x", { S~: !have("git") && "git is not installed" }, () => {'], ["a.test.mjs", 'it("x", { S~: !process.env.DB }, () => {'], ["a.test.mjs", 'it("x", { S~: process.env.CI === "true" }, () => {'],
        ["a.test.mjs", 'it("x", { S~: trueOnWindows }, () => {'], ["a.test.mjs", 'it("pages", async () => list({ S~: true }));'],
        ["test_a.py", '    pytest.S~("needs docker")'], ["test_a.py", "    pytest.S~("], ["test_a.py", "pytestmark = pytest.mark.S~if("], ["test_a.py", "pytestmark = pytest.mark.S~("],
      ],
    };
    for (const [expected, rows] of Object.entries(cases)) for (const [path, text] of rows) assert.equal(seen(path, text), expected, text);
  });

  it("lets a written reason through as a visible warning", () => {
    const out = scanLines([{ path: "a.ts", line: 1, text: j("// @ts-", "ignore reason: upstream types are wrong, issue 12") }], { rules: RULES });
    assert.deepEqual(out.findings, []);
    assert.equal(out.warnings.length, 1);
    const written = [
      ["a.test.js", j('test.sk', 'ip("c", () => {}); // reason: "needs a server"')], ["a.ts", j("// @ts-", 'ignore reason: "legacy types"')], ["a.ts", j("// @ts-", "ignore - doesn't type-check, reason: can't change it")],
      ["a.rs", j("#[ig", 'nore] // reason: "needs network"')], ["a.go", j("x() //no", "lint:errcheck // reason: `Close` never fails")], ["a.py", j("import x  # no", "qa: F401  it's fine, reason: can't remove")],
      ["test_a.py", j('@pytest.mark.sk', 'ip(reason="fails since May")')], ["a.rs", j("#[ig", 'nore = "needs a device"]')],
    ];
    assert.equal(scanLines([{ path: "a.rs", line: 1, text: written.find(([path]) => path === "a.rs")[1] }], { rules: RULES }).warnings.length, 1, "shown, so that the count of tests set aside is right");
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

describe("which files count", () => {
  it("counts every kind of file a person looks after, and knows tests in many languages", () => {
    for (const p of ["tools/tools.json", "a.cpp", "a.h", "Makefile", "Dockerfile", "bin/run", "main.tf", "a.lua", "app.ini", "prompts/system.md", "a.jl"]) assert.ok(isOurCode(p), p);
    for (const p of ["README.md", "docs/a.json", "package-lock.json", "npm-shrinkwrap.json", "Cargo.lock", "cases.jsonl", "data.csv", "vendor/a.c", "a.generated.ts", "x/__snapshots__/a.snap", ".entropy/gate.mjs", "src/test/java/ATest.java", "api/user.pb.go", "api/user_pb2.py", "api/user_pb2_grpc.py", "lib/user.g.dart", "locale/de.po", "map.geojson", "app.js.map", ".terraform.lock.hcl", "data/old_labels.json"]) assert.ok(!isOurCode(p), p);
    for (const p of ["src/data/repository.ts", "settings/labels.json"]) assert.ok(isOurCode(p), p);
    for (const p of ["shop/tests.py", "MyApp.Tests/Helpers.cs", "AppUITests/Login.swift", "app/src/androidTest/java/A.java", "UnitTest1.cs", "foo_unittest.cc", "src/FooTest.cpp", "test_foo.cpp", "app.e2e-spec.ts", "login.cy.ts", "foo.test-d.ts", "FooSuite.scala", "tests/CartTestCase.php", "CartTestCase.php"]) assert.ok(isTestFile(p), p);
    for (const p of ["integrationTests/cart.js", "integrationTests/java/CartIT.java", "src/integrationTest/java/Cart.java", "unit-tests/cart.js", "api/e2e_tests/cart.py", "src/FooTest.java", "spec/a_spec.rb", "a_test.cc", "FooTests.cs", "a.test.ts", "tests/a.rs"]) assert.ok(isTestFile(p), p);
    for (const p of ["src/contest.java", "latest.cs", "src/Request.java", "src/latest/a.ts", "src/ABTests/pick.js", "src/abTests/pick.js", "src/labTests/result.ts", "HotelSuite.kt", "protests.py", "Greatest1.cs", "test.py"]) assert.ok(!isTestFile(p), p);
  });
});
