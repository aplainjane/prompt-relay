<p align="center">
  <img src="public/relay.svg" width="84" alt="Prompt Relay">
</p>
<h1 align="center">Prompt Relay</h1>
<p align="center">从手机或另一台电脑，继续工作站上的 AI 对话。</p>
<p align="center">
  <a href="#使用示例">使用示例</a> ·
  <a href="#接入的客户端">接入的客户端</a> ·
  <a href="docs/deployment.md">部署指南</a> ·
  <a href="docs/deployment.md#日常使用">启动与维护</a>
</p>

Prompt Relay 把 **Codex、Claude Cage 和 Antigravity** 放进同一个网页工作台。打开浏览器，按项目找到之前的会话，就能接着问、发截图，或把一段讨论交给另一个模型复核。

![工作台示例，左侧按项目整理会话，右侧展示图片、文档和模型选择](docs/images/workbench.png)

## 使用示例

假设你在电脑上用 Codex 调整移动端页面，走开后才发现手机上的图表显示不全。

1. **找到项目**　用手机打开工作台，展开项目目录，选中刚才的会话。输入框上方会显示它使用的工作目录。
2. **发一张截图**　点击回形针选图或添加文档，检查预览，再告诉 Codex 哪一处显示异常。电脑上也可以粘贴截图或拖入文件。
3. **换个模型复核**　点消息下方的转发按钮，选择 Claude Cage 或 Antigravity。也可以点右上角的转发按钮，带上最近几轮讨论。
4. **确认后发送**　内容和附件会先放进目标会话的草稿。你可以删掉无关图片、补充问题、选择模型，再点发送。

## 接入的客户端

| 客户端 | 可以继续哪些对话 | 如何选择模型 |
| --- | --- | --- |
| Codex | 本机 Codex 会话，原会话忙时可选择在分支中继续 | 从本机 Codex 返回的模型中选择 |
| Claude Cage | 虚拟机内的 Claude Code 会话，以及可接续的 Claude Desktop Code 记录 | 读取虚拟机内 Claude Code 提供的模型 |
| Antigravity | 继续 CLI 会话，或带着桌面会话的近期上下文开始 CLI 分支 | 从 Antigravity CLI 返回的模型中选择 |

点击聊天顶部的 **额度** 或 **余额**，查看当前客户端提供的剩余用量和重置时间。

在输入框上方选择模型，旁边的 **推理强度** 会随模型更新。工作台在当前页面分别记住每个客户端的模型和各模型的强度。新建会话时可以指定项目，也可以直接点侧栏目录旁的 **＋**。

### 回复、图片和文档

- **阅读回复**　标题、列表、表格和代码按 Markdown 排版。代码块可以单独复制，复制整条回复会保留 Markdown 原文。
- **接收文件**　回复附带的图片和文件会显示在正文下方。点卡片可查看或下载，转发消息时附件会一起进入目标草稿。
- **截图与照片**　发送前查看缩略图，点击放大。重新打开会话后，可以带图转发。
- **文档与代码**　支持 PDF、Word、Excel、PowerPoint、Markdown、代码和文本。工作台显示文件名、类型和大小，文本可直接预览。
- **多设备**　手机、平板和电脑都通过浏览器访问，模型继续使用工作站上各客户端的登录状态。

## 开始使用

准备一台安装了所需客户端的 Windows 工作站，以及一台自己信任的 Linux 服务器。工作站主动连接服务器，浏览器从服务器打开工作台。

1. 按[部署指南](docs/deployment.md#新部署)启动网页服务，配置 [Windows 登录自启动](docs/deployment.md#windows-登录自启动)。内网可以用 [DuckDNS 申请 HTTPS 证书](docs/deployment.md#duckdns-域名证书)，保留自己的访问端口。具备公网验证条件时，也可[申请 IP 证书](docs/deployment.md#申请公网-ip-证书)。
2. 在工作站打开 [本机入口](http://127.0.0.1:18444/)，使用一次性初始化码设置账号和密码。旧版用户用原访问密码完成升级。
3. 在手机或 Mac 上打开[服务器入口](docs/deployment.md#访问)，用同一账号登录，看到“已连接”即可开始。

这是面向个人的自托管工具。建议使用可信 HTTPS 连接，HTTP 入口仅适合可信局域网。Codex 和 Claude Cage 默认只读。点击[完全访问](docs/deployment.md#完全访问)并再次输入登录密码后，就能让它们在工作站上执行命令和修改文件。

[部署与账号管理](docs/deployment.md) · [附件保存位置](docs/deployment.md#模型和附件) · [会话接续说明](docs/deployment.md#项目与续聊)
