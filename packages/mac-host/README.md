# @agent-machome/mac-host

把 Mac 端的常驻服务装好，并一条命令检查整套环境是否安全可用：

- 用 launchd 常驻一个独立 Chrome（CDP 只监听 `127.0.0.1`，崩溃后自动拉起，正常退出不会重启）。
- 用 launchd 常驻 noVNC（websockify），把本机屏幕共享转成网页，只监听 `127.0.0.1`。
- 用 Tailscale Serve 把这两个服务只发布到 tailnet 内。
- `doctor` 逐项检查 Tailscale、Funnel、launchd、CDP、SSH、屏幕共享和 noVNC。

它和 `cdp-kit host` 是两种用法：`cdp-kit host` 前台运行、Ctrl+C 即清理，适合临时验收；`mac-host` 适合长期常驻。两者默认端口相同，不要同时运行。默认资料目录也不同：

- `cdp-kit host`：`~/Library/Application Support/chrome-agent/chrome`
- `mac-host`：`~/Library/Application Support/agent-machome/chrome-resident`

## 用法

在 Mac 上，以当前登录用户运行（不需要 sudo）：

```bash
git clone https://github.com/sukbearai/chrome-agent.git
cd chrome-agent
npm ci

# 独立 Chrome
node packages/mac-host/bin/mac-host.mjs install chrome
node packages/mac-host/bin/mac-host.mjs expose chrome     # 输出 http://<mac>.<tailnet>.ts.net:9223

# 可选：网页版远程屏幕。先在系统设置里打开屏幕共享，并安装 noVNC
brew install websockify novnc
node packages/mac-host/bin/mac-host.mjs install novnc
node packages/mac-host/bin/mac-host.mjs expose novnc      # 输出 https://<mac>.<tailnet>.ts.net/vnc.html

# 检查
node packages/mac-host/bin/mac-host.mjs doctor
```

`expose novnc` 会占用 HTTPS 端口（默认 443）的整个 `/` 路径。如果同一端口已经有别的 Serve 配置，命令会报错而不是覆盖，此时用 `--https-port` 换一个端口。

`plan chrome` 或 `plan novnc` 只打印将要写入的 plist，不做任何改动。找不到 noVNC 时用 `--websockify PATH` 和 `--web DIR` 指定。端口可以用 `--cdp-port`、`--tailnet-port`、`--novnc-port`、`--vnc-port`、`--https-port` 修改，每条命令都要带上相同的端口参数。

停止并移除：

```bash
node packages/mac-host/bin/mac-host.mjs unexpose chrome
node packages/mac-host/bin/mac-host.mjs uninstall chrome
```

LaunchAgent 带 `RunAtLoad`，用户登录后自动启动；Mac 重启后需要先在本机登录一次。日志在 `~/Library/Logs/agent-machome/`。

## 远程屏幕：解锁、自动重锁和 caffeinate

以下是在真实 Mac 上实测得到的结论。本包不代管任何密码，也不会替你解锁。

- **断开即重锁**：通过 VNC 解锁的屏幕，在最后一个 VNC 客户端断开时，`ScreensharingAgent` 会立即调用 `SACLockScreenImmediate` 重新锁屏。这与 caffeinate 和锁屏延时设置无关，改这些设置不会让屏幕保持解锁。
- **想保持解锁，就留一条 VNC 连接**：比如浏览器一直开着 noVNC，或者在 Mac 本机对 `127.0.0.1::5900` 挂一条 `vncdo` 连接。断开后自动锁回其实更安全，不要试图绕过它。
- **不需要常驻 caffeinate**：插电时默认 `sleep 0`，不会自动睡眠。只在需要时临时用：`caffeinate -u -t 5` 唤醒一下屏幕；长时间无人操作桌面时，临时开 `caffeinate -d -u`，用完关掉。
- **密码只留在 Mac 本机**：VNC 或登录密码放在 Mac 上权限为 `0600` 的文件里，只经本机 `127.0.0.1::5900` 使用，不要拷到云端电脑或写进聊天。
- **能不解锁就不解锁**：锁屏时 CDP 通常仍然可用，浏览器操作一般不需要解锁。只有要操作桌面或其他 GUI 应用时才解锁。

## doctor 检查项

| 检查 | 失败（✗）条件 | 警告（!）条件 |
| --- | --- | --- |
| `tailscale` | 未运行或没有 MagicDNS 名称 | |
| `funnel` | 任何路由开启了 Funnel | |
| `launchd:*` | plist 存在但未加载 | 未安装 |
| `cdp:local` / `cdp:discover` | 没有监听、监听在非回环地址、发现失败 | |
| `cdp:tailnet` | 路由存在但经 tailnet 的探测失败 | 未发布 |
| `ssh` / `screen-sharing` | | 系统设置里未开启 |
| `vnc:exposure` | 有 Serve 路由发布或转发 VNC 端口 | 屏幕共享监听在所有网卡上（macOS 默认），tailnet 内可直连 5900，需要用 ACL 限制 |
| `novnc:local` / `novnc:tailnet` | 监听在非回环地址 | 未安装或未发布 |

有失败项时退出码为 1。`--json` 输出机器可读结果，方便 Agent 读取。

`doctor` 全部通过，但只经 DERP 中转的节点（比如 NAT 后面的云端 Agent）ping、22 和 CDP 端口全超时，而能直连的节点正常时，多半是到自建 DERP 的 TCP 连接半开假死。判断方法和修复（`tailscale debug break-derp-conns`）见 [troubleshooting](../../docs/troubleshooting.md#peers-that-relay-through-derp-time-out-while-direct-peers-work)。

## 边界

- 只操作自己创建的东西：标签为 `ai.agent-machome.chrome` 和 `ai.agent-machome.novnc` 的 LaunchAgent，以及与配置完全一致的 Serve 路由。已有的 plist、端口占用或 Serve 路由一律报错，不接管、不覆盖。
- 不启用 Funnel，不改 ACL，不运行 `tailscale serve reset`，不修改睡眠设置。
- 不保存 VNC 密码或登录密码。锁屏解锁等需要密码的操作不在本包范围内。
- CDP 没有独立密码，tailnet 内能访问该端口的人都能控制浏览器。websockify 本身不另加密码，但 macOS 屏幕共享的 VNC 密码仍然有效。访问权限应主要靠 Tailscale grants 或 ACL 控制，不要用 Serve 发布 5900。
