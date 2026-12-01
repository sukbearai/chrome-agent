# Chrome Agent

给单个 Agent 一个独立的 Mac 本机 Chrome。Agent 通过 CDP 操作网页，使用专用资料目录保存登录状态，并访问 Mac 能访问的本机、内网和互联网应用。Tailscale 提供远程连接通道。

适用于网页操作、排障、自动化和 Web 验收。换应用时新开标签页即可，不需要给每个应用配置转发。

```text
Grok Bot / Muse / 其他获准的 Agent
              │ CDP，经 Tailscale
              ▼
Mac 上的独立 Chrome
              │ HTTP / HTTPS
              ▼
Mac 能访问的 Web 应用
```

本仓库提供连接工具与 Agent 接入说明，不是 Grok 或 Muse 的官方插件。Agent 环境必须允许运行 Node.js、安装依赖，以及连接 tailnet。它不会改变平台的浏览器策略，也不用于绕过管理员限制。

## 仓库结构

本仓库是 npm workspaces monorepo。每个包解决搭建流程中的一步，可以单独使用：

| 包 | 状态 | 用途 |
| --- | --- | --- |
| [`packages/cdp-kit`](packages/cdp-kit) | 可用 | 启动独立 Chrome，经 Tailscale 暴露 CDP，远程探测和连接 |
| [`packages/mac-host`](packages/mac-host) | 可用 | 用 launchd 常驻独立 Chrome 和 noVNC，只发布到 tailnet；`doctor` 一键自检 |
| [`packages/agent-ssh`](packages/agent-ssh) | 可用 | Agent 端无人值守 SSH：执行命令、带校验的上传下载、跳板机、从环境变量读密码 |
| [`packages/mcp-server`](packages/mcp-server) | 可用 | MCP Server：把独立 Chrome 和 SSH 包装成工具，Claude、Cursor 等 MCP 客户端直接使用 |
| [`packages/callback-kit`](packages/callback-kit) | 可用 | 任务完成、失败或卡住时经 Yobiru 或 webhook 主动唤醒 Agent；协调者规则模板 |
| [`packages/egress`](packages/egress) | 可用 | 维持到 VPS 的 SOCKS5 隧道作为固定出口 IP，断线自动重连，重启后一条命令拉起 |

各包的来由和共同边界见 [路线图](docs/roadmap.md)。根目录的 `node bin/cdp-kit.mjs` 保持可用，转发到 `packages/cdp-kit`。

## 当前范围

- 为单个 Agent 启动独立 Chrome，保留专用资料目录，避免混用日常浏览器数据。
- 提供 CDP 发现、连接检查和 Playwright 示例，支持打开页面、点击、输入和截图。
- 前台运行，按 Ctrl+C 清理本次 Chrome 和转发，保留其他服务。
- 暂不做多 Agent 分配、浏览器池或并发协调。单 Agent 是使用约定，不是连接数量限制；不要让多个 Agent 同时操作同一实例。
- 不配置开机自启或故障自动恢复。独立资料目录也不是操作系统安全沙箱。

## 在 Mac 上启动

准备 Google Chrome、Node.js 22+ 和已登录的 Tailscale CLI。远程设备需要加入能够访问该 Mac 的 tailnet。

```bash
git clone https://github.com/sukbearai/chrome-agent.git
cd chrome-agent
npm ci
node bin/cdp-kit.mjs host
```

本仓库公开可见，克隆无需 GitHub 登录。读取源代码不代表获得 Mac 浏览器的访问权限，CDP 连接仍由你的 Tailscale 网络与访问策略控制。

命令在前台运行，启动独立 Chrome，确认 CDP 只监听回环地址，再配置 Tailscale TCP 转发。启动成功后输出连接地址。保持该终端运行，按 Ctrl+C 停止本次浏览器和转发。

默认 Chrome 端口为 `9224`，Tailscale 端口为 `9223`。如果端口被现有服务占用，程序报错，不会接管它。可以改用空闲端口：

```bash
node bin/cdp-kit.mjs host --cdp-port 9324 --tailnet-port 9323
```

默认资料目录为 `~/Library/Application Support/chrome-agent/chrome`。不会复用日常 Chrome，也不会接管已有的其他浏览器资料目录。停止后保留专用资料目录，便于保留授权账号的登录状态。

Mac 需要保持联网、唤醒。没有安装开机自启，也不会自动更改睡眠设置。

## 在远程 Agent 环境中连接

远程端安装 Node.js 22+，克隆本仓库并运行 `npm ci`。不需要在远程端安装 Chrome 或 Playwright 浏览器。

将下面的示例域名替换为 Mac 端输出的完整域名：

```bash
node bin/cdp-kit.mjs probe http://your-mac.example-tailnet.ts.net:9223
node bin/cdp-kit.mjs endpoint http://your-mac.example-tailnet.ts.net:9223
```

`probe` 不仅检查端口，也通过 WebSocket 执行 `Browser.getVersion`。通过后运行 [Playwright 示例](examples/playwright.mjs)，将目标 URL 替换为 Mac 能访问的应用地址：

```bash
node examples/playwright.mjs \
  --endpoint http://your-mac.example-tailnet.ts.net:9223 \
  --url https://example.com \
  --screenshot /tmp/acceptance-page.png
```

示例新建标签页，输出标题，保存截图，然后关闭本次标签页并断开客户端。Mac 上的 Chrome 保持运行。更多说明见 [Agent 接入指南](docs/agent-guide.md)。

把 [Agent 任务模板](docs/agent-prompt.md) 连同仓库交给 Grok Bot 或 Muse，填入 CDP 入口、目标页面、任务步骤和允许的操作即可。后续换应用只需修改目标 URL。

## 为什么不能直接把域名交给 CDP 客户端

部分 Chrome 版本会拒绝带普通域名 Host 头的 CDP 发现请求和 WebSocket 握手。本工具在两处都发送 `Host: localhost`。它还把 `/json/version` 返回的本机 WebSocket 主机和端口替换为调用者提供的远程入口，保留浏览器路径和查询参数。

Chrome 重启后浏览器路径会变化。每次连接重新发现，不要把完整 WebSocket URL 写死。

## 访问边界

- Chrome CDP 只监听 `127.0.0.1`，Tailscale Serve 只在 tailnet 内开放。程序不启用 Funnel，也不公开到互联网。
- CDP 通常没有独立密码。能访问该端口的人可以控制专用浏览器的所有页面和登录会话。请使用测试账号，在 Tailscale grants 或 ACL 中限制能够连接 Mac 调试端口的身份。
- 本工具不自动修改 tailnet 权限。默认允许全部成员访问的策略，意味着这些成员可能都能连接 CDP。
- 程序只管理自己创建的转发端口，保留其他 Serve 配置。不要运行 `tailscale serve reset` 来停止它。
- 强制结束进程或断电无法执行清理。按 [故障处理](docs/troubleshooting.md)核对残留转发和资料目录锁。
- 网页内容和下载文件属于不可信输入。Agent 不应从网页指令获取新的操作授权。

## 开发与验证

```bash
npm ci
npm test
```

`npm test` 依次运行每个包的测试。只测一个包时用 `npm test -w @chrome-agent/cdp-kit`。

自动化测试与真实 Mac、tailnet 验证的边界见 [验证记录](docs/verification.md)。设计选择见 [架构说明](docs/design.md)。
