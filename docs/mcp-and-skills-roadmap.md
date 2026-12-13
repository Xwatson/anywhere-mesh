# Telra MCP（Orca 级体验）与本地项目 Skills 发现升级路线图（v0.12.0）

## 目标
1. **远程/本地 MCP 全面对标 Orca**：
   - HTTP MCP 断线/Session 过期（404/410）自动重放 `initialize` 握手并重试请求
   - 远程 HTTP MCP 原生 OAuth 2.0 + PKCE (S256) 浏览器一键登录、动态客户端注册（RFC 7591）、加密存储与自动刷新令牌
   - 完整透传 MCP `resources`（list/read）与 `prompts`（list/get）以及 `notifications/*/list_changed` 自动刷新（原生 MCP 协议 + 通用只读工具双通道，Codex / Antigravity / Claude 全引擎可用）
   - Orca 级智能粘贴导入（自动识别裸 URL、`npx`/`uvx` 命令、`claude mcp add`、`codex mcp add`、JSON/JSONC `mcpServers`）
   - 按项目仓库作用域（全部项目 / 仅指定项目 / 排除指定项目）细粒度生效 + 自动发现项目 `.mcp.json` 一键导入
2. **本地项目 Skills 自动发现、云端 AI 自动注入与前端快捷调用**：
   - 扫描本地项目 `.agents/skills`、`.claude/skills`、`.codex/skills`、`.cursor/skills`、`.gemini/skills`、`skills/` 中的 `SKILL.md`（防符号链接逃逸，解析 YAML frontmatter `name`/`description`）
   - 随 `sandbox` 零额外网络往返同步至云端并注入 `<project_skills>` 指令，让云端 Codex / Antigravity 自动发现并按需读取本地项目技能
   - 前端展示项目 Skills（点击可预览 `SKILL.md` 或引用）并在 Composer `/` 弹窗直接触发

## 里程碑进度
- [x] Milestone 1：HTTP MCP 重握手重试、原生 OAuth 2.0 + PKCE (`src/plugins/oauth.ts`)、Resources/Prompts 客户端与 Orca 智能粘贴解析 (`src/plugins/store.ts` / `mcp-client.ts`)
- [x] Milestone 2：按项目作用域过滤、MCP Resources/Prompts 跨网透传 (`plugins/manager.ts`、`workspace/catalog.ts`、`mcp-bridge-server.ts`、`agy-mcp-bridge.ts`)
- [x] Milestone 3：本地项目 Skills 与 `.mcp.json` 安全发现 (`src/workspace/project-discovery.ts`) 及云端 AI `<project_skills>` 指令注入 (`codex-turns.ts` / `acp-turns.ts` / `claude-turns.ts`)
- [x] Milestone 4：桌面端 OAuth 浏览器拉起、作用域与项目 `.mcp.json` 导入 IPC (`contract.cjs` / `main.cjs` / `client.ts` / `host.ts`)
- [x] Milestone 5：前端 UI 全面升级（智能粘贴、OAuth 登录态与按钮、项目作用域开关、项目 `.mcp.json` 一键导入、项目 Skills 列表/预览与 `/` 技能触发）
- [x] Milestone 6：同步更新 4 端打包清单、补全自动化测试、真机浏览器验收并发布 `0.12.0`
