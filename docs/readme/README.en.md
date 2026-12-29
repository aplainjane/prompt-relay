<p align="center">
  <img src="../../public/relay.svg" width="84" alt="Prompt Relay">
</p>
<h1 align="center">Prompt Relay</h1>
<p align="center">
  <a href="../../README.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <strong>English</strong> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>
<p align="center"><strong>Run your Windows coding agents remotely from a phone or Mac</strong></p>
<p align="center">Pick up a local conversation, watch tools run, and send follow-up instructions from your browser.</p>
<p align="center">
  <a href="#a-mobile-workflow">Example</a> · <a href="#supported-clients">Clients</a> · <a href="#getting-started">Getting started</a> · <a href="../deployment.md">Deployment guide (Chinese)</a>
</p>

You leave your desk while Codex is running tests. On your phone, open **Prompt Relay**, find the project, and see which tests have finished. Remember a file that needs to stay untouched? Send “Keep the original config file” while Codex is working. You can lock your phone and check the results later.

Prompt Relay is a self-hosted web workspace for **Codex, Claude Cage, and Antigravity**.

- **Use your existing setup.** Your projects, tools, and signed-in clients stay on the workstation. You only need a browser on your other devices.
- **Work across devices.** Browse conversations by project folder, send screenshots, and download generated files. With Full Access, Codex, Claude Cage and Antigravity can run commands and edit files on the workstation.
- **Follow several tasks at once.** Ask one agent to implement a change and another to review it. Switch conversations, add instructions, or stop one task independently.
- **Share one browser with the assistants.** It runs on the workstation. Sign in or confirm yourself, then let an assistant fill in forms, upload files or check pages. Switch at any time. [How it works](../deployment.md#共用浏览器)
- **Control network access.** The workstation connects out to your server. Windows needs no inbound port. Keep the server on your LAN or reach it through your VPN.

![Project folders, conversation history, attachments, and model selection in Prompt Relay](../images/workbench.png)

## A mobile workflow

1. **Find the conversation.** Expand a project in the sidebar and select the thread you started at your desk. Check the working directory above the message box.
2. **Show the problem.** If a chart is clipped on your phone, attach a screenshot and describe what you expected. On a computer you can also paste screenshots or drop files into the chat.
3. **Refine the request.** As Codex starts editing, send “Only change the mobile layout. Keep the desktop version as it is.”
4. **Get a second opinion.** Forward a reply or recent context to Claude Cage or Antigravity. Review the text and attachments in the destination draft before sending.

## Supported clients

| Client | Conversations | Model selection |
| --- | --- | --- |
| Codex | Resume a local thread or fork a busy one | Models reported by the local Codex client |
| Claude Cage | Claude Code in the VM and eligible Claude Desktop Code sessions | Models reported by Claude Code inside Cage |
| Antigravity | Resume CLI sessions or start a CLI branch with recent Desktop context | Models reported by the Antigravity CLI |

Choose a project for a new conversation or press **＋** next to a folder. Your account syncs the selected model for each client and the reasoning effort for each model across devices. Open the quota or balance panel to see remaining usage and reset times. In Claude Cage, **Refresh** requests a new reading for the default account.

Tap the ring beside Send to see how much context the conversation has used and how much remains. A ≈ marks an estimate. If the client omits the window size, Relay shows the token count alone.

### Slash commands

Type `/` at the start of a message. Tap an option or use the arrow keys and Enter. Press Esc to dismiss. Try `/model`, `/effort` or `/rename`. Relay loads shortcuts in the background at sign-in and checks for project skills when you switch folders. Add any arguments before sending a skill.

### Names and drafts

Hover over a conversation in the sidebar or tap its pencil on mobile to rename it. The title is saved on the workstation. Refresh the list on another device to see the change. Wait for a running task to finish before renaming it.

Each conversation keeps its own text and selected attachments when you switch away. The sidebar marks unsent drafts. New conversations have separate drafts per project. Text survives a reload in the same tab and is cleared on logout. Reselect attachments after reloading the page.

### Background tasks and follow-ups

The task bar lists running tasks and unseen results. Tool activity appears with its reply and collapses on completion. Keep the Windows workstation and connector running. Sign in on another device to follow live progress. Open Tasks to revisit recent results or scroll up in a conversation for older messages.

Type a follow-up during generation and it is delivered at once. **Codex** steers the active turn. **Claude Code**, and **Antigravity** with Full Access, interrupt the step in progress to read it first. In read-only mode, Antigravity queues it for the next turn.

### Replies and files

- Read Markdown tables, headings, lists, and code. Copy individual code blocks or the original Markdown of a reply.
- Preview images, download generated files, and forward them with the message.
- Attach PDF, Word, Excel, PowerPoint, Markdown, source code, and text files. Check names, sizes, and text previews before sending.

## Getting started

You need a Windows workstation with your chosen clients and a trusted Linux server reachable from your browser. For a LAN-only deployment, connect to your VPN when away.

1. Follow the [deployment guide](../deployment.md#新部署) and configure [Windows startup](../deployment.md#windows-登录自启动). See [DuckDNS HTTPS](../deployment.md#duckdns-域名证书) for private networks or [IP certificates](../deployment.md#申请公网-ip-证书) if public validation is available.
2. Open the [local entry point](http://127.0.0.1:18444/) on the workstation. Use the one-time setup code to create your account. For an upgrade, use your previous access password.
3. Open the [server address](../deployment.md#访问) on your phone or Mac and sign in with the same account. **已连接** means the workstation is connected.

Use trusted HTTPS. Reserve HTTP for a trusted LAN. Codex, Claude Cage and Antigravity start in read-only mode. One click enables [Full Access](../deployment.md#完全访问) for all conversations in that client. Signing in is the only check and your choice is restored after a new login, so protect every signed-in device.

[Account management](../deployment.md#创建账号与重置密码) · [Attachment storage](../deployment.md#模型和附件) · [Conversation continuity](../deployment.md#项目与续聊) · [Maintenance](../deployment.md#日常使用)
