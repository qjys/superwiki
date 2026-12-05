# SuperWiki 开发约定

本文件适用于整个源码仓库。首次配置环境、调试桌面端和验收安装包见[开发与验证](docs/development.md)。工具版本和可用命令以根目录 [package.json](package.json) 为准。

## Demo 阶段的开发原则

以当前产品设计为准。变更接口、配置或数据格式时，直接更新实现、调用方、测试和文档，删除已被替代的分支。旧版兼容层、迁移脚本和过渡开关仅在需求明确要求时添加。

## 模块职责与依赖

CLI 和桌面端通过共享包访问业务功能。Curator 可以调用 Collector 和 core，Collector 只依赖 core。跨包调用使用包导出入口；两个应用需要相同行为时，在负责该行为的共享包中实现。

`pnpm lint` 会核对这些依赖方向、共享包公开入口以及 Electron 进程之间的导入。调整包边界时，同步检查[架构规则](scripts/lint-workspace-imports.mjs)及其[正反例](tests/unit/workspace-imports.test.mjs)。

| 位置 | 职责与修改原则 |
| --- | --- |
| `packages/core/` | 实现项目接入、Wiki 同步与编辑、草稿和分享等共用操作，封装本地文件、Git 和 GitHub 访问。编辑器和成员首页从 [Wiki 修订发布](packages/core/src/wiki-publish.ts) 创建 PR；同步与发布共用[快照校验](packages/core/src/wiki-tree.ts)。草稿预览、发布和活动查询使用[投稿状态文件](packages/core/src/submission-state.ts)。保持该包独立于 Electron、CLI 参数和 Curator 调度。 |
| `packages/collector/` | 从 Codex JSONL 读取项目会话，按优先级整理并脱敏，用一次提取请求生成候选。Personal Experience Manager 比对本人成员 Inbox 和待分享改动，管理引用、差异和投稿版本。[提示词与输入模板](assets/collector/)随 CLI 一起分发。 |
| `packages/curator/` | 编排投稿审阅、团队求证和成员助手任务，管理轮询、Webhook、任务状态及 Agent CLI 调用。[控制入口](packages/curator/src/curator-control.ts)启动或通知后台进程，[团队工作器](packages/curator/src/curator-worker.ts)执行调度。知识问答也由此包组装快照、检索与 Agent 调用。 |
| `apps/cli/` | 负责命令分派、参数、帮助、人类可读输出及 `--json` 接口。在对应命令组用 [defineCommand](apps/cli/src/command.ts) 声明参数、执行函数及人类可读输出。JSON 直接序列化执行结果。 |
| `apps/desktop/` | 负责 Electron 应用、React 工作台和桌面系统集成。桌面构建复用 [CLI 构建脚本](apps/cli/scripts/build.mjs) 生成随应用分发的 CLI 和 Curator。 |
| `assets/` | `wiki-template/` 是新团队 Wiki 的初始目录，`skills/superwiki/` 是分发给项目成员的 Skill，`curator/` 是整理任务提示词，`review-skill/` 是单独分发的 Node 工作器，包含自身的运行时锁文件。修改分发内容时编辑此处的源文件；涉及目录或收录规则时同步核对 [Wiki 格式](docs/wiki-format.md)。 |

## 桌面进程边界

- `src/renderer/` 管理页面、交互和界面状态。涉及文件、Git、子进程或系统窗口的操作，通过 `window.superwiki` 请求主进程。复用纯展示逻辑时可以引入浏览器可用的独立入口，例如 `@superwiki/core/onboarding` 和固定版本引用入口 `@superwiki/core/wiki-links`。
- [shared.ts](apps/desktop/src/shared.ts) 定义请求、返回值和事件类型，[preload](apps/desktop/src/preload/index.ts) 通过 `contextBridge` 暴露具体方法。扩展桌面 API 时，同时更新契约、桥接方法和主进程处理函数。
- `src/main/` 执行桌面操作并调用共享包。新增 IPC 请求沿用[现有注册入口](apps/desktop/src/main/ipc.ts)的发送方和项目会话校验。项目切换后，旧页面延迟到达的保存或分享请求只能作用于原会话；会话已失效时应拒绝执行。

## 按改动选择检查

以下命令均从仓库根目录运行。代码改动先跑 `pnpm check`（类型、ESLint、Prettier），再按受影响的入口选择行为测试。跨多个入口的改动合并考虑各行。

| 改动范围 | 应运行的检查 |
| --- | --- |
| 仅开发文档 | 核对相对链接、路径及文档中的命令，运行 `git diff --check`。 |
| 架构规则、客户端更新状态、知识问答的片段排序和引用解析 | `pnpm test:unit` 验证包与进程的依赖边界、更新状态转换、检索和引用。涉及问答页面时再跑桌面测试。 |
| core、CLI、Curator 或分发给成员的模板和提示词 | `pnpm test` 会构建 CLI 及其依赖，再跑单元和集成测试。集成套件使用临时 Git 仓库和 GitHub 替身验证成员及助手流程。修改了桌面端也使用的行为时，加跑对应桌面场景。 |
| 桌面页面、主进程、preload 或 IPC | 在图形会话中运行 `pnpm test:desktop`。迭代单个场景可先 `pnpm build`，再运行对应文件，例如 `node --test tests/e2e/wiki-editor.test.mjs`。 |
| Electron 开发构建或热重启 | `pnpm test:dev` 验证重启后窗口和 IPC 仍可用。 |
| 打包、安装布局或资源加载 | 按产物运行 `pnpm package:cli` 或 `pnpm package:desktop`。CLI 包从新检出验证安装和项目接入；桌面包在目标系统按开发文档用已打包的可执行文件重跑受影响场景。 |

需要本地全量回归时，在图形会话中运行 `pnpm verify`，一次覆盖构建、静态检查、单元、集成、桌面交互和开发热重启。汇报验证结果时写明实际运行的检查和平台。
