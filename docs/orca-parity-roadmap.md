# Telra × Orca 对标深度优化与迭代路线图（v0.11.0）

基于对 `orca/` 源码仓（`docs/STYLEGUIDE.md`、`docs/styleguide/*`、`src/renderer/src/components/*`）与当前 Telra `v0.10.1` 的系统对标审计，规划并完成了以下 6 个高内聚里程碑，在守住 Telra 轻量跨设备安全架构的前提下全面拉齐 Orca 桌面工作台体验。

## 里程碑清单

### Milestone 1：安全只读工作区检视 API（文件树 / 文件预览 / Git 变更与 Diff）
- [x] 在 `src/session-host/workspace-inspect.ts`、`src/session-host/runtime.ts`、`src/account-devices/host.ts`、`src/account-devices/client.ts` 与 `src/account-devices/contract.cjs` 中新增安全只读工作区检视通道（复用到设备端已建立的加密 broker/MCP 通道，不新增越权路径）：
  - `workspaceInspect`: 支持 `action: 'tree' | 'read' | 'searchFiles' | 'gitStatus' | 'gitDiff'`
  - 复用 `workspace` 沙箱执行器路径校验与大小限制（禁止路径穿越与 Shell 元字符、兼容 Windows `cmd.exe` 与 POSIX sh、非 `execute` 权限优雅降级）
  - 完整单元测试 `src/session-host/workspace-inspect.test.ts`（7/7 通过）

### Milestone 2：Electron 桌面壳体验升级
- [x] `src/desktop/main.cjs`：
  - 持久化窗口位置、宽高与最大化状态至 `window-state.json`（启动时校验多显示器可见区域，防止外接屏拔出后窗口跑出屏幕外）
  - 实时推送窗口聚焦状态 `focused` 与安装版本号至渲染进程（失焦柔和降噪）
  - 新增 `notifyDesktop` IPC（借助 Electron `Notification` 推送后台任务完成/待人工回答系统通知，点击通知直接拉起并聚焦窗口与对应会话）
- [x] 更新 `src/account-devices/contract.cjs` 校验与测试

### Milestone 3：Orca 风格统一命令面板 (`Cmd/Ctrl+K`) 与完整全局快捷键体系
- [x] 升级原搜索弹窗为统一 **Command & Jump Palette**：
  - 支持 `>` 命令模式、Tab 切换分组（全部 / 会话 / 项目 / 命令）
  - 支持 `↑`/`↓`/`Home`/`End`/`Enter`/`Esc` 完整键盘导航与 Orca 规范高对比度选中态（`--jump-palette-selected`）
  - 覆盖全部常用工作台操作与平台自适应快捷键芯片
- [x] 全套平台自适应快捷键（Mac 自动渲染 `⌘`/`⇧`/`⌥`，Win/Linux 自动渲染 `Ctrl`/`Shift`/`Alt`）与 `#shortcuts-dialog` 快捷键速查弹窗

### Milestone 4：侧栏工作台增强 + 顶部活动收件箱 + 极简 24px 状态栏 + 提示音
- [x] 侧栏筛选胶囊（全部 / 运行中 / 待关注 / 置顶）、会话置顶（Pin）、项目分组折叠状态持久化、折叠箭头左对齐成列（遵循 Orca Style Guide）
- [x] 36px 顶部标题栏新增 **活动收件箱铃铛（Attention Bell）**：实时汇总等待人工确认 / 已完成未读 / 运行中会话，一键直达
- [x] 零音频文件依赖的 WebAudio 柔和提示音（任务完成 / 人工提问）+ 原生系统通知联动 + 一键静音开关
- [x] 极简 Orca 风格 **24px 底部状态栏**：连接状态、当前项目 Git 分支与变更徽章、运行/待确认计数、上下文占用、静音开关、快捷键入口与版本号

### Milestone 5：右侧「文件与变更」面板 + Native Chat 深度升级
- [x] 右侧 Dock 升级为 4 标签统一工具栏（**文件** / **浏览器** / **插件** / **记忆与上下文**）：
  - **Git 变更视图**：Orca `--git-decoration-*` 配色、一键展开单文件彩色 Unified Diff、一键引用文件路径到输入框
  - **项目文件树**：按目录展示、实时过滤与全项目搜索、只读代码高亮/图片预览、一键引用到输入框
- [x] **对话流 & Composer 增强**：
  - `Mod+Shift+F` 会话内搜索栏（实时匹配高亮 + 上/下一个跳转 + 命中计数）
  - **Orca Native Chat 外观面板**：独立调节正文字号（12–18px，`Mod+=/-/0`）、代码字号、行距、阅读宽度与主题
  - 会话一键导出 `.md` 文件
  - Composer `/` 斜杠命令弹窗、`@` 项目文件快速补全与空草稿上翻发送历史

### Milestone 6：Orca Style Guide 全量视觉打磨、真实浏览器截图验收与发布 `0.11.0`
- [x] 统一精细滚动条、`prefers-reduced-motion` 全局尊重、`color-mix` 浅/深色一致性审查
- [x] 内置 Chromium 浏览器多场景截屏审计（浅色 + 深色 + 命令面板 + 文件/Diff Dock + 活动收件箱 + 外观设置 + 斜杠命令 + 底部状态栏）并完成 3 项细节精修
- [x] `npm run typecheck` + 全量 `npm test` + `publish-update.py` 隔离启动验收
- [x] 升级版本至 `0.11.0`、提交到 `main`、发布三端热更新包及美区无中断服务端切换（继续保持 Claude 未启用）

### Milestone 7（v0.11.1）：深度复查补漏与跨平台边界加固
- [x] Electron 桌面端新增 `saveTextFile` 原生保存对话框 IPC（修复 `will-download` 拦截导致桌面端导出 Markdown 静默失败的问题）
- [x] 修复 `workspace-inspect` 对 `(empty directory)` / `(no matches)` 占位符误判，优化 `git status -unormal` 与 26KB 限流 + 缺失头标记回退，防止大 Diff/变更触发 32KB 尾部裁剪丢失内容
- [x] 修复桌面通知标题 78 字符截断以严格匹配 `contract.cjs` 80 字符上限，并补充 Web 端按需申请 `Notification.requestPermission()`
- [x] 修复右侧文件树全仓搜索污染 `workspaceTreeCache` 的问题，切换项目自动重置搜索态；AI 回合结束自动失效并刷新 Git 变更缓存与状态栏计数
- [x] 统一发送按钮与回车键的 `/` 斜杠命令执行及历史记录，`@` 文件补全支持 0 字符立即弹出，保护 macOS 多行输入 `Option+↑/↓`，窄屏顶栏精简防挤压

