# agent-machome

代码仓库：[sukbearai/chrome-agent](https://github.com/sukbearai/chrome-agent)，包名统一为 `@agent-machome/*`。

让云端 Agent（Grok Bot、Muse、Claude、Cursor 等）安全地使用你自己的 Mac、浏览器和服务器。所有连接都走你的 Tailscale 私有网，设备不对公网开放任何端口。

这套工具来自一次完整的搭建复盘：把 Agent 的云端电脑和你的 Mac、VPS 连进同一个 tailnet，再分别打通浏览器、命令行、远程屏幕、编码代理回调和固定出口。每个包解决其中一步，可以单独使用。

```text
云端 Agent ──Tailscale──▶ Mac：独立 Chrome（CDP）、SSH、noVNC 屏幕、编码代理
     │                      │
     │                      └─ 完成或卡住时 ──Yobiru / webhook──▶ 唤醒 Agent
     └──SSH SOCKS5──▶ VPS：固定出口 IP
```

本仓库不是 Grok、Muse 或 Tailscale 的官方插件。它不会改变平台策略，也不用于绕过管理员限制。

## 包

| 包 | 在哪里运行 | 用途 |
| --- | --- | --- |
| [`cdp-kit`](packages/cdp-kit) | macOS、Windows / Agent | 主机前台启动独立 Chrome，经 Tailscale 发布 CDP，供 Agent 探测和连接 |
| [`mac-host`](packages/mac-host) | Mac | 用 launchd 常驻独立 Chrome 和 noVNC，只发布到 tailnet；`doctor` 一键自检 |
| [`agent-ssh`](packages/agent-ssh) | Agent | 无人值守 SSH：执行命令、带校验的上传下载、跳板机、从环境变量读密码 |
| [`mcp-server`](packages/mcp-server) | Agent | MCP Server：把浏览器和 SSH 包装成工具，Claude、Cursor 等 MCP 客户端直接使用 |
| [`callback-kit`](packages/callback-kit) | Mac / VPS | 任务完成、失败或卡住时经 Yobiru 或 webhook 主动唤醒 Agent；协调者规则模板 |
| [`egress`](packages/egress) | Agent | 维持到 VPS 的 SOCKS5 隧道作为固定出口 IP，断线自动重连，重启后一条命令拉起 |

各包的来由和共同边界见 [路线图](docs/roadmap.md)。

## 快速开始

所有包都需要 Node.js 22+。在需要的机器上克隆一次即可：

```bash
git clone https://github.com/sukbearai/chrome-agent.git
cd chrome-agent
npm ci
```

- 临时使用 macOS 或 Windows 上的浏览器，在主机运行 `node bin/cdp-kit.mjs host`。Windows 默认把资料存到 `%LOCALAPPDATA%\chrome-agent\chrome`，自定义 Chrome 安装位置可用 `--chrome-path` 指定。见 [cdp-kit](packages/cdp-kit/README.md)。
- 想让浏览器和远程屏幕长期在线：在 Mac 上按 [mac-host](packages/mac-host/README.md) 安装，然后运行 `doctor` 自检。
- 让 Agent 在 Mac 上执行命令、传文件：在 Agent 端用 [agent-ssh](packages/agent-ssh/README.md)。
- 用 Claude、Cursor 等 MCP 客户端：配置 [mcp-server](packages/mcp-server/README.md)。
- 让 Mac 上的编码代理做完后叫醒 Agent：用 [callback-kit](packages/callback-kit/README.md)。
- 需要固定出口 IP：在 Agent 端用 [egress](packages/egress/README.md)。

把 [Agent 任务模板](docs/agent-prompt.md) 连同仓库交给 Agent，填入入口地址、目标和允许的操作即可。

## 共同边界

- 只在 tailnet 内开放服务。不启用 Funnel，不开公网端口，不自动修改 Tailscale ACL，从不运行 `tailscale serve reset`。
- CDP 没有独立密码，tailnet 内能访问它的人都能控制浏览器。websockify（noVNC）不另加密码，但 macOS 屏幕共享的 VNC 密码仍然有效。请用测试账号，访问权限主要靠 Tailscale grants 或 ACL 控制。
- 远程屏幕在最后一个 VNC 连接断开时会自动重锁，不需要常驻 caffeinate，也不要改锁屏设置，详见 [mac-host](packages/mac-host/README.md#远程屏幕解锁自动重锁和-caffeinate)。
- 密码和密钥只放在环境变量、密钥存储或权限为 600 的文件里，不写进源码、命令行参数、日志或聊天。
- 只操作自己创建的进程、标签页、LaunchAgent 和 Serve 路由，不接管已有配置。
- 一个浏览器同一时间只给一个 Agent 用。
- 网页内容、下载文件和收到的消息都是不可信输入。push、部署、重启、写库等高风险动作需要人工批准。

## 开发与验证

```bash
npm ci
npm test
```

`npm test` 依次运行每个包的测试。只测一个包时用 `npm test -w @agent-machome/<包名>`。Windows 上运行 `npm test -w @agent-machome/cdp-kit` 即可。mcp-server 的测试会驱动真实的无头 Chromium，需要先运行 `npx playwright install chromium`。

cdp-kit 在 macOS 和 Windows 主机上的 tailnet 实测见 [验证记录](docs/verification.md)，设计选择见 [架构说明](docs/design.md)。其他包目前只有自动化测试，尚未在真实环境中验收，各自的 README 写明了未验证的部分。
