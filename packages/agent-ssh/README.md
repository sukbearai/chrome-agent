# @agent-machome/agent-ssh

给云端 Agent（例如 Grok Bot 的 Linux 电脑）用的无人值守 SSH 工具。它把复盘里的 `mac.sh` 做成正式命令，并修掉了两个已知的坑：上传得到 0 字节文件，以及大文件传到一半被超时截断。

- `run`：在目标机器上执行命令。不转发 stdin，自动补上 Homebrew 和 `~/.local/bin` 的 PATH，带超时；超时后会结束整个进程组，退出码为 124。
- `upload` / `download`：通过 SSH 流式传文件，先写临时文件再改名，最后比对 SHA-256。超时时间按文件大小自动放宽。
- `--jump`：经跳板访问，例如通过 Mac 访问公司测试机，公司机器上不需要装任何东西。
- `--password-env NAME`：从环境变量 `NAME` 读取密码，交给 SSH_ASKPASS 使用。密码不会出现在命令行、文件或日志里。不传这个参数时只用密钥登录，并开启 BatchMode，不会卡在密码提示上。

需要 Node.js 22+ 和 OpenSSH 8.4+（`SSH_ASKPASS_REQUIRE` 需要这个版本）。不依赖 sshpass。

## 用法

```bash
git clone https://github.com/sukbearai/agent-machome.git
cd agent-machome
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

常用环境变量：`AGENT_SSH_TARGET`、`AGENT_SSH_JUMP`、`AGENT_SSH_PASSWORD_ENV`。`--timeout` 以秒为单位，默认值分别是：`run` 120 秒；`upload` 120 秒加上每 256 KiB 1 秒；`download` 600 秒。

## 边界

- 只做连接和传输，不管理 authorized_keys，不修改远程系统设置。
- 使用 `--password-env` 时跳板机和目标机会收到同一个密码；两边密码不同就改用密钥。
- 本工具不判断远程命令是否危险。push、部署、重启、写库，以及 `tmux kill-server`、`pkill` 这类大范围命令，仍需人工批准。
