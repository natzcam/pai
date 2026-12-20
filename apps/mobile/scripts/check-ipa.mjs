/**
 * Checks that an iOS build carries every native addon the worklet links,
 * before it goes anywhere near a tester:
 *
 *   node scripts/check-ipa.mjs <build id | path/to/app.ipa>
 *
 * A build without them aborts on launch on every iPhone (app.config.js's
 * `withLinkedAddons` is what links them). There's no iOS Simulator off a Mac,
 * so this static check is the one thing that can catch that here: each
 * `<addon>.xcframework` that `link-addons.mjs` produced must be embedded as
 * `Payload/*.app/Frameworks/<addon>.framework`. It says nothing about
 * whether the app runs, only whether it was put together right.
 *
 * With a build id, the `.ipa` is downloaded from EAS first (`eas` must be
 * logged in). Exits non-zero, naming what's missing, on failure.
 */
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const arg = process.argv[2];
if (!arg) {
  console.error("usage: check-ipa.mjs <EAS build id | path/to/app.ipa>");
  process.exit(2);
}

const require = createRequire(import.meta.url);
const addonsDir = path.join(path.dirname(require.resolve("react-native-bare-kit/package.json")), "ios", "addons");
const expected = fs
  .readdirSync(addonsDir)
  .filter((name) => name.endsWith(".xcframework"))
  .map((name) => fs.readdirSync(path.join(addonsDir, name, "ios-arm64")).find((entry) => entry.endsWith(".framework")))
  .filter(Boolean);
if (expected.length === 0) {
  console.error(`no linked iOS addons in ${addonsDir}: run \`node scripts/link-addons.mjs --platform ios\` first`);
  process.exit(2);
}

let ipa = arg;
if (!fs.existsSync(arg)) {
  const build = JSON.parse(execFileSync("eas", ["build:view", arg, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const url = build.artifacts?.applicationArchiveUrl ?? build.artifacts?.buildUrl;
  if (!url) throw new Error(`build ${arg} has no downloadable archive (status ${build.status})`);
  ipa = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pai-ipa-")), "app.ipa");
  fs.writeFileSync(ipa, Buffer.from(await (await fetch(url)).arrayBuffer()));
}

const listing = execFileSync("unzip", ["-Z1", ipa], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const embedded = new Set(listing.split("\n").map((line) => /^Payload\/[^/]+\.app\/Frameworks\/([^/]+\.framework)\//.exec(line)?.[1]).filter(Boolean));
const missing = expected.filter((framework) => !embedded.has(framework));

if (missing.length) {
  console.error(`✗ ${missing.length} of ${expected.length} worklet addons missing from the build — it would abort on launch:`);
  for (const framework of missing) console.error(`  ${framework}`);
  process.exit(1);
}
console.log(`✓ all ${expected.length} worklet addons embedded`);
