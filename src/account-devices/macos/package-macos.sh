#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../../.."
output_dir=${1:?Output directory required}
mkdir -p "$output_dir"
output_dir=$(cd "$output_dir" && pwd)

case "$(uname -m)" in
  arm64)
    arch=arm64
    easytier_arch=aarch64
    electron_sha=25ae0ce40ee462433c1029b8fcc485949fc8a89394b62b70887d7793898edc89
    node_sha=6239d4cf92d864487ec8cd3615038f7b67e7f58b77b21cd2f09ea9fbd68065fe
    easytier_sha=4be1882d1aa36d31c1d6ba0596f2cf8a097e371f8da124212324b2e0f8df7e4b
    ;;
  x86_64)
    arch=x64
    easytier_arch=x86_64
    electron_sha=151d249b646eb8b99f1bea40aff217b10d8e21246ad8c07bb3a5982e2722660f
    node_sha=0ae5a24c24bb7d015cd816c5036b3f90f2945aa872fcf54e58da054753b3a299
    easytier_sha=89fc28a6e6995259d76ce3f11775220e8a21c760e94df91a6a9db30a69b6982e
    ;;
  *) exit 1 ;;
esac

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
download() {
  local file="$stage/${1##*/}"
  curl --fail --silent --show-error --location --retry 3 "$1" --output "$file"
  printf '%s  %s\n' "$2" "$file" | shasum -a 256 --check
}

electron=electron-v45.3.3-darwin-$arch.zip
node_dist=node-v24.21.0-darwin-$arch
easytier=easytier-macos-$easytier_arch-v2.6.4.zip
download "https://github.com/electron/electron/releases/download/v45.3.3/$electron" "$electron_sha"
download "https://nodejs.org/dist/v24.21.0/$node_dist.tar.xz" "$node_sha"
download "https://github.com/EasyTier/EasyTier/releases/download/v2.6.4/$easytier" "$easytier_sha"
npm pack ws@8.22.0 --pack-destination "$stage" --silent
ditto -x -k "$stage/$electron" "$stage"
tar -xf "$stage/$node_dist.tar.xz" -C "$stage" "$node_dist/bin/node" "$node_dist/LICENSE" "$node_dist/lib/node_modules/npm"
unzip -q "$stage/$easytier" -d "$stage/easytier"

bundle="$stage/Telra.app"
mv "$stage/Electron.app" "$bundle"
resources="$bundle/Contents/Resources"
tools="$resources/tools"
mkdir -p "$tools"
rm -f "$resources/default_app.asar"
rm -f "$resources/electron.icns"

# Build native multi-resolution macOS .icns from the Apple HIG 1024px master
iconset="$stage/Telra.iconset"
mkdir -p "$iconset"
icon_src="src/account-devices/macos/icon-1024.png"
sips -z 16 16     "$icon_src" --out "$iconset/icon_16x16.png" >/dev/null
sips -z 32 32     "$icon_src" --out "$iconset/icon_16x16@2x.png" >/dev/null
sips -z 32 32     "$icon_src" --out "$iconset/icon_32x32.png" >/dev/null
sips -z 64 64     "$icon_src" --out "$iconset/icon_32x32@2x.png" >/dev/null
sips -z 128 128   "$icon_src" --out "$iconset/icon_128x128.png" >/dev/null
sips -z 256 256   "$icon_src" --out "$iconset/icon_128x128@2x.png" >/dev/null
sips -z 256 256   "$icon_src" --out "$iconset/icon_256x256.png" >/dev/null
sips -z 512 512   "$icon_src" --out "$iconset/icon_256x256@2x.png" >/dev/null
sips -z 512 512   "$icon_src" --out "$iconset/icon_512x512.png" >/dev/null
cp "$icon_src" "$iconset/icon_512x512@2x.png"
iconutil -c icns "$iconset" -o "$resources/Telra.icns"

