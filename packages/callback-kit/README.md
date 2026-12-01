# @agent-machome/callback-kit

让远程 Agent 不必反复轮询：任务完成、失败或卡住时，主动把它叫醒。对应复盘里的第 5、6 步。

- `notify`：发一条通知。支持两种方式：用 Yobiru 发（`yobiru send ... --wake now`，避免约 80 秒的攒批延迟），或者直接 POST 到 webhook。
- `run`：包住任意命令，命令结束后自动发送完成或失败通知，附带退出码、耗时和最后几行输出。
- `watch`：定期执行一条状态命令。输出命中卡住特征（例如 429）时通知一次，输出超过 N 分钟没变化时也通知一次，命中完成特征时通知后退出。
- [`templates/coordinator-rules.md`](templates/coordinator-rules.md)：协调者默认规则模板，包括自动换模型、只修 P0/P1、高风险动作等批准、禁止大范围 kill、完成后通知。

## 配置

两种方式选一种：

```bash
# Yobiru（https://github.com/chekusu/yobiru）
export CALLBACK_YOBIRU_DEST='<mac>/grok'                              # 收件机器/agent
export CALLBACK_YOBIRU_BIN='/abs/path/to/yobiru/scripts/yobiru'       # Yobiru 自带的启动脚本
export CALLBACK_YOBIRU_HOME='/workspace/yobiru-data'                  # 可选：非默认数据目录

# 或者直接调用 webhook
export CALLBACK_WEBHOOK_URL='https://example.com/hooks/agent'
export CALLBACK_WEBHOOK_TOKEN='...'   # 可选，作为 Authorization: Bearer 发送
```

Yobiru 以插件形式分发，命令是插件里的 `scripts/yobiru` 启动脚本，官方文档用 `sh "<绝对路径>" send ...` 调用，不保证在 PATH 上。所以 `CALLBACK_YOBIRU_BIN` 填路径时，本工具也通过 `sh` 运行它；PATH 上已有 `yobiru` 命令时可以不设。实际执行的是：

```bash
sh "$CALLBACK_YOBIRU_BIN" [--home "$CALLBACK_YOBIRU_HOME"] send "$CALLBACK_YOBIRU_DEST" "<消息>" --kind notice --wake now
```

`--kind notice` 表示收件方不需要回复。`--wake now` 只是请求，收件方的唤醒策略（`yobiru-wake`）可能会降级。发送成功只代表消息已被接收端保存，不代表对方已经醒来。按 Yobiru 0.7.26 之后的推荐配置，Grok Bot 的电脑不再运行接收端，发给 Grok Bot 的消息走 Friends 和托管唤醒。复盘里的做法是让 Mac 上的接收端把消息转给 Grok Bot 的 webhook 任务，两种都由 Yobiru 自己的配置决定，本工具只负责发送。

webhook 收到的 JSON 形如 `{"kind":"done","message":"[done] ...","source":"<主机名>","time":"<ISO 时间>"}`。`source` 默认是本机主机名，不想暴露主机名时用 `CALLBACK_SOURCE=<名字>` 覆盖。调试时加 `--dry-run`，只打印不发送。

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
