# @agent-machome/egress

在 Agent 的云端电脑上维持一条到 VPS 的 SSH SOCKS5 隧道，让需要固定出口 IP 的请求都从这台 VPS 出去。对应复盘里第 7 步的第 1 点。

- `up`：前台运行 `ssh -N -D 127.0.0.1:1080 <vps>`，并定期经隧道请求一个"查询本机 IP"的地址。ssh 退出，或者连续 3 次检查失败（包括出口 IP 和 `--expect-ip` 不一致），就自动重连，重连间隔按指数退避，最长 60 秒。
- `ensure`：没有在运行就在后台启动 `up`，已在运行就直接返回。可以放进开机脚本、定时任务或 Agent 的会话开头，云端电脑重启后执行一次即可。
- `status` / `check` / `stop`：查看状态和当前出口 IP，或者停止后台守护进程。

SOCKS 只监听回环地址，不修改系统代理。只支持 SSH 密钥登录，因为隧道需要无人值守地反复重连。需要 Node.js 22+ 和 OpenSSH。

## 用法

```bash
git clone https://github.com/sukbearai/chrome-agent.git
cd chrome-agent
npm ci
export EGRESS_VIA=user@your-vps.example-tailnet.ts.net
export EGRESS_EXPECT_IP=203.0.113.7      # 可选：VPS 的公网 IP，不一致就视为失败

node packages/egress/bin/egress.mjs ensure    # 输出 {"status":"started","ip":"203.0.113.7",...}
node packages/egress/bin/egress.mjs status

curl --socks5-hostname 127.0.0.1:1080 https://example.com
ALL_PROXY=socks5h://127.0.0.1:1080 some-tool ...
```

其他参数：`--socks 127.0.0.1:1081` 改本地端口（可以为不同 VPS 各开一条）；`--identity`、`--port`、`--jump` 和 agent-ssh 的含义相同；`--check-url` 换一个返回纯文本 IP 的地址（默认 `https://api.ipify.org`，经隧道请求，所以由 VPS 去访问它）；`--interval` 调整检查间隔（秒）。

后台模式的状态文件和日志在 `~/.local/state/agent-machome/egress-<端口>.json` 和 `.log`（可以用 `--state-dir` 修改）。`stop` 只会结束状态文件里记录、并且确实是 `egress up` 的那个进程。

## 边界

- 只负责隧道本身，不改系统代理、路由或防火墙，也不安装开机服务。开机后怎么触发 `ensure`，由 Agent 平台或你自己的脚本决定。
- 不在 VPS 上安装任何东西。复盘里提到的在 VPS 上用 tmux 跑 `claude rc`（即 Claude Code 的 `claude remote-control`）和 Yobiru，可以配合 `agent-ssh` 和 `callback-kit` 完成，本包不包含。
- 2 GB 内存这类小 VPS 只当出口用即可，不要装 Orca。
