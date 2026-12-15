// Disk-backed adapter used only with isolated fixtures. No browser or Bridge server.
import { build } from "esbuild";
import { createRequire } from "node:module";
import { join, extname, basename } from "node:path";
import fs from "node:fs";
import { parse, stringify } from "yaml";
class File {
  constructor(path) {
    this.path = path;
  }
  get extension() {
    return extname(this.path).slice(1);
  }
  get basename() {
    return basename(this.path, extname(this.path));
  }
}
class Folder {
  constructor(path, children) {
    this.path = path;
    this.children = children;
  }
}
const mocks = {
  TFile: File,
  TFolder: Folder,
  MarkdownView: class {},
  Notice: class {},
  parseYaml: parse,
  stringifyYaml: stringify,
};
const bundle = await build({
  stdin: {
    contents:
      'export * from "./src/v5-upgrade";export * from "./src/library";export * from "./src/model";export * from "./src/v5-content"',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  external: ["obsidian"],
});
const mod = { exports: {} },
  real = createRequire(import.meta.url);
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  (name) => (name === "obsidian" ? mocks : real(name)),
  mod,
  mod.exports,
);
export const api = mod.exports;
export function fixture(root, home, settings = structuredClone(api.defaults)) {
  const path = (p) => join(root, p);
  const get = (p) =>
    p === "." || !fs.existsSync(path(p))
      ? null
      : fs.statSync(path(p)).isDirectory()
        ? new Folder(p, fs.readdirSync(path(p)))
        : new File(p);
  const files = () =>
    fs
      .readdirSync(root, { recursive: true })
      .filter((p) => !p.startsWith(".") && fs.statSync(path(p)).isFile())
      .map((p) => new File(p));
  const vault = {
    adapter: {
      getBasePath: () => root,
      readBinary: async (p) => fs.readFileSync(path(p)),
      exists: async (p) => !!get(p),
      list: async (p) => ({ files: fs.readdirSync(path(p)), folders: [] }),
      rmdir: async (p) => fs.rmdirSync(path(p)),
    },
    getFiles: files,
    getAbstractFileByPath: get,
    getMarkdownFiles: () => files().filter((f) => f.extension === "md"),
    createFolder: async (p) => fs.mkdirSync(path(p)),
    create: async (p, s) => fs.writeFileSync(path(p), s, { flag: "wx" }),
    rename: async (f, p) => {
      if (get(p)) throw Error("occupied");
      fs.renameSync(path(f.path), path(p));
      f.path = p;
    },
    read: async (f) => fs.readFileSync(path(f.path), "utf8"),
    process: async (f, op) =>
      fs.writeFileSync(path(f.path), op(await vault.read(f))),
    delete: async (f) => fs.unlinkSync(path(f.path)),
  };
  const index = () => ({ entries: new Map(), set() {}, remove() {} });
  const app = { vault, workspace: { iterateAllLeaves() {} } };
  const manager = new api.V5Upgrade(
    app,
    { index: index(), maintain: (f) => f() },
    { index: index(), beginMaintenance: async () => () => {} },
    settings,
    async () => {},
    home,
  );
  return { manager, vault, settings, path, app };
}
