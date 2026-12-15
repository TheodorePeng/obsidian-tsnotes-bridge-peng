import { TFolder, type App } from "obsidian";
import { posix } from "node:path";
import { libraryPaths, selectLayout, v5Paths } from "./library";
import { contentHash, splitNote } from "./library-upgrade-content";
import { descriptor, document, rewrite } from "./v5-content";
import { isUUID } from "./property-rules";
import { safePath, type BridgeSettings, type Fields } from "./model";

export type Change = {
  from: string | null;
  to: string;
  before: string | null;
  after: string;
};
export type Plan = {
  before: BridgeSettings;
  after: BridgeSettings;
  version: 4 | 5;
  changes: Change[];
  create: string[];
  clean: string[];
  guards: Record<string, string>;
  counts: Record<string, number>;
};
export type Preview = {
  plan: Plan;
  digest: string;
  blobs: Map<string, Buffer>;
};
export function check(value: unknown, reason: string): asserts value {
  if (!value) throw Error(reason);
}
const fold = (s: string) => s.normalize("NFC").toLowerCase();
export const signature = (p: Plan) => contentHash(JSON.stringify(p));
export const bytes = async (app: App, path: string) =>
  Buffer.from(await app.vault.adapter.readBinary(safePath(path)));

export async function preview(
  app: App,
  settings: BridgeSettings,
  version: 4 | 5,
  next: BridgeSettings,
): Promise<Preview> {
  const before = structuredClone(settings),
    after = structuredClone(next);
  const src = version === 4 ? libraryPaths(before) : v5Paths(before),
    dst = v5Paths(after);
  if (src.root !== dst.root)
    check(
      !fold(src.root + "/").startsWith(fold(dst.root + "/")) &&
        !fold(dst.root + "/").startsWith(fold(src.root + "/")),
      "新旧根目录重叠",
    );
  selectLayout(after, 5);
  const plan: Plan = {
    before,
    after,
    version,
    changes: [],
    guards: {},
    create: [],
    clean: [],
    counts: { videos: 0, playlists: 0, resources: 0, images: 0, relations: 0 },
  };
  const blobs = new Map<string, Buffer>(),
    moves = new Map<string, string>(),
    notes = new Map<string, { props: Fields; path: string }>(),
    contents = new Map<string, Buffer>();
  const files = app.vault
    .getFiles()
    .sort((a, b) => a.path.localeCompare(b.path));
  const paths = new Set(files.map((f) => f.path));
  if (src.root !== dst.root)
    check(
      !files.some((f) => f.path.startsWith(dst.storageRoot + "/")),
      "目标 Library 已有内容",
    );
  const occupied = new Set([...paths].map(fold)),
    targets = new Set<string>();
  const move = (from: string, to: string) => {
    check(paths.has(from), "缺失文件 " + from);
    if (from === to) return;
    safePath(to);
    check(
      !occupied.has(fold(to)) &&
        !targets.has(fold(to)) &&
        !app.vault.getAbstractFileByPath(to),
      "目标冲突 " + to,
    );
    targets.add(fold(to));
    moves.set(from, to);
  };
  for (const name of [
    "videoBase",
    "playlistBase",
    "membersBase",
    "readme",
  ] as const)
    move(src[name], dst[name]);
  if (version === 5) {
    const current = v5Paths(before);
    move(current.agents, dst.agents);
    move(current.descriptor, dst.descriptor);
  } else
    for (const path of [dst.agents, dst.descriptor])
      check(!app.vault.getAbstractFileByPath(path), "系统文件冲突 " + path);
  const ids = new Set<string>(),
    external = new Map<string, { props: Fields; path: string }>();
  for (const f of files) {
    const path = f.path;
    const resource = path.startsWith(src.resources + "/");
    if (
      !resource &&
      !/\.(md|canvas|base)$/.test(path) &&
      !path.startsWith(src.relations + "/")
    )
      continue;
    const raw = await bytes(app, path);
    contents.set(path, raw);
    if (resource && f.extension !== "md") {
      if (/\/assets\/[a-f0-9]{64}\.\w+$/.test(path))
        check(contentHash(raw) === f.basename, "图片校验失败 " + path);
      if (
        src.resources !== dst.resources &&
        /^[a-f0-9-]{36}\/assets\//.test(path.slice(src.resources.length + 1))
      )
        move(path, dst.resources + path.slice(src.resources.length));
      plan.counts.images++;
      continue;
    }
    if (f.extension !== "md") continue;
    const text = raw.toString();
    if (
      !text.startsWith("---") ||
      !/^(TSNotesID|ResourceID):/m.test(text.split("\n---")[0])
    ) {
      if (
        path.startsWith(src.storageRoot + "/") &&
        /^(Record Type|TSNotes Parent ID):/m.test(text.split("\n---")[0])
      )
        throw Error("受管文档缺少身份 " + path);
      continue;
    }
    const { props } = splitNote(text);
    const id = String(props.TSNotesID || props.ResourceID);
    check(isUUID(id) && !ids.has(id), "身份重复或无效 " + path);
    ids.add(id);
    if (!path.startsWith(src.storageRoot + "/")) {
      external.set(id, { props, path });
      continue;
    }
    notes.set(id, { props, path });
    const kind = props["Record Type"];
    if (kind === "video" || kind === "playlist") {
      const key = kind === "video" ? "videos" : "playlists";
      plan.counts[key]++;
      if (path.startsWith(src[key] + "/"))
        move(path, dst[key] + path.slice(src[key].length));
      else
        check(
          !path.includes("/_records/") && src.root === dst.root,
          "受管记录位置不明 " + path,
        );
    } else {
      check(
        resource &&
          props.ResourceID &&
          ["subtitle", "ai-notes"].includes(String(props["Resource Type"])),
        "资源归属不明 " + path,
      );
      plan.counts.resources++;
      move(path, dst.resources + path.slice(src.resources.length));
    }
  }
  const linked = (field: unknown, expected: string, owner: string) => {
    const match = /^\[\[([^|#\]]+)/.exec(String(field));
    check(match, "链接无效 " + owner);
    const t = match[1].replace(/\.md$/, "");
    const hits = [...paths].filter(
      (x) => x === t + ".md" || x.endsWith("/" + t + ".md"),
    );
    check(
      t + ".md" === expected || (hits.length === 1 && hits[0] === expected),
      "链接不明确 " + owner,
    );
  };
  const memberships = new Map<string, Set<string>>();
  for (const [id, { props, path }] of notes) {
    if (props["Record Type"] === "playlist") {
      const from = src.relations + "/" + id + ".json";
      check(
        props["Relations Path"] === from && contents.has(from),
        "关系路径无效 " + path,
      );
      const r = JSON.parse(contents.get(from)!.toString());
      check(
        r.version === 1 &&
          r.playlistId === id &&
          r.sourceKey === props.DedupeKey &&
          Array.isArray(r.members),
        "列表身份冲突 " + path,
      );
      const links = props.Videos ?? [];
      check(
        Array.isArray(links) &&
          links.length === r.members.length &&
          (props["Total Videos"] ?? 0) === links.length,
        "成员数异常 " + path,
      );
      const group = new Set<string>();
      memberships.set(id, group);
      for (const [index, m] of r.members.entries()) {
        const video = notes.get(m.videoId);
        check(
          video?.props["Record Type"] === "video" &&
            !group.has(m.videoId) &&
            m.sourceKey &&
            (m.sourceIndex === null ||
              (Number.isInteger(m.sourceIndex) && m.sourceIndex > 0)),
          "成员异常 " + path,
        );
        linked(links[index], video.path, path);
        group.add(m.videoId);
      }
      plan.counts.relations++;
      move(from, dst.relations + "/" + id + ".json");
    }
    if (props.ResourceID) {
      const parent =
        notes.get(String(props["TSNotes Parent ID"])) ??
        external.get(String(props["TSNotes Parent ID"]));
      if (parent && external.has(String(props["TSNotes Parent ID"])))
        plan.guards[parent.path] = contentHash(contents.get(parent.path)!);
      check(parent?.props["Record Type"] === "video", "缺少资源父级 " + path);
      linked(props.Video, parent.path, path);
    }
  }
  for (const [id, { props, path }] of notes) {
    if (props["Record Type"] !== "video") continue;
    const groups = props["Playlist IDs"] ?? [],
      links = props.Playlists ?? [];
    check(
      Array.isArray(groups) &&
        Array.isArray(links) &&
        groups.length === links.length &&
        new Set(groups).size === groups.length,
      "列表属性不一致 " + path,
    );
    for (const [key, set] of memberships)
      check(set.has(id) === groups.includes(key), "列表关系不一致 " + path);
    for (const [index, key] of groups.entries()) {
      check(memberships.has(key), "列表缺失 " + path);
      linked(links[index], notes.get(key)!.path, path);
    }
  }
  for (const path of paths)
    if (path.startsWith(src.relations + "/") && path.endsWith(".json"))
      check(
        memberships.has(posix.basename(path, ".json")),
        "未归属关系 " + path,
      );
  const add = (
    from: string | null,
    to: string,
    old: Buffer | null,
    data: Buffer,
  ) => {
    const h = contentHash(data),
      original = old && contentHash(old);
    if (from === to && h === original) {
      plan.guards[to] = h;
      return;
    }
    if (original !== h) {
      if (old && original) blobs.set(original, old);
      blobs.set(h, data);
    }
    plan.changes.push({ from, to, before: original, after: h });
  };
  for (const [path, raw] of contents) {
    const target = moves.get(path) || path;
    if (
      target === dst.descriptor ||
      target === dst.agents ||
      target === dst.readme
    )
      continue;
    const managed =
      path.startsWith(src.storageRoot + "/") ||
      [src.videoBase, src.playlistBase].includes(path);
    if (!/\.(md|canvas|base)$/.test(path)) {
      if (managed) add(path, target, raw, raw);
      continue;
    }
    const text = raw.toString();
    if (
      !managed &&
      !text.includes("[[") &&
      !text.includes("](") &&
      !text.includes(src.root + "/") &&
      !path.endsWith(".canvas")
    )
      continue;
    const result = rewrite(text, path, moves, paths);
    if (result !== text) {
      check(!path.startsWith("TSNotes QA Retained/"), "受保护引用 " + path);
      check(Buffer.from(text).equals(raw), "非 UTF-8 文件 " + path);
    }
    if (managed || result !== text) add(path, target, raw, Buffer.from(result));
  }
  const previous = v5Paths(before);
  for (const agent of [false, true]) {
    const from = agent ? (version === 5 ? previous.agents : null) : src.readme;
    const raw = from ? contents.get(from)! : null;
    const body = document(dst, agent, raw?.toString(), version === 4, (text) =>
      from ? rewrite(text, from, moves, paths) : text,
    );
    add(from, agent ? dst.agents : dst.readme, raw, Buffer.from(body));
  }
  const old = version === 5 ? await bytes(app, previous.descriptor) : null;
  if (old) {
    const existing = JSON.parse(old.toString());
    check(
      existing.libraryVersion === 5 &&
        existing.schemaVersion === 1 &&
        existing.managedBy === "tsnotes-bridge-peng" &&
        Object.entries(descriptor(previous).paths).every(
          ([k, v]) => existing.paths[k] === v,
        ),
      "描述变化，请重新加载",
    );
  }
  add(
    old ? previous.descriptor : null,
    dst.descriptor,
    old,
    Buffer.from(JSON.stringify(descriptor(dst), null, 2) + "\n"),
  );
  const needed = new Set([
    dst.videos,
    dst.playlists,
    dst.relations,
    dst.resources,
    ...plan.changes.map((x) => posix.dirname(x.to)).filter((dir) => dir !== "."),
  ]);
  for (const path of needed) {
    const f = app.vault.getAbstractFileByPath(path);
    check(!f || f instanceof TFolder, "目录冲突 " + path);
    if (!f) plan.create.push(path);
    const parent = posix.dirname(path);
    if (parent !== ".") needed.add(parent);
  }
  plan.create.sort((a, b) => a.length - b.length);
  const cleanup = new Set([
    src.videos,
    src.playlists,
    src.data,
    src.data + "/views",
    src.relations,
    src.resources,
    src.storageRoot,
    src.root,
  ]);
  for (const old of moves.keys()) {
    let dir = posix.dirname(old);
    while (dir.startsWith(src.storageRoot + "/")) {
      cleanup.add(dir);
      dir = posix.dirname(dir);
    }
  }
  plan.clean = [...cleanup]
    .filter(
      (p) =>
        !needed.has(p) && app.vault.getAbstractFileByPath(p) instanceof TFolder,
    )
    .sort((a, b) => b.length - a.length);
  return { plan, digest: signature(plan), blobs };
}
