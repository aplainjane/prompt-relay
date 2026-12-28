<p align="center">
  <img src="public/relay.svg" width="84" alt="Prompt Relay">
</p>
<h1 align="center">Prompt Relay</h1>
<p align="center">
  <a href="README.md">简体中文</a> · <strong>繁體中文</strong> · <a href="README.en.md">English</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>
<p align="center"><strong>用手機或 Mac 遠端操作 Windows 工作站上的 AI 程式設計助手</strong></p>
<p align="center">打開瀏覽器，接續電腦上的對話、查看執行進度，隨時補充指示。</p>
<p align="center">
  <a href="#使用範例">使用範例</a> · <a href="#支援的用戶端">支援的用戶端</a> · <a href="docs/deployment.md">部署指南（簡中）</a> · <a href="docs/deployment.md#日常使用">啟動與維護</a>
</p>

離開座位時，電腦上的 Codex 還在跑測試。用手機打開 **Prompt Relay**，找到剛才的專案，就能查看哪些測試已經跑完。突然想起有個檔案不能動，直接補上一句「保留原本的設定檔」。手機鎖定螢幕後，工作站仍會繼續執行任務。

Prompt Relay 是一套可自行架設的遠端 AI 工作台，讓你在同一個網頁使用 **Codex、Claude Cage 和 Antigravity**。

- **沿用原本的開發環境**　專案、工具和用戶端登入狀態都留在工作站。手機、平板和 Mac 只需要瀏覽器，無須另外安裝開發工具或同步程式碼。
- **換裝置也能接著做**　依專案資料夾瀏覽歷史對話、傳送截圖、下載產生的檔案。授權後，Codex、Claude Cage 和 Antigravity 可以在工作站上執行指令和修改程式碼。
- **同時追蹤多項任務**　請一個助手改程式，另一個檢查方案。你可以切換對話、補充需求或停止個別任務。
- **自行管理連線方式**　工作站主動連到你管理的伺服器，Windows 不必開放連入連接埠。可在內網部署，也能透過自己的 VPN 遠端存取。

![工作台左側依專案整理對話，右側顯示圖片、文件和模型選項](docs/images/workbench.png)

## 使用範例

1. **找到專案**　在手機上展開側邊欄的專案資料夾，選取剛才的對話。輸入框上方會顯示工作目錄。
2. **傳送截圖**　手機上的圖表顯示不完整時，點迴紋針附上截圖，再說明問題。電腦上也能直接貼上截圖或拖曳檔案。
3. **中途補充需求**　看到 Codex 開始調整版面，補上一句「只改手機版，保留桌面版」，就能讓它接著處理。
4. **請另一個模型複核**　將單則回覆或最近幾輪對話轉傳給 Claude Cage 或 Antigravity。文字和附件會先放入目標對話的草稿，確認後再傳送。

## 支援的用戶端

| 用戶端 | 可接續的對話 | 模型來源 |
| --- | --- | --- |
| Codex | 本機 Codex 對話，使用中可另開分支 | 本機 Codex |
| Claude Cage | 虛擬機器內的 Claude Code 對話，以及可接續的 Claude Desktop Code 紀錄 | Cage 內的 Claude Code |
| Antigravity | 接續 CLI 對話，或帶著桌面版近期的對話內容另開 CLI 分支 | Antigravity CLI |

開始新對話時可以選擇專案，或直接點資料夾旁的 **＋**。瀏覽器會分別記住各用戶端的模型，以及每個模型的推理強度。點聊天畫面上方的額度或餘額，可查看剩餘用量與重設時間。在 Claude Cage 的額度面板按重新整理，會向 Cage 查詢預設帳號的最新用量。

### 快捷指令

在輸入框開頭鍵入 `/`，點選指令或用方向鍵和 Enter 選取，按 Esc 收起。試試 `/model`、`/effort` 或 `/rename`。登入時會在背景載入指令，切換專案時更新可用技能。選取技能後可補充參數再傳送。

### 對話名稱與草稿

點側邊欄對話右側的鉛筆即可重新命名。電腦上將游標移到對話上就會看到按鈕。新名稱會寫回工作站，其他裝置重新整理清單後即可看到。請等執行中的任務完成再改名。

每則對話分別保留未送出的文字和已選附件，側邊欄會標示**草稿**。各專案的新對話也有獨立草稿。同一分頁重新整理後可還原文字，登出時會清除。附件在重新整理後須重新選取。

### 背景任務與補充指示

上方的任務列會顯示執行中的任務和未讀結果。工具執行進度會跟著回覆更新，完成後自動收合。請保持 Windows 工作站和連接器運作。手機鎖定螢幕或短暫斷線後，可在登入有效期間回到原瀏覽器查看進度。

生成回覆時仍可輸入文字。**Codex** 會將補充指示加入目前回合，**Claude Code** 在同一對話接收新訊息，可能等目前回合結束後再處理。**Antigravity** 會依序排入下一回合。

### 回覆、圖片與文件

- 支援 Markdown 標題、清單、表格和程式碼。可以單獨複製程式碼區塊，也能複製整則回覆的 Markdown 原文。
- 圖片可放大預覽，回覆附帶的檔案可下載，也能跟著訊息一起轉傳。
- 支援 PDF、Word、Excel、PowerPoint、Markdown、原始碼與純文字。傳送前可查看檔名、類型、大小及文字預覽。

## 開始使用

準備一台已安裝所需用戶端的 Windows 工作站，以及一台信任的 Linux 伺服器。手機或 Mac 必須能連上伺服器。若只部署在內網，外出時請先連上 VPN。

1. 依照[部署指南](docs/deployment.md#新部署)啟動網頁服務，設定 [Windows 登入時自動啟動](docs/deployment.md#windows-登录自启动)。內網可用 [DuckDNS 申請 HTTPS 憑證](docs/deployment.md#duckdns-域名证书)。可從公網驗證時，也能[申請 IP 憑證](docs/deployment.md#申请公网-ip-证书)。
2. 在工作站打開[本機入口](http://127.0.0.1:18444/)，用一次性初始化碼設定帳號和密碼。舊版使用者可用原存取密碼升級。
3. 在手機或 Mac 打開[伺服器入口](docs/deployment.md#访问)，用同一帳號登入，看到「已连接」即可使用。

建議使用受信任的 HTTPS 連線，HTTP 僅適合可信任的區域網路。Codex、Claude Cage 和 Antigravity 預設為唯讀。開啟[完整存取權限](docs/deployment.md#完全访问)時需再次輸入工作台密碼，授權適用於該用戶端的所有對話。重新登入後，首次進入曾開啟完整存取的用戶端時會提示驗證密碼。

[帳號管理](docs/deployment.md#创建账号与重置密码) · [附件儲存位置](docs/deployment.md#模型和附件) · [接續對話](docs/deployment.md#项目与续聊)
