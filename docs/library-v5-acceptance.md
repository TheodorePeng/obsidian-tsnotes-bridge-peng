# Library v5 验收记录

TSNotes Bridge Peng 0.2.0 与 tsnotes-operator-peng 2.1.0，2026-12-15。

| 验收范围 | 环境 | 结果 |
| --- | --- | --- |
| 首次预检与确认 | Obsidian AI Coding，真实 Obsidian | 清单 9 项，确认后应用。最终布局 v5，任务完成，再次预检为 0 项。 |
| 中断与回滚 | Obsidian AI Coding，真实 Obsidian | 修正空目录清理后继续任务。实际回滚并与迁移前副本对比，文件一致。复测额外识别出 Obsidian 缓存中已删除的 QA 文件，改用磁盘检查后回滚通过，最终再次升级。 |
| 视图与写入 | Obsidian AI Coding，真实 Obsidian | 两个 Index 均可查询。列表正文内嵌表格有正确序号与成员。通过插件服务新建视频、列表、字幕及 AI 笔记，并检查重复定位和各文件路径。 |
| 现存数据规模 | Math Peng 的本机隔离副本，磁盘适配器 | 迁移 125 项，覆盖 103 篇库内视频、5 个播放列表、5 个关系文件、7 篇资源笔记及 16 个附件。回滚文件与原库逐字节一致，再次升级后预检为 0 项。 |
| 跨库迁移 | Operator CLI，真实 QA 记录与隔离目标 | v5 → v4 与 v5 → v5 的移动与恢复前后哈希一致。单元测试覆盖 v4/v5 全部方向。验收用临时内容已归档至验收目录。 |
| 回归 | 本地 | Bridge 90 项、Operator 36 项和 Notion 21 个回归脚本通过。TSNotes 契约对齐及插件构建通过。 |

原始 Math Peng 库作为只读对照。隔离副本通过磁盘适配器驱动迁移，未运行第二个真实 Obsidian 窗口。浏览器到 Bridge 的重新配对、真实视频播放以及 iCloud 跨设备同步不在本轮验收内。

- Bridge 升级日志与原始文件备份位于 `~/Library/Application Support/TSNotes Bridge Peng/library-v5/`。
- 迁移前人工快照与隔离副本位于 `~/.local/share/tsnotes-v5-acceptance/`。
- Operator 的跨库任务恢复使用对应 job ID。Bridge 的目录升级恢复通过 Obsidian 命令面板操作。
