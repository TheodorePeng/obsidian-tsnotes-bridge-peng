import { App, TFile, TFolder, parseYaml, stringifyYaml } from "obsidian";
import { safePath, type Fields, type BridgeSettings } from "./model";
import { libraryGuide, libraryPaths, libraryViews } from "./library";
import { legacyViewPath } from "./layout-migration";
import type { RecordStorage, Relation } from "./records";
export function storageFor(app: App, presentation: { open(file: TFile): Promise<void> }): RecordStorage {
  const directory = async (path: string) => {
    const chunks = safePath(path).split("/");
    let current = "";
    for (const chunk of chunks) {
      current = current ? current + "/" + chunk : chunk;
      if (!app.vault.getAbstractFileByPath(current))
        await app.vault.createFolder(current);
    }
  };
  const relationPath = (path: string) => {
    safePath(path);
    if (!/\/(?:_data|_system)\/playlists\/[a-f0-9-]{36}\.json$/.test(path))
      throw Error("invalid_relation_path");
  };
  return {
    verify: async (path, id) => {
      const file = app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw Error("document_missing");
      const raw = await app.vault.read(file),
        match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      if (!match) throw Error("invalid_frontmatter");
      const props = parseYaml(match[1]);
      if (!props || String(props.TSNotesID) !== id)
        throw Error("document_identity_changed");
    },
    exists: (path) => !!app.vault.getAbstractFileByPath(path),
    ensureLibrary: async settings => ensureLibraryViews(app, settings),
    create: async (path, props, initialBody = "") => {
      safePath(path);
      await directory(path.slice(0, path.lastIndexOf("/")));
      await app.vault.create(path, "---\n" + stringifyYaml(props) + "---\n" + initialBody);
    },
    update: async (path, change) => {
      safePath(path);
      const file = app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw Error("document_missing");
      const before = await app.vault.read(file),
        match = before.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      if (!match) throw Error("invalid_frontmatter");
      const parsed = parseYaml(match[1]);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw Error("invalid_frontmatter");
      await app.fileManager.processFrontMatter(file, (props) => {
        if (String(props.TSNotesID) !== String(parsed.TSNotesID))
          throw Error("document_changed");
        change(props);
      });
    },
    readRelation: async (path) => {
      relationPath(path);
      if (!(await app.vault.adapter.exists(path))) return null;
      return JSON.parse(await app.vault.adapter.read(path)) as Relation;
    },
    writeRelation: async (path, value) => {
      relationPath(path);
      await directory(path.slice(0, path.lastIndexOf("/")));
      if (await app.vault.adapter.exists(path)) {
        const old = JSON.parse(await app.vault.adapter.read(path));
        if (
          old.version !== 1 ||
          old.playlistId !== value.playlistId ||
          old.sourceKey !== value.sourceKey
        )
          throw Error("relation_file_conflict");
      }
      await app.vault.adapter.write(
        path,
        JSON.stringify(value, null, 2) + "\n",
      );
    },
    open: async (path) => {
      const file = app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw Error("document_missing");
      await presentation.open(file);
    },
  };
}

const initializingViews = new WeakMap<App, Promise<void>>();
export function legacyLibraryFolders(settings: BridgeSettings): string[] {
  return [...new Set([settings.videos, settings.playlists, "Resources", "_data"])].map(name => safePath(`${settings.root}/${name}`));
}
export function assertLibraryLayout(app: App, settings: BridgeSettings): void {
  const hasFiles = (file: unknown): boolean => file instanceof TFile || file instanceof TFolder && file.children.some(hasFiles);
  if (legacyLibraryFolders(settings).some(path => hasFiles(app.vault.getAbstractFileByPath(path))))
    throw Error("library_layout_migration_required：请先预览并确认 Library 目录及属性迁移");
}
export async function ensureLibraryViews(app: App, settings: BridgeSettings): Promise<void> {
  const previous = initializingViews.get(app) || Promise.resolve();
  const task = previous.catch(() => undefined).then(() => createMissingViews(app, settings));
  initializingViews.set(app, task);
  try { await task; } finally { if (initializingViews.get(app) === task) initializingViews.delete(app); }
}
async function createMissingViews(app: App, settings: BridgeSettings): Promise<void> {
  assertLibraryLayout(app, settings);
  const paths = libraryPaths(settings);
  if ("descriptor" in paths) {
    if(!app.vault.getAbstractFileByPath(paths.descriptor))throw Error("Library v5 描述缺失，请检查后重新加载");
    return;
  }
  if (!app.vault.getAbstractFileByPath(paths.membersBase) && app.vault.getAbstractFileByPath(`${paths.root}/_data/views/Playlist Videos.base`))
    throw Error(`请先在 Obsidian 中将旧共享 Base 移动到 ${paths.membersBase}，以保留已有视图设置及引用。`);
  for (const view of [...libraryViews(settings), libraryGuide(settings)]) {
    const legacy = legacyViewPath(view.path, settings);
    if (!app.vault.getAbstractFileByPath(view.path) && legacy && app.vault.getAbstractFileByPath(legacy)) continue;
    const existing = app.vault.getAbstractFileByPath(view.path);
    if (existing) {
      if (!(existing instanceof TFile)) throw Error("library_view_path_conflict");
      continue; // A customized Base is never rewritten by initialization or saving.
    }
    const parts = view.path.split("/"); parts.pop(); let folder = "";
    for (const part of parts) {
      folder = folder ? folder + "/" + part : part;
      if (!app.vault.getAbstractFileByPath(folder)) await app.vault.createFolder(folder);
    }
    await app.vault.create(view.path, view.content);
  }
}
