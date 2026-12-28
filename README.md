# LINE agent bridge

A webhook bridge for the LINE Messaging API. It runs on Cloudflare Workers with one Durable Object as a queue. LINE posts events to the bridge. Your agent pulls them over outbound HTTPS and posts answers back, so the agent host needs no inbound port.

The bridge holds the LINE credentials. The agent holds one shared secret. The bridge never writes an answer of its own, apart from the fixed replies listed under Features.

```
LINE  --webhook-->  bridge (Worker + Durable Object queue)  <--long-poll--  agent
LINE  <--reply/push--  bridge  <--POST /agent/reply--  agent
```

## Features

- **Mention and keyword triggers.** In an enabled group, a message reaches the agent when it @-mentions the bot or starts with a trigger keyword. The default keyword is `小幫手`. Set `TRIGGER_KEYWORDS` to change the list. A group set to `trigger: "all"` forwards every text message.
- **Owner bind commands.** The owner sends `小幫手 綁定群組` in a group to enable it and `小幫手 解除綁定` to disable it. The bridge ignores these commands from anyone else. A group the bot joins starts enabled. A group the owner has unbound stays disabled, even if the bot joins it again.
- **Owner 1:1.** Direct messages reach the agent only when they come from the owner.
- **Fast lane.** The bridge answers simple time and date questions itself, without waking the agent.
- **Busy lock.** While one message is queued or in progress, the bridge answers new ones with a short busy reply.
- **Group context.** Each pulled message carries the recent text messages from the same group, oldest first, including what the bot itself sent (`userId: "bot"`).
- **Task tracking.** The agent creates and updates tasks for each group. Open tasks ride along with each pulled message.
- **Proactive push.** The agent can push to an enabled group or to the owner. The bridge counts push cost by member count against a monthly limit and refuses a push that would exceed it.
- **Reply first.** Answers use the free reply token while it is valid. The bridge falls back to a paid push only when the agent asks for it. Each answer quotes the message it replies to, so simultaneous requests stay attributable.
- **Interim reply.** For slow work the agent sends a "working on it" reply with `interim: true`. The reply goes out, and the item stays open with status `replied_interim`. The result then follows as a push with the item `id`, which quotes the original message and completes the item. An interim item is not delivered again, does not hold the busy lock, and no longer expires. An ack also completes it.
- **Item deadline.** A message item not answered within 120 seconds of arrival is marked expired. The bridge refuses a reply, ack, or push for an expired item. It only marks and refuses. It sends no LINE message on expiry. Join and leave items never expire. Pulled items carry `deadline` and `ageMs`.
- **Queue safety.** The bridge verifies the LINE signature, drops redelivered events, and leases each item so an unanswered one is delivered again.

## Layout

| Path | Purpose |
|---|---|
| `bridge/src/core.mjs` | Filtering, queue logic, and HTTP routes. Web-standard APIs only. |
| `bridge/src/worker.mjs` | Cloudflare Workers entry |
| `bridge/src/store-durable.mjs` | The Durable Object store, taking a storage object so tests can fake it |
| `bridge/src/node-server.mjs` | The same bridge on plain Node, with an in-memory store |
| `bridge/agent/pickup.mjs` | Agent-side client that long-polls and runs a command for each item |
| `bridge/agent/reply.mjs` | Agent-side CLI to reply, acknowledge, or push |
| `bridge/test/` | Tests and a latency script |

## Deploy

You need a Cloudflare account, Node 22 or later, and a LINE Messaging API channel.

1. Log in to Cloudflare.

   ```sh
   cd bridge
   npx wrangler login
   ```

2. Set the three secrets. Generate a long random value for `AGENT_SHARED_SECRET`.

   ```sh
   npx wrangler secret put LINE_CHANNEL_SECRET
   npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
   npx wrangler secret put AGENT_SHARED_SECRET
   ```

3. Set the owner. `OWNER_USER_ID` is the LINE user ID of the one person allowed to bind groups and to message the bot directly.

   ```sh
   npx wrangler secret put OWNER_USER_ID
   ```

4. Deploy.

   ```sh
   npx wrangler deploy
   ```

5. In the LINE Developers Console, set the webhook URL to `https://<worker-name>.<your-subdomain>.workers.dev/webhook` and turn on webhooks. Allow the bot to join group chats, and turn off the built-in auto-reply.

6. Start the pickup client on the agent host.

   ```sh
   BRIDGE_URL=https://<worker-name>.<your-subdomain>.workers.dev \
   AGENT_SHARED_SECRET=<shared-secret> \
   AGENT_WAKE_CMD='<command that reads one item as JSON on stdin>' \
   node bridge/agent/pickup.mjs
   ```

7. Invite the bot to a group. As the owner, send `小幫手 綁定群組` in that group.

## Environment variables

Bridge:

| Name | Kind | Required | Purpose |
|---|---|---|---|
| `LINE_CHANNEL_SECRET` | secret | yes | Verifies the webhook signature |
| `LINE_CHANNEL_ACCESS_TOKEN` | secret | yes | Calls the LINE reply and push APIs |
| `AGENT_SHARED_SECRET` | secret | yes | Bearer token for every `/agent/*` route |
| `OWNER_USER_ID` | secret or var | no | LINE user ID of the owner. Overrides `ownerUserId` in the stored config. |
| `TRIGGER_KEYWORDS` | var | no | Comma-separated trigger keywords. Default `小幫手`. |
| `PUBLIC_BASE_URL` | var | no | Origin used in hosted image URLs, for example `https://jarvis-line-bridge.bzh889.workers.dev`. Default is the origin of the upload request. LINE fetches images over HTTPS only. |
| `INITIAL_CONFIG` | var | no | JSON config used until the first change is stored. See `bridge/config.example.json`. |
| `MOCK_MODE` | var | no | `1` accepts placeholder secrets. For local tests only. |

