# 部署和维护 Prompt Relay

[返回首页](../README.md)

## 目录结构

```text
server/            Linux 服务端：网页服务、账号、局域网加密、SSH 连接入口
desktop/           Windows 连接器：bridge.mjs 是入口，另有授权、任务和项目管理
  clients/         Codex、Claude Cage、Antigravity 的接入，以及指令、额度、模型和回复处理
  browser/         共用浏览器、提供给 AI 的 MCP 工具、固定的内核版本
  files/           附件和文档读取，向聊天发送文件
public/            网页界面。vendor/ 由 npm run assets 生成，不入库
deploy/linux/      systemd 模板、HTTPS 证书、443 端口和密码重置脚本
deploy/windows/    登录自启动、DuckDNS 令牌脚本
scripts/           安装时使用的脚本：网页依赖、浏览器内核
test/              自动测试，用 npm test 运行
docs/              部署指南、图片和其他语言的 README
```

本机文件的位置不变，均不入库：根目录的 `.env` 和 `private/`，`desktop/` 中的 `agy.exe` 和 `relay-ca.pem`。浏览器内核下载到根目录的 `browser/`。

## 新部署

服务端使用 Linux、用户级 systemd、OpenSSL、Node.js 22.13+。Windows 使用 Node.js 24 和 OpenSSH，预先配置可无交互连接的 SSH 主机，核对并保存主机密钥。示例目录为服务器的 `~/prompt-relay`。若修改目录，同步修改服务模板和 Windows 的 `RELAY_DIR`。

