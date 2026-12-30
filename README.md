# LINE agent bridge

把 LINE 訊息轉交給你自己的程式，再把程式的回答送回 LINE。照這份文件做完，你會有一個自己的 LINE bot：私訊它或在群組叫它，它會回 `echo: <你說的話>`。之後把 echo 換成你自己的 AI，就是一個能回答問題的 bot。

```
LINE  --webhook-->  bridge（Cloudflare Worker + Durable Object 佇列）  <--長輪詢--  agent（你的電腦）
LINE  <--reply/push--  bridge  <--POST /agent/reply--  agent
```

## 設計原則：agent 無關

bridge 只做一件事：在 LINE 與 agent 之間轉接訊息。它不綁任何 AI 廠商、模型或框架，程式裡沒有任何一家的 SDK，也不需要任何 AI key。

- **agent 的唯一介面是 HTTP。** 領訊息用 `GET /agent/pull`，回答用 `POST /agent/reply`，主動發話用 `POST /agent/push`，再加一個共享密鑰。bridge 不知道、也不在乎另一頭是什麼。
- **能發 HTTP 請求的程式都能當 agent。** 雲端 LLM API、本機模型、命令列 agent、自己寫的 script，都用同一組路由。不用 AI 也可以，例如附的 echo agent。
- **換 agent 不必動 bridge。** 換模型、換廠商、換語言，都只改 agent 那一端。bridge 不必重新部署，LINE 後台也不必改設定。
- **新功能守同一條線。** 加進 bridge 的東西必須對所有 agent 都成立。只對某個模型或某個 agent 產品有意義的邏輯，放在 agent 端。

