import { realpathSync } from "node:fs";
import {
  type App,
  Notice,
  FileSystemAdapter,
  MarkdownView,
  TFile,
  TFolder,
} from "obsidian";
import {
  access,
  mkdir,
  writeFile,
  readFile,
  rename,
  unlink,
  rmdir,
  statfs,
  realpath,
  readdir,
  lstat,
} from "node:fs/promises";
import { join, posix } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { BridgeSettings } from "./model";
import { libraryPaths, libraryViews, selectLayout, v5Paths } from "./library";
import { contentHash, splitNote } from "./library-upgrade-content";
import { descriptor, document } from "./v5-content";
import {
  preview,
  signature,
  bytes,
  check,
  type Plan,
  type Preview,
  type Change,
} from "./v5-plan";
import type { RecordService } from "./records";
import type { ResourceService } from "./resources";

type Phase = "staging" | "applying" | "complete" | "rollback" | "rolled-back";
interface Journal {
  id: string;
  phase: Phase;
  plan: Plan;
  digest: string;
  step: number;
  pending: boolean;
  autoClean?: boolean;
}
async function exists(path: string) {
  try {
    await access(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}
async function atomic(path: string, data: string | Buffer) {
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, data, { flag: "wx", mode: 0o600, flush: true });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
export class V5Upgrade {
  version: 4 | 5 = 4;
  busy = false;
  blocked = true;
  disposed = false;
  local: string;
  lock: string;
  pending: string;
  private root: string;
  constructor(
    private app: App,
    private records: RecordService,
    private resources: ResourceService,
    private settings: BridgeSettings,
    private persist: (s: BridgeSettings) => Promise<void>,
    private localRoot = homedir(),
  ) {
    localRoot = realpathSync(localRoot);
    this.root = realpathSync(
      (app.vault.adapter as FileSystemAdapter).getBasePath(),
    );
    this.local = join(
      localRoot,
      "Library/Application Support/TSNotes Bridge Peng/library-v5",
      contentHash(this.root),
    );
    const base = join(
      localRoot,
      ".local/share/tsnotes-operator-peng/locks",
      contentHash(this.root),
    );
    this.lock = base + ".exclusive";
    this.pending = base + ".pending";
  }
  assertReady() {
    check(
      !this.disposed && !this.blocked && !this.busy,
      "Library 暂停写入，请先检查或恢复升级",
    );
  }
  private async exclusive<T>(fn: () => Promise<T>) {
    check(!this.busy && !this.disposed, "正在维护");
    this.busy = true;
    try {
      await mkdir(join(this.lock, ".."), { recursive: true, mode: 0o700 });
      try {
        await mkdir(this.lock, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const pid = Number(await readFile(join(this.lock, "pid"), "utf8"));
        check(Number.isInteger(pid) && pid > 0, "无效的任务锁");
        try {
          process.kill(pid, 0);
          throw Error("另一个 TSNotes 任务正在执行");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
        await rename(this.lock, this.lock + ".stale-" + randomUUID());
        await mkdir(this.lock, { mode: 0o700 });
      }
      try {
        await writeFile(join(this.lock, "pid"), String(process.pid), {
          flag: "wx",
        });
        return await this.records.maintain(async () => {
          const release = await this.resources.beginMaintenance();
          try {
            return await fn();
          } finally {
            release();
          }
        });
      } finally {
        await unlink(join(this.lock, "pid"));
        await rmdir(this.lock);
      }
    } finally {
      this.busy = false;
    }
  }
  private async inspectDisk(settings: BridgeSettings, files?: Set<string>) {
    const p = v5Paths(settings);
    const visit = async (path: string) => {
      if (!(await exists(path))) return;
      check((await realpath(path)) === path, "链接目录不允许迁移 " + path);
      for (const file of await readdir(path, { withFileTypes: true })) {
        check(
          !file.isSymbolicLink() && !file.name.endsWith(".icloud"),
          "请先下载文件或处理链接 " + file.name,
        );
        if (file.isDirectory() && !file.name.startsWith("."))
          await visit(join(path, file.name));
        if (file.isFile() && !file.name.startsWith("."))
          files?.add(posix.relative(this.root, join(path, file.name)));
      }
    };
    await visit(join(this.root, p.root));
    let dir = this.root;
    for (const segment of p.root.split("/")) {
      dir = join(dir, segment);
      if (await exists(dir))
        check((await realpath(dir)) === dir, "根目录路径冲突");
    }
  }
  private async folders(paths: string[]) {
    for (const path of paths) {
      // Older previews included the Vault root for top-level referrers.
      if (path === ".") continue;
      let dir = "";
      for (const name of path.split("/")) {
        dir = dir ? dir + "/" + name : name;
        const file = this.app.vault.getAbstractFileByPath(dir);
        if (!file) await this.app.vault.createFolder(dir);
        else check(file instanceof TFolder, "目录冲突 " + dir);
      }
    }
  }
  private async empty(paths: string[]) {
    for (const path of paths) {
      if (path === ".") continue;
      const dir = join(this.root, path);
      if (!(await exists(dir))) continue;
      check((await realpath(dir)) === dir, "目录身份变化 " + path);
      // The disk can change before Obsidian's index notices. Never recurse.
      if ((await readdir(dir)).length) continue;
      await rmdir(dir);
      const adapter = this.app.vault.adapter as FileSystemAdapter & {
        reconcileInternalFile?: (path: string) => Promise<void>;
      };
      await adapter.reconcileInternalFile?.(path);
    }
  }

  private async cleanEditors(paths: Set<string>) {
    const views: MarkdownView[] = [];
    this.app.workspace.iterateAllLeaves((l) => {
      if (l.view instanceof MarkdownView) views.push(l.view);
    });
    for (const v of views)
      if (v.file && paths.has(v.file.path) && v.getMode() === "source")
        check(
          v.editor.getValue() ===
            (await bytes(this.app, v.file.path)).toString(),
          "请先保存编辑 " + v.file.path,
        );
  }
  async initialize() {
    if (await exists(join(this.local, "cleanup")))
      await this.exclusive(() => this.tryCleanup());
    const j = await this.latest();
    if (j?.phase === "staging")
      await this.exclusive(() => this.discardStaging(j));
    else if (j?.phase === "applying" || j?.phase === "rollback")
      await this.recover(j.phase === "rollback");
    else if (j?.autoClean)
      await this.exclusive(() => this.tryCleanup(j));
    await this.inspectDisk(this.settings);
    const s = this.settings,
      p = v5Paths(s),
      old = libraryPaths(structuredClone(s));
    const has = (path: string) => !!this.app.vault.getAbstractFileByPath(path);
    const v4 = [
      old.videoBase,
      old.playlistBase,
      old.membersBase,
      old.readme,
    ].some(has);
    const v5 = [p.videoBase, p.playlistBase, p.membersBase, p.descriptor].some(
      has,
    );
    check(!v4 || !v5, "发现混合目录，请先处理路径冲突");
    if (
      v5 &&
      this.app.vault
        .getFiles()
        .some(
          (f) =>
            f.path.startsWith(old.relations + "/") ||
            ((f.path.startsWith(old.videos + "/") ||
              f.path.startsWith(old.playlists + "/")) &&
              this.app.metadataCache.getFileCache(f)?.frontmatter?.TSNotesID),
        )
    )
      throw Error("发现未迁移的 v4 记录或关系文件");
    if (
      !v5 &&
      [s.videos, s.playlists, "_data", "Resources"].some((name) =>
        has(p.root + "/" + name),
      )
    ) {
      this.blocked = false;
      return "legacy";
    }
    if (j?.phase === "complete" && !v5)
      throw Error("已升级库的系统文件缺失，请检查目录配置");
    if (v4) {
      check(!(await exists(this.pending)), "检测到未完成任务");
      this.blocked = false;
      return "v4";
    }
    const files = this.app.vault
      .getFiles()
      .filter((f) => f.path.startsWith(p.storageRoot + "/"));
    check(v5 || !files.length, "无法识别已有 Library，未初始化");
    if (v5 && !has(p.descriptor)) {
      check(
        [p.videoBase, p.playlistBase, p.membersBase, p.agents, p.readme].every(
          has,
        ) &&
          (await bytes(this.app, p.readme))
            .toString()
            .includes("<!-- TSNotes Library v5 -->"),
        "缺少描述且无法确认完整 v5 结构",
      );
    }
    if (has(p.descriptor))
      check(
        isDeepStrictEqual(
          JSON.parse((await bytes(this.app, p.descriptor)).toString()),
          descriptor(p),
        ),
        "结构描述与配置不一致",
      );
    this.version = 5;
    selectLayout(s, 5);
    await this.exclusive(async () => {
      check(!(await exists(this.pending)), "检测到未完成任务");
      const docs = [p.readme, p.agents];
      await this.cleanEditors(new Set(docs));
      const updates = [];
      for (const path of docs) {
        const old = has(path)
          ? (await bytes(this.app, path)).toString()
          : undefined;
        updates.push({ path, old, body: document(p, path === p.agents, old) });
      }
      await this.folders([p.videos, p.playlists, p.resources, p.relations]);
      for (const view of libraryViews(s)) {
        if (!has(view.path))
          await this.app.vault.create(view.path, view.content);
        else
          check(
            this.app.vault.getAbstractFileByPath(view.path) instanceof TFile,
            "Base 路径冲突",
          );
      }
      for (const { path, old, body } of updates) {
        if (old === undefined) await this.app.vault.create(path, body);
        else if (old !== body)
          await this.app.vault.process(
            this.app.vault.getAbstractFileByPath(path) as TFile,
            (text) => {
              check(text === old, "文档已变化");
              return body;
            },
          );
      }
      if (!has(p.descriptor))
        await this.app.vault.create(
          p.descriptor,
          JSON.stringify(descriptor(p), null, 2) + "\n",
        );
    });
    this.blocked = false;
    return "v5";
  }
  async preview(next = this.settings) {
    this.assertReady();
    await this.inspectDisk(this.settings);
    await this.inspectDisk(next);
    const result = await preview(this.app, this.settings, this.version, next);
    await this.cleanEditors(
      new Set(result.plan.changes.map((c) => c.from || c.to)),
    );
    return result;
  }
  private folder(id: string) {
    check(/^[0-9a-f-]{36}$/.test(id), "任务 ID 无效");
    return join(this.local, id);
  }
  async latest(): Promise<Journal | null> {
    const file = join(this.local, "latest");
    if (!(await exists(file))) return null;
    const id = await readFile(file, "utf8");
    const j = JSON.parse(
      await readFile(join(this.folder(id), "journal.json"), "utf8"),
    ) as Journal;
    check(
      j.id === id &&
        signature(j.plan) === j.digest &&
        Number.isInteger(j.step) &&
        j.step >= 0 &&
        j.step <= j.plan.changes.length,
      "升级日志损坏",
    );
    return j;
  }
  private save(j: Journal) {
    return atomic(join(this.folder(j.id), "journal.json"), JSON.stringify(j));
  }
  private async removeFile(path: string, expected?: string) {
    let info;
    try {
      info = await lstat(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    check(info.isFile(), "清理遇到未知文件类型 " + path);
    if (expected !== undefined)
      check((await readFile(path, "utf8")) === expected, "清理任务身份变化");
    await unlink(path);
  }
  private async removeEmpty(path: string) {
    try {
      await rmdir(path);
    } catch (e) {
      if (!["ENOENT", "ENOTEMPTY"].includes((e as NodeJS.ErrnoException).code || ""))
        throw e;
    }
  }
  private async discardStaging(j: Journal) {
    check(j.phase === "staging" && j.step === 0 && !j.pending &&
      !(await exists(this.pending)), "预备任务状态不一致");
    j.phase = "rolled-back";
    await this.save(j);
    return this.tryCleanup(j);
  }
  private async tryCleanup(j?: Journal): Promise<boolean> {
    try {
      const marker = join(this.local, "cleanup");
      if (await exists(this.local))
        check(await realpath(this.local) === this.local, "清理目录路径变化");
      if (j) {
        check(!j.pending && (j.phase === "complete" || j.phase === "rolled-back"),
          "迁移仍需恢复");
        await atomic(marker, JSON.stringify({
          id: j.id,
          hashes: [...new Set(j.plan.changes.flatMap((c) => [c.before, c.after]).filter(Boolean))],
        }));
      }
      const { id, hashes } = JSON.parse(await readFile(marker, "utf8")) as {
        id: string; hashes: string[];
      };
      const folder = this.folder(id);
      check(Array.isArray(hashes) && hashes.every((h) => /^[a-f0-9]{64}$/.test(h)),
        "清理文件清单无效");
      if (await exists(folder))
        check(await realpath(folder) === folder, "任务目录路径变化");
      await this.removeFile(this.pending, id);
      await this.removeFile(join(this.local, "latest"), id);
      if (await exists(folder)) {
        const owned = new Set([...hashes, "journal.json"]);
        for (const name of await readdir(folder)) {
          const interruptedWrite = /^(.*)\.([a-f0-9-]{36})$/.exec(name);
          if (owned.has(name) || (interruptedWrite && owned.has(interruptedWrite[1])))
            await this.removeFile(join(folder, name));
        }
        await this.removeEmpty(folder);
        if (await exists(folder)) Notice && new Notice("迁移目录有未知文件，已保留");
      }
      await this.removeFile(marker);
      await this.removeEmpty(this.local);
      return true;
    } catch (error) {
      Notice && new Notice("升级数据已验证，临时文件清理待重试。 " + String(error));
      return false;
    }
  }
  private async blob(j: Journal, h: string) {
    check(/^[a-f0-9]{64}$/.test(h), "备份身份错误");
    const data = await readFile(join(this.folder(j.id), h));
    check(contentHash(data) === h, "备份校验失败");
    return data;
  }
  private async hash(path: string | null) {
    if (!path || !(await this.app.vault.adapter.exists(path))) return null;
    return contentHash(await bytes(this.app, path));
  }
  async apply(confirmed: Preview) {
    this.assertReady();
    return this.exclusive(async () => {
      await this.inspectDisk(this.settings);
      await this.inspectDisk(confirmed.plan.after);
      const fresh = await preview(
        this.app,
        this.settings,
        this.version,
        confirmed.plan.after,
      );
      check(fresh.digest === confirmed.digest, "预览已失效，请重新检查");
      const { plan, digest, blobs } = fresh;
      await this.cleanEditors(new Set(plan.changes.map((c) => c.from || c.to)));
      check(!(await exists(join(this.local, "cleanup"))), "请先重载插件完成临时文件清理");
      const size = [...blobs.values()].reduce((n, b) => n + b.length, 0);
      for (const path of [this.root, this.localRoot]) {
        const fs = await statfs(path);
        check(fs.bavail * fs.bsize > size + 1024 * 1024, "可用空间不足");
      }
      const j: Journal = {
        phase: "staging",
        id: randomUUID(),
        plan,
        digest,
        step: 0,
        pending: false,
        autoClean: true,
      };
      await this.save(j);
      await atomic(join(this.local, "latest"), j.id);
      try {
        for (const [hash, data] of blobs) {
          await atomic(join(this.folder(j.id), hash), data);
          await this.blob(j, hash);
        }
      } catch (error) {
        await this.discardStaging(j);
        throw error;
      }
      j.phase = "applying";
      await this.save(j);
      return this.execute(j, false);
    });
  }
  async recover(rollback: boolean) {
    return this.exclusive(async () => {
      const j = await this.latest();
      check(j, "无 v5 任务");
      check(
        rollback ? j.phase !== "rolled-back" : j.phase === "applying",
        "任务状态不适用",
      );
      return this.execute(j, rollback);
    });
  }
  private async execute(j: Journal, undo: boolean): Promise<boolean> {
    try {
      await this.run(j, undo);
    } catch (error) {
      if (!undo && !this.disposed && this.blocked && j.phase === "applying") {
        const saved = await this.latest();
        if (saved?.id === j.id && saved.phase === "applying") {
          try {
            await this.run(saved, true);
            await this.tryCleanup(saved);
          } catch (rollbackError) {
            if (!this.blocked) throw rollbackError;
            throw Error("迁移暂停，恢复资料已保留。 " + String(error) +
              " · " + String(rollbackError));
          }
          throw Error("迁移已回滚。 " + String(error));
        }
      }
      throw error;
    }
    return this.tryCleanup(j);
  }
  private async state(c: Change) {
    const before = await this.hash(c.from),
      after = c.from === c.to ? before : await this.hash(c.to);
    if (after === c.after && (c.from === c.to || before === null))
      return "after";
    if (before === c.before && (c.from === c.to || after === null))
      return "before";
    if (c.from !== c.to && before === null && after === c.before && c.before)
      return "moved";
    throw Error("文件变化，已停止 " + c.to);
  }
  private async transition(j: Journal, c: Change, undo: boolean) {
    check(!this.disposed, "插件已关闭");
    await this.cleanEditors(new Set([c.from || c.to, c.to]));
    const state = await this.state(c);
    if (state === (undo ? "before" : "after")) return;
    const path = undo ? c.from : c.to;
    if (!path) {
      const f = this.app.vault.getAbstractFileByPath(c.to);
      check(f instanceof TFile, "缺少新增文件");
      check((await this.hash(c.to)) === c.after, "新增文件已变化");
      await this.app.vault.delete(f);
      return;
    }
    const h = undo ? c.before! : c.after;
    const data = c.before === c.after ? null : await this.blob(j, h);
    if (!c.from) {
      await this.app.vault.create(path, data!.toString());
      return;
    }
    const current = state === "moved" || undo ? c.to : c.from;
    const file = this.app.vault.getAbstractFileByPath(current);
    check(file instanceof TFile, "无法定位 " + current);
    const expected = state === "after" ? c.after : c.before;
    if (undo && expected !== h) {
      await this.app.vault.process(file, (text) => {
        check(contentHash(text) === expected, "回滚前文件已变化");
        return data!.toString();
      });
    }
    if (current !== path) {
      await this.folders([posix.dirname(path)]);
      // One deterministic link pass. FileManager would asynchronously rewrite other notes.
      await this.app.vault.rename(file, path);
    }
    if (!undo && expected !== h)
      await this.app.vault.process(file, (text) => {
        check(contentHash(text) === expected, "写入前内容发生变化 " + path);
        return data!.toString();
      });
    check((await this.hash(path)) === h, "写入验证失败 " + path);
  }
  private async run(j: Journal, undo: boolean) {
    const p = j.plan;
    check(
      isDeepStrictEqual(this.settings, p.before) ||
        isDeepStrictEqual(this.settings, p.after),
      "配置已变化",
    );
    const changes = p.changes;
    await this.inspectDisk(p.before);
    const currentFiles = new Set<string>();
    await this.inspectDisk(p.after, undo ? currentFiles : undefined);
    if (undo) {
      const known = new Set([
        ...Object.keys(p.guards),
        ...changes.flatMap((c) => [c.from, c.to]),
      ]);
      const dest = v5Paths(p.after);
      for (const path of currentFiles)
        check(
          !path.startsWith(dest.storageRoot + "/") || known.has(path),
          "回滚前发现新增文件 " + path,
        );
      const rewrittenTargets = new Set(changes.map((c) => c.to));
      for (const f of this.app.vault.getFiles()) {
        if (known.has(f.path) || !(await exists(join(this.root, f.path))))
          continue;
        const links = this.app.metadataCache?.resolvedLinks?.[f.path] || {};
        check(
          !Object.keys(links).some((x) => rewrittenTargets.has(x)),
          "回滚前发现新增文件或引用 " + f.path,
        );
      }
    }
    await this.cleanEditors(
      new Set(changes.flatMap((c) => [c.from || c.to, c.to])),
    );
    const verifyGuards = async () => {
      for (const [path, h] of Object.entries(p.guards))
        check((await this.hash(path)) === h, "关联数据变化 " + path);
    };
    await verifyGuards();
    for (const [index, c] of changes.entries()) {
      const state = await this.state(c);
      const inFlight =
        j.pending && index === (j.phase === "rollback" ? j.step - 1 : j.step);
      check(
        inFlight || state === (index < j.step ? "after" : "before"),
        "操作状态已变化 " + c.to,
      );
    }
    this.blocked = true;
    await atomic(this.pending, j.id);
    if (undo && j.phase !== "rollback") {
      if (j.pending && (await this.state(changes[j.step])) !== "before")
        j.step++;
      j.pending = false;
      j.phase = "rollback";
      await this.save(j);
    }
    await this.folders(undo ? [...p.clean].reverse() : p.create);
    while (undo ? j.step > 0 : j.step < changes.length) {
      const c = changes[undo ? j.step - 1 : j.step];
      if (!undo && c.to === v5Paths(p.after).descriptor) {
        await verifyGuards();
        for (const row of changes.slice(0, j.step))
          check(
            (await this.state(row)) === "after",
            "结构描述提交前文件已变化 " + row.to,
          );
      }
      j.pending = true;
      await this.save(j);
      await this.transition(j, c, undo);
      j.step += undo ? -1 : 1;
      j.pending = false;
      await this.save(j);
    }
    await verifyGuards();
    for (const c of changes)
      check(
        (await this.state(c)) === (undo ? "before" : "after"),
        "验证失败 " + c.to,
      );
    await this.empty(undo ? [...p.create].reverse() : p.clean);
    const target = undo ? p.before : p.after;
    if (!isDeepStrictEqual(target, this.settings)) {
      await this.persist(target);
      Object.assign(this.settings, target);
    }
    this.version = undo ? p.version : 5;
    selectLayout(this.settings, this.version);
    for (const idx of [this.records.index, this.resources.index])
      for (const key of [...idx.entries.keys()]) idx.remove(key);
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!(await exists(join(this.root, file.path)))) continue;
      const raw = await this.app.vault.read(file);
      if (
        !raw.startsWith("---") ||
        !/^((TSNotes|Resource)ID):/m.test(raw.split("\n---")[0])
      )
        continue;
      const { props } = splitNote(raw);
      this.records.index.set({ path: file.path, props });
      this.resources.index.set({ path: file.path, props });
    }
    j.phase = undo ? "rolled-back" : "complete";
    j.autoClean = true;
    await this.save(j);
    this.blocked = false;
  }
}