install -m 755 "$stage/$node_dist/bin/node" "$tools/node"
install -m 644 "$stage/$node_dist/LICENSE" "$tools/node-LICENSE"
mkdir -p "$tools/node_modules"
cp -R "$stage/$node_dist/lib/node_modules/npm" "$tools/node_modules/npm"
install -m 755 "$(find "$stage/easytier" -type f -name easytier-core)" "$tools/easytier-core"

"$tools/node" scripts/build-runtime.ts
version=$("$tools/node" -p 'require("./package.json").version')
python3 - "$resources/app" "$stage/ws-8.22.0.tgz" "$version" <<'PY'
import base64
import hashlib
import json
from pathlib import Path
import runpy
import shutil
import sys
import tarfile

app, archive = map(Path, sys.argv[1:3])
version = sys.argv[3]
manifest = runpy.run_path("src/account-devices/linux/package-linux.py")
integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive.read_bytes()).digest()).decode()
if integrity != manifest["WS_INTEGRITY"]:
    raise SystemExit("ws archive checksum mismatch")

for module, filenames in manifest["APP_FILES"].items():
    for filename in filenames:
        source = Path("dist/src") / module / filename
        target = app / "src" / module / filename
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)

with tarfile.open(archive, "r:gz") as tar:
    for member in tar.getmembers():
        path = Path(member.name)
        if member.isfile() and path.parts[0] == "package" and ".." not in path.parts:
            target = app / "src/execution/node_modules/ws" / path.relative_to("package")
            target.parent.mkdir(parents=True, exist_ok=True)
            with tar.extractfile(member) as source, target.open("wb") as dest:
                shutil.copyfileobj(source, dest)

(app / "package.json").write_text(json.dumps({
    "name": "anywhere-mesh",
    "productName": "Telra",
    "version": version,
    "runtimeAbi": runpy.run_path("src/account-devices/wan/publish-update.py")["compute_mac_runtime_abi"](Path.cwd()),
    "main": "src/desktop/main.cjs",
}, indent=2) + "\n")
PY

plist="$bundle/Contents/Info.plist"
mv "$bundle/Contents/MacOS/Electron" "$bundle/Contents/MacOS/Telra"
plutil -replace CFBundleExecutable -string Telra "$plist"
plutil -replace CFBundleName -string Telra "$plist"
plutil -replace CFBundleDisplayName -string Telra "$plist"
plutil -replace CFBundleIconFile -string Telra "$plist"
plutil -replace CFBundleIdentifier -string com.anywheremesh.desktop "$plist"
plutil -replace CFBundleShortVersionString -string "$version" "$plist"
plutil -replace CFBundleVersion -string "$version" "$plist"

test "$(plutil -extract CFBundleIconFile raw "$plist")" = Telra
test "$(plutil -extract CFBundleDisplayName raw "$plist")" = Telra
test ! -e "$resources/electron.icns"
iconutil -c iconset "$resources/Telra.icns" -o "$stage/verify.iconset"
test -s "$stage/verify.iconset/icon_512x512@2x.png"

codesign --force --deep --sign - "$bundle"
codesign --verify --deep --strict "$bundle"

