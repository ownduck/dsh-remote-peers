# dsh-remote-peers

English | [中文](README.zh-CN.md)

Drive another DeepSeek Harness instance from your own sidebar, over the local network. Community DeepSeek Harness plugin — not an official DeepSeek AI product.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Two things, one plugin, no changes to DSH itself:

1. This machine publishes its capabilities as an HTTP gateway whose listening port is derived from the machine's own virtual address (see the port table below).
2. Your desktop grows a **Remote peers** panel: paste the peer's **connection code** to join the same virtual network and you get that peer's sessions, grouped by *their* workspaces — read history, send messages with streaming replies, answer approvals, preview and download files.

The peer does not need a separate API. The gateway dispatches requests into the peer's own `/api` channel as that machine's operator peer (`connection.createSharedFetchHandler('/api')`), so the peer exposes exactly what its desktop exposes.

## Install

Requires DSH with the `dsh` CLI (`desktop` or `web`).

```powershell
dsh plugin --profile desktop add dsh-remote-peers
# or: dsh plugin --profile web add dsh-remote-peers
# or: dsh plugin --profile desktop add github:ownduck/dsh-remote-peers
```

Restart DSH, then open the **Remote peers** entry in the sidebar.

The package ships `ssh2` and its pure-JS dependencies inside its own `node_modules`, so a pnpm install runs no dependency build scripts and never asks to approve `cpu-features` or `ssh2` (the optional native crypto binding is absent; ssh2 falls back to its JS implementation).

```powershell
dsh plugin --profile desktop remove dsh-remote-peers
```

Both machines run this plugin. On the machine you want to reach, enable the cross-network gateway and send its **connection code** over; on the machine you sit at, paste that code and the peer shows up by itself — address, port and token are all derived from virtual addresses, nothing to type.

## What you can do

- **Sessions**: every session of the peer, grouped by the peer's workspaces, archived ones pushed to the bottom
- **Chat**: read history in pages, send a prompt, watch the reply stream in; thinking rows, code blocks, markdown and file cards follow the host app's look
- **Attachments**: paste files with Ctrl+V or pick them from `+ → 文件`; images arrive as 64×64 thumbnails, every other file as a 240×64 file card. Each draft uploads to the peer as soon as it is picked and is sent with the prompt as a `{ type: 'file', receiptId }` part
- **Approvals and questions**: approve or answer here; the decision is relayed to the peer
- **Files**: preview PDF / Word / Excel / PPT / images / text in the right pane; downloads land in one shared local copy, and *Open*, *Download* and *Show in folder* all reuse it
- **Run state**: a remote session that is still working keeps showing its running state, including after you reopen the panel
- **Cross-network link**: the *跨域网关* card at the top of the panel joins an EasyTier virtual network, so two machines on different networks can reach each other. Enable it on one machine and send its **connection code** to the other; pasting that code there brings it in, and pasting the other machine's code links back the other way. The core runs with `--no-tun` (no admin rights, no virtual adapter) and is a separate step: download it first (~33 MB into `<stateDir>/easytier/`), then enable — or paste the other side's code to join without creating your own network.
  The peer list has no hub and no announcements: every node reads the core's peer table for the network's virtual addresses, and both ports and tokens are derived from them, so all nodes reach the same answer without telling each other anything. This is the only link mode: with the gateway off nothing listens at all (the 连接方式 section of the panel holds just this one card, there is no LAN mode any more).
- **Ports are contract, not negotiation**: everything is indexed by the last octet `X` (0–254) of the virtual address `10.126.126.X`. Each segment is 255 wide with at least 300 between neighbours, and nothing ever falls back or picks a free port — if the port is taken the plugin fails loudly and asks you to free it, because the peer will knock on exactly that number.

  | Port | Purpose |
  | --- | --- |
  | `20000 + own X` | plugin HTTP listener (what a peer knocks on) |
  | `20300 + own X` | node SSH listener |
  | `20600 + own X` | Syncthing sync listener |
  | `20900 + peer X` | local forward to the peer's HTTP (loopback only) |
  | `21200 + peer X` | local forward to the peer's SSH |
  | `21500 + peer X` | local forward to the peer's Syncthing |
  | `21800` / `21810` / `21820` | Syncthing GUI / core RPC / core relay listener (loopback, single ports, not derived) |

