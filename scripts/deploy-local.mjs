import {
  realpath,
  lstat,
  mkdir,
  mkdtemp,
  copyFile,
  readFile,
  writeFile,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createHash } from "node:crypto";
const [flag, path, ...extra] = process.argv.slice(2);
if (flag !== "--vault" || !path?.startsWith("/") || extra.length)
  throw Error("Specify --vault /absolute/vault/path");
const vault = await realpath(path);
const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
if (manifest.id !== "tsnotes-bridge-peng" || vault !== path.replace(/\/$/, ""))
  throw Error("unexpected_target");
if ((await realpath(join(vault, ".obsidian"))) !== join(vault, ".obsidian"))
  throw Error("unexpected_config");
const dest = join(vault, ".obsidian/plugins", manifest.id);
for (const part of [
  join(vault, ".obsidian/plugins"),
  dest,
  ...["main.js", "manifest.json", "styles.css", "data.json"].map((n) =>
    join(dest, n),
  ),
]) {
  const st = await lstat(part).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (st?.isSymbolicLink()) throw Error("linked_target");
}
const previous = await readFile(join(dest, "manifest.json"), "utf8").catch(
  (e) => {
    if (e.code !== "ENOENT") throw e;
  },
);
if (previous && JSON.parse(previous).id !== manifest.id)
  throw Error("plugin_identity_conflict");
for (const name of ["main.js", "manifest.json"]) await stat(name);
const backup = await mkdtemp(join(tmpdir(), "tsnotes-bridge-backup-"));
const hashes = {};
for (const name of ["main.js", "manifest.json", "styles.css", "data.json"]) {
  try {
    const bytes = await readFile(join(dest, name));
    hashes[name] = createHash("sha256").update(bytes).digest("hex");
    await copyFile(join(dest, name), join(backup, name));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
// Back up the device presentation identity separately; never print its contents.
try {
  const data = JSON.parse(await readFile(join(dest, "data.json"), "utf8"));
  if (
    typeof data.vaultId === "string" &&
    /^[a-f0-9-]{36}$/i.test(data.vaultId)
  ) {
    const file = join(
      homedir(),
      "Library",
      "Application Support",
      "TSNotes Bridge Peng",
      data.vaultId + ".presentation.json",
    );
    try {
      const bytes = await readFile(file);
      hashes["presentation.json"] = createHash("sha256")
        .update(bytes)
        .digest("hex");
      await copyFile(file, join(backup, "presentation.json"));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
await writeFile(join(backup, "baseline.json"), JSON.stringify(hashes), {
  mode: 0o600,
});
await mkdir(dest, { recursive: true });
for (const name of ["main.js", "manifest.json"]) {
  await stat(name);
  await copyFile(name, join(dest, name));
}
for (const name of ["main.js", "manifest.json"]) {
  const source = await readFile(name),
    installed = await readFile(join(dest, name));
  if (!source.equals(installed)) throw Error("deployed_artifact_mismatch");
}
if (
  hashes["data.json"] &&
  createHash("sha256")
    .update(await readFile(join(dest, "data.json")))
    .digest("hex") !== hashes["data.json"]
)
  throw Error("settings_changed_during_deployment");
console.log(
  JSON.stringify({ deployedTo: dest, backup, settingsPreserved: true }),
);