test "$("$tools/node" -p process.arch)" = "$arch"
"$tools/easytier-core" --version
mkdir -p "$stage/apfs-check"
(cd "$resources/app" && SMOKE_DIR="$stage/apfs-check" "$tools/node" --input-type=module -e '
import assert from "node:assert/strict";
import { statSync, realpathSync } from "node:fs";
import { identifyLinuxRoot, canMigrateLegacyRootIdentity } from "./src/account-devices/linux-workspace.mjs";
const root = realpathSync(process.env.SMOKE_DIR);
const id = identifyLinuxRoot(root);
const st = statSync(root, { bigint: true });
assert.match(id, /^vol:[A-F0-9-]+:\d+$/, "expected stable APFS Volume UUID identity, got: " + id);
assert.ok(id.endsWith(":" + st.ino.toString()), "inode mismatch: " + id);
assert.equal(canMigrateLegacyRootIdentity("99999999:" + st.ino.toString(), id), true);
assert.equal(canMigrateLegacyRootIdentity("99999999:" + (st.ino + 1n).toString(), id), false);
console.log("macOS APFS root identity check passed:", id);
')
mkdir -p "$stage/updater-test"
ditto "$bundle" "$stage/updater-test/Telra.app"
cp "$tools/node" "$stage/updater-test/runner-node"
chmod 755 "$stage/updater-test/runner-node"
TEST_BUNDLE="$stage/updater-test/Telra.app" TEST_DATA="$stage/updater-test/data" TEST_NODE="$stage/updater-test/runner-node" BASE_VERSION="$version" "$stage/updater-test/runner-node" --input-type=module -e '
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
const bundleDir = process.env.TEST_BUNDLE;
const dataRoot = process.env.TEST_DATA;
const runnerNode = process.env.TEST_NODE;
const baseVer = process.env.BASE_VERSION;
const nextVer = `${baseVer}-test.1`;
const appDir = join(bundleDir, "Contents/Resources/app");
const core = await import(join(appDir, "src/desktop/updater-core.mjs"));
const req = createRequire(import.meta.url);
const { checkStartupRollbackSync } = req(join(appDir, "src/desktop/updater.cjs"));
const runtimeAbi = core.readInstalledMeta(appDir).runtimeAbi;
assert.match(runtimeAbi, /^e45\.3\.3-n24\.21\.0-et2\.6\.4-mac-[a-f0-9]{8}$/);
const tarGz = core.createTarGz([
  { name: "package.json", content: JSON.stringify({ name: "anywhere-mesh", productName: "Telra", version: nextVer, runtimeAbi, main: "src/desktop/main.cjs" }) + "\n" },
  { name: "src/desktop/main.cjs", content: readFileSync(join(appDir, "src/desktop/main.cjs")) },
]);
mkdirSync(join(dataRoot, "updates/runner"), { recursive: true });
const archivePath = join(dataRoot, "updates/test-bundle.tar.gz");
writeFileSync(archivePath, tarGz);
const sha = createHash("sha256").update(tarGz).digest("hex");
const runnerApply = join(dataRoot, "updates/runner/apply-update.mjs");
const runnerCore = join(dataRoot, "updates/runner/updater-core.mjs");
writeFileSync(runnerApply, readFileSync(join(appDir, "src/desktop/apply-update.mjs")));
writeFileSync(runnerCore, readFileSync(join(appDir, "src/desktop/updater-core.mjs")));
const backupDir = join(dataRoot, "updates/app.prev");
const stateFile = join(dataRoot, "updates/state.json");
const jobPath = join(dataRoot, "updates/runner/job.json");
writeFileSync(jobPath, JSON.stringify({
  mode: "bundle", kind: "app-bundle", fromVersion: baseVer, targetVersion: nextVer,
  archivePath, sha256: sha, appDir, backupDir, installDir: bundleDir, stateFile, relaunch: false, waitPids: [],
}));
execFileSync(runnerNode, [runnerApply, jobPath], { stdio: "inherit", timeout: 60000 });
assert.equal(core.readInstalledMeta(appDir).version, nextVer);
assert.equal(existsSync(appDir + ".prev"), false, "backup must stay outside .app bundle");
assert.equal(existsSync(backupDir), true);
const plistVer = execFileSync("/usr/bin/defaults", ["read", join(bundleDir, "Contents/Info.plist"), "CFBundleShortVersionString"], { encoding: "utf8" }).trim();
assert.equal(plistVer, nextVer);
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundleDir], { stdio: "inherit" });
// Simulate startup crash rollback and verify codesign stays valid after rollback
const st = JSON.parse(readFileSync(stateFile, "utf8"));
st.appliedAttempt.bootCount = 1;
writeFileSync(stateFile, JSON.stringify(st));
const rb = checkStartupRollbackSync({ dataRoot, appDir, installDir: bundleDir, currentVersion: nextVer });
assert.equal(rb.rolledBack, true);
assert.equal(core.readInstalledMeta(appDir).version, baseVer);
const plistRestored = execFileSync("/usr/bin/defaults", ["read", join(bundleDir, "Contents/Info.plist"), "CFBundleShortVersionString"], { encoding: "utf8" }).trim();
assert.equal(plistRestored, baseVer);
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundleDir], { stdio: "inherit" });
// Re-apply once more and delete external backup (markBootHealthy) to ensure codesign remains valid
writeFileSync(jobPath, JSON.stringify({
  mode: "bundle", kind: "app-bundle", fromVersion: baseVer, targetVersion: nextVer,
  archivePath, sha256: sha, appDir, backupDir, installDir: bundleDir, stateFile, relaunch: false, waitPids: [],
}));
execFileSync(runnerNode, [runnerApply, jobPath], { stdio: "inherit", timeout: 60000 });
rmSync(backupDir, { recursive: true, force: true });
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundleDir], { stdio: "inherit" });
console.log("macOS auto-update + codesign + rollback check passed");
'
smoke_log="$stage/smoke.log"
ANYWHERE_MESH_DATA_DIR="$stage/smoke" "$bundle/Contents/MacOS/Telra" --macos-package-smoke > "$smoke_log" 2>&1 || {
  cat "$smoke_log"
  exit 1
}
cat "$smoke_log"
grep -Fx 'macOS desktop smoke passed' "$smoke_log"

