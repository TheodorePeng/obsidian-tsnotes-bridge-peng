import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fixture, api } from "./v5-fixture.mjs";
function setup(t, empty = false) {
  const home = fs.mkdtempSync(join(tmpdir(), "tsnotes-v5-")),
    root = join(home, "vault");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(root);
  const ctx = fixture(root, home);
  const put = (p, s) => {
    fs.mkdirSync(dirname(ctx.path(p)), { recursive: true });
    fs.writeFileSync(ctx.path(p), s);
  };
  const read = (p) => fs.readFileSync(ctx.path(p), "utf8");
  if (!empty) {
    const old = api.libraryPaths(ctx.settings);
    for (const v of api.libraryViews(ctx.settings)) put(v.path, v.content);
    put(old.readme, api.libraryGuide(ctx.settings).content + "\n用户补充");
    put(
      old.videos + "/sample.md",
      "---\nTSNotesID: 49eb4483-6183-456e-b703-46ed3020042a\nRecord Type: video\n---\nmy note\n",
    );
    put("outside.md", "[[TSNotes/Library/Videos/_records/sample|alias]]");
  }
  return { ...ctx, put, read, root, home, p: api.v5Paths(ctx.settings) };
}
test("fresh v5, idempotent docs and managed region protection", async (t) => {
  const { manager: m, p, read, put } = setup(t, true);
  assert.equal(await m.initialize(), "v5");
  put(p.agents, read(p.agents) + "custom");
  await m.initialize();
  assert.ok(read(p.agents).endsWith("custom"));
  put(p.agents, read(p.agents).replace("操作指南", "edited"));
  await assert.rejects(m.initialize(), /受管/);
});
test("rename keeps Base and external link, rollback restores bytes", async (t) => {
  const { manager: m, p, read, path } = setup(t);
  assert.equal(await m.initialize(), "v4");
  const raw = read("TSNotes/Videos.base");
  await m.apply(await m.preview());
  assert.equal(read(p.videoBase), raw);
  assert.ok(read(p.readme).includes("用户补充"));
  assert.equal(read("outside.md"), "[[TSNotes/Library/Videos/sample|alias]]");
  await m.recover(true);
  assert.equal(read("TSNotes/Videos.base"), raw);
  assert.equal(
    read("outside.md"),
    "[[TSNotes/Library/Videos/_records/sample|alias]]",
  );
  assert.ok(!fs.existsSync(path(p.descriptor)));
});
test("stale preview, duplicate and protected files block", async (t) => {
  const { manager: m, put, p } = setup(t);
  await m.initialize();
  const plan = await m.preview();
  put("TSNotes/Videos.base", "custom");
  await assert.rejects(m.apply(plan), /失效/);
  put(p.agents, "private");
  await assert.rejects(m.preview(), /冲突/);
});
test("interruption recovers from disk and rollback respects user changes", async (t) => {
  const { manager: m, vault, root, home, p, put } = setup(t);
  await m.initialize();
  const move = vault.rename;
  vault.rename = async (...args) => {
    await move(...args);
    throw Error("stop");
  };
  await assert.rejects(m.apply(await m.preview()), /stop/);
  const n = fixture(root, home).manager;
  await assert.rejects(n.initialize(), /未完成/);
  await n.recover(false);
  put(p.videoBase, "changed");
  await assert.rejects(n.recover(true), /文件变化/);
});
test("v5 path changes keep custom configuration and folder names", async (t) => {
  const { manager: m, settings, path } = setup(t);
  await m.initialize();
  await m.apply(await m.preview());
  await m.apply(await m.preview({ ...settings, root: "New", videos: "Items" }));
  assert.ok(fs.existsSync(path("New/Library/Items/sample.md")));
  await m.recover(true);
  assert.equal(settings.root, "TSNotes");
});
test("unrelated angle links, external URLs and inline code stay byte-identical", () => {
  const raw =
    "![title](<video url>) [url](<https://example.org/a>) `[[Videos.base]]`";
  assert.equal(
    api.rewrite(
      raw,
      "other.md",
      new Map([["Videos.base", "Videos Index.base"]]),
      new Set(["Videos.base"]),
    ),
    raw,
  );
});
test("v5 rollback refuses newly added video", async (t) => {
  const { manager: m, put, p } = setup(t);
  await m.initialize();
  await m.apply(await m.preview());
  put(p.videos + "/later.md", "my new entry");
  await assert.rejects(m.recover(true), /新增/);
});
test("unknown structure and directory overlap cannot create files", async (t) => {
  const { manager: m, put, p, settings } = setup(t);
  await m.initialize();
  await assert.rejects(
    m.preview({ ...settings, root: "TSNotes/nested" }),
    /重叠/,
  );
  put(p.descriptor, "{}");
  await assert.rejects(m.initialize(), /混合/);
});
test("v5 can rebuild missing descriptor on a known structure", async (t) => {
  const { manager: m, path, p, read } = setup(t, true);
  await m.initialize();
  const original = read(p.descriptor);
  fs.unlinkSync(path(p.descriptor));
  await m.initialize();
  assert.equal(read(p.descriptor), original);
});
test("canvas file and embedded links move together without touching code", () => {
  const from = "TSNotes/Library/Videos/_records/X.md",
    to = "TSNotes/Library/Videos/X.md";
  const raw = JSON.stringify({
    nodes: [
      { type: "file", file: from },
      { type: "text", text: "[[" + from + "]]" },
    ],
  });
  const out = JSON.parse(
    api.rewrite(raw, "C.canvas", new Map([[from, to]]), new Set([from])),
  );
  assert.equal(out.nodes[0].file, to);
  assert.equal(out.nodes[1].text, "[[TSNotes/Library/Videos/X]]");
});
