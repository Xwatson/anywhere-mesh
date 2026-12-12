# Telra 轻量化架构重构、TypeScript 迁移、Claude CLI 接入与 Orca 风格 UI 改版进度单

分支：`feat/ts-refactor-claude`（基于最新 `main` `1e99d3b`，已包含线上 `v0.9.2` 与 Phase 0 `v0.9.3` 无人值守模式）。

## 总体原则
1. **守住 Telra 核心护城河**：大脑与代码分离、EasyTier 加密组网、本地 SQLite 四级授权状态机、`expectedRevision` 乐观锁、systemd 沙箱隔离、零臃肿 IDE/PTY 负担。
2. **全量 TypeScript（Node 24 原生 type-stripping + esbuild 编译打包）**：
   - `tsconfig.json` 开启 `strict`、`erasableSyntaxOnly: true`、`verbatimModuleSyntax: true`、`rewriteRelativeImportExtensions: true`。
   - 测试零编译直跑 `node --test`，`tsc --noEmit` 全量类型门禁；`esbuild` 统一编译 WAN 服务端、客户端 `.mjs` 产物、Electron 主进程/preload 以及前端 `ui/*.ts` 浏览器脚本。
3. **每完成一个子里程碑立刻跑 `tsc --noEmit` + 对应测试 + `git commit`**，保持进度可断点续跑。

---

## 里程碑清单

### Phase 0（已完成于 main `1e99d3b`，并已补充断连/重启自愈 `d1fc501`）
- [x] 无人值守模式（`options.autonomous`、长任务工具预算、自动续跑、`>=75%` 自动压缩、安全刹车、前端开关、测试与美区热更发布）
- [x] 无人值守断连与宿主重启自愈（美区 `/etc/needrestart/conf.d/99-anywhere-wan.conf` 排除自动重启、`runtime.ts` 断连自动重连恢复 + 连续断连上限刹车 + 关机重启后延迟续跑）

### Phase 1：TypeScript 工具链搭建 + 底层核心模块迁移与增强
- [x] **1.1 TS 工具链与脚本**：安装 `typescript`、`@types/node`；新增 `tsconfig.json`、`tsconfig.ui.json`、统一构建脚本 `scripts/build-client.mjs` / `scripts/build-ui.mjs`；验证 `tsc --noEmit` 与 Node 24 直跑 `.ts` 测试。
- [x] **1.2 `src/execution/` 迁移至 `.ts`**（protocol、grants、journal、rpc、broker、agent、retention、control、main、mock-*、test）
- [x] **1.3 `src/desktop-commander/` & `src/reliability/` 迁移至 `.ts`**
- [x] **1.4 `src/workspace/` 迁移至 `.ts` + 进程退出清理增强**（catalog、executor、patch、bg-processes、mcp、stdio、local-control、test；增强 `bg-processes.ts` 进程树退出证明与句柄隔离）
- [x] **1.5 `src/browser/` & `src/plugins/` 迁移至 `.ts` + 共享 MCP 退避增强**（参考 Orca `shared-mcp-processes.ts` 为本地命令型 MCP 插件加入失败冷却退避防重启风暴与配置指纹重载）

### Phase 2：`src/session-host/` 深度重构与 TS 迁移（吸收 Orca CLI/Agent 精华）
- [x] **2.1 传输与公共桥接层**：
  - `src/session-host/transport/ndjson-framer.ts`（带字节上限与前缀分类降级的 NDJSON 解析器 + 背压写入，参考 Orca `acp-oversized-lines.ts`）
  - `src/session-host/transport/mcp-bridge-server.ts`（Antigravity 与 Claude 复用的 per-turn Unix socket HTTP MCP 服务端，统一工具预算/票据/Workspace 锁/落盘消费）
  - `src/session-host/engines/types.ts`（统一 `TurnEngine` 接口）
