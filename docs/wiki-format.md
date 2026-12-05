# 团队 Wiki 目录与收录规范

一个逻辑项目共用一个团队 Wiki，团队助手按该 Wiki 的 GitHub 仓库运行。核心代码检出可以作为日常接入点，相关 Git 仓库和工作文件夹可以共用这份项目经验。大家在自己的代码检出准备草稿，通过 PR 一起维护正式条目和索引。成员和 Agent 阅读的快照取自团队仓库默认分支的一个 Git 提交。

## 建库后有哪些文件

`superwiki wiki init` 创建以下入口。团队可按需在各索引下添加条目。

| 团队仓库中的路径 | 用途 |
| --- | --- |
| `README.md` | 指向正式知识首页，提供已填入当前仓库地址的成员接入提示词。 |
| `superwiki.json` | 声明仓库格式，当前客户端读取 `formatVersion: 1`。 |
| `curator/memory.md` | 团队审定的 Curator 整理手册，独立于面向成员的 Wiki 快照。 |
| `wiki/index.md` | 可编辑的仓库描述和阅读入口。 |
| `wiki/project/format.md` | 本团队目录、条目和归属规范。 |
| `wiki/project/index.md` | 团队确认的项目规则和共同工作流程。 |
| `wiki/repos/index.md` | 代码仓库索引，记录每个 Git 仓库的地址、用途和已有领域入口。 |
| `wiki/members/index.md` | 查找成员职责、工作环境和个人经验。 |
| `templates/member/` | 新成员的首页模板和待整理区骨架。首页中的 `{{login}}` 在加入时替换为 GitHub 登录名。 |
| `.github/ISSUE_TEMPLATE/bounty.yml` | 在 GitHub 上征集团队证据的 Issue 表单。 |

## 代码仓库与领域经验

`wiki/project/format.md` 是维护者可编辑的格式入口。Dreaming 先读取固定提交上的本库规范，成员从仓库索引查找实际 Git 地址和职责。已有团队库如缺少此文件，请将[默认规范](../assets/wiki-template/wiki/project/format.md)按本库需要编辑后加入团队 Wiki。

GitHub 成员 fork 默认以 fork 网络源仓的数值 ID 归属团队知识。实际开发仓、会话起始提交和各成员原件保留在来源中。Dreaming 会识别旧索引表中同一行的 GitHub 仓库链接和本地知识入口，首次收录时在 `wiki/repos/index.md` 登记沿用的目录。若一个项目已有多个入口，由维护者在索引中登记采用的目录。例如，下面这行把 ARSI-Evaluator 绑定到已存在的 `wiki/repos/ember-evaluator/`。

```markdown
<!-- superwiki-project: github.com:1441603853 ember-evaluator -->
```

如果团队独立维护某个下游 fork，用该下游仓自己的 GitHub ID 和专有目录登记。其成员 fork 沿 GitHub 的直接父仓向上查找，以最近的已登记仓库为准。同一目录只对应一个 ID。通过正常的 Wiki 修订提交并同步索引后，采集和 Dreaming 都会使用新的归属。已归档的原件和固定提交链接可以继续查阅。

| 默认路径 | 内容 |
| --- | --- |
| `wiki/repos/<仓库>/rule/` | 本仓经确认的工程约束 |
| `wiki/repos/<仓库>/workflow/` | 人执行的流程与完成条件 |
| `wiki/repos/<仓库>/skill/<名称>/SKILL.md` | 可复用做法及领域经验，长资料放同包的 `references/`，脚本与其他附件随包收录 |
| `wiki/repos/<仓库>/memory/` | 项目经历、决策背景、排障观察 |
| `wiki/members/<成员>/<主题>.md` | 整理后的个人环境与经验 |

例如退款 v2 的自动重试条件归入后端退款 Skill，客服恢复步骤归入 workflow 并链接该策略。涉及多个仓库的结论由负责仓库维护一份正文。跨仓共同规则放在 `wiki/project/`，成员投稿的原件保存在各自的 inbox。

## 个人目录与待整理区

`join` 会在**本地代码项目**的 `.superwiki/members/<login>/` 准备个人首页和 `inbox/`。已有成员从团队仓库的已收录资料开始，新成员使用团队模板。重复加入会保留本地编辑。个人首页通过 `superwiki member share-profile` 单独创建 PR，按需补上成员索引链接和空待整理区占位文件。

| 内容所在位置 | 何时对团队可见 |
| --- | --- |
| 本地的 `.superwiki/drafts/` 或个人目录的 `inbox/` | 由成员预览并选择单个 Markdown 文件或完整 Skill 目录分享。 |
| 团队仓库的 `wiki/members/<login>/inbox/` | 每次投稿通过固定提交保存材料，成员可从该版本查回当时的原文。同步后的快照、搜索和团队问答均可引用归档的 Markdown。 |
| 正式条目及其索引 | Dreaming 根据当前知识库更新正式正文和索引，引用原材料。成员同步后即可读取。 |

成员可在 inbox 分享一份项目接入说明，列出主要接入点、关联 Git 仓和工作文件夹，用团队可识别的名称记录。成员主页链接当前说明。Agent 跨目录工作时先查已有接入记录、草稿与正文，同一成员在同一项目中沿用同一记录。这个约定通过成员 Skill 执行。

同一账号向同一个 Wiki 分享时，项目草稿目录和个人 inbox 共用投稿标识。若两处有同名草稿，预览会列出冲突路径，请为其中一份改名后再分享。

作者可在归档前修正同一份材料。手写材料归档后通过新材料补充、更正并引用原件。成员的 `inbox/memory/` 按批次更新完整个人记忆总览及本项目会话摘要，旧版可通过 Git 固定版本引用。普通编辑和 Dreaming 均保留 inbox 原文。

Personal Experience Manager 可以用一个投稿 PR 同时修改本人 Inbox 中多份 Markdown。拆分、合并或撤回时保留出处与旧路径说明。已分享的争议保存在 `curator/conflicts/<login>/`，裁决记录在 `curator/decisions/<login>/`。Dreaming 从成员 Inbox 读取经验；Curator 通过单独的裁决 PR 查证争议，并在授权人回复后更新同一 PR。

分享 Skill 时，SuperWiki 会把 Git 索引已记录的脚本可执行位带入 Wiki。为未跟踪的脚本跨平台声明权限，可在 Skill 根目录的 `.gitattributes` 写入 `scripts/*.sh superwiki-executable`。使用 `-superwiki-executable` 可显式设为普通文件。预览和发布使用同一份权限清单。

## 怎样整理正式知识

维护者可以手动或定时运行 Dreaming。Agent 结合归档、正式正文和团队确认的 `curator/memory.md` 判断哪些改动可直接提交到默认分支。可结合团队 Issue 讨论整理经验，并在需要时创建求证 Issue。任务卡显示运行摘要。手册由团队显式维护。
