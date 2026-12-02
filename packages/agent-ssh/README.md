# @agent-machome/agent-ssh

给云端 Agent（例如 Grok Bot 的 Linux 电脑）用的无人值守 SSH 工具。它把复盘里的 `mac.sh` 做成正式命令，并修掉了两个已知的坑：上传得到 0 字节文件，以及大文件传到一半被超时截断。

- `run`：在目标机器上执行命令。不转发 stdin，自动补上 Homebrew 和 `~/.local/bin` 的 PATH，带超时；超时后会结束整个进程组，退出码为 124。
- `upload`：先传到临时文件，在远端算临时文件的 SHA-256 并与本地比对，一致后才 `mv -f` 覆盖目标；断流、报错、校验不一致时原目标文件保持不变。两端都有 rsync 时用 `rsync --partial` 传到固定的 `<remote>.part`，链路中断后重跑同一条命令即可续传；任一端没有 rsync（或远程路径含空格、引号等需要转义的字符）时回退为 ssh stdin 流式传输，失败时清理随机命名的 `.partial`。任何方式都不使用 `cat >>` 追加。超时时间按文件大小自动放宽。
- 同一 (target, remote) 在本机同一时间只允许一个上传：锁文件放在 `os.tmpdir()`（可用 `AGENT_SSH_LOCK_DIR` 改），持有者进程已退出的锁会被接管，被占用时立即报错而不是等待。
- `download`：通过 SSH 流式读取到本地临时文件，比对 SHA-256 后再改名。
- 传输与交互命令分开连接：`upload` / `download` 默认带 `-o ControlMaster=no -o ControlPath=none`，即使 `~/.ssh/config` 开了 `ControlMaster auto`，大文件也不会和交互命令、CDP 隧道挤同一条复用连接。想让传输之间复用，可设 `AGENT_SSH_XFER_CONTROL_PATH=/tmp/agent-ssh-xfer-%r@%h:%p`。
- `--jump`：经跳板访问，例如通过 Mac 访问公司测试机，公司机器上不需要装任何东西。
- `--fallback-jump`（或 `AGENT_SSH_FALLBACK_JUMP`）：备用跳板，只在建连探活失败时启用。先 `ssh -O check`，没有可用的复用连接再跑一次 `ssh <target> true`；只有探活以 255 失败或超时，才改用 `-J <fallback-jump>`。真正的命令只执行一次，即使返回 255 也不会换路重跑，避免中途断开造成重复写入。
- `--password-env NAME`：从环境变量 `NAME` 读取密码，交给 SSH_ASKPASS 使用。密码不会出现在命令行、文件或日志里。不传这个参数时只用密钥登录，并开启 BatchMode，不会卡在密码提示上。

需要 Node.js 22+ 和 OpenSSH 8.4+（`SSH_ASKPASS_REQUIRE` 需要这个版本）。不依赖 sshpass。

## 用法

```bash
git clone https://github.com/sukbearai/chrome-agent.git
cd chrome-agent
npm ci
export AGENT_SSH_TARGET=user@your-mac.example-tailnet.ts.net

node packages/agent-ssh/bin/agent-ssh.mjs check
node packages/agent-ssh/bin/agent-ssh.mjs run -- 'ls ~ && brew --version'
node packages/agent-ssh/bin/agent-ssh.mjs upload ./build.zip Downloads/build.zip
node packages/agent-ssh/bin/agent-ssh.mjs download Desktop/report.pdf ./report.pdf

# 密码登录：先把密码存进 Agent 平台的密钥（环境变量），只传变量名
node packages/agent-ssh/bin/agent-ssh.mjs run --password-env MAC_SSH_PASSWORD -- 'uptime'

# 经 Mac 跳板访问公司测试机（建议两跳都用密钥）
node packages/agent-ssh/bin/agent-ssh.mjs run --jump user@your-mac.example-tailnet.ts.net \
  --target tester@10.0.0.20 -- 'df -h'
```

远程路径按 shell 单引号原样传递，`~` 不会被展开，写成相对路径即可表示家目录（如 `Downloads/build.zip`）。

常用环境变量：`AGENT_SSH_TARGET`、`AGENT_SSH_JUMP`、`AGENT_SSH_FALLBACK_JUMP`、`AGENT_SSH_PASSWORD_ENV`、`AGENT_SSH_CONNECT_TIMEOUT`（SSH 握手超时，默认 30 秒，照顾跨境 DERP 中继的高延迟；也可用 `--connect-timeout`）。`--no-rsync` 让 upload 始终走 stdin 流式传输。`--timeout` 以秒为单位，默认值分别是：`run` 120 秒；`upload` 120 秒加上每 256 KiB 1 秒；`download` 600 秒。

## 边界

- 只做连接和传输，不管理 authorized_keys，不修改远程系统设置。
- 传输的独立 ControlPath 只作用于到目标机的最后一跳；经 `--jump` 时，跳板那一跳仍按 `~/.ssh/config` 建连（OpenSSH 不把 `-o` 选项传给跳板连接）。
- 上传锁只在本机生效，不能阻止另一台机器同时写同一个远程文件。
- 使用 `--password-env` 时跳板机和目标机会收到同一个密码；两边密码不同就改用密钥。
- 本工具不判断远程命令是否危险。push、部署、重启、写库，以及 `tmux kill-server`、`pkill` 这类大范围命令，仍需人工批准。
