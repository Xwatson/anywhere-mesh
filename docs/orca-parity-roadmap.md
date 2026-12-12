# Telra × Orca 对标深度优化与迭代路线图（v0.11.0）

基于对 `orca/` 源码仓（`docs/STYLEGUIDE.md`、`docs/styleguide/*`、`src/renderer/src/components/*`）与当前 Telra `v0.10.1` 的系统对标审计，规划以下 6 个高内聚里程碑，在守住 Telra 轻量跨设备安全架构的前提下全面拉齐 Orca 桌面工作台体验。

## 里程碑清单

### Milestone 1：安全只读工作区检视 API（文件树 / 文件预览 / Git 变更与 Diff）
- [ ] 在 `src/account-devices/host.ts`、`src/account-devices/client.ts`、`src/account-devices/contract.cjs` 与 `src/account-devices/wan/server.ts` 中新增安全只读工作区检视通道（复用到设备端已建立的加密 broker/MCP 通道，不新增越权路径）：
  - `workspaceInspect`: 支持 `action: 'tree' | 'read' | 'gitStatus' | 'gitDiff' | 'searchFiles'`
  - 复用 `workspace` 沙箱执行器路径校验与大小限制（单文件预览上限 128KB、Diff 上限 256KB、禁止读取工作区外路径、忽略 `.git`/`node_modules`/`dist` 等噪音目录）
  - 完整单元测试覆盖路径穿越防护、截断保护与 Git 状态/Diff 解析

### Milestone 2：Electron 桌面壳体验升级
- [ ] `src/desktop/main.cjs`：
  - 持久化窗口位置、宽高与最大化状态至 `window-state.json`（启动时校验多显示器可见区域，防止外接屏拔出后窗口跑出屏幕外）
  - 桌面端页面缩放快捷键支持与持久化
  - 新增 `notify` IPC（借助 Electron `Notification` 推送后台任务完成/待人工回答系统通知，点击通知直接拉起并聚焦窗口与对应会话）
- [ ] 更新 `src/account-devices/contract.cjs` 校验与测试

### Milestone 3：Orca 风格统一命令面板 (`Cmd/Ctrl+K`) 与完整全局快捷键体系
- [ ] 升级原搜索弹窗为统一 **Command & Jump Palette**：
  - 支持 `>` 命令模式、Tab 切换分组（全部 / 会话 / 项目 / 命令）
  - 支持 `↑`/`↓`/`Enter`/`Esc` 完整键盘导航与 Orca 规范高对比度选中态（`--jump-palette-selected`）
  - 覆盖全部常用工作台操作（新对话、切换主题、开关左右栏、切换右侧栏面板、无人值守、压缩上下文、导出 Markdown、静音/通知、外观设置、快捷键速查、检查更新）
- [ ] 全套平台自适应快捷键（Mac 自动渲染 `⌘`/`⇧`/`⌥`，Win/Linux 自动渲染 `Ctrl`/`Shift`/`Alt`）：
  - `Mod+K` 命令/跳转面板、`Mod+N` 新对话、`Mod+B` 左侧栏、`Mod+J` 右侧工具栏、`Mod+Shift+D` 切换主题、`Mod+Shift+A` 无人值守、`Mod+Shift+F` 会话内搜索、`Mod+/` 快捷键速查、`Alt+↑/↓` 切换会话、`Mod+=/-/0` 缩放正文阅读字号
- [ ] 新增快捷键速查弹窗

### Milestone 4：侧栏工作台增强 + 顶部活动收件箱 + 极简 24px 状态栏 + 提示音
- [ ] 侧栏筛选胶囊（全部 / 运行中 / 待处理 / 已置顶）、会话置顶（Pin）、项目分组折叠状态持久化、折叠箭头左对齐成列（遵循 Orca Style Guide）
- [ ] 36px 顶部标题栏新增 **活动收件箱铃铛（Attention Bell）**：实时汇总运行中 / 等待人工提问 / 刚完成未读会话，一键直达
- [ ] 零音频文件依赖的 WebAudio 柔和提示音（任务完成 / 人工提问）+ 桌面系统通知联动 + 一键静音开关
- [ ] 极简 Orca 风格 **24px 底部状态栏**：连接状态、当前项目 Git 分支与变更徽章（点击直达右侧变更面板）、运行中任务计数、上下文占用、静音开关、版本号与 `Mod+K` 入口

### Milestone 5：右侧「文件与变更」面板 + Native Chat 深度升级
- [ ] 右侧 Dock 升级为 4 标签统一工具栏（**文件与变更** / **内置浏览器** / **本地插件** / **记忆与上下文**）：
  - **Git 变更视图**：Orca `--git-decoration-*` 配色（Added/Modified/Deleted/Renamed/Untracked）、一键展开/审阅单文件彩色 Unified Diff（复用 `rich-render.ts`）、一键引用文件路径到输入框
  - **项目文件树**：按目录懒加载展开、快速文件名过滤、只读代码预览（带行号与语法高亮）、一键引用到输入框
- [ ] **对话流 & Composer 增强**：
  - `Mod+Shift+F` 会话内搜索栏（实时匹配高亮 + 上/下一个跳转 + 命中计数）
  - **Orca Native Chat 外观面板**：独立调节正文字号（12–18px）、代码字号、行距（紧凑/标准/宽松）、阅读宽度（专注/宽屏/铺满），持久化生效
  - 会话一键导出 `.md` 文件
  - Composer `/` 斜杠命令弹窗（`/compact` `/new` `/auto` `/export` `/files` `/theme` `/clear`）与 `@` 项目文件快速补全
  - 多条堆叠 Toast 队列与消息级便捷操作

### Milestone 6：Orca Style Guide 全量视觉打磨、真实浏览器截图验收与发布 `0.11.0`
- [ ] 统一精细滚动条、`prefers-reduced-motion` 全局尊重、`color-mix` 浅/深色一致性审查
- [ ] 内置 Chromium 浏览器多场景截屏审计（浅色 + 深色 + 命令面板 + 文件/Diff Dock + 活动收件箱 + 外观设置 + 会话内搜索 + 底部状态栏）
- [ ] `npm run typecheck` + 全量 `npm test` + `publish-update.py` 隔离启动验收
- [ ] 升级版本至 `0.11.0`、合入 `main`、发布三端热更新包及美区无中断服务端切换（继续保持 Claude 未启用）
