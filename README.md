# Telra

**跨设备 AI 工作台 · One AI workspace across every machine you own.**

在一台主机（家庭小主机、NAS 或云端 VPS）上登录一次 AI 编程订阅（**Codex CLI** / **Antigravity CLI**），通过 **EasyTier 加密组网（P2P 打洞 + WSS 中继）** 与受控 **Workspace MCP** 协议，随时随地安全指挥你的任意电脑执行本地代码任务。

## 关于命名

**Telra**（`/ˈtel.rə/`）由词根 **`Tel-`**（取自 *tele-*，意为远端、跨距离、跨设备）与后缀 **`-ra`**（融合 *Relay* 中继桥接与 *Terra / Aura* 专属工作领地之意）组合而成，寓意无论身在何处，都能将名下任意设备接入同一个 AI 工作台。图标以曜石底色上的三段几何切角构成抽象 **T**，象征多台远端设备向中央 AI 大脑汇聚。

## 为什么做 Telra

- **订阅只登一台设备**：不需要在每一台开发机上重复配置代理或登录 AI 账号，一台常开主机作为 AI 大脑。
- **任意电脑随时接入**：无论是家里台式机、公司电脑还是笔记本，打开客户端自动领取加密组网凭据，无需公网 IP 或开放入站防火墙端口。
- **严格本地权限边界**：每台设备的每个项目由本机独立授权（未授权 / 只读 / 编辑 / 完全访问），随时可一键撤销；服务端 AI 内置本地文件/命令工具一律拦截，只能通过受控 MCP 票据操作已授权目录。
- **Web + 桌面端跨设备控制**：任意在线设备完成本机目录授权后，可在其他电脑的桌面端或浏览器直接选择该远端项目新建会话并协同开发。

## 目录结构

```text
src/
├── account-devices/   # 会话宿主、多账号鉴权、Web/桌面共用前端、Linux 设备 Agent、WAN 部署与 Windows 打包
├── session-host/      # 会话存储、运行时调度、Codex CLI 与 Antigravity CLI (ACP) 引擎
├── desktop/           # Electron 沙箱桌面外壳
├── execution/         # 本地授权状态机、RPC 通道与可靠执行内核
├── workspace/         # Workspace MCP 工具目录、调用票据执行器与多文件补丁引擎
├── reliability/       # 文件内容哈希乐观锁与历史归档核对
└── desktop-commander/ # 本地读写/搜索适配与路径边界策略
```

## 快速测试

需要 Node.js 24+（使用内置 `node:sqlite` 与 `node:test`）：

```bash
npm ci
npm run typecheck
npm test
```

执行 `npm run test:ui` 会构建 Web UI，在临时 Chrome 配置中用本地模拟服务检查窄屏菜单、历史搜索与导出、远端 MCP、技能、文件翻页、草稿和账号切换。默认调用 `google-chrome`，也可通过 `CHROME_BIN` 指定浏览器路径。新增的 `ui/parts/` 模块单独执行严格类型检查，并随 `app.js` 一起发布。

## MCP 与项目技能

- 在聊天中输入 `/mcp` 查看当前项目的插件状态。远程会话仅提供状态查看，管理和项目配置导入在执行设备上完成。项目导入的插件默认关闭，启用后默认仅适用于该项目。先检查命令、参数和授权范围再启用。
- 输入 `/skills` 可按名称、说明或路径筛选项目技能。授权后设备在后台发现 `.agents/skills/`、`.claude/skills/`、`.codex/skills/`、`.cursor/skills/`、`.gemini/skills/` 和 `skills/` 下的 `SKILL.md`，最多展示 64 项。撤销项目权限会取消扫描并清空发现缓存。
- 插件参数、URL、环境变量、请求头和 OAuth 凭据会加密保存。Windows 使用当前用户的 DPAPI，macOS 和支持系统密钥环的 Linux 桌面通过 Electron 保护本机加密密钥。无界面 Linux Agent 支持 `TELRA_PLUGIN_KEY_FILE`，指定一个位于项目目录外、当前用户独占可读、长度恰好为 32 字节的随机二进制密钥文件。密钥必须稳定保存，丢失后无法恢复已加密的配置。
- 安全存储可用时，首次加载会迁移旧版明文配置。缺少安全存储时，新增的敏感配置只保留到本次进程退出。若已有配置无法解密或迁移，程序会保留原文件、暂停修改并停用自动启动。旧文件此时可能仍有明文，请先恢复原密钥或解锁系统密钥环，再重启客户端确认警告消失。

## Linux 客户端（桌面 GUI + 无界面 CLI Agent）

无需 `root` 权限即可在 Linux 桌面或无头服务器 / NAS 上使用（内置用户态 EasyTier `no_tun` 隧道与原生 16 工具工作区执行器）：

- **打包完整离线 Linux x64 安装包**（同时包含 Electron 图形桌面客户端 `telra` 与无界面命令行客户端 `telra-agent`）：
  ```bash
  python3 src/account-devices/linux/package-linux.py \
    --archives /path/to/images \
    --ws /path/to/ws-8.22.0.tgz \
    --ca /path/to/ca.crt \
    --output ./Telra-linux-x64.tar.gz
  ```
- **直接从源码运行无界面 CLI Agent**：
  ```bash
  bash src/account-devices/linux/agent.sh --project /path/to/repo --label my-repo --mode execute
  ```
  首次登录后自动保存设备凭据，后续启动无需重复输入密码；退出登录可传入 `--logout`；systemd 用户服务配置与更多说明见 [src/account-devices/linux/README.md](src/account-devices/linux/README.md)。

## 构建发布

- **服务端打包（Linux）**：
  ```bash
  bash src/account-devices/wan/build.sh /tmp/wan-stage
  ```
- **Linux x64 安装包（桌面 + CLI）**：详见 [src/account-devices/linux/README.md](src/account-devices/linux/README.md)。
- **Windows x64 安装包**：详见 [src/account-devices/windows/README.md](src/account-devices/windows/README.md)。
- **macOS 安装包（Apple Silicon / Intel）**：运行 `bash src/account-devices/macos/package-macos.sh`（自动从 `src/account-devices/macos/icon-1024.png` 生成 `Telra.icns`）。
- **发布客户端自动更新（Ed25519 签名 + 轻量热更包）**：
  ```bash
  python3 src/account-devices/wan/publish-update.py \
    --ws /path/to/ws-8.22.0.tgz \
    --dc /path/to/desktop-commander-0.3.3.tgz \
    --signing-key /path/to/update-signing.pem \
    --output-dir /tmp/update-stage \
    --notes "本次更新内容…" \
    [--win-installer /path/to/Setup.exe] \
    [--linux-archive /path/to/linux-x64.tar.gz] \
    [--deploy-ssh root@<server>]
  ```
  Linux 无界面 CLI Agent 可直接运行 `telra-agent --check-update` / `telra-agent --update` 自更新。