1. 在 Linux 项目根目录执行 `npm ci --ignore-scripts` 和 `npm run assets`。从 `.env.example` 生成 `.env`，设置 `RELAY_HOST` 为访问时使用的 IPv4 地址，指定两个端口。只需在服务器保留地址和端口。把 `RELAY_HTTP_PORT` 设为 0 可关闭局域网 HTTP 入口。
2. 按下文[申请公网 IP 证书](#申请公网-ip-证书)，或者将已有的私钥和完整证书链分别放到 `private/key.pem` 和 `private/cert.pem`。证书的 SAN 应包含服务器 IP。设置目录权限 700、密钥权限 600。首次启动会自动在这个目录生成 `setup-code.txt`。
3. 检查服务模板中的工作目录和 Node 路径，按以下命令注册服务。连接器使用服务器的 `/usr/bin/node`。

```sh
cp deploy/linux/prompt-relay.service.example prompt-relay.service
systemctl --user enable --now "$PWD/prompt-relay.service"
```

4. 在 Windows 项目根目录执行 `npm ci --ignore-scripts`，安装连接器及文档处理依赖。配置独立的 `.env`。设置 `RELAY_SSH` 为 SSH 主机别名，`RELAY_DIR` 为相对登录目录的部署目录，`RELAY_WORKSPACE` 为 Codex 工作区，`CAGE_EXE` 和可选的 `AGY_EXE` 为本机程序路径。默认查找 `desktop/agy.exe`。公开受信任的证书可直接使用。若使用私有 CA，将签发机构的公开证书以 PEM 格式放入 `desktop/relay-ca.pem`。
5. 用 `node desktop/bridge.mjs` 在前台启动连接器，或按下方说明安装登录自启动任务。浏览器打开 Windows 本机入口，按下面的步骤创建账号。

服务器通过私有 Unix 套接字与 SSH 连接器通信。会话列表和正文按需从本机读取。部署账号具有访问中转数据的权限，应使用受信任的服务器。真实主机配置、证书、认证哈希、客户端二进制及会话文件均在源码仓库之外。

## 从旧目录升级

早期版本把服务端文件放在根目录。更新代码后需要在 Linux 上改一次路径。`.env` 和 `private/` 不用移动。Windows 的登录任务仍指向 `desktop/bridge.mjs`，无需重新注册。新连接器也能连接尚未升级的服务器，两端可以分开更新。

```sh
npm ci --ignore-scripts && npm run assets
units=~/.config/systemd/user
for f in prompt-relay.service "$units"/prompt-relay*.service "$units"/prompt-relay.service.d/*.conf; do
  grep -Eqs '^ExecStart=.*(node .*/server\.mjs|bash (serve-443|https)\.sh)' "$f" || continue
  sed -i.bak --follow-symlinks -E \
    -e '/server\/server\.mjs/! s#/server\.mjs#/server/server.mjs#' \
    -e 's#bash (serve-443|https)\.sh#bash deploy/linux/\1.sh#' "$f"
done
systemctl --user daemon-reload
systemctl --user restart prompt-relay.service
```

若部署目录或启动命令改过，请先对照 `deploy/linux/` 中的模板检查。原单元文件保留为同名 `.bak`。重启会清除网页登录状态。

## Windows 登录自启动

在已登录 Codex、Claude Cage 或 Antigravity 的 Windows 账号下打开 PowerShell，进入项目根目录。请先确认 SSH 主机密钥和免交互登录正常，完成上面的依赖安装和 `.env` 配置。若正在前台运行连接器，先退出前台进程。

```powershell
.\deploy\windows\install-startup.ps1
Get-ScheduledTask -TaskName 'Prompt Relay Desktop'
```

安装脚本会立即启动连接器，并注册当前用户的登录触发器。电脑重启后需要先登录 Windows，连接器才能使用该账号的客户端和 SSH 凭据。异常退出后每分钟重试一次，最多五次。SSH 中断时连接器会自行重连。

脚本默认保留同名任务。移动项目目录或更换 Node.js 路径后，用 `.\deploy\windows\install-startup.ps1 -Replace` 更新定义，再按[日常使用](#日常使用)中的命令重启任务。加 `-WhatIf` 可先预览。仅取消自启动可用 `Disable-ScheduledTask -TaskName 'Prompt Relay Desktop'`。

## DuckDNS 域名证书

如果工作台在校园网或家庭网络里，可以给原来的 IP 入口增加一个浏览器信任的域名入口。两者共享同一个 HTTPS 端口。申请和续期通过 DNS TXT 记录验证，无需开放公网入站端口。域名不会改变你的路由、防火墙和来源地址限制。

1. 在 [DuckDNS](https://www.duckdns.org/) 创建子域名，A 记录填写服务器的 IPv4 地址。检查是否有过时的 AAAA 记录。请勿在域名中填写端口。申请前请阅读 [Let’s Encrypt 订户协议](https://letsencrypt.org/repository/)，确认接受协议和公开证书透明度记录。DuckDNS 在子域之间共享 TXT 记录，验证期间请避免同时使用该记录。
2. 在已部署的 Linux 工作台 `.env` 中增加 `RELAY_DOMAIN=example.duckdns.org`，替换为自己的域名。保留 `RELAY_HOST`、原 IP 证书和 Windows 配置。若只需 HTTPS，设置 `RELAY_HTTP_PORT=0`。IP 和域名需要分别登录。
3. 在已配置连接器和 SSH 的 Windows 项目目录运行下面的脚本。把 DuckDNS 控制台中的令牌粘贴到本机窗口，核对目标服务器和目录，点击 **Save via SSH**。令牌可以管理账号下的所有域名，切勿发给他人。

```powershell
.\deploy\windows\set-duckdns-token.ps1 -Domain example.duckdns.org
```

也可在 Linux 项目目录直接保存，输入时不会回显。令牌文件和 ACME 客户端的账号数据都在 `private/` 中，须妥善保护。

```bash
umask 077
mkdir -p private
read -rsp 'DuckDNS token ' token
printf '%s' "$token" > private/duckdns-token
unset token
chmod 600 private/duckdns-token
```

4. 在 Linux 项目目录执行以下命令。需要 Docker、Node.js、Bash、OpenSSL、curl 和 flock。测试签发和正式签发各会等待约 75 秒让 TXT 记录生效。测试证书不会用于工作台。

```bash
bash deploy/linux/https.sh check duckdns
bash deploy/linux/https.sh test duckdns
bash deploy/linux/https.sh issue duckdns
systemctl --user restart prompt-relay.service
domain=$(node --env-file=.env -p 'process.env.RELAY_DOMAIN')
port=$(node --env-file=.env -p 'process.env.RELAY_PORT || 18443')
curl -fsS "https://$domain:$port/api/status"
```

5. 打开 `https://example.duckdns.org:18443/`，替换域名和实际端口。服务按浏览器请求的主机名选择证书，域名使用 `private/domain-tls` 中的证书，直接访问 IP 仍使用原证书。切换域名后需要用已有账号登录。

6. 在服务器项目目录启用独立的续期定时器。每天检查两次，在域名证书剩余约 20 天时尝试续期。续期后会热加载新证书。

```bash
units="$HOME/.config/systemd/user"
mkdir -p "$units"
sed -e "s|^WorkingDirectory=.*|WorkingDirectory=$PWD|" -e 's/renew$/renew duckdns/' -e 's/IP certificate/DuckDNS certificate/' deploy/linux/prompt-relay-cert.service.example > "$units/prompt-relay-duckdns.service"
sed -e 's/prompt-relay-cert.service/prompt-relay-duckdns.service/' -e 's/IP certificate/DuckDNS certificate/' deploy/linux/prompt-relay-cert.timer.example > "$units/prompt-relay-duckdns.timer"
systemctl --user daemon-reload
systemctl --user enable --now prompt-relay-duckdns.timer
systemctl --user start prompt-relay-duckdns.service
systemctl --user list-timers prompt-relay-duckdns.timer
loginctl enable-linger "$USER"
```

## 仅使用 HTTPS 443

只希望设备通过 `https://<服务器 IPv4>/` 访问时，可在 Linux 和 Windows 的 `.env` 中都设置以下两项。

```dotenv
RELAY_PORT=443
RELAY_HTTP_PORT=0
```

建议在 Linux 的 `.env` 里设置 `RELAY_ALLOWED_IPV4`，用逗号分隔受信任的 IPv4 地址或 CIDR 网段。例如 `RELAY_ALLOWED_IPV4=127.0.0.1,192.168.10.0/24`。请根据手机和工作站的实际来源地址调整，特别是跨子网或 VPN 场景。留空时不按来源地址过滤。应用会检查 TCP 对端地址，反向代理和 NAT 可能改变这个地址。还应在网络边界限制入站连接。

下列方式适合已配置 Docker 并使用上方 systemd 模板的服务器。先确认证书已就位、443 空闲，且部署账号有 Docker 使用权限。在 Linux 项目根目录执行。

```bash
docker pull node:22-bookworm-slim
mkdir -p ~/.config/systemd/user/prompt-relay.service.d
cp deploy/linux/https-only.conf.example ~/.config/systemd/user/prompt-relay.service.d/https.conf
systemctl --user daemon-reload
systemctl --user restart prompt-relay.service
systemctl --user is-enabled prompt-relay.service
loginctl enable-linger "$USER"
docker port prompt-relay-https
```

确保 Docker 随系统启动。服务由 systemd 管理，以部署账号的 UID 运行容器，异常退出后约 10 秒重启。Windows 端也要重启连接器。本机代理仅监听 `127.0.0.1`。离线服务器已有兼容 glibc 的可信镜像和独立的 `/usr/bin/node` 时，可将镜像 ID 保存到 `private/relay-base-image` 并跳过拉取，将在容器中只读挂载主机的 Node。

**证书选择**　下方公网 IP 申请脚本需要独占 443，不能与此单端口模式同时运行。可选择上面的 [DuckDNS 方案](#duckdns-域名证书)，或在每台设备上验证、安装私有 CA 的公开证书。

## 申请公网 IP 证书

如果你的服务器有固定公网 IPv4，可以向 Let’s Encrypt 申请 IP 证书。签发成功后，手机和 Mac 可直接打开 `https://<服务器 IPv4>:18443/`。设备使用系统信任的证书链，无需手动安装私有 CA。

### 准备

- 只为你有权管理的公网 IP 申请。设置 Linux 项目目录的 `.env`，将 `RELAY_HOST` 设为这个 IP。签发前请阅读 [Let’s Encrypt 订户协议](https://letsencrypt.org/repository/)，确认接受协议和公开证书透明度记录。内网地址可使用组织签发的证书。
- 本项目使用 [TLS-ALPN-01](https://letsencrypt.org/docs/challenge-types/#tls-alpn-01)。验证时，签发机构必须能从公网访问该 IP 的 TCP 443。若有路由器、云安全组或校园网防火墙，需确保验证流量能直达这台服务器。日常网页端口仍可仅向可信网络开放。
- 443 应处于空闲状态。脚本仅在签发或续期期间临时使用该端口，不占用 80。如果 443 已由反向代理管理，请用代理自身的证书管理功能，或由管理员提供证书。
- Linux 部署账号需能使用 Docker、Node.js、Bash、OpenSSL、curl、flock 和 ss。请先更新并重启旧版 Relay，使它支持证书热加载。

### 申请和启用

在服务器的项目根目录依次执行。第一步只检查本机环境。第二步用测试签发机构验证公网连通性，测试证书不会启用。测试通过后再申请正式证书。

```bash
bash deploy/linux/https.sh check
bash deploy/linux/https.sh test
bash deploy/linux/https.sh issue
```

脚本校验固定版本的 acme.sh，并在临时 Docker 容器里运行。默认使用 `python:3.12-bookworm` 提供 Bash、curl 和 OpenSSL。已有兼容的可信镜像时，可以把镜像名或 ID 写入 `private/acme-image`。证书、私钥和 ACME 账号都保存在当前部署的 `private/` 下。请勿将这些文件上传到仓库或复制给其他用户。

正式签发后，脚本检查 IP、有效期、证书链及密钥匹配，并切换 `private/public-tls` 到新证书目录。运行中的用户服务收到 SIGHUP 后加载新证书。首次部署可继续上面的服务注册步骤。服务启动后，执行下列命令检查证书和实际访问结果。

```bash
openssl x509 -in private/public-tls/cert.pem -noout -issuer -dates -ext subjectAltName
ip=$(node --env-file=.env -p 'process.env.RELAY_HOST')
port=$(node --env-file=.env -p 'process.env.RELAY_PORT || 18443')
curl -fsS "https://$ip:$port/api/status"
```

### 自动续期

Let’s Encrypt 的 [shortlived 证书](https://letsencrypt.org/docs/profiles/) 有效期约 6 天。正式签发后请启用定时器，每天检查两次，剩余约 3 天时尝试续期。模板使用 `~/prompt-relay`，如部署到其他目录，请按实际位置修改下方 `WorkingDirectory`。

```bash
mkdir -p ~/.config/systemd/user
sed "s|^WorkingDirectory=.*|WorkingDirectory=$PWD|" deploy/linux/prompt-relay-cert.service.example > ~/.config/systemd/user/prompt-relay-cert.service
cp deploy/linux/prompt-relay-cert.timer.example ~/.config/systemd/user/prompt-relay-cert.timer
systemctl --user daemon-reload
systemctl --user enable --now prompt-relay-cert.timer
systemctl --user list-timers prompt-relay-cert.timer
journalctl --user -u prompt-relay-cert.service -n 30 --no-pager
```

若希望服务器重启或账号退出后定时任务仍能运行，请确认 `loginctl show-user "$USER" -p Linger` 返回 `Linger=yes`。管理员可用 `sudo loginctl enable-linger "$USER"` 启用。

验证超时通常需要检查公网 443 的入站路径。先排查端口和网络，再重试测试签发，避免反复申请正式证书。已有手动配置的有效证书时，可停止定时器，将 `private/public-tls` 符号链接改名保存，再向服务发送 SIGHUP 以恢复原证书。

## 创建账号与重置密码

每个工作台供一位用户使用。第一次打开页面时设置用户名和密码，手机、Mac 和 Windows 都用这组凭据登录。

- 新安装时，在服务器项目目录用 `cat private/setup-code.txt` 查看一次性初始化码，填入建号页面。建号成功后文件会被删除。
- 从旧版升级时，用原访问密码验证身份，再设置新账号。无需重新运行密码脚本。
- 忘记密码时，在服务器项目目录执行 `bash deploy/linux/set-password.sh` 设置临时密码，再重启用户服务。用临时密码进入建号流程。

建议在 Windows 本机入口或可信 HTTPS 页面建号。请勿分享初始化码或提交 `private/`。服务器在 `private/auth.json` 保存用户名、随机盐和密码摘要。

## 模型和附件

模型和推理档位来自各客户端，列表缓存约五分钟。选“默认模型”时由客户端决定本次使用的模型。切换到具体模型可以看到它提供的全部推理档位。没有可调档位的模型会隐藏“推理强度”。不同模型的档位含义和费用可能不同。

- Codex 使用模型声明的推理强度，按次发送给本机客户端。
- Claude Cage 从虚拟机内的 Claude Code 读取可选模型和推理强度。旧版无法返回列表时仍提供常用模型别名。
- Antigravity 会将同一模型的不同推理档位合并为一个模型选项。文字和图片均使用选定的档位。

点击聊天顶部的“额度”或“余额”查看剩余额度和重置时间。Claude 显示 Cage 默认账号的 5 小时和 7 天剩余百分比。打开或切回时，若上次检查已超过一分钟，工作台会请 Cage 重新查询，遵循 Cage 的“仅手动刷新”设置。点击面板内的“刷新”会跳过缓存。若 Cage 只返回旧数据，面板会注明最近一次上报时间。Codex 优先使用账户额度。Antigravity 需要在工作站上登录 CLI，客户端没有提供可识别数据时，页面会显示暂无数据。

如果 Codex 使用兼容 `GET /v1/usage` 的 API 服务商，在 Windows 的 `.env` 中将 `RELAY_CODEX_USAGE_BASE` 设为当前提供方的完整 HTTPS 地址，例如 `https://api.example.com/v1`。启用后连接器会核对 Codex 配置中的 `base_url`，只向同一个服务商发起余额查询，使用该提供方已配置的 `experimental_bearer_token`，不会跟随重定向。网页只显示服务商报告的计费余额，不代表可提现金额。

图片通过客户端原生图片输入发送。浏览器会按需缩小大图。Windows 连接器将文本、代码和 Office 文件的正文附在问题后。PDF 逐页提取文字，没有文字的页面按图片处理。转发时请检查附件是否包含敏感信息。

工作台显示客户端随回复提供的图片和文件。Codex 在回复中链接的新文件，如果位于当前项目内，创建和修改时间与本轮成功执行的命令或新增文件记录相符，也会显示为附件。只有路径、缺少生成记录或文件已被改动时，原链接仍可在正文中查看。外部图片默认显示为链接，避免打开会话时自动访问第三方网站。

Claude 在完全访问模式下有 `send_files` 工具，可以把工作站或 Cage 虚拟机中的文件和图片附在回复下方，刷新后仍可在历史中查看。每轮最多 5 个、合计 20 MB，不发送密钥和凭据类文件。

点附件可预览图片和文本，其他文件可下载到设备打开。转发会将文件加入草稿，目标客户端仍按上面的方式处理图片和文档。历史回复的附件取决于客户端保存的内容和本地文件是否仍可用。

为了在重新打开会话后继续转发，连接器将网页发送的附件缓存在 Windows 的 `%LOCALAPPDATA%\PromptRelay\attachments`。缓存达到 256 MB 后按时间清理。删除缓存会影响历史附件预览和再次转发，已交给模型的内容仍可能保留在客户端历史中。请保护 Windows 用户目录和服务器账号。

## 项目与续聊

新会话在输入框上方选择工作目录，侧栏按目录分组，支持搜索、筛选和折叠。已有会话沿用原目录，不允许从网页修改；没有本地目录信息的会话显示“目录未知”。选择目录本身不会授予模型文件编辑或命令执行权限。

- Windows 端从 `RELAY_WORKSPACE`、其下 `projects` 的一级子目录、Codex 保存的项目及各客户端近期会话中找出可用目录。可在本机 `.env` 中用 `RELAY_PROJECTS` 增补目录，多个绝对路径以分号分隔。修改配置后重启连接器。浏览器只提交项目编号，连接器在发送前重新校验。
- Codex 优先续聊原会话。其他进程持有写锁时保留草稿，可待原会话释放后重发，或选择“在分支中发送”。分支从已保存的上下文继续，不会写入原会话。
- Claude Cage 使用 `cage claude`，由虚拟机里的 Claude Code 处理新会话和续聊。工作目录须已在 Cage 注册并挂载。默认只读。开启完全访问后，Claude 可通过 Cage 已连接的 `computer` 工具访问 Windows，包括在主机执行 SSH。
- 标有 Desktop 的记录来自 Claude Desktop 的 Code 页，不包含普通 Chat。连接器仅在本地 Desktop 账户目录唯一时读取索引。当前授权的 Code 配置中有唯一匹配的当前会话记录、原项目可用且会话已释放时，可用 `--resume` 原地接续。只显示当前段，找不到当前段时仅展示可关联的历史片段。Desktop 窗口不一定同步显示 CLI 追加的消息。
- 占用中的会话请先从 Desktop 或原终端退出后刷新。连接器会在发送前重新检查会话和目录，不会关闭其他进程或自动创建分支。
- Antigravity 桌面历史首次发送时会带入最近上下文，生成 CLI 分支。CLI 会话可以原地续聊。

## 后台任务与缓存

输入框开头键入 `/` 可按名称或说明查找指令。登录后工作台会预加载各客户端默认项目的指令。列表按客户端和工作目录缓存两分钟，打开其他项目时分别加载。点击聊天顶部的刷新按钮可立即重新查询。

- `/model`、`/effort`、`/permissions`、`/resume` 和 `/rename` 操作工作台控件。
- Codex 从所选目录的 `skills/list` 获取技能，选择后填入 `$技能名`。支持原生 `/plan`、`/review`、`/compact` 和带消息的 `/fork`。
- Claude 读取 Cage 内 Claude Code 的初始化结果，包括可用的 `/context`、`/compact` 和已发现的用户与项目指令。
- Antigravity 检查本机 CLI 的功能、内置技能和项目及全局技能目录。自定义技能需要完全访问。依赖终端交互的命令可能无法在工作台使用。

输入框按客户端和会话保存草稿。新会话按工作目录区分，任务运行时未发出的补充指令跟随任务，结束后回到对应会话。文字保存在当前标签页的 sessionStorage 中，退出登录时清除。未发送的附件保留在页面内存中，刷新后需重新选择。草稿不会同步到工作站。

点击侧栏会话旁的铅笔可修改工作站上的会话名称。Codex 通过原生接口改名，Claude Code 写入会话的自定义标题，Claude Desktop 更新虚拟机中的会话元数据。Antigravity 更新本地会话摘要和搜索索引，客户端重建索引时可能覆盖名称。原生客户端若仍显示旧标题，请重新打开会话列表。改名不改变会话编号、项目路径或对话正文。

不同会话可以并行工作。任务运行期间，输入文字后点击“补发”即可立刻转达。Codex 把指令送入当前轮次。Claude Code 和完全访问下的 Antigravity 会中断正在进行的一步，先读补充指令，再在同一会话中继续。被中断的命令可能只完成了一部分。只读模式的 Antigravity 显示“排队”，在本轮结束后处理。补发沿用原任务的权限，完全访问任务需要有效授权。停止任务也会取消尚未处理的排队消息。

同一工作台账号可从其他手机或电脑打开运行中的 Relay 任务，查看历史消息、执行步骤和当前输出，也可停止任务。关闭浏览器或 SSH 短暂断开不会主动停止任务。重启 Windows 连接器或关机会中断运行中的任务。

工作台约每 3.5 秒检查任务和模型偏好，当前任务约每 0.65 秒检查输出。连接器最多同时运行 8 个任务，每个任务最长 2 小时。任务栏每条会话只留一项，最多显示 8 个已完成的任务。看过结果或点「全部清除」后不再出现，换设备或重启连接器后同样有效。点顶部「任务」可重新打开已看过的结果。完成的任务文本和步骤保存在 Windows 的 `%LOCALAPPDATA%\PromptRelay\recent-tasks`，最多 24 小时、24 条或 64 MiB，超出后从最旧的记录开始清理。附件不另存到任务缓存。更早的对话可从项目侧栏打开。打开时先读最近约 10 条消息，向上滚动再加载之前的内容。同一轮对话尽量不拆开，较长的一轮最多一次读 40 条。

工作台登录后预取各客户端的会话和模型列表。当前列表每 30 秒更新，也可手动刷新。每个客户端的模型和每个模型的推理强度随账号保存在服务器的 `private/preferences-*.json`，浏览器保留本地副本。升级后首次登录时，如果账号还没有该客户端的偏好，工作台会导入当前浏览器保存的选择。正在运行的任务仍显示提交时的模型和强度。

## 完全访问

三个客户端默认只读。开启完全访问后，工作台允许使用客户端提供的全部原生工具和已配置的 MCP，包括执行命令、读写项目外文件、联网和读取图片。工具操作可能自动执行，请只在可信设备和项目中开启。Codex 使用完全访问沙箱策略，Claude Code 仍在 Cage 内运行，可用 Read 读取挂载目录中的图片，也可通过 computer 操作 Windows。Antigravity 的文字和图片通道使用相同的授权。客户端本身、组织策略、虚拟机挂载和外部服务的独立授权仍然有效。

1. 在 HTTPS 工作台选择客户端，点击“完全访问”即可开启。登录工作台就是唯一的验证，不会再次要求密码。Windows 的本机回环入口也可使用，局域网 HTTP 入口不支持完全访问。
2. Codex、Claude Cage 和 Antigravity 分别开启，选择覆盖该客户端的全部会话和项目。工作台会记住选择，重新登录、换设备或重启连接器后自动恢复。点击输入框上方的“只读”会撤销当前登录对该客户端的授权，以后也保持只读。已经发出的任务不会因此停止。
3. 如果 Claude 提示工具未连接，在工作站运行 `cage claude mcp list`，检查 `computer` 的连接状态，并确认 Cage 启用了主机工具。

Windows 连接器在 `%LOCALAPPDATA%\PromptRelay\access-preferences.json` 中只记录各客户端是否使用完全访问，各设备共用这份偏好。签名密钥只保存在内存中。浏览器在 localStorage 中保留随机恢复凭证，连接器会校验当前登录、客户端和有效期。凭证不能独立用于登录，退出登录时清除。**能使用已登录页面的人就能完全操作工作站**，请使用强密码，在公用设备上用完后退出登录，并保护服务器账号和 SSH 连接。

## 共用浏览器

连接器可以在工作站上运行一个独立的浏览器，网页面板和三个客户端共用同一份页面。首次使用前，在 Windows 项目根目录安装依赖和内核（下载约 146 MB，按固定版本和 SHA-256 校验，自动使用 Windows 系统代理），再重启连接器。

```powershell
npm ci --ignore-scripts
npm run browser:install
```

1. 从 HTTPS 工作台或 Windows 本机入口登录，点聊天顶部的地球图标打开面板。AI 开始使用浏览器时，面板会自动从侧边滑出。关闭后，要等 AI 下一次使用才会再次弹出。手机上面板会盖住对话，因此只在 AI 需要你操作时自动打开。局域网 HTTP 入口不提供浏览器。
2. 用面板顶部的开关决定由谁操作。选择“我来操作”后，AI 既不能操作也不能读取页面。选择“AI 操作”或关闭所有面板即交还给 AI。中途离线超过 5 分钟会自动交还。
3. 向已开启完全访问的客户端提出要求，例如“用浏览器打开 Overleaf，上传这个 zip”。需要登录或验证码时，AI 会请你接手，面板会显示原因。

AI 可用的工具包括打开网页、读取页面、截图、点击、填写、按键、上传工作站文件、管理标签页和回应对话框。只读模式没有这些工具。AI 不能填写密码框，页面内容里的密码值会被隐藏。从面板输入的文字直接送到网页，不写入聊天任务。工作台服务器会经手画面和输入，应使用受信任的服务器。

- 登录状态保存在 `%LOCALAPPDATA%\PromptRelay\browser-profile`，下载的文件在同级的 `browser-downloads`。删除 `browser-profile` 可清除全部网站登录。
- 在 Windows 的 `.env` 中设置 `RELAY_BROWSER_HOSTS=overleaf.example.com,*.example.org` 可以限制能打开的网站。它用于避免误操作，不能代替防火墙。`RELAY_BROWSER=0` 会让客户端看不到浏览器工具。
- 可以在多台设备上同时打开面板，看到的是同一个页面。最后一个面板关闭时，操作权交还给 AI。
- 面板暂不支持从手机或电脑选择文件上传，请让 AI 上传工作站中的文件。网页复制的文字也不会进入本机剪贴板。
- 升级内核时同时更新 `playwright-core` 和 `desktop/browser/version.json`。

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

服务器重启会清除网页登录状态。通过 `loginctl show-user "$USER" -p Linger` 确认 Linux 账号已启用免登录启动。连接器会自动重连，并尝试启动用户服务。若要完全停机，先停 Windows 任务，再在服务器执行 `systemctl --user stop prompt-relay.service`。

## 访问

- 可信局域网使用 `http://<服务器 IPv4>:18444/`。HTTP 模式用 TweetNaCl box 加密每个 API 请求和响应，登录用一次性随机挑战，令牌只在当前标签页的 sessionStorage 中保存。页面脚本及公钥通过 HTTP 加载，主动攻击者可以替换它们。跨越不受信任的网络时使用已验证证书的 HTTPS。
- HTTPS 使用 `https://<服务器 IPv4>:18443/`。浏览器需信任签发该证书的机构。
- Windows 本机可用 `http://127.0.0.1:18444/`。本机代理将请求转到核验证书的 HTTPS 服务。
- 网页显示离线时检查 Windows 任务、SSH 连接及服务日志。Claude Code 需要单独授权，在运行连接器的 Windows 账号下执行 `cage login`，或在 Cage 账号卡片选择“授权 Code”。通过 `cage claude auth status --json` 检查授权。
