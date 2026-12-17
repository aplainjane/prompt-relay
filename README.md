# Relay

单用户网页工作台，支持 Codex、Claude Cage 和 Antigravity。浏览器可以新建、读取、续聊，也可选择一条消息或把当前加载的多轮消息转成目标会话的草稿。用户确认后才发送。长会话受客户端的历史读取范围和 32,000 字符输入上限约束。

## 日常使用

在 Linux 服务器用部署账号执行。服务由用户级 systemd 管理，启动时会读取部署目录中的 `.env` 和 `private/`。

```sh
systemctl --user start prompt-relay.service
systemctl --user restart prompt-relay.service
systemctl --user status prompt-relay.service --no-pager
journalctl --user -u prompt-relay.service -n 50 --no-pager
```

Windows 需保持登录和联网，连接器通过 OpenSSH 主动连接服务器。系统任务名为 `Prompt Relay Desktop` 的部署可以在 PowerShell 中执行以下命令。

```powershell
Stop-ScheduledTask -TaskName 'Prompt Relay Desktop'
Start-ScheduledTask -TaskName 'Prompt Relay Desktop'
```

服务器重启会清除网页登录状态。连接器会自动重连，并尝试启动用户服务。若要完全停机，先停 Windows 任务，再在服务器执行 `systemctl --user stop prompt-relay.service`。

## 访问

- 可信局域网使用 `http://<服务器 IPv4>:18444/`。HTTP 模式用 TweetNaCl box 加密每个 API 请求和响应，登录用一次性随机挑战，令牌只在当前标签页的 sessionStorage 中保存。页面脚本及公钥通过 HTTP 加载，主动攻击者可以替换它们。跨越不受信任的网络时使用已验证证书的 HTTPS。
- HTTPS 使用 `https://<服务器 IPv4>:18443/`。浏览器需信任签发该证书的机构。
- Windows 本机可用 `http://127.0.0.1:18444/`。本机代理将请求转到核验证书的 HTTPS 服务。
- 网页显示离线时检查 Windows 任务、SSH 连接及服务日志。Claude Cage 登录失效需在虚拟机内运行 Claude Code 的 `/login`。Antigravity 桌面历史在首次发送时会带入最近上下文，生成一个 CLI 分支。

## 新部署

服务端使用 Linux、用户级 systemd、OpenSSL、Node.js 22.13+。Windows 使用 Node.js 24 和 OpenSSH，预先配置可无交互连接的 SSH 主机，核对并保存主机密钥。示例目录为服务器的 `~/prompt-relay`。若修改目录，同步修改服务模板和 Windows 的 `RELAY_DIR`。

1. 在 Linux 项目根目录执行 `npm ci --ignore-scripts` 和 `npm run assets`。从 `.env.example` 生成 `.env`，设置 `RELAY_HOST` 为访问时使用的 IPv4 地址，指定两个端口。只需在服务器保留地址和端口。把 `RELAY_HTTP_PORT` 设为 0 可关闭局域网 HTTP 入口。
2. 在 `private/` 配置 `key.pem` 和 `cert.pem`。证书的 SAN 应包含服务器 IP。设置目录权限 700、密钥权限 600。执行 `bash set-password.sh` 在本地交互设置口令，再重启服务使它生效。
3. 检查服务模板中的工作目录和 Node 路径，按以下命令注册服务。连接器使用服务器的 `/usr/bin/node`。

```sh
cp prompt-relay.service.example prompt-relay.service
systemctl --user enable --now "$PWD/prompt-relay.service"
```

4. 在 Windows 项目根目录配置独立的 `.env`。设置 `RELAY_SSH` 为 SSH 主机别名，`RELAY_DIR` 为相对登录目录的部署目录，`RELAY_WORKSPACE` 为 Codex 工作区，`CAGE_EXE` 和可选的 `AGY_EXE` 为本机程序路径。默认查找 `desktop/agy.exe`。将 HTTPS 签发机构的公开证书以 PEM 格式放入 `desktop/relay-ca.pem`，用于本机入口。
5. 用 `node desktop/bridge.mjs` 启动连接器。可通过 Windows 任务计划程序将该命令设为登录时运行。浏览器打开局域网入口，确认登录后状态为“已连接”。

服务器通过私有 Unix 套接字与 SSH 连接器通信。会话列表和正文按需从本机读取。部署账号具有访问中转数据的权限，应使用受信任的服务器。真实主机配置、证书、认证哈希、客户端二进制及会话文件均在源码仓库之外。