三種接法的完整範例在[接上你自己的 AI](#接上你自己的-ai)。

## 這個專案做什麼、不做什麼

| 部分 | 誰負責 | 說明 |
|---|---|---|
| **bridge** | 這個專案 | 收 LINE 的 webhook、驗簽章、排隊、把回答送回 LINE。它只轉訊息，不會思考。 |
| **agent** | 你 | 一支在你電腦或主機上執行的程式。它向 bridge 領訊息、決定回什麼、把回答交回 bridge。 |
| **AI 模型** | 你 | agent 要不要接 AI、接哪一家、API key 與費用，都是你自己的。這個專案不提供 AI，也不需要任何 AI key。 |

bridge 自己只會回幾句固定的話：綁定與解除綁定的確認、問時間與日期的答案、忙線通知。其他訊息都要有 agent 才會有回答。

**沒有 AI 也能完成整套驗證。** 專案附了一支 echo agent（`bridge/agent/echo-agent.mjs`），它把收到的話原樣回覆。先用它確認整條路是通的，再換成自己的 AI。

## Quick Start：從零到 bot 會回話

全部做完大約 30 到 60 分鐘。指令都在終端機執行。**凡是 `YOUR-`、`REPLACE_` 開頭或全大寫的佔位字，都要換成你自己的值。**

### 0. 你需要什麼

三個帳號，都可以免費申請：

| 帳號 | 用途 | 在哪裡申請 |
|---|---|---|
| LINE 官方帳號 | bot 本身，使用者加它好友 | [LINE Official Account Manager](https://manager.line.biz/) |
| LINE Developers | 取得密鑰、設定 webhook | [LINE Developers Console](https://developers.line.biz/console/)，用同一個 LINE 帳號登入 |
| Cloudflare | 放 bridge 的地方 | [Cloudflare 註冊頁](https://dash.cloudflare.com/sign-up) |

費用：

- **Cloudflare**：Workers 免費方案可以跑這個 bridge，包含它用到的 SQLite Durable Object。免費方案有每日用量上限，個人使用通常碰不到。
- **LINE**：用 reply token 回覆不消耗訊息則數，echo agent 只用這種回覆。主動推播（push）會消耗官方帳號方案的每月訊息則數，超過免費則數才可能收費，則數依地區與方案而定，以 LINE 官方公告為準。bridge 另外自己數 push，每月最多 200 點，超過就拒絕。
- **agent 與 AI**：echo agent 在你自己的電腦上跑，不花錢。之後接 AI 模型的費用由你和模型供應商結算，與這個專案無關。

工具：

- **Git**。
- **Node.js 22 或更新版**（內含 `npm` 與 `npx`）。到 [nodejs.org](https://nodejs.org/) 下載 LTS 版。

確認版本：

```sh
git --version
node -v
```

`node -v` 要顯示 `v22` 以上。

**Windows 使用者**：下面的指令在 PowerShell 可以直接執行，有差異的地方會另外標出來。也可以裝 [WSL](https://learn.microsoft.com/windows/wsl/install)，在 WSL 裡照 Linux 的方式做。`npm test` 與 `AGENT_WAKE_CMD` 還沒在原生 Windows 實測過，要用到這兩樣請走 WSL。

### 1. 下載程式

到這個專案的 GitHub 頁面，按綠色的 **Code** 按鈕，複製 HTTPS 網址，換掉下面的 `REPO_URL`：

```sh
git clone REPO_URL line-agent-bridge
cd line-agent-bridge/bridge
```

**之後所有指令都在 `bridge` 這個目錄裡執行。** 開新的終端機視窗時，要先 `cd` 回到這裡。

不需要 `npm install`。程式只用 Node 內建功能，部署工具 Wrangler 由 `npx` 在第一次使用時自動下載（會問你是否安裝，回答 `y`）。

### 2. 建立 LINE 官方帳號並開啟 Messaging API

1. 到 [LINE Official Account Manager](https://manager.line.biz/)，用你的 LINE 帳號登入，建立一個官方帳號。
2. 在該官方帳號的 **設定 → Messaging API**，按 **啟用 Messaging API**。
3. 畫面會要你選一個 **Provider（服務提供者）**。第一次就建立一個新的，名稱自訂。Provider 之後不能更換，而且同一個人在不同 Provider 底下的 user ID 不一樣，所以這個 bot 從頭到尾都用同一個 Provider。
4. 到 [LINE Developers Console](https://developers.line.biz/console/)，點進剛才的 Provider，再點進那個 Messaging API channel。

接著在 Developers Console 抄下三個值。先放在密碼管理器或只有你看得到的地方，**不要貼到聊天室，也不要存進這個專案的任何檔案**：

| 要抄的值 | 位置 | 長相 |
|---|---|---|
| **Channel secret** | **Basic settings** 分頁 | 32 個字元的英數字 |
| **Channel access token** | **Messaging API** 分頁最下方 **Channel access token (long-lived)**，按 **Issue** | 很長的一串 |
| **你的 user ID** | **Basic settings** 分頁最下方 **Your user ID** | `U` 開頭加 32 個字元 |

**Your user ID** 就是 owner ID。它不是你的 LINE ID（別人搜尋你用的那個），也不是 Channel ID。owner 是唯一可以私訊 bot、可以綁定群組的人。看不到這一欄時，先確認你登入 Developers Console 用的是你的個人 LINE 帳號。

官方說明：[建立 channel](https://developers.line.biz/en/docs/messaging-api/getting-started/)、[取得 user ID](https://developers.line.biz/en/docs/messaging-api/getting-user-ids/)。LINE 後台的選單名稱會改版，找不到時以官方說明為準。

### 3. 生成共享密鑰

`AGENT_SHARED_SECRET` 是 bridge 與 agent 之間的通關密語，由你自己生成。

macOS、Linux、WSL：

```sh
openssl rand -hex 32
```

Windows PowerShell（或沒有 `openssl` 的環境）：

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

會印出 64 個字元。把它和前面三個值放在一起。這個值等一下要用兩次：一次給 Cloudflare，一次給 agent，兩邊必須完全相同。

### 4. 部署 bridge 到 Cloudflare

1. 登入。瀏覽器會開啟授權頁，按允許。

   ```sh
   npx wrangler login
   npx wrangler whoami
   ```

   `whoami` 顯示你的帳號就表示登入成功。

2. 部署。

   ```sh
   npx wrangler deploy
   ```

   第一次部署可能會請你註冊一個 `workers.dev` 子網域，名稱自訂。Durable Object 與資料表由 Wrangler 自動建立，不必手動設定。

   同一個 Cloudflare 帳號裡如果已經有叫 `line-agent-bridge` 的 Worker，這次部署會覆蓋它。要並存第二個 bot，先改 `wrangler.toml` 第一個設定 `name`。

3. 抄下 Worker URL。部署成功的輸出最後會有一行網址，長得像：

   ```
   https://line-agent-bridge.YOUR-SUBDOMAIN.workers.dev
   ```

   這就是你的 **Worker URL**。用瀏覽器打開它會看到 `{"error":"bridge not configured: ..."}`，這是正常的，因為還沒設定密鑰。

4. 設定三個必要的 secret，再加上 owner。每個指令都會停下來等你貼值，貼上後按 Enter。貼的時候畫面不會顯示內容。

   ```sh
   npx wrangler secret put LINE_CHANNEL_SECRET
   npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
   npx wrangler secret put AGENT_SHARED_SECRET
   npx wrangler secret put OWNER_USER_ID
   ```

   | Secret | 貼什麼 |
   |---|---|
   | `LINE_CHANNEL_SECRET` | 第 2 步的 Channel secret |
   | `LINE_CHANNEL_ACCESS_TOKEN` | 第 2 步的 Channel access token |
   | `AGENT_SHARED_SECRET` | 第 3 步生成的那串 |
   | `OWNER_USER_ID` | 第 2 步的 Your user ID |

   前三個缺任何一個，bridge 對所有請求都回 HTTP 500。`OWNER_USER_ID` 沒設的話服務能啟動，但私訊與綁定指令全部會被忽略，所以這份教學把它當必填。

   確認四個名稱都在：

   ```sh
   npx wrangler secret list
   ```

### 5. 設定 agent 端並確認連得上（驗收一）

agent 端只需要兩個值：Worker URL 與共享密鑰。把範例檔複製成 `.env`：

```sh
cp .env.example .env
```

用文字編輯器打開 `bridge/.env`，把兩行換成你的值：

```sh
BRIDGE_URL=https://line-agent-bridge.YOUR-SUBDOMAIN.workers.dev
AGENT_SHARED_SECRET=REPLACE_WITH_YOUR_SHARED_SECRET
```

`BRIDGE_URL` 只填到 `.workers.dev` 為止，後面不加 `/webhook`，也不加斜線。`.env` 已列在 `.gitignore`，不會被 commit。

檢查連線：

```sh
node --env-file=.env agent/echo-agent.mjs --check
```

看到下面這行就是通過。它代表 Worker、三個 secret、共享密鑰都正確（bridge 的 `/agent/quota` 回了 HTTP 200）：

```
connected to https://line-agent-bridge.YOUR-SUBDOMAIN.workers.dev (this month: 0 replies, 0 push points)
```

失敗時，程式會印出 HTTP 狀態碼與下一步該檢查什麼。

### 6. 在 LINE 後台接上 webhook（驗收二）

在 [LINE Developers Console](https://developers.line.biz/console/) 你的 channel 的 **Messaging API** 分頁：

1. **Webhook URL** 按 **Edit**，填入 Worker URL 加上 `/webhook`，按 **Update**：

   ```
   https://line-agent-bridge.YOUR-SUBDOMAIN.workers.dev/webhook
   ```

   結尾必須剛好是 `/webhook`，後面不能再有斜線。

2. 按 **Verify**。要看到 **Success**。
3. 打開 **Use webhook**。
4. **Allow bot to join group chats** 按 **Edit**，改成允許加入群組。這個設定預設是關的，不開的話 bot 進不了群組。
5. **Auto-reply messages** 按 **Edit**，會跳到 Official Account Manager 的回應設定。把 **自動回應訊息** 關掉，**Webhook** 保持開啟。不關的話，LINE 會搶在你的 bot 之前回一句罐頭訊息。**加入好友的歡迎訊息（Greeting messages）** 可以留著，也可以關。

Verify 成功只證明網址與 Channel secret 正確。access token、owner、agent 對不對，要靠後面三步確認。

### 7. 加好友並私訊測試（驗收三）

1. 在 **Messaging API** 分頁找到 bot 的 **QR code**，用你自己的 LINE 掃描並加好友。要用第 2 步那個 user ID 所屬的 LINE 帳號。
2. 私訊 bot：`現在幾點`
3. bot 回 `現在是 HH:MM（台北時間）` 就通過了。

這個答案是 bridge 自己回的，不經過 agent。收到它代表 access token 與 owner ID 都正確。

### 8. 啟動 echo agent（驗收四）

```sh
node --env-file=.env agent/echo-agent.mjs
```

看到這兩行就是在等訊息了：

```
connected to https://line-agent-bridge.YOUR-SUBDOMAIN.workers.dev (this month: 1 replies, 0 push points)
waiting for LINE messages. Press Ctrl+C to stop.
```

現在私訊 bot：`測試 123`

bot 回 `echo: 測試 123`，終端機出現 `message ... (direct message): replied`，整條路就通了：LINE → bridge → 你的電腦 → bridge → LINE。

這個視窗要一直開著。關掉視窗、電腦睡眠或斷網，bot 就只剩下回時間與忙線通知的能力。

### 9. 群組綁定（驗收五）

1. 開一個新的 LINE 群組，把 bot 邀進來。一個群組只能有一個官方帳號，所以用沒有其他 bot 的群組測試。
2. 你（owner）在群組裡傳：`小幫手 綁定群組`
3. bot 回 `已綁定，這個群組可以呼叫我了。以關鍵字開頭或 @ 提及我即可。`
4. 群組裡任何人傳：`小幫手 測試 456`
5. bot 回 `echo: 小幫手 測試 456`

群組裡只有以 `小幫手` 開頭或 @ 提及 bot 的訊息才會交給 agent。要停用某個群組，owner 在群組裡傳 `小幫手 解除綁定`。

bot 一加入新群組就會自動啟用，綁定指令的作用是確認 owner 身分，以及把解除過的群組重新打開。請先讀下面的[隱私預設](#隱私預設)。

### 驗收總表

| # | 做什麼 | 通過的樣子 | 證明了什麼 |
|---|---|---|---|
| 1 | `node --env-file=.env agent/echo-agent.mjs --check` | `connected to ...`（`/agent/quota` 回 HTTP 200） | Worker、三個 secret、共享密鑰 |
| 2 | LINE 後台按 Verify | Success | Webhook URL、Channel secret |
| 3 | owner 私訊 `現在幾點` | 回台北時間 | access token、owner ID |
| 4 | 啟動 echo agent，私訊 `測試 123` | 回 `echo: 測試 123` | 完整的 webhook → pull → reply |
| 5 | 群組傳 `小幫手 綁定群組`，再傳 `小幫手 測試 456` | 回綁定成功，再回 `echo: 小幫手 測試 456` | 群組、owner、關鍵字觸發 |

## 常見錯誤

| 現象或錯誤 | 先檢查 |
|---|---|
| `Cannot find module` | 人是否在 `bridge` 目錄裡。指令都從 `bridge` 執行。 |
| `BRIDGE_URL is not set` | 指令有沒有帶 `--env-file=.env`，`.env` 裡的佔位字換掉了沒。 |
| `Cannot reach the bridge`、`ECONNREFUSED 127.0.0.1:8787` | `BRIDGE_URL` 沒生效或打錯。沒設定時程式會連本機。 |
| `500 bridge not configured: ...` | 訊息列出的 secret 還沒設。用 `npx wrangler secret put <名稱>` 補上。 |
| `401 unauthorized` | `.env` 的 `AGENT_SHARED_SECRET` 與 Cloudflare 上的不同。重新 `secret put` 一次，兩邊貼同一串。 |
| `401 bad signature`、Verify 失敗 | `LINE_CHANNEL_SECRET` 貼錯，或貼成別的 channel 的。 |
| `404 not found` | 網址或路徑錯。Webhook URL 結尾要是 `/webhook`，`BRIDGE_URL` 不能帶路徑。用瀏覽器開首頁看到 404 是正常的。 |
| Verify 成功，但私訊完全沒回應 | 你是不是 owner（`OWNER_USER_ID` 是 `U` 開頭的 Your user ID）；access token 對不對；傳的是不是文字。非 owner 的私訊、貼圖、圖片都會被靜靜忽略。 |
| 回 `reply failed ... reply-failed`，status 401 | `LINE_CHANNEL_ACCESS_TOKEN` 錯或過期。重新 Issue，再 `secret put`。 |
| 問時間會回，一般問題沒反應 | agent 沒在跑。啟動 echo agent。 |
| 終端機印出 JSON，LINE 沒回 | 你跑的是 `pickup.mjs` 而且沒設 `AGENT_WAKE_CMD`。它只會把訊息印出來。改跑 echo agent，或照[命令列 agent](#b-命令列-agent)設定 wake 指令。 |
| bot 回 `忙線中，請稍後再問一次。` | 前一則訊息還沒被回答。bridge 一次只處理一則，全部群組共用。確認 agent 在跑，等 90 秒再試。忙線時的訊息不會排隊，要重傳。 |
| LINE 回了一句不是你寫的罐頭訊息 | 自動回應訊息沒關（第 6 步之 5）。 |
| bot 邀不進群組 | **Allow bot to join group chats** 沒開，或群組裡已有另一個官方帳號。 |
| 群組裡叫 bot 沒反應 | 訊息要以 `小幫手` 開頭或 @ 提及 bot。bot 是在 webhook 開啟之前就進群組的話，owner 傳一次 `小幫手 綁定群組`。 |
| `403 group not enabled` | 群組已解除綁定。owner 傳 `小幫手 綁定群組`。 |
| `409 item expired` | 訊息超過 120 秒沒被回答，已作廢。 |
| `409 already answered` | 同一則回了兩次。是不是開了兩個 agent。 |
| `502 reply-expired` | agent 領到訊息時已超過 50 秒，免費回覆失效。保持 agent 常駐。 |
| `429 would exceed` | push 超過 bridge 的每月 200 點上限。群組 push 一次的點數等於群組人數。 |
| `502 member count unavailable` | bot 已不在該群組，或 access token 有問題。 |
| 同一個 join 或 leave 一直重複出現 | 自己寫的 agent 沒有 ack。join 與 leave 不能 reply，必須 ack。 |
| 改了 `INITIAL_CONFIG` 沒變化 | 它只在第一次有效。之後的群組設定存在 bridge 裡，用 `PUT /agent/groups/:id` 改。 |

## 隱私預設

把 bot 放進有其他人的群組之前，先知道這幾件事：

- **新群組自動啟用。** bot 被邀進一個沒見過的群組時，該群組立刻是啟用狀態，不需要 owner 核准。只有被 owner 解除綁定過的群組，重新加入後才維持停用。
- **啟用的群組會記錄對話。** 群組一啟用，裡面每一則文字訊息都會存進 bridge，包含沒有叫 bot 的訊息。每個群組保留最近 200 則。有人叫 bot 時，其中最新的 50 則會連同那則訊息一起交給 agent，讓 agent 看得懂前後文。owner 的私訊也是同樣處理。圖片、貼圖等非文字訊息不會記錄。
- **怎麼關。** owner 在群組裡傳 `小幫手 解除綁定`。從那一刻起，bridge 不再記錄該群組的訊息，也不再把訊息交給 agent。要重新開啟就傳 `小幫手 綁定群組`。不想讓 bot 再被拉進新群組，就把 LINE 後台的 **Allow bot to join group chats** 關掉。
- **資料保留多久。**
  - 對話上下文沒有時間期限，只有則數上限：每個群組 200 則，新的進來才把最舊的擠掉。解除綁定會停止記錄，但不會刪除已經存下的內容。
  - 交給 agent 處理過的每一則訊息，bridge 會留一份處理紀錄（含原文），目前沒有到期時間。
  - agent 上傳的圖片與影音保留 7 天。這些檔案的網址是公開的，拿到網址的人在這 7 天內都能打開。
  - 目前沒有單獨清除某個群組資料的指令。要清空全部資料，只能刪除整個 Worker（`npx wrangler delete`），群組綁定與用量計數也會一起消失，而且無法復原。
- **agent 端也會留下資料。** echo agent 的終端機輸出不含訊息內容。`pickup.mjs` 沒設 `AGENT_WAKE_CMD` 時會把完整訊息印到終端機。你自己的 agent 與 AI 供應商怎麼保存對話，由你決定並負責。

建議先在只有你自己的測試群組完成驗收，放進真實群組之前先告知成員。

## 接上你自己的 AI

依照[設計原則](#設計原則agent-無關)，bridge 不管 agent 是什麼。下面先說明 agent 要遵守的協定，再給三個可以直接執行的範例。三個範例用的是同一組路由，差別只在「回答從哪裡來」。

| 範例 | 檔案 | 回答從哪裡來 | 適合 |
|---|---|---|---|
| [(a) 最小 Python agent](#a-最小-python-agent) | `bridge/agent/examples/minimal-agent.py` | 你填進 `ask_model()` 的任何模型 API | 用任何語言自己寫輪詢 |
| [(b) 命令列 agent](#b-命令列-agent) | `bridge/agent/examples/cli-agent.sh` | 任何讀 stdin、寫 stdout 的指令 | 已經有一支 CLI agent 或 script |
| [(c) echo agent](#c-echo-agent不用-ai-的基準) | `bridge/agent/echo-agent.mjs` | 原話照回，不用 AI | 驗證線路、當作比較基準 |

### 協定

一個 agent 要做三件事：

1. **領訊息**：`GET /agent/pull?wait=25000`，帶 `Authorization: Bearer <AGENT_SHARED_SECRET>`。回應長這樣（節錄主要欄位）：

   ```json
   {
     "now": 1700000000500,
     "items": [
       {
         "id": "01EXAMPLEWEBHOOKEVENTID",
         "kind": "message",
         "text": "小幫手 測試 456",
         "source": { "type": "group", "groupId": "C0000000000000000000000000000000", "userId": "U0000000000000000000000000000000" },
         "triggeredBy": "keyword",
         "receivedAt": 1700000000000,
         "replyDeadline": 1700000050000,
         "deadline": 1700000120000,
         "ageMs": 500,
         "context": [{ "userId": "U0000000000000000000000000000000", "text": "前一則訊息", "timestamp": 1699999990000, "messageId": "100000000000000001" }],
         "tasks": []
       }
     ]
   }
   ```

   回覆時只需要 `id`。`text` 是原文，包含開頭的關鍵字或 @ 提及。領取會把訊息租給你 40 秒，沒處理完會再發一次，所以不要為了「看看」而手動呼叫 pull。

2. **依 `kind` 分流**：
   - `message`：`POST /agent/reply`，內容 `{"id": "<item.id>", "messages": [{"type": "text", "text": "回答"}]}`。`messages` 放 1 到 5 則 LINE 訊息物件。
   - `join`、`leave`：`POST /agent/ack`，內容 `{"id": "<item.id>"}`。它們不能 reply，不 ack 就會一直重發。

3. **注意時間**：訊息送出後 50 秒內 reply 不消耗則數。超過 50 秒，reply 會失敗，除非你帶 `"allowPush": true` 改用 push（消耗則數）。超過 120 秒，該則訊息作廢。模型需要想比較久時，先送一則 `"interim": true` 的「處理中」，結果再用 push 帶 `id` 補上。

你的程式印在終端機的文字不會自動送到 LINE，一定要呼叫 reply。

### (a) 最小 Python agent

自己寫輪詢的最小形狀：pull、問模型、reply。只用 Python 3 標準函式庫，不必安裝套件。換成別的語言時，照同樣三步寫即可。

```python
#!/usr/bin/env python3
"""Minimal agent for the bridge: pull, ask a model, reply. Standard library only.

    BRIDGE_URL=... AGENT_SHARED_SECRET=... python3 agent/examples/minimal-agent.py

Replace ask_model() with a call to whatever answers the question.
"""
import json
import os
import time
import urllib.error
import urllib.request

BRIDGE_URL = os.environ["BRIDGE_URL"].rstrip("/")
SECRET = os.environ["AGENT_SHARED_SECRET"]


def call(method, path, body=None):
    request = urllib.request.Request(
        BRIDGE_URL + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={
            "Authorization": f"Bearer {SECRET}",
            "Content-Type": "application/json",
            "User-Agent": "line-agent-example",
        },
    )
    with urllib.request.urlopen(request, timeout=40) as response:
        return json.load(response)


def ask_model(item):
    # Placeholder. Send item["text"] (and item["context"] for earlier messages) to any
    # model API, local model, or other program, and return its answer as a string.
    # For an HTTP API this is usually one POST with YOUR_MODEL_API_KEY in a header.
    return f"(model placeholder) {item['text']}"


def handle(item):
    if item["kind"] != "message":
        call("POST", "/agent/ack", {"id": item["id"]})  # join and leave cannot be replied to
        return
    answer = ask_model(item)[:5000]  # LINE text limit
    call("POST", "/agent/reply", {"id": item["id"], "messages": [{"type": "text", "text": answer}]})


while True:
    try:
        items = call("GET", "/agent/pull?wait=25000")["items"]
    except (urllib.error.URLError, TimeoutError) as err:
        print("pull failed:", err, flush=True)
        time.sleep(3)
        continue
    for item in items:
        try:
            handle(item)
            print(item["kind"], item["id"], "done", flush=True)
        except (urllib.error.URLError, TimeoutError) as err:
            print(item["kind"], item["id"], "failed:", err, flush=True)
```

`ask_model()` 是佔位。把它換成對你的模型的呼叫：雲端 API、本機模型的 HTTP 端點，或任何函式。模型的 API key 放在你自己的環境變數（上面寫成 `YOUR_MODEL_API_KEY`），bridge 不會碰到它。

Python 不讀 `--env-file`，所以先把 `.env` 的兩個值載入環境再執行（macOS、Linux、WSL）：

```sh
set -a; . ./.env; set +a
python3 agent/examples/minimal-agent.py
```

沒改 `ask_model()` 之前，私訊 bot `測試 123`，它會回 `(model placeholder) 測試 123`。

### (b) 命令列 agent

已經有一支命令列程式會回答問題時，不必寫輪詢。`pickup.mjs` 負責領訊息，每領到一則就執行一次 `AGENT_WAKE_CMD`，把那則訊息的 JSON 從 stdin 餵進去。`AGENT_WAKE_CMD` 可以是任何 shell 指令。

`cli-agent.sh` 是一支現成的 wake 指令。它取出訊息文字交給 `ANSWER_CMD`，再把 `ANSWER_CMD` 印出的內容用 `reply.mjs` 送回 LINE：

```sh
#!/bin/sh
# Wake command for pickup.mjs. It turns any command-line program into an agent.
#
#   AGENT_WAKE_CMD='sh agent/examples/cli-agent.sh' ANSWER_CMD='YOUR_AGENT_CLI' \
#     node --env-file=.env agent/pickup.mjs
#
# pickup.mjs runs this script once for each item, with the item as JSON on stdin.
# ANSWER_CMD is any shell command that reads the question on stdin and prints the answer.
set -eu
here=$(dirname "$0")
item=$(cat)
field() { printf '%s' "$item" | node -pe "JSON.parse(require('fs').readFileSync(0, 'utf8')).$1 ?? ''"; }
id=$(field id)
kind=$(field kind)

# join and leave cannot be replied to. Acknowledge them so they leave the queue.
if [ "$kind" != message ]; then
  exec node "$here/../reply.mjs" "$id" --ack "$kind"
fi

answer=$(field text | sh -c "$ANSWER_CMD")
exec node "$here/../reply.mjs" "$id" "$answer"
```

啟動時把 `YOUR_AGENT_CLI` 換成你的指令。這個指令要從 stdin 讀問題，把回答印到 stdout：

```sh
AGENT_WAKE_CMD='sh agent/examples/cli-agent.sh' ANSWER_CMD='YOUR_AGENT_CLI' \
  node --env-file=.env agent/pickup.mjs
```

先不接任何 agent 試一次，可以用 `ANSWER_CMD='tr a-z A-Z'`，bot 會把英文字母轉成大寫回覆。

要自己處理整個 JSON（例如把 `context` 也交給 agent），就把 `AGENT_WAKE_CMD` 換成你自己的指令，在裡面用 `reply.mjs` 回覆或結束一則訊息：

```sh
AGENT_WAKE_CMD='YOUR_COMMAND' node --env-file=.env agent/pickup.mjs

node --env-file=.env agent/reply.mjs ITEM_ID "回答的文字"
node --env-file=.env agent/reply.mjs ITEM_ID --ack "不回覆的原因"
```

`YOUR_COMMAND` 與 `ITEM_ID` 是佔位字。`pickup.mjs` 的環境變數會傳給 wake 指令，所以由它啟動的 `reply.mjs` 不必再帶 `--env-file`。`變數=值 指令` 的寫法與 `cli-agent.sh` 只適用 macOS、Linux、WSL。

### (c) echo agent：不用 AI 的基準

`bridge/agent/echo-agent.mjs` 就是 Quick Start 第 8 步跑的那支。它把收到的話原樣回覆，不呼叫任何模型：

```sh
node --env-file=.env agent/echo-agent.mjs
```

它有兩個用途：

- **基準。** bot 沒回應時，先停掉你的 agent，改跑 echo agent。echo 有回，問題就在你的 agent 或模型那一端；echo 也沒回，問題在 bridge 或 LINE 設定。
- **Node.js 範本。** 它比 (a) 多了設定檢查與每種錯誤的提示。複製它，把 `answer()` 換成對你的模型的呼叫，其他照舊。

---

以下是參考資料（英文）。

## Features

- **Agent-agnostic.** The bridge holds no model, vendor SDK, or AI key. An agent is any program that calls the `/agent/*` routes over HTTP with the shared secret.
- **Mention and keyword triggers.** In an enabled group, a message reaches the agent when it @-mentions the bot or starts with a trigger keyword. The default keyword is `小幫手`. Set `TRIGGER_KEYWORDS` to change the list. The bind and unbind commands always use `小幫手`. A group set to `trigger: "all"` forwards every text message.
- **Owner bind commands.** The owner sends `小幫手 綁定群組` in a group to enable it and `小幫手 解除綁定` to disable it. The bridge ignores these commands from anyone else. A group the bot joins starts enabled. A group the owner has unbound stays disabled, even if the bot joins it again.
- **Owner 1:1.** Direct messages reach the agent only when they come from the owner.
- **Fast lane.** The bridge answers simple time and date questions itself, in Taipei time, without waking the agent.
- **Busy lock.** While one message is queued or in progress, the bridge answers new ones with a short busy reply and does not queue them. The lock covers every group and the owner's direct messages together.
- **Group context.** Each pulled message carries the recent text messages from the same group, oldest first, including what the bot itself sent (`userId: "bot"`). Images, videos and audio sent there are downloaded from LINE and hosted like `/agent/media` files; each becomes a context entry with `type` (`image` / `video` / `audio`) and `imageUrl` or `mediaUrl`, or a `null` URL with `skipped` (`too_large`, `download_failed`, `unsupported_type`). A media message never triggers the agent. When a message quotes an image, the item carries `quotedImageUrl`. `LINE_DATA_API_BASE` overrides the download host (default `https://api-data.line.me`).
- **Task tracking.** The agent creates and updates tasks for each group. Open tasks ride along with each pulled message.
- **Proactive push.** The agent can push to an enabled group or to the owner. The bridge counts push cost by member count against a monthly limit of 200 and refuses a push that would exceed it.
- **Reply first.** Answers use the reply token for the first 50 seconds, which costs no message quota. After that the bridge falls back to a push, which does cost quota, only when the agent asks for it. An answer quotes the message it replies to when its first message is a text or sticker.
- **Interim reply.** For slow work the agent sends a "working on it" reply with `interim: true`. The reply goes out, and the item stays open with status `replied_interim`. The result then follows as a push with the item `id`, which quotes the original message and completes the item. An interim item is not delivered again, does not hold the busy lock, and no longer expires. An ack also completes it.
- **Item deadline.** A message item not answered within 120 seconds of arrival is marked expired. The bridge refuses a reply, ack, or push for an expired item. It only marks and refuses. It sends no LINE message on expiry. Join and leave items never expire. Pulled items carry `deadline` and `ageMs`.
- **Queue safety.** The bridge verifies the LINE signature, drops redelivered events, and leases each item for 40 seconds so an unanswered one is delivered again.

## Layout

| Path | Purpose |
|---|---|
| `bridge/src/core.mjs` | Filtering, queue logic, and HTTP routes. Web-standard APIs only. |
| `bridge/src/worker.mjs` | Cloudflare Workers entry |
| `bridge/src/store-durable.mjs` | The Durable Object store, taking a storage object so tests can fake it |
| `bridge/src/node-server.mjs` | The same bridge on plain Node, with an in-memory store |
| `bridge/agent/echo-agent.mjs` | A complete example agent that needs no AI key. It replies `echo: <text>` and acks join and leave |
| `bridge/agent/examples/minimal-agent.py` | A minimal Python agent with a placeholder for any model call |
| `bridge/agent/examples/cli-agent.sh` | A wake command for `pickup.mjs` that answers with the output of any command-line program |
| `bridge/agent/pickup.mjs` | Agent-side client that long-polls and runs a command for each item |
| `bridge/agent/reply.mjs` | Agent-side CLI to reply, acknowledge, or push |
| `bridge/.env.example` | Template for the agent-side settings |
| `bridge/test/` | Tests and a latency script |

## Environment variables

Bridge. Set each secret with `npx wrangler secret put <NAME>`, and each var under `[vars]` in `bridge/wrangler.toml`.

| Name | Kind | Required | Purpose |
|---|---|---|---|
| `LINE_CHANNEL_SECRET` | secret | yes | Verifies the webhook signature |
| `LINE_CHANNEL_ACCESS_TOKEN` | secret | yes | Calls the LINE reply and push APIs |
| `AGENT_SHARED_SECRET` | secret | yes | Bearer token for every `/agent/*` route |
| `OWNER_USER_ID` | secret or var | for the Quick Start | LINE user ID of the owner. Overrides `ownerUserId` in the stored config. Without an owner the bridge starts, but ignores every direct message and bind command. |
| `TRIGGER_KEYWORDS` | var | no | Comma-separated trigger keywords. Default `小幫手`. |
| `PUBLIC_BASE_URL` | var | no | Origin used in hosted file URLs, for example `https://line-agent-bridge.YOUR-SUBDOMAIN.workers.dev`. Default is the origin of the upload request. LINE fetches files over HTTPS only. |
| `INITIAL_CONFIG` | var | no | JSON config used until the first change is stored. Later edits have no effect. `bridge/config.example.json` shows the shape. The Worker does not read that file. |
| `MOCK_MODE` | var | no | `1` accepts placeholder secrets. For local tests only. |

The bridge answers every request with HTTP 500 while a required secret is missing.

Agent side (`echo-agent.mjs`, `pickup.mjs`, and `reply.mjs`). Put them in `bridge/.env` and start Node with `--env-file=.env`.

| Name | Default | Purpose |
|---|---|---|
| `BRIDGE_URL` | `http://127.0.0.1:8787` | Root URL of the bridge. `echo-agent.mjs` has no default and refuses to start without it. |
| `AGENT_SHARED_SECRET` | a placeholder that only a `MOCK_MODE=1` bridge accepts | Same value as the bridge secret. `echo-agent.mjs` refuses to start without it. |
| `AGENT_WAKE_CMD` | `cat` | `pickup.mjs` only. Shell command run once for each item, with the item as JSON on stdin. The default prints the item and sends nothing to LINE. |
| `PULL_WAIT_MS` | `25000` | `pickup.mjs` only. Long-poll hold time. `0` switches to short polling. Set `PULL_INTERVAL_MS` with it, or the client polls without a pause. |
| `PULL_INTERVAL_MS` | `0` | `pickup.mjs` only. Pause between empty short polls |
| `PICKUP_LOG` | `./pickup.log.jsonl` | `pickup.mjs` only. Timing log |

The Node server also reads `PORT` (default `8787`) and `LINE_API_BASE`.

## Routes

`POST /webhook` takes LINE events and checks `X-Line-Signature`. `GET /img/:id` and `GET /media/:id` are public. Every other route needs `Authorization: Bearer <AGENT_SHARED_SECRET>`. Any other path answers 404, including `/`.

| Route | Purpose |
|---|---|
| `GET /agent/pull?wait=<ms>&max=<n>` | Long-poll and lease queued items. Each item has `deadline`, `replyDeadline`, and `ageMs` |
| `POST /agent/reply` | Answer an item: `{id, messages, allowPush?, interim?}`. `interim: true` sends the reply and keeps the item open for a later push with `id` |
| `POST /agent/ack` | Finish an item without answering: `{id, note?}` |
| `POST /agent/push` | Push: `{groupId or userId, messages, id?}`. With `id`, the push answers that item and is refused once the item is done or expired |
| `GET /agent/items/:id` | Lifecycle of one item: `status` is `queued`, `leased`, `replied_interim`, `replied`, `pushed`, `acked`, or `expired` |
| `GET /agent/groups` | List group configs |
| `PUT /agent/groups/:id` | Update a group: `{enabled?, trigger?, features?, note?}` |
| `POST /agent/tasks` | Create a task: `{groupId, title, status?, note?}` |
| `PUT /agent/tasks/:id` | Update a task: `{status?, note?, title?}` |
| `GET /agent/tasks?groupId=<id>` | List open tasks |
| `GET /agent/quota` | Reply and push counters for the month, as counted by the bridge |
| `POST /agent/images` | Host an image: `{contentType, dataBase64}` returns 201 `{id, url, expiresAt}`. Accepts `image/jpeg` and `image/png` (415 otherwise) up to 5 MB decoded (413 beyond). The bytes must match the declared type (400 otherwise) |
| `GET /img/:id` | Public. Returns the image bytes with their content type. 404 once the image is 7 days old |
| `POST /agent/media` | Host an image, video, or audio file. Same body and answer as `/agent/images`, with the URL under `/media/`. Accepts `image/jpeg`, `image/png`, `video/mp4`, `audio/mp4`, `audio/mpeg`, and `audio/x-m4a` up to 20 MB decoded |
| `GET /media/:id` | Public. Same as `/img/:id`. Both paths serve any hosted file and answer `Range` requests with 206 |

## Sending an image

A LINE image message needs public HTTPS URLs, so the bridge hosts the file. Run the commands in this section and the next from the `bridge` directory. Replace each upper-case word with your own value. An option in square brackets is optional. Leave the brackets out.

```sh
node --env-file=.env agent/reply.mjs --push-image-to GROUP_OR_USER_ID FILE [--preview FILE] [--item ITEM_ID]
```

The command uploads the JPEG or PNG file and pushes it as an image message. The push costs quota like any other push. With `--item`, the push answers that item under the usual rules. An image message carries no quote, because LINE accepts a quote token only on text and sticker messages.

LINE limits the preview image to 1 MB. For a larger file, pass `--preview` with a smaller JPEG or PNG. Without it, the command refuses the file and sends nothing.

The bridge keeps a hosted file for 7 days. It deletes expired files when the next file is uploaded.

## Sending a video or audio file

```sh
node --env-file=.env agent/reply.mjs --push-video-to GROUP_OR_USER_ID MP4_FILE [--preview JPG_FILE] [--item ITEM_ID]
node --env-file=.env agent/reply.mjs --push-audio-to GROUP_OR_USER_ID M4A_FILE --duration MILLISECONDS [--item ITEM_ID]
```

Each command uploads the file through `POST /agent/media` and pushes one message. The file limit is 20 MB. `--item` works as it does for an image.

A LINE video message needs a preview image. Pass `--preview` with a JPEG or PNG of at most 1 MB. Without it, the command uploads a built-in placeholder picture.

A LINE audio message needs its length. `--duration` is that length in milliseconds, a positive whole number. LINE shows the number as given and does not measure the file. The audio file is M4A or MP3.

LINE has no message type for other files, such as PDF or ZIP. To share one, push a text or Flex message that carries a download link.

## Local run and tests

Run these from the `bridge` directory.

```sh
npm test             # test suite against an in-process bridge and a mock LINE API
npm run latency      # webhook-to-pickup latency on loopback
MOCK_MODE=1 npm start
```

`npm test` ends with `pass` equal to `tests` and `fail 0`. It needs no account and sends nothing to LINE.

`MOCK_MODE=1 npm start` runs the bridge on `127.0.0.1:8787` with placeholder secrets and an in-memory store, so a restart clears everything. LINE cannot reach this address. It is for trying the `/agent/*` routes by hand, not for a real bot.

## Migrating an existing deployment

Earlier revisions used a different Worker name, shared-secret name, and route prefix. The code no longer accepts the old names. An existing deployment needs these changes together with the new code.

1. **Secret.** Create `AGENT_SHARED_SECRET` with `wrangler secret put`. The bridge returns HTTP 500 until it exists. Delete the old shared secret afterward.
2. **Callers.** Change every caller to the `/agent/*` routes, and set `AGENT_SHARED_SECRET` and `AGENT_WAKE_CMD` in the environment of the pickup and reply clients. The clients now live in `bridge/agent/`, so update any path that starts them.
3. **Worker name.** `wrangler.toml` now names the Worker `line-agent-bridge`. A deploy under a new name creates a new Worker with a new URL and an empty Durable Object. Group bindings, tasks, and quota counters stay with the old Worker. Either keep the old name in `wrangler.toml`, or deploy the new Worker, set its secrets, point the LINE webhook URL and `BRIDGE_URL` at it, bind each group again, and then delete the old Worker.
4. **Trigger keywords.** The default list holds only `小幫手`. To keep another keyword, add it to `TRIGGER_KEYWORDS`.
