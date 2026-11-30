# 路线图

本仓库把"让远程 Agent 使用你自己的 Mac、浏览器和服务器"这套搭建流程拆成可以单独使用的包。`cdp-kit`、`mac-host`、`agent-ssh`、`mcp-server` 和 `callback-kit` 已可用，下面是全部计划，按优先级排列。每个包开工前先在自己的 README 写明范围和边界，再加代码。

| 优先级 | 包 | 用途 | 主要用户 |
| --- | --- | --- | --- |
| 1（已完成） | `mac-host` | 在 Mac 上用 launchd 常驻独立 Chrome、noVNC（websockify）和 Tailscale Serve；`doctor` 逐项检查 tailnet、SSH、CDP、VNC，并确认没有公网监听 | 想复刻整套环境的人 |
| 2（已完成） | `agent-ssh` | Agent 端远程执行：SSH_ASKPASS、超时、跳板机访问，以及独立的上传、下载命令，避免 stdin 被重定向导致 0 字节文件和大文件超时截断 | Grok Bot 等云端 Agent |
| 3（已完成） | `mcp-server` | 把浏览器（复用 `cdp-kit`）和远程命令、文件传输（复用 `agent-ssh`）包装成 MCP 工具；Mac 屏幕截图和解锁暂不包含 | 支持 MCP 的任意 Agent |
| 4（已完成） | `callback-kit` | 编码代理编排的默认规则、完成后唤醒 Agent 的通知模板，以及 worker 卡住时的巡检 | 用多个编码代理的人 |
| 5 | `egress` | VPS SOCKS5 固定出口隧道的自动重连 | 需要固定出口 IP 的人 |

## 共同边界

- 只在 tailnet 内开放服务。不启用 Funnel，不开公网端口，不自动修改 ACL，不运行 `tailscale serve reset`。
- 密码和密钥只放在环境变量、密钥存储或权限为 600 的文件里，不写进源码、命令行参数、日志或聊天。
- push、部署、重启、写库等高风险动作要人工批准。
- 不使用 `tmux kill-server`、`pkill` 这类会影响其他会话的大范围命令。
