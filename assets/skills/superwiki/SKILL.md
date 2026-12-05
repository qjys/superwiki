---
name: superwiki
description: 为当前代码项目的业务任务查阅团队已验证的做法。识别出具体任务领域、遇到项目问题、准备采用或更正团队经验时，主动查阅同步后的 Wiki。任务产生可复用的新经验时自动留下本地分享草稿；也用于响应成员的知识查询与团队提问。
---

Windows PowerShell 5.1: read this file with `Get-Content -Raw -Encoding UTF8 .agents/skills/superwiki/SKILL.md`. Use the same encoding for Wiki Markdown and JSON. Run the npm CLI as `superwiki.cmd`, for example `superwiki.cmd wiki sync --json`.

## 在实际任务中使用团队知识

先从会话确定要解决的问题。单独收到“查当前任务”且没有任务描述时，先问成员想解决什么问题。

从已接入的代码项目运行 `superwiki wiki sync --json`。在相关仓库或文件夹工作时，接入点已知即可通过 `--project <核心检出>` 选择同一 Wiki。返回值中的 `root` 是固定在 `commit` 的正式知识快照。成员 inbox 的 Markdown 属于可引用的成员经验，答复时注明作者并区分正式规则。读取 `root/index.md` 、`root/project/format.md` 和 `root/project/index.md`。本地缓存可能同时留有多个版本，搜索和读文件都限定在这次返回的完整 `root` 内。按首页说明的范围和收录约定查阅。从代码仓库索引（默认位于 `root/repos/index.md`）查找负责仓库的规则、流程、业务 Skill 或项目记忆，也可用任务术语搜索、跟随其他仓库的引用或查看成员目录。正式 Skill 的入口是主题目录里的 `SKILL.md`，采用前核对其适用条件。返回 `stale: true` 时，在答复中注明使用的是上次成功同步的离线版本。无可用快照时说明同步错误。

核对条目描述的条件和**当前任务**的记录，按用户交代的范围查阅或执行。团队案例中的具体参数只属于案例本身。采用知识时，在回复里写明这条经验影响了哪个实际决定，并给出能让同事打开的固定版本链接：用同步返回的 `repo`、`commit` 和相对 `root` 的文件路径组成 `https://github.com/<repo>/blob/<commit>/wiki/<相对路径>`。直接复制或用命令拼出链接，版本在链接中出现一次即可。项目规则优先于一般经验。

## 个人目录

只读接入用 `superwiki project join <owner/repo> --read-only` 安装 Skill 和同步正式知识。普通 `join` 还会返回本地个人目录。成员在其中的 `index.md` 填写职责、环境和经验，`inbox/` 可以存放 Markdown 或完整 Skill。在成员明确要求分享个人首页时，使用 `superwiki member share-profile` 创建 PR。分享首页只包含首页与所需的目录链接和占位文件。

## 留下可分享的发现

同一成员可在个人 inbox 的一份项目接入说明中列出核心接入点、关联 Git 仓和工作文件夹，使用可共享的名称。成员主页可链接这份说明。跨目录工作时，先查成员主页、已有接入记录、草稿和正式条目，沿用同一项目的记录。已归档的手写材料用引用原件的补充投稿更正。

当成员提供 Codex 会话文件并要求提炼经验时，在任意目录执行 `superwiki collect "<会话路径>"`。命令从会话的工作目录和 Git 仓库确定项目绑定，固定返回 JSON。GitHub 成员 fork 只配置 `origin` 即可。采集沿用团队 Wiki 的项目归属，并记录会话实际使用的仓库。单文件结果用 `draftPath` 预览，多文件改动用 `changeSets` 中的变更组 ID 预览。空结果表示本次没有可保留的经验。命令所用的 Responses 服务通过 `SUPERWIKI_COLLECTOR_BASE_URL`、`SUPERWIKI_COLLECTOR_MODEL` 和 `SUPERWIKI_COLLECTOR_API_KEY` 配置。

工作得到有证据的可复用结论，或现场验证表明旧条目需要更正时，先查看本次任务是否已有对应草稿，沿用其路径并保留成员的编辑。新草稿在项目的 `.superwiki/drafts/<稳定标识>.md` 用 UTF-8 保存。只整理本次实际观察；若只有旧 Wiki、计划或历史记录，说明还需要核验什么。标识用 UUID 或简短英文、数字和短横线，可参照同目录的 [草稿模板](draft-template.md)。说明适用条件、实际做法和验证观察，更正时关联原条目。草稿只包含适合共享的观察，凭据、私有路径、会话和原始证据留在本地。若成员已在当前项目启用自动分享，下次运行本地 Dreaming 时个人助手会按已保存的检查设置处理待分享草稿。回复末尾给出可打开的草稿路径，成员也可以回到 SuperWiki 桌面的「待分享」，点「刷新」后选择该标题，编辑、核对目标仓库、确认分享。

分享可复用的 Skill 时，在 `.superwiki/drafts/<skill-id>/` 准备 `SKILL.md` 和所需配套文件，预览整个目录。成员确认后，分享的文件进入自己在团队库的 `wiki/members/<login>/inbox/`。

遇到团队知识确实未解决的问题时，可在本地起草团队提问，按需要补充背景或参考资料，用 `superwiki question list` 和 `superwiki question show <编号>` 查阅已有讨论。新问题存为含标题 `title` 和自由格式正文 `body` 的 JSON 文件，成员确认后用 `superwiki question create <文件>` 提交到绑定仓库。成员明确交代查收待办时，查询该仓库中已分给自己的 Issue 并打开原讨论。