archive="$output_dir/Telra-$version-macos-$arch.zip"
ditto -c -k --keepParent "$bundle" "$archive"
(cd "$output_dir" && shasum -a 256 "$(basename "$archive")" > "$(basename "$archive").sha256")

# Exercise the actual full-update runner against a legacy app path. Its
# Resources/app may be up to date even though it still has electron.icns.
legacy="$stage/updater-test/AnywhereMesh.app"
mkdir -p "$legacy/Contents/Resources"
touch "$legacy/Contents/Resources/electron.icns"
"$tools/node" --input-type=module - "$resources/app" "$archive" "$legacy" "$version" <<'JS'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
const [app, archivePath, installDir, version] = process.argv.slice(2);
const core = await import(join(app, "src/desktop/updater-core.mjs"));
const platformKey = "darwin-" + process.arch;
const { runtimeAbi } = core.readInstalledMeta(app);
const sha256 = await core.computeFileSha256(archivePath);
const full = { url: "/updates/full.zip", size: statSync(archivePath).size, sha256, kind: "macos-zip" };
const bundle = { url: "/updates/app.tar.gz", size: 1024, sha256: "0".repeat(64), runtimeAbi };
const manifest = { schemaVersion: 1, channel: "stable", version, targets: { [platformKey]: { full, bundle } } };
const fromVersion = "0.5.5";
const select = abi => core.selectUpdateArtifact(manifest, { currentVersion: fromVersion, platformKey, runtimeAbi: abi });
assert.equal(select(runtimeAbi).mode, "bundle");
const { mode, kind } = select("e45.3.3-n24.21.0-et2.6.4-mac");
assert.equal(mode, "full");
const stateFile = join(dirname(installDir), "legacy-state.json");
const job = join(dirname(installDir), "full-job.json");
writeFileSync(job, JSON.stringify({ mode, kind, fromVersion, targetVersion: version, archivePath, sha256, installDir, stateFile, relaunch: false }));
execFileSync(process.execPath, [join(app, "src/desktop/apply-update.mjs"), job], { stdio: "inherit", timeout: 150000 });
JS
test ! -e "$legacy/Contents/Resources/electron.icns"
cmp "$legacy/Contents/Resources/Telra.icns" "$resources/Telra.icns"
codesign --verify --deep --strict "$legacy"
echo "macOS legacy notification icon migration passed"
