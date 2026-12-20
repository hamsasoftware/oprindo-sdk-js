// Exercise only the exact archive destined for npm in an empty application.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const archive = resolve(`oprindo-sdk-${version}.tgz`);
const cwd = mkdtempSync(join(tmpdir(), "oprindo-consumer-"));
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], { cwd, stdio: "inherit" });
try {
  assert.ok(statSync(archive).size < 90_000_000, "SDK archive over budget");
  writeFileSync(join(cwd, "package.json"), '{"name":"consumer","private":true,"type":"module"}');
  npm("install", "--ignore-scripts", "--no-audit", "--no-fund", archive);
  npm("audit", "--omit=dev");
  const pkg = join(cwd, "node_modules/@oprindo/sdk");
  const read = file => readFileSync(join(pkg, file));
  const installed = JSON.parse(read("package.json"));
  assert.equal(installed.version, version);
  assert.equal(installed.name, "@oprindo/sdk");
  for (const script of ["preinstall", "install", "postinstall", "prepare"]) {
    assert.ok(!installed.scripts?.[script], `Unexpected lifecycle script: ${script}`);
  }
  const lock = JSON.parse(readFileSync(join(cwd, "package-lock.json")));
  assert.deepEqual(Object.keys(lock.packages).sort(), ["", "node_modules/@oprindo/sdk"]);
  const manifest = JSON.parse(readFileSync("scripts/native-runtime.json"));
  assert.deepEqual(JSON.parse(read("dist/native/native-runtime.json")), manifest);
  assert.match(read("dist/native/LICENSE").toString(), /MIT License[\s\S]*Adobe/);
  for (const [platform, entry] of Object.entries(manifest.targets)) {
    assert.equal(createHash("sha256").update(read(`dist/native/${platform}.node`)).digest("hex"), entry.binary);
  }
  copyFileSync("test/fixtures/signed-by-another-product.jpg", join(cwd, "signed.jpg"));
  writeFileSync(join(cwd, "verify.mjs"), `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { Oprindo } from "@oprindo/sdk";
    const client = new Oprindo({ apiKey: "opr_test_offline", baseUrl: "https://api.invalid" });
    const result = await client.verify({ buffer: readFileSync("signed.jpg"), mimeType: "image/jpeg" });
    assert.equal(result.manifestPresent, true);
    assert.equal(result.claimGenerator, "GoldenGen/1.0.0");
    assert.deepEqual(result.validationStatus.map(s => s.code), ["signingCredential.untrusted"]);
    console.log("Signed sample and untrusted test credential verified on", process.platform, process.arch);
  `);
  execFileSync(process.execPath, ["verify.mjs"], { cwd, stdio: "inherit" });
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