- **Pinned peers only in the sidebar**: nothing is added to the left rail by default. Each row in the peer table carries a pin toggle; a pinned peer gets a `远程 · name` entry just below the fixed *本机端* row, and un-pinning removes it again. The pin list lives in the host state directory (`pinned.json`), so it survives restarts.
- **The sidebar follows the peer**: the left rail is always *远程端 → 本机端 → peers*. While a peer page is open, the *workspaces* block is replaced by that peer's session tree (grouped by remote workspace, collapsible, pin/archive, one click opens the session in the main pane); returning to *本机端* or the peer list restores the host's own workspace browser immediately. A switcher at the footer lists the local side plus every peer, pinned or not.

## Security

Two gates, both on the gateway:

| Gate | Default |
| --- | --- |
| Source CIDR allow-list | private ranges only: `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `::1/128` |
| Token | `x-dsh-lan-token` header or `Authorization: Bearer`, compared in fixed time |

The token is neither generated locally nor shown in the panel: it is derived from the network `secret` with HMAC-SHA256 (43 chars), so every node in the network computes the same value. Changing it means changing the secret and rebuilding the whole network — there is no reset, only a new connection code. Anyone holding the code can derive every node's token: the code *is* the admission ticket. The port is open on the interface — on Windows, allow it on *Private* networks when the firewall asks.

The gateway neither exposes DSH's source nor carries any local credential; the token stays inside the peer's Host process and is never handed to a browser.

## Endpoints

Exposed through the gateway (token required):

- `GET /remote-peers/hello` → `{ type, instanceId, port, version }`
- `POST /api/<namespace>/<method>` → the same envelope the desktop browser uses: `{ type: 'client-request', rpcId, method, payload: { args: {...} } }`
- `GET /remote-peers/stream?endpoint=<ns>/<method>&payload=<urlencoded json>` → real SSE, forwarded frame by frame; ends with `event: end`, failures with `event: error`

Local-only routes (the browser talks to its own Host; peer tokens stay there):

- `/remote-peers` RPC: `status`, `peers/list|upsert|remove|ping|sync|note`, `proxy`, `file/size(s)`, `open-local`, `local/copy`, `download/status|save|cancel`, `diag`
- `POST /api/remote-peers/upload?id=<peer>&sessionId=<id>[&name=<name>][&mediaType=<type>]` → the raw request body is streamed to the peer's own `/api/session/uploadFileBinary`; returns that route's `{ ok, value: { receiptId, image | file } }`
- `GET|HEAD /api/remote-peers/file?id=<peer>&path=<absolute path>[&v=<version>][&download=1]`
- `GET /api/remote-peers/export|markdown|stream|call|diag|vendor|office|present-open|changes`

## Known limits

- **Virtual network only.** There is no same-subnet direct path: both machines must first join the same virtual network (own relay, or the other side's connection code), and with the gateway off nothing listens at all.
- **The sidebar workspace is borrowed.** `sidebar.workspaces` is a single slot the host also owns. While a peer page is open the plugin registers a higher-priority occupant there that renders the peer's session tree, and removes it on leaving, so the host's own workspace browser comes back. Inside a peer page the host's *new workspace* is therefore absent, and *view options* becomes the peer-side three: group by, order by, archived filter — remembered locally, kept across peer switches.
- **Peer entries stay flat.** `sidebar.panellist` has no nesting, so peers can only sit in a flat line with *远程端* and *本机端* — no folder-style menu is possible.
- **Attachments stream as bytes.** A picked file leaves the browser as the request body of the local `/api/remote-peers/upload` route and is piped to the peer without base64 expansion, the same path the desktop app takes. Footprint is one in-flight request per file; very large archives still belong to the file *download* path.
- **Preview only, no editing.** Formats mirror the host's renderers (PDF via pdf.js, Office via the peer's `officeKit`).
- **No `Trajectory` tab.** It needs event-level call trees, which this plugin does not reconstruct.
- **`Show in folder` takes about 2 seconds.** Explorer itself takes that long to raise a window, so the button shows a fixed 2-second "Opening…" state instead of polling for the window.

## Development

```powershell
npm install
npm test          # build, then unit tests + self-contained smoke probes (non-zero exit on failure)
npm run build     # src/client.js -> lib/client.js (preview libs stay in vendor/)
npm run probe     # headless render smoke for the panel only
npm run audit     # dead declarations / duplicated blocks in src/client.js
npm run pack      # publish tarball into dist/ (same exclusions as npm publish)
```

`npm test` runs two layers:

- `tests/*.test.mjs` — `node:test` unit tests over the pure faces: gateway derivation (`vipIndex` / `gatewayPortOf` / `sshListenPortOf` / `syncPortOf` / `forwardPortOf` / `sshForwardPortOf` / `syncForwardPortOf` / `gatewayTokenOf`, with pinned vectors so both ends keep agreeing), the vendor asset whitelist (`resolveVendorAsset`), the conversation semantics in `src/conversation.js` (model/permission selection, metric folding, token and cache formatting), and the pack holdout plan.
- `probes/run-all.mjs` — the self-contained smoke probes (no live host, EasyTier kernel or peer needed): render page, session menu, session open, modes, identity, asset route, bundle budget, glyph execution, vendor library loading, queue, stop and the SFTP client path (two plugin instances in one process: one dials the other's node SSH, then lists, stats, downloads, streams, and creates/renames/removes/chunk-writes files over that same connection, checking the per-permission starting roots and the readonly write refusal). Each reports `ok`/`FAIL` per checkpoint and exits non-zero if any fails. Probes that need real machines (`probe-gateway-link`, `probe-live-gateway`, `probe-ssh-link`/`-status`/`-key`/`-embedded`/`-scp`/`-sftp`, `probe-peer-*`, `probe-stream`, `probe-open-cache`, …) stay manual.

`npm pack` / `npm publish` run `prepack`, which builds the client with `--minify` and hides ssh2's optional native pieces (`cpu-features` and its MSVC build tree) plus its `test`/`examples`/docs before the tarball is cut; `postpack` puts them back with `scripts/holdout.mjs`. Without that step npm recurses into `cpu-features` and ships roughly 10 MB of `.pdb`/`.obj` build output.

The preview libraries are not bundled. `lib/client.js` carries only plugin code; `pdf.min.mjs`, `pdf.worker.min.mjs` and `xlsx.full.min.js` live in `vendor/` and are fetched from the plugin's own `/api/remote-peers/asset` route the first time a PDF or spreadsheet preview opens (the pdf.js worker text is fetched the same way and turned into a blob worker). Copy them from `node_modules/pdfjs-dist/build/pdf.min.mjs`, `node_modules/pdfjs-dist/build/pdf.worker.min.mjs` and `node_modules/xlsx/dist/xlsx.full.min.js` when upgrading those dev dependencies — `probes/probe-assets.mjs` checks that every whitelisted asset is served with the byte length on disk.

Layout: `index.mjs` is the Host face (gateway, routes, local copies); `src/client.js` is the Client face (panel UI: state, RPC, layout), with `src/theme.js` (style tokens), `src/icons.js` (inline SVG glyphs), `src/preview.js` (PDF/image/Excel preview), `src/files.js` (the file browser behind both「访问」tabs — the peer page's and the session page's) and `src/conversation.js` (model, usage and process-label helpers) split out; `scripts/build.mjs` bundles the client; `probes/` holds smoke scripts; `vendor/pdfjs` and `vendor/xlsx` carry the assets the preview serves. Deep implementation notes live in [`docs/internals.zh-CN.md`](docs/internals.zh-CN.md) (Chinese).

## License

MIT. Bundled third-party code keeps its own license: pdf.js (`pdfjs-dist`) and SheetJS (`xlsx`) are Apache-2.0.
