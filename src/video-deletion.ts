import { MarkdownView, Modal, Notice, Setting, TFile, type App } from "obsidian";
import { isUUID } from "./property-rules";
import type { Fields } from "./model";
import type { RecordService } from "./records";
import { splitResource, type ResourceService } from "./resources";

interface Document {
  file: TFile;
  path: string;
  id: string;
  type: "video" | "subtitle" | "ai-notes";
}
interface DeletionPlan {
  video: Document;
  resources: Document[];
}

function resourceType(props: Fields) {
  const type = props["Resource Type"];
  if (props.TSNotesID || props["Record Type"] === "video" || props["Record Type"] === "playlist") return null;
  return type === "subtitle" || type === "ai-notes" ? type : null;
}

export function videoId(app: App, file: TFile): string | null {
  const props = app.metadataCache.getFileCache(file)?.frontmatter;
  return file.extension === "md" && props?.["Record Type"] === "video" && isUUID(props.TSNotesID)
    ? props.TSNotesID : null;
}

export class VideoDeletion {
  constructor(
    private app: App,
    private records: RecordService,
    private resources: ResourceService,
    private isActive: () => boolean,
  ) {}

  plan(file: TFile, id: string): DeletionPlan {
    if (videoId(this.app, file) !== id || this.records.index.byId(id)?.path !== file.path ||
        this.app.vault.getAbstractFileByPath(file.path) !== file)
      throw Error("当前视频笔记的身份已变化或无法确认");

    const resources: Document[] = [];
    for (const { path, props } of this.resources.index.entries.values()) {
      const resourceId = props.ResourceID, type = resourceType(props);
      if (props["TSNotes Parent ID"] !== id || !isUUID(resourceId) ||
          !type) continue;
      const resource = this.app.vault.getAbstractFileByPath(path);
      if (!(resource instanceof TFile) || resource.extension !== "md" ||
          this.resources.index.byId(resourceId)?.path !== path)
        throw Error("无法确认关联文档：" + path);
      resources.push({ file: resource, path, id: resourceId, type });
    }
    resources.sort((a, b) => a.path.localeCompare(b.path));
    return { video: { file, path: file.path, id, type: "video" }, resources };
  }

  private async verify(document: Document, parentId: string): Promise<void> {
    const { file, path, id, type } = document;
    const checkFile = () => {
      if (!this.isActive() || file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file)
        throw Error("文件已移动、替换或关闭了插件：" + path);
    };
    checkFile();
    const raw = await this.app.vault.read(file);
    checkFile();
    const { props } = splitResource(raw);
    const valid = type === "video"
      ? props.TSNotesID === id && props["Record Type"] === type
      : props.ResourceID === id && props["TSNotes Parent ID"] === parentId &&
        resourceType(props) === type;
    if (!valid) throw Error("文件归属已变化：" + path);

    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (view instanceof MarkdownView && view.file === file && view.getMode() === "source" &&
          view.editor.getValue() !== raw)
        throw Error("请先保存笔记中的编辑：" + path);
    });
  }

  async execute(plan: DeletionPlan): Promise<number> {
    return this.records.maintain(async () => {
      const release = await this.resources.beginMaintenance(plan.video.id);
      let deleted = 0;
      try {
        const current = this.plan(plan.video.file, plan.video.id);
        const expected = [...plan.resources, plan.video];
        const actual = [...current.resources, current.video];
        if (expected.length !== actual.length || expected.some((doc, i) =>
          doc.file !== actual[i].file || doc.path !== actual[i].path ||
          doc.id !== actual[i].id || doc.type !== actual[i].type))
          throw Error("关联文件清单已变化，请重新预览");

        for (const doc of expected) await this.verify(doc, plan.video.id);
        // Keep the video available to retry from if a resource deletion fails.
        for (const doc of expected) {
          await this.verify(doc, plan.video.id);
          await this.app.fileManager.trashFile(doc.file);
          deleted++;
        }
        return deleted;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (deleted) throw Error(`已删除 ${deleted} 个文件，后续操作停止。 ${reason}`);
        throw error;
      } finally {
        release();
      }
    });
  }
}

export class VideoDeletionModal extends Modal {
  constructor(
    app: App,
    private deletion: VideoDeletion,
    private plan: DeletionPlan,
    private closed: () => void,
  ) { super(app); }

  onOpen(): void {
    this.setTitle("删除当前视频及其关联文档");
    this.contentEl.createEl("p", { text: "以下文档将按 Obsidian 的删除设置处理。其他笔记中的引用会保留。图片可通过「检查 TSNotes 资源与附件」查看引用情况。" });
    const list = this.contentEl.createEl("ul");
    const labels = { video: "视频主笔记", subtitle: "字幕", "ai-notes": "AI 笔记" };
    for (const { path, type } of [this.plan.video, ...this.plan.resources])
      list.createEl("li", { text: `${labels[type]} · ${path}` });
    new Setting(this.contentEl)
      .addButton(button => button.setButtonText("取消").onClick(() => this.close()))
      .addButton(button => button.setButtonText("确认删除").setWarning().onClick(async () => {
        button.setDisabled(true);
        try {
          const count = await this.deletion.execute(this.plan);
          new Notice(`TSNotes 已删除 ${count} 个视频文档`);
        } catch (error) {
          new Notice("TSNotes 删除停止：" + (error instanceof Error ? error.message : String(error)), 10000);
        } finally {
          this.close();
        }
      }));
  }

  onClose(): void {
    this.closed();
  }
}
