# @chrome-agent/callback-kit

让远程 Agent 不必反复轮询：任务完成、失败或卡住时，主动把它叫醒。对应复盘里的第 5、6 步。

- `notify`：发一条通知。支持两种方式：用 Yobiru 发（`yobiru send ... --wake now`，避免约 80 秒的攒批延迟），或者直接 POST 到 webhook。
- `run`：包住任意命令，命令结束后自动发送完成或失败通知，附带退出码、耗时和最后几行输出。
- `watch`：定期执行一条状态命令。输出命中卡住特征（例如 429）时通知一次，输出超过 N 分钟没变化时也通知一次，命中完成特征时通知后退出。
- [`templates/coordinator-rules.md`](templates/coordinator-rules.md)：协调者默认规则模板，包括自动换模型、只修 P0/P1、高风险动作等批准、禁止大范围 kill、完成后通知。

## 配置

两种方式选一种：

```bash
# Yobiru（Mac 上已装好 Yobiru 接收端，Grok Bot 侧已建好 webhook 触发的任务）
export CALLBACK_YOBIRU_DEST='<mac>/grok'

# 或者直接调用 webhook
export CALLBACK_WEBHOOK_URL='https://example.com/hooks/agent'
export CALLBACK_WEBHOOK_TOKEN='...'   # 可选，作为 Authorization: Bearer 发送
```

webhook 收到的 JSON 形如 `{"kind":"done","message":"[done] ...","source":"<主机名>","time":"<ISO 时间>"}`。调试时加 `--dry-run`，只打印不发送。

## 用法

```bash
CK="node packages/callback-kit/bin/callback-kit.mjs"

$CK notify --kind done "重构完成，PR 已开"

# 长任务结束后自动通知，退出码原样返回
$CK run --label "全量测试" -- 'npm test'

# 盯住 Orca 协调者：撞上 429 或 15 分钟没动静就提醒，看到完成就通知并退出
$CK watch --label orca \
  --check 'orca agent read <协调者ID> --limit 3' \
  --stuck '429|rate limit|quota' --until 'all tasks complete' \
  --interval 60 --stale 15
```

`watch` 不解析 Orca 的输出格式，只看输出文本是否变化、是否命中正则，所以也能用来盯其他代理或日志（例如 `tail -n 20 build.log`）。同一种情况只通知一次，情况消失后再出现才会再次通知。

## 边界

- 只负责发通知，不重启、不换模型、也不结束任何进程。换模型等处理由协调者按规则模板去做。
- 不保存令牌。webhook 令牌只从环境变量读取。
- 消息最长 8000 字符，超出部分会截断。不要把密码或密钥写进消息。
