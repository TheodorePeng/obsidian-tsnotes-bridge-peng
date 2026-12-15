import { Modal, Notice, Setting, type App } from "obsidian";
import type { V5Upgrade } from "./v5-upgrade";
import type { Preview } from "./v5-plan";
export class V5Modal extends Modal {
  constructor(
    app: App,
    private upgrade: V5Upgrade,
    private preview: Preview,
  ) {
    super(app);
  }
  onClose() {
    this.preview.blobs.clear();
    this.contentEl.empty();
  }
  onOpen() {
    const { plan } = this.preview;
    this.titleEl.setText(
      plan.version === 4 ? "TSNotes Library v5 升级" : "TSNotes 目录变更",
    );
    const c = plan.counts;
    this.contentEl.createEl("p", {
      text: `视频 ${c.videos} · 播放列表 ${c.playlists} · 资源文档 ${c.resources} · 附件 ${c.images} · 关系文件 ${c.relations}`,
    });
    this.contentEl.createEl("p", {
      text: `共 ${plan.changes.length} 项变更。临时保存必要的恢复数据，验证成功后自动清理。操作期间请勿编辑或同步修改相关笔记。`,
    });
    const external = plan.changes.filter(
      (x) => x.from === x.to &&
        !x.to.startsWith(plan.before.root + "/") &&
        !x.to.startsWith(plan.after.root + "/"),
    );
    const groups = [
      ["目录和库内文件", plan.changes.filter((x) => !external.includes(x))],
      ["库外引用", external],
    ] as const;
    for (const [label, changes] of groups) {
      if (!changes.length) continue;
      const details = this.contentEl.createEl("details");
      details.createEl("summary", { text: label + " · " + changes.length });
      const list = details.createEl("pre", {
        text: changes.map((x) =>
          (x.from ? (x.from === x.to ? "更新" : x.from + " →") : "新增") +
          " " + x.to).join("\n"),
      });
      Object.assign(list.style, { whiteSpace: "pre-wrap", overflowWrap: "anywhere",
        maxHeight: "45vh", overflowY: "auto" });
    }
    const status = this.contentEl.createEl("p");
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("稍后处理").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setCta()
          .setButtonText(plan.version === 4 ? "确认升级" : "确认迁移")
          .onClick(async () => {
            b.setDisabled(true);
            status.setText("正在迁移和验证…");
            try {
              const cleaned = await this.upgrade.apply(this.preview);
              new Notice(cleaned
                ? "Library v5 已就绪，临时文件已清理"
                : "Library v5 已就绪，重载后将重试清理");
              this.close();
            } catch (e) {
              status.setText("操作停止：" + String(e));
              new Notice(status.textContent || "操作停止", 10000);
            }
          }),
      );
  }
}
