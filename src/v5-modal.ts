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
      text: `共 ${plan.changes.length} 项变更。将先备份受影响的文件。操作期间请勿编辑或同步修改相关笔记。`,
    });
    const details = this.contentEl.createEl("details");
    details.createEl("summary", { text: "查看详细清单" });
    details.createEl("pre", {
      text: plan.changes
        .map(
          (x) =>
            (x.from ? (x.from === x.to ? "更新" : x.from + " →") : "新增") +
            " " +
            x.to,
        )
        .join("\n"),
    });
    const status = this.contentEl.createEl("p");
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("稍后处理").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setCta()
          .setButtonText(plan.version === 4 ? "确认升级" : "确认迁移")
          .onClick(async () => {
            b.setDisabled(true);
            status.setText("正在备份和迁移…");
            try {
              await this.upgrade.apply(this.preview);
              new Notice("Library v5 已就绪。备份目录 " + this.upgrade.local);
              this.close();
            } catch (e) {
              status.setText("操作停止：" + String(e));
              new Notice(status.textContent || "操作停止", 10000);
            }
          }),
      );
  }
}
