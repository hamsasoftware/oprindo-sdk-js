import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import unzipper from "unzipper";

const manifest = JSON.parse(await readFile("scripts/native-runtime.json", "utf8"));
const upstream = dirname(createRequire(import.meta.url).resolve(manifest.package));
const pkg = JSON.parse(await readFile(join(upstream, "../package.json"), "utf8"));
assert.equal(pkg.version, manifest.version);
assert.equal(pkg.license, manifest.license);
const dest = "dist/native";
await mkdir(dest, { recursive: true });

// The entry point of the upstream npm package also loads Settings and its
// installer dependencies. Use only its unmodified reader and builder modules.
for (const file of ["Builder.js", "Reader.js", "IdentityAssertion.js"]) {
  await copyFile(join(upstream, file), join(dest, file));
}
await copyFile(join(upstream, "../LICENSE"), join(dest, "LICENSE"));
await copyFile("scripts/native-runtime.json", join(dest, "native-runtime.json"));
await copyFile("scripts/binary.js", join(dest, "binary.js"));
await writeFile(join(dest, "index.js"),
  'export { Reader } from "./Reader.js";\nexport { Builder } from "./Builder.js";\n');

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const platforms = process.argv.includes("--all")
  ? Object.keys(manifest.targets) : [`${process.platform}-${process.arch}`];
for (const platform of platforms) {
  const entry = manifest.targets[platform];
  assert.ok(entry, `Unsupported native platform: ${platform}`);
  const path = join(dest, platform + ".node");
  const cached = await readFile(path).catch(err => {
    if (err.code !== "ENOENT") throw err;
  });
  if (cached && sha256(cached) === entry.binary) continue;

  const file = `c2pa-node_${entry.target}-v${manifest.version}.zip`;
  const tag = encodeURIComponent(manifest.package + "@" + manifest.version);
  const url = `https://github.com/contentauth/c2pa-js/releases/download/${tag}/${file}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(90_000) });
  assert.ok(res.ok, `Cannot fetch ${file}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(sha256(bytes), entry.zip, `Unexpected archive digest: ${file}`);
  const archive = await unzipper.Open.buffer(bytes);
  assert.deepEqual(archive.files.map(item => item.path), ["index.node"]);
  const binary = await archive.files[0].buffer();
  assert.equal(sha256(binary), entry.binary, `Unexpected native digest: ${file}`);
  await writeFile(path, binary);
}
