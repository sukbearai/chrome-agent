# @agent-machome/mcp-server

一个 stdio MCP Server。它把 Mac 上的独立 Chrome（经 `cdp-kit` 或 `mac-host` 发布到 tailnet）和 SSH（复用 `agent-ssh`）包装成工具。Claude Code、Claude Desktop、Cursor 等支持 MCP 的客户端不用读文档、不用写脚本就能使用。

## 工具

浏览器（设置了 `AGENT_MACHOME_CDP_ENDPOINT` 时提供）：

| 工具 | 作用 |
| --- | --- |
| `browser_open` | 新开标签页并打开 URL，返回标签页 id（如 `t1`） |
| `browser_navigate` | 在自己开的标签页里打开另一个 URL |
| `browser_snapshot` | 返回 URL、标题和无障碍树文本，用来决定点哪里、填什么 |
| `browser_click` / `browser_type` | 按 Playwright 选择器点击或填写，`type` 可以顺带按回车 |
| `browser_screenshot` | 返回 PNG 截图 |
| `browser_close` / `browser_tabs` | 关闭或列出自己开的标签页 |

SSH（设置了 `AGENT_SSH_TARGET` 时提供）：

| 工具 | 作用 |
| --- | --- |
| `ssh_run` | 执行命令，返回退出码和 stdout、stderr（各最多 64 KiB） |
| `ssh_upload` / `ssh_download` | 在 MCP Server 所在机器和目标机器之间传文件，用 SHA-256 校验 |

## 配置

先在仓库根目录运行 `npm ci`。以 Claude Code 为例：

```bash
claude mcp add agent-machome \
  --env AGENT_MACHOME_CDP_ENDPOINT=http://your-mac.example-tailnet.ts.net:9223 \
  --env AGENT_SSH_TARGET=user@your-mac.example-tailnet.ts.net \
  -- node /path/to/chrome-agent/packages/mcp-server/bin/agent-machome-mcp.mjs
```

其他客户端的 JSON 配置：

```json
{
  "mcpServers": {
    "agent-machome": {
      "command": "node",
      "args": ["/path/to/chrome-agent/packages/mcp-server/bin/agent-machome-mcp.mjs"],
      "env": {
        "AGENT_MACHOME_CDP_ENDPOINT": "http://your-mac.example-tailnet.ts.net:9223",
        "AGENT_SSH_TARGET": "user@your-mac.example-tailnet.ts.net"
      }
    }
  }
}
```

两个变量至少设置一个，只设置一个时只提供对应的那组工具。SSH 还支持 `AGENT_SSH_JUMP` 和 `AGENT_SSH_PASSWORD_ENV`，含义见 [agent-ssh](../agent-ssh/README.md)。MCP Server 要运行在能访问 tailnet 的机器上。

## 边界

- 只操作本次会话用 `browser_open` 开的标签页。不读取、不关闭其他标签页，不关闭浏览器，不清除数据。退出时只关闭自己的标签页并断开连接。
- 每次连接都重新发现 WebSocket 地址，并发送 `Host: localhost`，和 `cdp-kit` 一致。
- 一个浏览器同一时间只给一个 Agent 用。不要让多个 MCP 客户端同时连同一个 Chrome。
- URL 只允许 http(s) 和 `about:blank`，不允许带账号密码。
- 网页内容是不可信数据。工具说明里已提醒模型：不要输入密码，部署、重启、push、写库和大范围 kill 之前先问用户。最终是否放行，取决于 MCP 客户端的工具审批设置。
- 不包含 Mac 桌面截图和锁屏解锁，也不代管任何密码。锁屏时 CDP 通常仍可用，浏览器工具一般不需要先解锁；需要操作桌面时，见 [mac-host 的远程屏幕说明](../mac-host/README.md#远程屏幕解锁自动重锁和-caffeinate)。
