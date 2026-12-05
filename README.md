# SuperWiki

SuperWiki 让同一项目的成员在各自的代码检出里复用团队经验。团队用一个独立的 GitHub 仓库保存 Markdown 和 Skill。Agent 执行任务时可以查阅这些资料，并在答复中引用条目和 Git 提交。成员在本地验证出新做法后，可以预览草稿、提交 PR，让下一位同事用上。

## 安装

CLI 需要 Node.js 24 或更高版本、Git 和已登录的 GitHub CLI（`gh`）。在 Agent 中使用成员 Skill 或运行知识整理与问题跟进服务（Curator）的机器还需要能执行任务的 Agent CLI。

在团队 Wiki 首页复制接入提示词，粘贴到要接入的代码项目的 Agent 会话。已有支持 `superwiki project join` 的 CLI 时可以直接使用。

**安装 CLI**。从[最新正式版](https://github.com/FangchengDou/superwiki/releases/latest)下载名为 `superwiki-<版本>.tgz` 的附件，运行 `npm install --global <下载的文件路径>`。如果还没有正式版或该版没有 CLI 附件，可在单独目录检出 [SuperWiki 源码](https://github.com/FangchengDou/superwiki)，使用根目录 `package.json` 指定的 pnpm 版本运行：

```sh
pnpm install --frozen-lockfile
pnpm package:cli
```

用 `npm install --global <打包输出的 .tgz 路径>` 安装，然后在成员自己的代码项目中运行接入命令。需要登录 GitHub 时可运行 `gh auth login`。

**安装桌面客户端**。从同一正式版下载适合本机的 Windows x64 安装程序或 Apple Silicon Mac ZIP。Windows 运行安装程序，Mac 解压后将 SuperWiki.app 拖入「应用程序」。安装版启动后会自动检查更新。Windows 在后台下载，工作台提示新版就绪后，点击「安装并重启」即可升级。Mac 会提示下载 ZIP，校验完成后可在 Finder 中打开所在目录，按提示替换应用。选择「稍后」可以继续工作，也可以回到欢迎页或「项目设置」安装。如果尚无适配的正式版，可以先通过 CLI 接入，或在源码目录运行 `pnpm dev` 打开工作台。打包步骤见[开发与验证](docs/development.md)。

在 Windows 和 macOS 上，点窗口关闭按钮会收起工作台。单击 Windows 右下角的 SuperWiki 托盘图标（可能在隐藏图标中），或单击 Mac 屏幕顶部的 SuperWiki 菜单栏图标，即可回到原窗口。右键点图标可选择「退出」。工作台收起后仍会检查当前项目的待办。

在 WSL 2 中，可以从 Linux 检出运行 CLI，也可以通过 WSLg 打开桌面工作台。环境准备与启动命令见 [WSL 2 开发说明](docs/development.md#wsl-2)。

## CLI 命令体系

CLI 0.3.0 起统一使用 `superwiki <命令组> <动作>`。升级已有脚本时，将 `superwiki sync` 改为 `superwiki wiki sync`，其余命令按下表更新。`superwiki --help` 列出全部命令，`superwiki draft --help` 查看一组动作，`superwiki assistant configure --help` 查看具体参数。成员命令默认使用当前检出，可用 `--project <目录>` 切换；脚本可加 `--json` 读取结果。

使用 `--json` 时，成功结果写入 stdout，退出码为 0。命令组和帮助返回 `commands`、`globalFlags`，版本返回 `version`。失败时退出码为 1，stderr 输出一个 JSON 对象：`error` 是给人看的说明，脚本可以按 `code` 选择后续动作。

| 错误码 | 调用者可以做什么 |
| --- | --- |
| `INVALID_ARGUMENT` | 检查命令、选项或错误消息指出的参数。 |
| `PROJECT_NOT_JOINED` | 核对 `--project` 指向的检出，或先执行 `project join`。 |
| `DEPENDENCY_MISSING` | 根据提示安装缺少的命令行工具，并检查 PATH。 |
| `COMMAND_FAILED` | 查看 `error` 中的执行失败原因。 |

| 命令组 | 动作 | 用途 |
| --- | --- | --- |
| `project` | `join`、`status` | 接入团队，核对本地绑定和快照 |
| `wiki` | `init`、`sync`、`search` | 初始化团队库，同步和检索正式知识 |
| `draft` | `list`、`preview`、`publish` | 从本地草稿到分享 PR |
| `member` | `activity`、`share-profile` | 跟踪个人活动，分享职责首页 |
| `question` | `list`、`show`、`create` | 查阅团队问题，发起求证 |
| `assistant` | `status`、`enable`、`disable`、`configure`、`review`、`sync-memory`、`scan`、`reply` | 管理当前成员的个人助手 |
| `curator` | `run`、`status`、`scan`、`stop`、`dream` | 管理团队助手，手动整理默认分支上的知识 |
| `review-skill` | `enable`、`disable`、`sources`、`generate`、`status`、`publish` | 从 Wiki 和项目 PR 历史生成、评测和发布检视 Skill |

例如，用 `superwiki question list` 找到相关问题，再用 `superwiki question show 12` 查阅。需要新提问时，先把标题和正文写入 UTF-8 文件 `question.json`。确认内容和项目后，运行 `superwiki question create question.json`，命令会立即在绑定仓库创建 Issue 并返回链接。

```json
{
  "title": "中断的采样如何续跑？",
  "body": "恢复后应如何判断哪些块已经完成？有断点续跑的例子吗？"
}
```

## 加入团队

打开**团队知识库的 GitHub 首页**，在「开始使用」选择「安装桌面客户端并接入」或「仅使用 CLI 接入」，将对应提示词粘贴到**要接入的本地代码项目**的 Agent 会话。Agent 会复用或安装 CLI，绑定当前项目，并用成员 Skill 打开知识首页。选择桌面方式时，还会用客户端打开同一项目。也可以在桌面选择「加入已有知识库」，或在代码项目的 Git 检出中运行：

```sh
superwiki project join owner/team-wiki
```

把 `owner/team-wiki` 换成团队仓库名或完整 GitHub 地址。`join` 安装 `.agents/skills/superwiki/SKILL.md`、创建本地个人目录并完成首次同步。输出中可以看到项目目录、个人目录、知识版本和索引路径。每个检出分别加入同一个 Wiki 即可。只需查阅时，运行 `superwiki project join owner/team-wiki --read-only`，或在桌面加入时勾选「只读接入」。只读接入会安装 Skill 并同步正式知识，跳过个人账号查询和个人目录初始化。以后可在项目设置中选择「设置个人目录」，或在同一目录重新运行普通 `join`。

桌面工作台可管理多个项目。点击左下角的当前项目名称展开项目列表，按团队 Wiki 和本地目录切换。通过「添加项目 → 打开本地项目」可以识别已绑定的代码目录。切换前会保存当前草稿和 Wiki 编辑，重启会打开上次使用的项目。在「项目设置」选择「从工作台移除」，核对目录后确认。工作台会移除该项目的桌面记录并关闭该项目的个人助手。本地绑定和草稿会保留，之后可重新打开该目录。

**第一次查阅**可以在当前项目中给 Agent 一个实际任务，再告诉它「用 SuperWiki 帮我查团队经验，说明哪条经验适用于这次任务，并给出路径和提交版本」。也可以打开桌面「知识库」搜索标题、正文或路径。终端可运行 `superwiki wiki search "关键词"` 搜索当前快照，结果附固定版本链接。加 `--json` 可取得快照信息和匹配条目的相对路径。需要最新知识时先运行 `superwiki wiki sync --json`，再搜索。也可以从返回的快照目录 `root` 打开 `index.md`，按索引阅读。断网且已有可用缓存时，`stale: true` 表示读取的是上次成功同步的版本。

## 在 Agent 会话里怎么用

在已经加入 Wiki 的项目里打开 Agent。想查经验、分享做法或问同事，打开桌面「首页」，在「快速开始」里选择「查团队经验」「分享我的做法」或「向同事提问」，可在同一面板切换步骤和 Agent 提示词，默认显示「查团队经验」。每个场景都有一个桌面操作入口和一条可复制的提示词。使用 Agent 时，把提示词贴到处理这件事的项目对话里，它就能结合已有上下文查经验、整理草稿或起草问题。

在首页输入问题并发送，会直接进入「知识库问答」页面。可以继续追问，离开页面即清空当前对话。侧栏的「知识库问答」也可直接进入。桌面端从当前项目的 Wiki 快照选取原文片段，由 Codex 生成带固定版本原文链接的回答。资料不足时，点「向团队提问」可带入原问题和已查资料，编辑后提交。使用前请确认终端可运行 `codex`，并已完成登录。

| 什么时候 | 可以直接对 Agent 说 |
| --- | --- |
| 开始一项任务 | “昨晚的采样实验中断了。用 SuperWiki 帮我查团队 Wiki 里的恢复步骤，核对这次的工作单和断点，再帮我续跑。告诉我补了哪些块，附上采用条目的固定版本链接。” |
| 刚刚验证成功 | “把刚才有效的做法写成 SuperWiki 本地草稿，写清适用条件、步骤和实测结果，把路径给我预览。” |
| 查完仍缺证据 | “用 SuperWiki 帮我拟一条团队提问，把已查过的条目和还缺的证据写进去，我确认后再发。” |
| 收到同事回复 | 在桌面打开对应问题，点「复制问题给 Agent」并粘贴到当前项目的 Agent 会话。提示词带有原讨论和成员回复，可以接着说“在我这个检出上实际跑一遍，给我一段可以回到原问题的验收结果”。 |

## 个人助手

在桌面工作台打开已加入团队 Wiki 的本地项目，进入「我的工作 → 个人助手」。每位成员都可以开启自己的个人助手。设置按本地检出和成员账号保存，默认关闭。「个人助手」旁的绿色圆点表示本机正在运行个人助手，红色表示本机未运行或暂时无法读取状态。悬停可查看具体状态。先确认页面顶部的项目目录，并确保本机的 Agent CLI 能执行任务、`gh` 已登录接入该 Wiki 的成员账号。

1. **同步个人记忆**。在项目的主仓库目录接入 Wiki。在「个人助手 → 同步记忆」点「立即同步」即可执行一次。自动同步默认关闭，可单独开启并设置时间。完整的个人 `memory_summary.md`（包括其他项目的线索）和工作目录匹配主仓的会话摘要会进入本人 inbox 的 `memory/`。会话摘要保留会话 ID、更新时间和正文，省略头部的本机工作目录与原始日志路径。每轮变化合成一个 PR，待归档的 PR 会继续接收更新。相同内容不重复提交，源文件消失时保留团队副本。
2. **本地 Dreaming**。点「立即整理」或运行 `superwiki assistant review`，个人助手会发现本项目新增或续写的 Codex 会话，逐条提取经验。首次查看最近七天更新的会话，此后从上次成功整理的时间开始。定时整理使用同一流程。生成的 Markdown 出现在「待分享」，勾选「整理后自动分享草稿」后，助手按已保存的分享前检查设置投稿。
3. **处理团队提问**。在「回复团队提问」选择「每天」、「定时任务」或「GitHub Webhook」，打开「自动跟进提问」开关即开始跟进。点「立即检查」可随时检查一次。助手先检查仍分派给当前成员的开放问题及讨论，仅在需要准备新版本回复时，在项目目录启动只读 Agent 核对依据。在「个人助手 → 待确认的提问回复」直接查看各 Issue 的草稿，点「查看原讨论」，编辑预览，可先「保存编辑」、选择「略过此版」，或「确认回复原 Issue」。选择「存为待分享材料」可将这份回复连同来源保存为本地草稿。发送前会再次核对账号、分派和讨论版本。讨论已更新时点「立即检查」取得新草稿，提问者或维护者核对结果后关闭 Issue。
4. **关闭和恢复**。各任务可独立启停。关闭最后一项时，助手自动停止。每项任务均可单独保存设置，打开开关时会应用该卡片上的设置。若想一起暂停，点顶部的「关闭个人助手」，下次开启时会沿用已保存的任务设置。已有草稿仍可预览。也可以在系统托盘的 SuperWiki 菜单中选择要关闭的项目助手。关闭桌面窗口后，已开启的助手继续工作；电脑睡眠期间暂停，唤醒后补查到期任务。重启电脑后，打开工作台即可恢复已登记且开启的助手，或从项目目录运行 `superwiki assistant enable`。

| 提问触发方式 | 配置和行为 |
| --- | --- |
| 每天 | 按所选本机时间检查分派，默认时间为 18:00。睡眠错过时在唤醒后补查一次。 |
| 定时任务 | 默认每 30 分钟查询当前成员的分派，可配置 1 至 10080 分钟。适合本地使用，无需公网入口。 |
| GitHub Webhook | 填写本机监听端口（默认 8788）和签名密钥，打开「自动跟进提问」。将公网 HTTPS 地址转发到 `http://127.0.0.1:8788/github`。在**团队 Wiki 仓库**的 Settings → Webhooks 添加该公网地址，使用 `application/json`、相同 Secret，订阅 **Issues** 和 **Issue comments**。收到签名事件后会回读 GitHub 核实分派，重复投递同一讨论版本只准备一次。首次启动会补查已有分派，漏投时可手动补查。页面的「最近收到签名事件」可用于检查 GitHub 的 ping 或重新投递。 |

同一团队、同一账号在一台机器上选择一个检出自动跟进团队提问，其他检出可以开启定时整理，并关闭「自动跟进提问」。同一台机器上的每个 Webhook 监听器使用独立端口。配置和待回复内容保存在本机用户目录 `~/.superwiki/assistants/`；待分享的 Markdown 位于该项目的 `.superwiki/drafts/`。助手沿用当前用户的 Agent 记忆设置，验证受只读权限限制；需要写入、远程环境或额外数据的验证由成员补充。

终端也可以控制助手。在当前代码目录执行，或用 `--project <目录>` 选择检出。

```sh
superwiki assistant enable --review-enabled on --frequency daily --time 18:00 --bounty-enabled off
superwiki assistant configure --frequency interval --review-minutes 30
superwiki assistant review
superwiki assistant sync-memory
superwiki assistant configure --sync-enabled on --sync-frequency daily --sync-time 19:00
superwiki assistant configure --bounty-enabled on --bounty-mode daily --bounty-time 09:00
superwiki assistant scan
superwiki assistant status --json
superwiki assistant disable
```

CLI 选择 Webhook 时，在本地环境设置 `SUPERWIKI_MEMBER_WEBHOOK_SECRET`，运行 `superwiki assistant configure --bounty-mode webhook --port 8788`。CLI 分享沿用下文的 `draft preview` 和 `draft publish`。回复团队提问时，用 `assistant status --json` 预览条目的 `number`、`version` 和 `body`，把确认的回复正文保存为文件，执行 `superwiki assistant reply --issue <编号> --revision <version> --body-file <回复文件>`。

## 分享经验

在任意目录都可以用 Codex 会话文件采集个人经验。

```sh
superwiki collect "/path/to/rollout.jsonl"
```

命令固定输出 JSON。拿到单文件结果后，可以在对应代码项目里预览和投稿。

```sh
superwiki draft preview "<上一步返回的 draftPath>"
superwiki draft publish "<同一个 draftPath>"
```

启动 CLI 或桌面助手前，在其环境中设置 `SUPERWIKI_COLLECTOR_BASE_URL`（支持 Responses API 的服务根地址，包括所需的 `/v1` 前缀）、`SUPERWIKI_COLLECTOR_MODEL` 和 `SUPERWIKI_COLLECTOR_API_KEY`。会话文件可以使用相对或绝对路径。Collector 优先使用会话工作目录的项目绑定，然后查找同一 Git 仓库的其他工作树，最后按 Git 远端查找本机通过 `superwiki project join` 登记的检出。只有能确定唯一目标时才采集。找不到绑定或有多个可能目标时，错误 JSON 会写入标准错误。

Collector 在本地按优先级筛选并脱敏，将用户发言、答复和执行证据放进一次模型请求。模型最多返回一篇经验。生成的 Markdown 带有 Codex 会话标识，能确认 GitHub 代码仓库时也附上仓库链接，供 Curator 判断归属。请求使用 [Codex Memory V2 输入模板](https://github.com/openai/codex/blob/ad9d659a8491fc5169a00dcf7b7e6ca8a87adf69/codex-rs/memories/write/templates/memories/stage_one_input_v2.md)和 [SuperWiki 经验提取提示词](assets/collector/stage_one_system_v2.md)。

成员可以直接克隆个人 fork。接入和采集时，SuperWiki 从 GitHub 读取并缓存源仓的仓库 ID，同一团队的成员 fork 共用一个代码项目。经验标出实际开发仓和会话头记录的起始提交；成员 Inbox 由本地 Wiki 绑定决定。首次跨 fork 选择另一个检出时还会核对当前 GitHub 账号。断网时可使用已核实的归属和成员绑定；首次离线且没有仓库元数据时，已绑定的原检出仍可保存标为待核实的经验。已有目录和独立下游仓的登记方法见[团队 Wiki 格式](docs/wiki-format.md#代码仓库与领域经验)。

提取有结果时，Personal Experience Manager 比对当前成员在本项目中的已归档经验和本地待分享内容。它可以查询旧文、Git 历史和相关会话的脱敏证据。重复的测试会跳过；新证据可以补入一篇或多篇旧文。若双方实测仍有冲突，或需要人选择项目策略，输出会单列待决问题。整篇候选独立新增且引用均来自候选本身时，程序保留 Extractor 的标题和正文，避免把案例经过扩大成通用要求。候选先保存在本机，Manager 中断可直接重试。候选和调查记录可在项目的 `.superwiki/state/` 中核对。

`collect` 返回的 `changeSets` 列出改动的文件和理由，`conflicts` 列出可独立分享的争议。单文件另有可编辑的 `draftPath`。用 `superwiki draft preview <变更组ID>` 查看整组旧文、改稿和来源，确认后用 `superwiki draft publish <变更组ID>` 提交一个 PR。投稿前程序复核当前成员目录和本地文件；差异有变化时需再预览。文件命令结束在本地，个人助手按成员的自动分享设置执行。

已归档的本人经验可在原路径修订；查看原投稿时使用归档提交的固定链接。Curator 会调查已分享的争议，通过裁决 PR 听取成员或维护者意见，按回复修改同一 PR，再由人审核合并。维护者可运行 `superwiki curator conflicts --repo <owner/wiki>` 立即处理。

在桌面「待分享」点「生成经验模版」，即可新建本地草稿。填写经验标题、适用场景、做法和验证结果后，可以预览分享，确认后才会创建分享 PR。

1. 任务完成后，让 Agent 把适用条件、实际做法和验证结果写入 `.superwiki/drafts/`。桌面「待分享」提供「让 Agent 整理本次经验」提示词，可复制到刚完成任务的会话。
2. 回到「待分享」刷新，选择草稿，点「预览分享」核对目标仓库和内容。确认后可以切换页面。工作台右下角会显示分享进度。成功提示 5 秒后自动收起，之后可到「我的分享」查看 PR。分享失败时，可点击提示查看原因并返回草稿。一次可以分享一篇 Markdown，也可以分享一个包含 `SKILL.md` 及配套文件的目录。
3. 从「我的分享」跟踪 PR。团队助手将材料原样合入成员 inbox。「我的分享」提供归档链接。Dreaming 更新正式页面后，成员同步即可读到。

例如，已有草稿 `.superwiki/drafts/resume-run.md` 时，在代码项目中执行：

```sh
superwiki draft list
superwiki draft preview .superwiki/drafts/resume-run.md
# 确认分享当前文件后执行
superwiki draft publish .superwiki/drafts/resume-run.md
superwiki member activity
```

CLI 会记住上一次预览的文件内容和目标仓库。修改 Markdown 或 Skill 内的文件、路径或可执行权限后，需要重新运行 `draft preview`，再执行 `draft publish`。

| 想做的事 | 入口 |
| --- | --- |
| 修订已有页面 | 在「知识库」点「编辑此页」，到「查看改动」核对差异后创建普通 PR，由团队在 GitHub 审阅合并。 |
| 向同事提问 | 在「团队问答」点「向团队提问」，写明问题、查过的资料和所需证据。确认后生成带 `bounty` 标签的 Issue，团队问题列表和详情可直接浏览。Curator 找到职责匹配的人选时分派，无人负责时显示「未分派」，有人负责时显示「已分派」，GitHub 关闭后显示「已关闭」。团队助手通过轮询或 Webhook 检查 Issue 时间线。提问者或维护者确认解决后关闭 Issue。 |
| 接收系统通知 | 桌面端运行时每分钟检查当前项目。需要你修改分享、回复问题或验证结果时会发送系统通知，点击可打开对应的 GitHub 讨论。macOS Dock 图标的红色角标显示当前待办数，清零后消失。 |
| 处理分派给自己的事项 | 打开「我的待办」，查看需要回复、验证或修改的事项。 |
| 分享个人职责和经验索引 | 编辑 `.superwiki/members/<login>/index.md` 后运行 `superwiki member share-profile`，通过独立 PR 分享个人首页。 |

## 自我改进检视Skill

在「团队助手 → 自我改进检视Skill」选择每天的本机时间、轮询间隔或 GitHub Webhook，保存后打开「自动自我改进检视Skill」并开启团队助手。默认关闭，预设为每天 18:00。也可在自动更新关闭时点「立即更新」执行一次。Webhook 可订阅团队 Wiki 的默认分支推送和项目主仓的 PR 合并，共用团队助手的回调地址和签名密钥。

每次从项目主仓已合并的 PR 提取审阅经验，同时读取正式 Wiki 条目。每次自动读取当前正式 Wiki 快照中的全部 Markdown 条目（包括索引）。在 Wiki 中用完整 GitHub PR 链接或 `owner/repo#编号` 标注来源，这些 PR 会从回放集排除。主仓由已接入 Wiki 的本地代码检出识别：优先使用 `upstream`，否则使用 `origin`；若只有个人 fork，则通过 GitHub 查询其父仓。首次启用时绑定目标代码检出，后续开关沿用该目标。要更新目标，从相应的代码检出点「立即更新」或运行 `superwiki review-skill generate`。仅登记 Wiki 的团队需先接入一个代码检出。

维护者机器需要 Node.js 24.x（24.19 或更新）、pnpm 11.22.0、Git、已登录的 GitHub CLI 和 Codex CLI。在「PR 提交方式」中，默认的「主仓分支」需要主仓推送权限。选择「我的 fork」时，助手按当前 GitHub 账号查找项目主仓的个人 fork，将更新分支推送到该 fork，并向主仓默认分支提交 PR。已改名的 fork 也能识别。首次使用前需先在 GitHub 创建个人 fork。切换提交来源后，点「立即更新」会按新来源重新评测。首次生成会安装锁定版本的 ARSI 与 Evaluator。经验提取和回放评测移植自 [ARSI-PR-Review-Inbox 的 37cd937 版本](https://github.com/ARSI-LAB/ARSI-PR-Review-Inbox/tree/37cd937fd14208172b0097fe98b0a7f4368c6461)。主仓应已包含 `.github/review/skill/SKILL.md`（原生 ARSI 检视协议）、`.github/review/context-routes.json` 和 `AGENTS.md`。关闭窗口后，已启动的任务继续在本机运行。

ARSI 使用独立的三个历史 PR 回放候选和当前 Skill，要求召回不下降、噪声不增加且单个 PR 的发现数量达标。候选通过评测后，助手自动向项目主仓提交更新 PR；已有同一更新 PR 时复用它。维护者可在项目主仓审阅更新 PR 并决定是否合并。运行详情和日志路径可通过 `superwiki review-skill status --json` 查看。

也可从已接入 Wiki 的项目目录执行：

```sh
superwiki review-skill enable
superwiki review-skill sources --json
superwiki review-skill generate
superwiki review-skill status --json
superwiki review-skill publish <候选编号>  # 提交失败时重试
superwiki review-skill disable
```

生成和发布命令返回本机后台任务状态，后续通过 `status` 查看结果。开关、触发设置和用于识别主仓的检出目录按本机团队 Wiki 保存。

## 为团队建库

在桌面选择「创建团队知识库」，填写 GitHub 仓库名和可见性。已有启用 Issues 的空仓库时，可运行 `superwiki wiki init owner/team-wiki`。新 Wiki 的首页指向安装指南。旧 Wiki 的固定安装包可继续使用。确认最新正式版的 CLI 附件可安装并接入后，维护者可运行 `superwiki wiki init owner/team-wiki --update-cli`，一次性更新首页并移除与首页记录匹配的 `superwiki-cli.tgz`。默认目录和归属规则见[团队 Wiki 格式](docs/wiki-format.md)，编辑与求证流程见[线上 Dreaming 设计](docs/team-dreaming.md)。初始化后，把团队仓库首页发给成员；也可以从桌面「项目设置」复制成员接入说明。

在负责自动处理的电脑上，打开「团队知识 → 团队助手」。选择「自动归档投稿」合入材料，选择「自动整理 Wiki」运行 Dreaming，选择「自动跟进提问」处理团队 Issue，或选择「自动自我改进检视Skill」向项目主仓提交规则更新。各项任务可以独立开关。点击「开启团队助手」后，任务可按本机时间每天执行或按间隔执行；归档、提问和检视 Skill 还支持 GitHub Webhook，多项任务使用 Webhook 时复用同一回调地址和密钥。关闭一项后，正在处理的条目可以完成；新条目仅交给仍启用的任务。所有团队任务都关闭时助手会停止。页头可暂停整个助手并保留任务选择，暂停期间仍可点「立即归档」「立即整理」「立即检查」或「立即更新」单独执行一次。

菜单栏按 Wiki 分组。个人助手按本地检出启停，团队助手子菜单提供总启停和各项任务开关。关闭窗口后，只要有助手运行，菜单栏仍可使用。

也可以从终端启动团队助手（Curator）。

```sh
superwiki curator run --repo owner/team-wiki
superwiki curator status --repo owner/team-wiki --json
```

常驻期间，运行 `superwiki curator scan --repo owner/team-wiki` 请求立即补扫，运行 `superwiki curator stop --repo owner/team-wiki` 请求停止。两条命令返回后可用 `superwiki curator status --repo owner/team-wiki --json` 查看最近扫描时间和运行状态。

每天触发的任务等到下一次设定时间执行；定时任务和 Webhook 在启动时先扫描一次。定时任务默认每 3 分钟扫描一次，可在停止后将任务间隔设为 1 至 10080 个整分钟，关闭桌面窗口后仍会运行。空扫描只查询 GitHub 和本地记录；遇到需要判断的分享或提问时才会启动 Agent。可在「团队知识 → 团队助手」切换为 GitHub Webhook。该模式仅在启动或手动执行时扫描仓库，平时由签名事件触发处理。「归档投稿」和「跟进团队提问」卡片分别显示本机对应任务的上次运行时间。更改运行中的配置前，先点击「关闭团队助手」。归档检查最终差异，接受成员在本人 inbox 新增的一份 Markdown、完整 Skill 或 `memory/` 目录中的一批记忆更新。旧版已在原 PR 整理过正文的投稿由维护者收尾。

Dreaming 默认关闭，可在团队助手点「立即整理」或运行 `superwiki curator dream --repo owner/team-wiki`。工作器读取默认分支的格式规范，每批由一个 Codex 编辑会话加载 `superwiki-dreaming`、核对新增材料及已有条目，再由工作器校验并提交正文和索引。Dreaming 结合团队 Issue 及回复整理材料，遇到需要补充的证据时可以发起求证。任务卡显示本轮整理结果。默认分支并发更新或推送受阻时记录运行错误，后续运行基于最新版本重新检查。

[团队 Wiki 目录与收录规范](docs/wiki-format.md) · [开发、打包与验证](docs/development.md)
