# @chrome-agent/cdp-kit

在 Mac 上启动独立 Chrome，经 Tailscale Serve 在 tailnet 内暴露 CDP；在远程 Agent 端探测并连接。

使用方法、访问边界和故障处理见仓库根目录的 [README](../../README.md)、[Agent 接入指南](../../docs/agent-guide.md) 和 [故障处理](../../docs/troubleshooting.md)。

```bash
# 在仓库根目录
npm ci
node bin/cdp-kit.mjs --help
npm test -w @chrome-agent/cdp-kit
```

其他代码可以直接导入发现与探测工具：

```js
import { discover, probe } from '@chrome-agent/cdp-kit';
```