- [x] **2.2 核心模块迁移至 `.ts`**：`store.ts`、`memory.ts`、`questions.ts`、`tool-budget.ts`、`launch-limiter.ts`、`file-links.ts`、`mock.ts`、`runtime.ts`、`main.ts`（`SessionHost` 改为注册式 `engines` 路由，支持 codex / antigravity / claude）
- [x] **2.3 Codex 引擎迁移与加固** (`src/session-host/engines/codex/` + 兼容导出)：`codex-app-server.ts` 接入 `ndjson-framer.ts`，`codex-turns.ts` 瘦身并实现 `TurnEngine`。
- [x] **2.4 ACP Core + Antigravity Dialect 重构** (`src/session-host/engines/acp/` + 兼容导出)：
  - `acp-connection.ts`（接入 `ndjson-framer.ts`）
  - `dialects/acp-dialect.ts` & `dialects/antigravity-dialect.ts`：
    - 开启 `clientCapabilities: { elicitation: { form: {} } }`，支持单回合原生表单问答（同时向后兼容 `interaction_` 与旧版 `next_turn` fallback）；
    - 启动环境变量注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`；
    - 识别 `Corrupted thought signature` / `Failed to rebuild agent:` 自动清理失效会话重建；
    - 非命令 `/word` 零宽空格防误触发转义；
    - `agy-mcp-bridge.ts` 增加 `tools/list` JSON Schema 规范化与 `BackpressureWriter` 背压控制。

### Phase 3：零 SDK 依赖 Claude CLI（Claude Code）完整引擎支持
- [x] **3.1 服务端隔离脚本与 systemd 单元**：
  - `src/account-devices/wan/claude-service.py`（通过 `--print --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio --strict-mcp-config --disallowedTools ...` 锁定服务端内置本地工具）
  - `anywhere-wan-claude.socket` & `anywhere-wan-claude@.service`（`ProtectSystem=strict`、`ProtectHome=tmpfs`、`KillMode=control-group`）
  - `deploy-codex.py` 可选自动识别并启用 Claude socket（无账号/未安装 `claude` 时不影响现有服务）
- [x] **3.2 Claude 引擎驱动** (`src/session-host/engines/claude/`):
  - `claude-stream-client.ts`：零 SDK 依赖的双向 `stream-json` 客户端（支持 `control_request`/`control_response`、`initialize`、`interrupt`、`set_model`、`can_use_tool`、`get_context_usage`）
  - `claude-turns.ts`：复用 `mcp-bridge-server.ts` + stdio bridge；硬拦截所有非 `mcp__anywhere_workspace__*` 工具；支持 `AskUserQuestion` 单回合问答、流式 text/thinking delta、`--resume` 会话续接、工具集变更重放、上下文压缩与无人值守模式
- [x] **3.3 宿主与前端注册 Claude 引擎** + **高保真 Scripted Mock Claude CLI 端到端测试**（基于 Orca 真实协议帧结构验证全链路）。

### Phase 4：`src/account-devices/`、`src/desktop/` 与前端 `src/account-devices/ui/*.ts` 全量 TS 迁移
- [x] **4.1 `src/account-devices/` 服务端与三端客户端核心迁移至 `.ts`**（auth、auth-db、directory、host、client、remembered-login、server-config、network-leases、usage-stats、linux-*、windows/*.ts、wan/*.ts、codex/*.ts、lab/*.test.ts）
- [x] **4.2 `src/desktop/` 迁移至 `.ts`**（含 Electron 无边框窗口控制 IPC：`windowControl` 与 `window_state` 实时推送）
- [x] **4.3 前端 `src/account-devices/ui/*.js` 全面迁移至 `.ts`**（`app.ts`、`thread.ts`、`rich-render.ts`、`session-cache.ts`、`sw.ts`）并配置 `esbuild` 轻量构建输出到 `dist/ui/` 与 `dist/src/` + 更新 `build.sh`、`package-linux.py`、`windows/bundle.py`、`package-macos.sh`、`publish-update.py`、`linux/agent.sh`。

### Phase 5：参考 Orca 设计语言全面升级 UI + 自定义无边框窗口标题栏
- [x] **5.1 Electron 自定义无边框窗口栏**：
  - 去掉 Electron 默认原生标题栏和最小化/最大化/关闭按钮（全平台统一无边框 `frame: false` + macOS 隐藏原生交通灯）；
  - 前端实现 36px 贯通顶部标题栏（`-webkit-app-region: drag` 拖拽、双击最大化/还原、主题切换、右端精致 SVG 最小化/最大化还原/关闭按钮；Web 浏览器自动隐藏）。
- [x] **5.2 参考 Orca 视觉体系重构三栏布局**：
  - 采用 Orca 标志性的安静外框（`--shell-frame`）+ 中间浮动圆角细边主卡片（Pane Card）+ 统一浅色/深色低饱和度高对比度 CSS tokens（支持跟随系统与手动一键切换）；
  - **左侧栏**：紧凑分组、项目快捷新建、引擎与运行/未读/无人值守状态徽章、图标化底部工具栏、平滑宽度拖拽；
  - **中间会话区域**：优化排版层级与行距、精简顶部面包屑与会话操作、精致气泡/思考块/工具调用胶囊/输入栏浮动卡片；
  - **右侧工具区域**：统一可折叠/可拖拽调宽的右侧 Dock（多标签图标切换：**内置浏览器** / **本地插件与工具** / **记忆与上下文**），与左侧栏及中间卡片视觉无缝衔接；
  - **全面图标化改造**：扩充统一 stroke 风格的 SVG 图标库，为所有合适按钮、标签、弹窗头、引擎徽章补齐图标。
- [x] **5.3 视觉实测与 UI 测试更新**：通过单元测试与内置 Chromium 浏览器浅色/深色实测截图验证布局与交互。

### Phase 6：全量验证与收尾
- [x] `npm run typecheck` (`tsc -p tsconfig.json --noEmit && tsc -p tsconfig.ui.json --noEmit`) 零报错
- [x] 全仓库 `npm test`（219 tests: 217 pass / 0 fail / 2 Windows-only skip）全量通过
- [x] `npm run build:ui`、`npm run build:client`、`bash src/account-devices/wan/build.sh` 全链路构建校验通过
- [x] 核对 `git status`、更新本进度单并输出完整验收汇报（末尾标记 `[AUTONOMOUS_DONE]`）