The bridge answers every request with HTTP 500 while a required secret is missing.

Agent side (`pickup.mjs` and `reply.mjs`):

| Name | Default | Purpose |
|---|---|---|
| `BRIDGE_URL` | `http://127.0.0.1:8787` | Base URL of the bridge |
| `AGENT_SHARED_SECRET` | none | Same value as the bridge secret |
| `AGENT_WAKE_CMD` | `cat` | Shell command run once for each item, with the item as JSON on stdin |
| `PULL_WAIT_MS` | `25000` | Long-poll hold time. `0` switches to short polling. |
| `PULL_INTERVAL_MS` | `0` | Pause between empty short polls |
| `PICKUP_LOG` | `./pickup.log.jsonl` | Timing log |

The Node server also reads `PORT` (default `8787`) and `LINE_API_BASE`.

## Routes

`POST /webhook` takes LINE events and checks `X-Line-Signature`. `GET /img/:id` and `GET /media/:id` are public. Every other route needs `Authorization: Bearer <AGENT_SHARED_SECRET>`.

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
| `GET /agent/quota` | Reply and push counters for the month |
| `POST /agent/images` | Host an image: `{contentType, dataBase64}` returns 201 `{id, url, expiresAt}`. Accepts `image/jpeg` and `image/png` (415 otherwise) up to 5 MB decoded (413 beyond). The bytes must match the declared type (400 otherwise) |
| `GET /img/:id` | Public. Returns the image bytes with their content type. 404 once the image is 7 days old |
| `POST /agent/media` | Host an image, video, or audio file. Same body and answer as `/agent/images`, with the URL under `/media/`. Accepts `image/jpeg`, `image/png`, `video/mp4`, `audio/mp4`, `audio/mpeg`, and `audio/x-m4a` up to 20 MB decoded |
| `GET /media/:id` | Public. Same as `/img/:id`. Both paths serve any hosted file and answer `Range` requests with 206 |

## Sending an image

A LINE image message needs public HTTPS URLs, so the bridge hosts the file.

```sh
node bridge/agent/reply.mjs --push-image-to <groupId|userId> <file> [--preview <file>] [--item <itemId>]
```

The command uploads the JPEG or PNG file and pushes it as an image message. The push costs quota like any other push. With `--item`, the push answers that item under the usual rules. An image message carries no quote, because LINE accepts a quote token only on text and sticker messages.

LINE limits the preview image to 1 MB. For a larger file, pass `--preview` with a smaller JPEG or PNG. Without it, the command refuses the file and sends nothing.

The bridge keeps a hosted file for 7 days. It deletes expired files when the next file is uploaded.

## Sending a video or audio file

```sh
node bridge/agent/reply.mjs --push-video-to <groupId|userId> <mp4 file> [--preview <jpg file>] [--item <itemId>]
node bridge/agent/reply.mjs --push-audio-to <groupId|userId> <m4a file> --duration <ms> [--item <itemId>]
```

Each command uploads the file through `POST /agent/media` and pushes one message. The file limit is 20 MB. `--item` works as it does for an image.

A LINE video message needs a preview image. Pass `--preview` with a JPEG or PNG of at most 1 MB. Without it, the command uploads a built-in placeholder picture.

A LINE audio message needs its length. `--duration` is that length in milliseconds, a positive whole number. LINE shows the number as given and does not measure the file. The audio file is M4A or MP3.

LINE has no message type for other files, such as PDF or ZIP. To share one, push a text or Flex message that carries a download link.

## Local run and tests

```sh
cd bridge
npm test             # test suite against an in-process bridge and a mock LINE API
npm run latency      # webhook-to-pickup latency on loopback
MOCK_MODE=1 npm start
```

## Migrating an existing deployment

Earlier revisions used a different Worker name, shared-secret name, and route prefix. The code no longer accepts the old names. An existing deployment needs these changes together with the new code.

1. **Secret.** Create `AGENT_SHARED_SECRET` with `wrangler secret put`. The bridge returns HTTP 500 until it exists. Delete the old shared secret afterward.
2. **Callers.** Change every caller to the `/agent/*` routes, and set `AGENT_SHARED_SECRET` and `AGENT_WAKE_CMD` in the environment of the pickup and reply clients. The clients now live in `bridge/agent/`, so update any path that starts them.
3. **Worker name.** `wrangler.toml` now names the Worker `line-agent-bridge`. A deploy under a new name creates a new Worker with a new URL and an empty Durable Object. Group bindings, tasks, and quota counters stay with the old Worker. Either keep the old name in `wrangler.toml`, or deploy the new Worker, set its secrets, point the LINE webhook URL and `BRIDGE_URL` at it, bind each group again, and then delete the old Worker.
4. **Trigger keywords.** The default list holds only `小幫手`. To keep another keyword, add it to `TRIGGER_KEYWORDS`.
