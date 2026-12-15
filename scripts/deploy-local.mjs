import {
  realpath,
  lstat,
  mkdir,
  mkdtemp,
  copyFile,
  readFile,
  writeFile,
  stat,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
for (const name of ["main.js", "manifest.json", "data.json"]) {
  try {
    const bytes = await readFile(join(dest, name));
    hashes[name] = createHash("sha256").update(bytes).digest("hex");
    if (name === "main.js" || name === "manifest.json")
      await copyFile(join(dest, name), join(backup, name));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
await writeFile(join(backup, "baseline.json"), JSON.stringify(hashes), {
  mode: 0o600,
});
await mkdir(dest, { recursive: true });
const artifacts = ["main.js", "manifest.json"];
try {
  for (const name of artifacts) await copyFile(name, join(dest, name));
  for (const name of artifacts)
    if (!(await readFile(name)).equals(await readFile(join(dest, name))))
      throw Error("deployed_artifact_mismatch");
  if (hashes["data.json"] &&
      createHash("sha256").update(await readFile(join(dest, "data.json"))).digest("hex") !== hashes["data.json"])
    throw Error("settings_changed_during_deployment");
} catch (error) {
  try {
    for (const name of artifacts) {
      if (hashes[name]) {
        await copyFile(join(backup, name), join(dest, name));
        const restored = createHash("sha256").update(await readFile(join(dest, name))).digest("hex");
        if (restored !== hashes[name]) throw Error("restored_artifact_mismatch");
      } else {
        await rm(join(dest, name), { force: true });
      }
    }
  } catch (recovery) {
    throw Error("Deployment recovery requires " + backup, { cause: recovery });
  }
  await rm(backup, { recursive: true });
  throw error;
}
await rm(backup, { recursive: true });
console.log(JSON.stringify({ deployedTo: dest, temporaryCopyRemoved: true, settingsPreserved: true }));
