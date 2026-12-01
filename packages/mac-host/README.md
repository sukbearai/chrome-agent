# @agent-machome/mac-host

把 Mac 端的常驻服务装好，并一条命令检查整套环境是否安全可用：

- 用 launchd 常驻一个独立 Chrome（CDP 只监听 `127.0.0.1`，崩溃后自动拉起，正常退出不会重启）。
- 用 launchd 常驻 noVNC（websockify），把本机屏幕共享转成网页，只监听 `127.0.0.1`。
- 用 Tailscale Serve 把这两个服务只发布到 tailnet 内。
- `doctor` 逐项检查 Tailscale、Funnel、launchd、CDP、SSH、屏幕共享和 noVNC。

它和 `cdp-kit host` 是两种用法：`cdp-kit host` 前台运行、Ctrl+C 即清理，适合临时验收；`mac-host` 适合长期常驻。两者默认使用不同的资料目录（`chrome-resident` 与 `chrome`）和相同的端口，不要同时运行。

## 用法

在 Mac 上，以当前登录用户运行（不需要 sudo）：

```bash
git clone https://github.com/sukbearai/agent-machome.git
cd agent-machome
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

`plan chrome` 或 `plan novnc` 只打印将要写入的 plist，不做任何改动。找不到 noVNC 时用 `--websockify PATH` 和 `--web DIR` 指定。端口可以用 `--cdp-port`、`--tailnet-port`、`--novnc-port`、`--vnc-port`、`--https-port` 修改，每条命令都要带上相同的端口参数。

停止并移除：

```bash
node packages/mac-host/bin/mac-host.mjs unexpose chrome
node packages/mac-host/bin/mac-host.mjs uninstall chrome
```

服务在用户登录后才启动。Mac 重启后需要先在本机登录一次。日志在 `~/Library/Logs/agent-machome/`。

## doctor 检查项

| 检查 | 失败（✗）条件 | 警告（!）条件 |
| --- | --- | --- |
| `tailscale` | 未运行或没有 MagicDNS 名称 | |
| `funnel` | 任何路由开启了 Funnel | |
| `launchd:*` | plist 存在但未加载 | 未安装 |
| `cdp:local` / `cdp:discover` | 没有监听、监听在非回环地址、发现失败 | |
| `cdp:tailnet` | 路由存在但经 tailnet 的探测失败 | 未发布 |
| `ssh` / `screen-sharing` | | 系统设置里未开启 |
| `novnc:local` / `novnc:tailnet` | 监听在非回环地址 | 未安装或未发布 |

有失败项时退出码为 1。`--json` 输出机器可读结果，方便 Agent 读取。

## 边界

- 只操作自己创建的东西：标签为 `ai.agent-machome.chrome` 和 `ai.agent-machome.novnc` 的 LaunchAgent，以及与配置完全一致的 Serve 路由。已有的 plist、端口占用或 Serve 路由一律报错，不接管、不覆盖。
- 不启用 Funnel，不改 ACL，不运行 `tailscale serve reset`，不修改睡眠设置。
- 不保存 VNC 密码或登录密码。锁屏解锁等需要密码的操作不在本包范围内。
- CDP 和 noVNC 没有独立密码，tailnet 内能访问这些端口的人都能控制浏览器和屏幕。请用 Tailscale grants 或 ACL 限制访问者。
