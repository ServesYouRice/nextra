<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/brand/nextra-primary-logo.png">
  <img src="public/brand/nextra-primary-logo-light.png" alt="Nextra" width="420">
</picture>

**Self-hosted, low-latency screen sharing from your browser or OBS.**

</div>

---

Vibe coded this into existence because the usual screen sharing apps were either limited or paid. If you notice mistakes or want to contribute, feel free to jump in.

TL;DR: there are 2 host modes:

1. Browser capture: easiest setup, direct from Chrome/Edge, lower requirements.
2. OBS ingest: better scenes, overlays, and hardware encoding.
   - H.264 is the stable default path and keeps relay fallback available.
   - AV1 is available when OBS can set and verify an AV1 encoder, but it is WebRTC-only and requires BYOK TURN.

You can grab a packaged build (Windows x64 or Apple Silicon Mac) from [GitHub Releases](../../releases), run it, and start sharing. The packaged builds already include everything they need (FFmpeg and Cloudflare's `cloudflared`); install OBS only if you want the OBS workflow.

The built-in **Public Link** is meant for sharing with one or two people over the internet. For a bigger audience, run Nextra on a server with a public IP address (see [Internet Sharing](#internet-sharing)).

---

## Features

- **Browser capture** - share your screen directly from Chrome/Edge with system audio
- **OBS streaming** - use OBS Studio as the capture source via WHIP ingest, with auto-configuration over OBS WebSocket
- **AV1 OBS rooms** - try bounded NVIDIA, AMD, and Intel encoder candidates and keep the first one OBS verifies for WebRTC-only playback
- **BYOK TURN for AV1** - room-scoped TURN credentials, optional session-only storage, and optional Cloudflare TURN autofill
- **Up to 4K @ 60 fps** - pick a quality profile; the host page warns when it needs more upload than your link and viewer count allow
- **WebRTC + Relay playback** - viewers use direct WebRTC when they can reach the host, and a relay over the page connection when they cannot (for example, through the public link); AV1 OBS rooms are WebRTC-only
- **iPhone and iPad viewers** - public-link viewers on iOS 17.1+ can watch when the host uses Chrome, Edge, or Brave
- **Self-adjusting relay** - a relay viewer on a slow connection skips ahead instead of being disconnected, and the relay lowers its own bitrate when the host's upload cannot keep up, then raises it again; nothing to configure
- **Personal public sharing** - built-in Cloudflare Quick Tunnel for convenient, best-effort links to one or two viewers; not a production availability contract
- **Remote media control** - viewers can pause/play media on the host machine when enabled by the host
- **Status dashboard** - local server metrics for rooms, WebRTC viewers, relay viewers, WHEP viewers, and runtime counters
- **No accounts or sign-ups** - room-code based access

---

## Quick Start

### Host (Packaged)

Nextra ships packaged builds for Windows x64 (`Nextra.exe`) and Apple Silicon
Macs (`Nextra-macos-arm64`). Both bundle FFmpeg and `cloudflared`, so there is
nothing else to install. Both are unsigned and not notarized (see
[Operations and supported scale](#operations-and-supported-scale)).

#### Windows

1. Download `Nextra.exe` from [GitHub Releases](../../releases).
2. Double-click it. If Windows SmartScreen warns about an unrecognized app, choose
   **More info > Run anyway**. Allow network access if the firewall asks.
3. The host page opens in your browser at `http://127.0.0.1:3000/#host`.

#### macOS (Apple Silicon)

1. Download `Nextra-macos-arm64` from [GitHub Releases](../../releases).
2. Open **Terminal** and run these once. The download arrives without permission
   to run and is blocked by Gatekeeper until you clear its quarantine flag:
   ```bash
   cd ~/Downloads
   chmod +x ./Nextra-macos-arm64
   xattr -dr com.apple.quarantine ./Nextra-macos-arm64
   ```
3. Start it from the same Terminal window, and keep that window open while you
   stream (press **Ctrl+C** to stop Nextra):
   ```bash
   ./Nextra-macos-arm64
   ```
   The first start takes a little longer while the app unpacks itself.
4. The host page opens in your default browser at `http://127.0.0.1:3000/#host`.
   To share your screen, open that address in **Chrome, Edge, or Brave** (Safari
   is not a supported host browser). macOS asks once for **Screen Recording**
   permission for that browser under **System Settings > Privacy & Security**.

To change a setting, put a `.env` file (see [Configuration](#configuration)) in
the folder you start Nextra from; the packaged app reads it on startup.

#### Then, on either platform

1. Click **Start Sharing** for browser capture, or enable **Use OBS (WHIP ingest)** first if you want OBS mode.
2. Send viewers the **Public Link** for internet viewing, or the **Local Link** / room code for viewers on the same network.
3. Only one copy of Nextra can run at a time, because it uses port 3000. Stop the old one before starting a new version.

### Host (From Source)

```bash
git clone <repo-url>
cd nextra
npm install
npm run build        # build the client (required before npm start)
npm start
```

Open `http://127.0.0.1:3000/#host` and choose either browser capture or OBS mode.

### Host (Server)

Nextra also runs on a Linux server as one container. The image is built from this repository and takes every setting from the environment at start:

```bash
docker build -t nextra .
docker run -d --name nextra --restart unless-stopped --network host \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --env-file nextra.env nextra
```

- **Host networking** lets viewers reach the media ports directly (`RTC_MIN_PORT` to `RTC_MAX_PORT`, UDP and TCP); open them in the firewall. Set `BIND_HOST`, `RTC_LISTEN_IP` and `PUBLIC_IP` for the server's address (see [Configuration](#configuration)).
- Put a reverse proxy that ends TLS in front of port 3000 and keep that port closed to the internet. Set `SHARE_BASE_URL` to the public address, and name the proxy in `TRUSTED_PROXY_CIDRS` when it does not run on this machine's loopback.
- Keep `TRUST_PROXY=1` when that reverse proxy is the only one in front of Nextra (the host name points straight at the server, for example a DNS-only record). Set `TRUST_PROXY=2` only when a CDN proxy such as Cloudflare's also sits in front of it: with 2 and no second proxy, Nextra believes an address the viewer wrote, and the per-viewer limits such as the sign-in lockout can be dodged.
- The host signs in from another computer with the host password: see [Hosting from another computer](#hosting-from-another-computer).
- To open the media port only to the people using it, set `PEERS_PORT` and `PEERS_TOKEN` and let a firewall agent poll that port. Nextra then answers `GET /peers` there, with `Authorization: Bearer <PEERS_TOKEN>`, with `{"v":1,"peers":["203.0.113.7"]}`: the IPv4 address of the signed-in host while it is connected, of every viewer in a room, and of every OBS (WHIP) and WHEP session, resolved as the rate limits resolve it, at most 64 and the hosts and OBS first. An address is in the list from the moment its connection joins a room or its session starts until it leaves, disconnects or ends, or the room ends. The listener takes every interface, so let only the agent reach it (a network policy or a firewall rule). The main port does not serve `/peers`, and Nextra logs no address from the list and never the token.
- The image sets `EXTERNAL_SUPERVISOR=true`, so a media-engine crash ends the container and the restart policy starts a new one. It runs as a non-root user on a read-only root, and `/healthz` and `/readyz` serve health checks.
- Each merge to `main` that can change the image builds it on GitHub ([release-build.yml](.github/workflows/release-build.yml)): every check, the browser tests, the image build, a locked-down start and a scan. A failed check or a fixable high or critical finding stops it. After that the image is uploaded to `ghcr.io/servesyourice/nextra` as `main-<commit time>-<commit>` and `checked-<commit>`.
- `npm run release:image` is the same release on your own computer, without the browser tests (`npm run test:e2e`). Add `-- --push` to publish the image and print its digest.

### Viewer

1. Open the link the host shared, or navigate to `http://<host>:3000/#watch` for LAN viewing.
2. Enter the room code if needed.
3. Click **Watch Stream** when prompted.

No install is required for viewers. Desktop browsers, Android Chrome, and
iPhones/iPads on iOS 17.1 or later can watch; see the table below for what is
tested.

### Tested browsers

Nextra makes no general "any modern browser" claim. The table records only the
paths this repository tests end to end (`npm run test:e2e`, Playwright Chromium
and mobile Chrome projects). Untested browsers are not blocked: the client
feature-detects WebRTC receive codecs and Media Source Extensions instead of
sniffing the browser name, so an unsupported browser gets an explicit message.

| Role and path | Desktop Chrome / Edge | Mobile Chrome | Other browsers |
| --- | --- | --- | --- |
| Host, browser capture | Tested | Not supported (no screen capture) | Not tested; `systemAudio` capture is Chromium-only |
| Host, OBS (WHIP) | Tested | Not supported | Not tested |
| Viewer, WebRTC | Tested | Tested | Not tested |
| Viewer, relay (H.264 MP4 / WebM) | Tested | Not tested | iPhone/iPad (iOS 17.1+): checked by hand, not in automated tests; needs a Chrome/Edge/Brave host |

Layout and keyboard flows are checked at 320, 375, 640, 900, 1024, 1280, 1440,
1600, and 2560 px viewport widths, and the host page is checked for vertical fit
at 1366x768 and 1280x720. No WCAG conformance level is claimed.

The host page changes shape at two widths: below 1280 px the OBS settings card
moves under the room settings card instead of beside it, and below 900 px the
settings column moves under the video stage.

---

## OBS Streaming

Use OBS Studio instead of browser screen capture for higher quality, custom scenes, and hardware encoding.

### Requirements

- OBS Studio 28+ with WHIP output and WebSocket v5
- FFmpeg for H.264 relay playback (bundled in the packaged releases; source checkouts need it on PATH)
- A TURN service if you want AV1 OBS rooms to work for remote or tunnel viewers
- Optional server-side Cloudflare TURN credentials if you want the host modal to autofill short-lived TURN values

### Setup

1. On the host page, enable **Use OBS (WHIP ingest)**.
2. Choose your OBS path:
   - **Stable H.264**: leave **Use BYOK TURN (AV1)** off. This keeps relay fallback available and is the best compatibility path.
   - **AV1 WebRTC-only**: enable **Use BYOK TURN (AV1)**. This requires an AV1 encoder that OBS can verify, OBS auto-configuration, and a TURN config in the modal. Relay fallback is disabled for that room.
3. Choose your settings:
   - **Resolution / Frame rate** - determines the quality profile and recommended OBS output settings
   - **Apply recommended output settings** - auto-configures OBS output over WebSocket; required for AV1 mode
   - **Tuning** - `Balanced`, `Crisp`, or `Max`
   - **Auto-start streaming in OBS** - starts the WHIP stream after configuration
   - **WS password** - your OBS WebSocket password, or blank if OBS auth is disabled
   - **BYOK TURN modal** - for AV1 rooms, provide TURN URLs plus either a shared secret or static username/password
4. Click **Start Sharing**. Nextra creates the room, configures OBS, and starts the WHIP stream.

### H.264 vs AV1

| Mode | Best For | Relay Fallback | TURN Requirement |
|---|---|---|---|
| **OBS H.264** | Mixed viewer devices, tunnel viewers, maximum compatibility | Yes | Optional but recommended for strict NAT |
| **OBS AV1 + BYOK TURN** | Capable GPUs and browsers, lowest-latency OBS playback | No | Required |

- H.264 rooms can still use direct WebRTC when it works, and viewers can switch into relay mode when needed.
- The host's browser records and uploads the relay copy only while a relay viewer is there: it starts with the first one and stops after the last one. Each start is a fresh recording, so late viewers receive current initialization data and a decodable frame without restarting viewers already connected.
- AV1 rooms are WebRTC-only. Every viewer's loaded WebRTC receive RTP capabilities must include `video/AV1`, and the server must expose a reachable media plane (`PUBLIC_IP` plus non-loopback `RTC_LISTEN_IP`). MP4/MSE support does not prove WebRTC AV1 support. A generic external TURN service does not make a loopback-only mediasoup listener public.
- Room-scoped TURN credentials override any global TURN setting for that room only and are cleared when the room ends.

### How It Works

```text
H.264 OBS:
OBS --WHIP--> Nextra server --mediasoup--> viewers (WebRTC)
                                 |
                                 +--> FFmpeg relay --> viewers (fMP4 / MSE)

AV1 OBS:
OBS --WHIP--> Nextra server --mediasoup--> viewers (WebRTC only, with TURN)
```

### OBS Auto-Configuration

When **Apply recommended output settings** is checked, Nextra applies these settings to OBS:

| Setting | Value |
|---|---|
| Output mode | Advanced |
| Video encoder | A hardware H.264 or AV1 encoder that OBS has, for the selected room mode; x264 only when OBS has no hardware H.264 encoder |
| Video bitrate | Based on selected quality profile, frame rate, and tuning |
| Keyframe interval | 1 second |
| Rate control | CBR |
| B-frames | 0 |
| Look-ahead | Off |
| NVENC | Low-latency tuning, tuning-driven `p5` / `p6` preset with full-resolution multipass |
| x264 | Tuning-driven preset with the `zerolatency` tune (H.264 rooms only) |
| Output resolution | Matches the selected profile (1080p / 1440p / 4K) |
| FPS | 30 or 60 |
| Audio bitrate | 256 kbps |
| Audio sample rate | 48 kHz |
| Color space | BT.709, Full range |

H.264 rooms also use the High profile, and the Simple Output page is mirrored when OBS exposes a compatible H.264 encoder.

How these reach OBS:

- The output mode, encoder, resolution, frame rate and stream target go over OBS WebSocket.
- OBS WebSocket has no request for the encoder's own settings (bitrate, keyframe interval, B-frames, look-ahead). OBS reads those from `streamEncoder.json` in its profile folder each time a stream starts, so the Nextra server writes them there. This needs OBS on the same machine as Nextra and a host page opened on that machine. Otherwise the host page lists the values to set in **Settings > Output > Streaming**; without them OBS streams on its defaults (a keyframe only every 250 frames, B-frames and look-ahead on), which delays every viewer. If the setup then fails and rolls back, the server puts that file back as it was (or removes it if the setup created it).
- The encoder is chosen from the list OBS writes to its log when it starts, so it does not depend on what the browser reveals about the GPU.
- OBS applies a changed encoder or output mode only when it restarts. The host page says when that is needed: restart OBS once, then start sharing again.
- OBS does not answer keyframe requests, so the keyframe interval is how long a new WebRTC viewer waits for a picture. The host page warns when OBS sends keyframes more than 2.5 seconds apart.

### Manual OBS Setup

Manual WHIP setup is mainly for the H.264 path. AV1 rooms still require OBS auto-configuration so the app can switch the encoder to AV1 before the room starts.

1. In OBS, open **Settings > Stream** and choose **Service: WHIP**.
2. Server: `http://<host-ip>:3001/whip/broadcast/<room-code>`
3. Bearer Token: copy it from the host page
4. If the room is H.264, use the recommended settings above. The keyframe interval, 0 B-frames and no look-ahead matter most.
5. If the room is AV1, keep AV1 selected in OBS output and make sure the BYOK TURN modal was completed first.

---

## Playback Modes

| Mode | Transport | When Used |
|---|---|---|
| **WebRTC** | Direct mediasoup playback | Browser capture, AV1 OBS rooms, and H.264 OBS rooms when the direct path works |
| **Relay** | MP4 (or WebM) over the page's Socket.IO connection, played with Media Source Extensions | Public-link viewers without TURN, H.264 OBS rooms, or manual fallback |
| **WHEP** | Standards-based WebRTC egress | Optional external-player playback when `WHEP_ENABLED=true` |

- A viewer starts with WebRTC when they can reach the server's video ports, and with the relay when they cannot. The server decides by its settings: with `PUBLIC_IP` set (and a non-loopback `RTC_LISTEN_IP`) it takes the ports for open, also when the viewer came through a tunnel. So set `PUBLIC_IP` only once `RTC_MIN_PORT` to `RTC_MAX_PORT` are open to the internet; otherwise public viewers wait 8 seconds before the relay starts.
- Cloudflare quick tunnels do not carry UDP. Without open video ports or TURN, public viewers prefer relay when relay is allowed.
- AV1 OBS rooms disable relay entirely. If TURN is missing or the browser cannot play AV1, those viewers will fail instead of falling back.
- Only H.264 OBS rooms expose the **Switch to Relay Mode** button.
- For browser capture, the host's browser records the relay itself, only while someone watches through it: H.264 MP4 with AAC audio on Chrome, Edge, and Brave, or WebM/VP8 on browsers that cannot record MP4. Only the MP4 relay plays on iPhones and iPads. OBS H.264 rooms use the server's FFmpeg relay instead.
- The relay player plays a short cushion behind the newest data (half a second to start with) and holds it by playing very slightly faster or slower. A stall makes the cushion a little larger; quiet playback shrinks it again. While the server tests the link for a higher bitrate the player holds a little more in reserve, so the switch that follows plays through.
- OBS H.264 rooms run the relay on the server, through FFmpeg, in 50 ms pieces, so the relay itself adds well under a second of delay. On a connection that carries the bitrate OBS sends, the relay passes the OBS stream through unchanged: nothing is lost to a second encode. That needs OBS to be running on the settings Nextra wrote (a keyframe every second, no B-frames). Otherwise, and whenever the connection calls for a lower bitrate, FFmpeg re-encodes the stream with a keyframe every second. The player acknowledges each piece, which tells the server how long the stream really takes to arrive, whatever buffers lie in between. A viewer who joins starts at the latest keyframe; one who falls behind skips to the next keyframe. The bitrate follows the connection in three ways. When every relay viewer is a second or more behind and what they received shows the connection carrying less than the stream, the relay drops to 70% of what the connection carried (never below 2.5 Mbps). When viewers are only slightly behind but their queue does not empty for five seconds, it eases down by 10%. And once every viewer has kept up for 30 seconds it tests the link: for four seconds each piece of video is followed by filler (35% extra) that the player discards. If the viewers keep up with that, the bitrate goes up by 20%; if they begin to lag, the filler simply stops and the next test waits twice as long (up to 16 minutes). Bitrate changes happen on a keyframe from OBS, so the picture carries on across them. A new room on the same host starts at the lowered rate for 30 minutes. The OBS room panel shows when the relay has been lowered.
- The public link carries all its viewers over one connection out of the host. Nextra measures that connection when the link comes up and starts the OBS relay at 70% of it, so the stream fits from the first second, and raises it from there while viewers keep up. On an upload line that loses packets, one connection carries far less than a speed test (which uses many) reports.
- Each relay viewer gets its own copy of the stream through the host's upload. A viewer on a slow connection skips ahead to the next keyframe instead of being disconnected, without affecting other viewers. If every relay viewer falls behind, the host's upload is the limit: the host lowers the relay bitrate (to 70% per step, never below 2.5 Mbps) and raises it 25% after every 30 quiet seconds. The host status bar shows when the relay has been lowered.
- A viewer who joins a relay late never restarts the stream for others. In an OBS room, or when the host's browser records MP4, they start from the most recent keyframe. When it records WebM (VP8), they get the recording from its start, and once that is over 24 MB (about 5 to 25 seconds of video) they can no longer join the relay until the recorder starts again.
- When WHEP is enabled, the host page shows an **External Player (WHEP)** copy link at `/whep/watch/<room-code>` for GStreamer, web-based WHEP players, or custom WebRTC clients.

---

## Internet Sharing

The packaged builds (Windows and macOS) automatically start a Cloudflare quick tunnel and show a **Public Link** once ready.

The public link is meant for one or two viewers. Everyone watching through it gets the relay, and every relay viewer costs the host a full copy of the stream in upload bandwidth. A quick tunnel also sends everything over a single connection, so the picture quality it can carry is limited by what one connection of your upload manages, not by the upload's total speed. Full OBS quality with the lowest delay needs direct WebRTC: viewers on the same network, or a host that viewers can reach over UDP. Quick Tunnels are also a convenience path for personal/testing use: URLs change, availability is not guaranteed, Cloudflare documents a concurrent-request limit, and Cloudflare's terms for serving video through a tunnel allow it to limit such traffic. For a larger audience, run Nextra on a server with a public IP address (for example a VPS) behind a named tunnel or reverse proxy for HTTP, with a separately reachable WebRTC media plane (`BIND_HOST`, `RTC_LISTEN_IP`, `PUBLIC_IP`), so viewers use direct WebRTC.

For source/dev:

- Set `AUTO_PUBLIC_TUNNEL=true` if you want the app to create a Cloudflare tunnel automatically.
- Ensure the `cloudflared` binary is in the project root or on PATH. Download it from [Cloudflare](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/).
- For a stable named tunnel, set both `CLOUDFLARED_TUNNEL_TOKEN` and `SHARE_BASE_URL`; configure the tunnel's public hostname to forward to Nextra. The token is passed to `cloudflared` through its environment, not its command line. Nextra reports the named tunnel as active only once `cloudflared` logs a registered tunnel connection; if that does not happen within `PUBLIC_TUNNEL_TIMEOUT_MS`, `cloudflared` is stopped, the tunnel shows an error and Nextra retries.
- Or set `SHARE_BASE_URL` if you already have your own reverse proxy or public domain. Nextra then takes each viewer's address from the `X-Forwarded-For` entries your proxies append, counted from the right (see `TRUST_PROXY`). If that proxy is a `cloudflared` tunnel you run yourself, also set `TRUST_CLOUDFLARE_CONNECTING_IP=true`; Nextra's own tunnel needs no such setting. A reverse proxy on the same machine as Nextra must pass on the public `Host` header or append `X-Forwarded-For` (nginx: `proxy_set_header Host $host;` and `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). Nextra treats a request from this machine as yours only when it is addressed to an IP address, `localhost` or this machine's name and no proxy header names another client; a proxy that hides both looks exactly like your own browser and would hand its visitors operator rights.
- If the reverse proxy runs on another address than this machine's loopback (a Traefik or nginx container or pod, another host), name it in `TRUSTED_PROXY_CIDRS`, for example `TRUSTED_PROXY_CIDRS=10.42.0.0/16` for a k3s pod network. Nextra then reads `X-Forwarded-For` (with the `TRUST_PROXY` hop count), `X-Forwarded-Proto` and `X-Forwarded-Host` from those peers, so each viewer keeps its own address for the rate limits and HTTPS is detected behind a proxy that ends TLS. Every request from such a peer counts as relayed: it never gets operator rights from its address, also when the proxy's address is inside `TRUSTED_LAN_CIDRS`. List only proxies you run; a client that can reach Nextra directly from a listed address can claim any viewer address for the rate limits.
- Without either, the app stays local/LAN only.

Tunnel notes:

- Browser capture and OBS H.264 rooms can still serve public viewers without TURN because relay is available.
- OBS AV1 rooms require a publicly reachable mediasoup media address; TURN credentials alone cannot expose a loopback-only media listener. The UI disables public AV1 when that topology is not configured.

### Hosting from another computer

A room can normally only be started on the machine that runs Nextra (or from `TRUSTED_LAN_CIDRS`). When Nextra runs on a server, the host is somewhere else and signs in on the Host page:

1. Set `OPERATOR_TOKEN` to at least 32 random characters. This is the **host password**. Without it the Host page tells a remote visitor that hosting from another computer is switched off.
2. Serve Nextra over HTTPS: `LOCAL_HTTPS=true`, a tunnel, or a reverse proxy that ends TLS (see `TRUSTED_PROXY_CIDRS` above). The sign-in is refused on plain HTTP, and the page does not send the password from an `http://` address.
3. Open **Host** through the same public address viewers use (the tunnel URL or `SHARE_BASE_URL`) and enter the host password. The Host page then works as it does locally, with a **Sign out** button.
4. For OBS rooms, also set `PUBLIC_WHIP_ENABLED=true`. OBS on the host's computer cannot reach the WHIP listener, which stays on the server's loopback; the server then also serves WHIP under `/whip` on its public address, and the Host page gives OBS `https://<public address>/whip/broadcast/<room code>` with the room's host token as the Bearer token. Without it the Host page shows the loopback address, which works only on the server itself.

How the sign-in works:

- `POST /api/operator/session` takes the password once and answers with an `HttpOnly`, `SameSite=Strict` cookie (`Secure` over HTTPS). The page never stores the password, and page scripts cannot read the cookie.
- A session lasts 12 hours, at most 32 are live at once, and all of them end when Nextra restarts (which ends every room too) or the host signs out.
- Five wrong passwords from one client in ten minutes block that client until the oldest is ten minutes old. There is no limit across all clients: the password is at least 32 high-entropy characters, so it cannot be guessed, and a shared limit would let anyone lock the host out. A host on the Nextra machine itself needs no sign-in.
- A session gives the same rights as the operator token: creating rooms, `/api/metrics` (and so the Status page) and Cloudflare TURN autofill. It is accepted only from Nextra's own pages: a request or socket that holds nothing but the cookie must come from the server's own origin or the public share origin.
- Scripts and API clients keep using the `X-Nextra-Operator-Token` header.
- The signed-in host's browser must reach Nextra over a WebSocket. A connection that falls back to long-polling still works for viewers, but it carries no `Origin` on its handshake and is not accepted as the host.

---

## Status Dashboard

Open `http://127.0.0.1:3000/#status` on the host machine to see active rooms, WebRTC viewers, relay viewers, WHEP viewers, mediasoup consumers, relay throughput, and socket runtime counters. The page refreshes every 5 seconds and handles restricted or unavailable metrics with a friendly error state.

The JSON metrics and readiness responses also report `fallbackRelay.nvencProbe`. The probe is warmed in the background during startup; `probing` does not make the service unready because the relay can use libx264 when NVENC is unavailable. For capacity tests, record `/api/metrics` repeatedly and correlate room/viewer topology with `process.cpuUsageMicroseconds`, `process.eventLoopDelayMs`, `mediaWorker.resourceUsage`, memory, relay throughput, and signaling acknowledgement latency measured by the load client. CPU counters are cumulative, so calculate the change between samples over the sample interval.

Sensitive JSON metrics at `/api/metrics` use the operator boundary: loopback and explicitly trusted LAN clients are allowed, while other clients must send `X-Nextra-Operator-Token` or be signed in with the host password (see [Hosting from another computer](#hosting-from-another-computer)). The Prometheus/OpenMetrics endpoint at `/metrics` keeps its separate `METRICS_TOKEN` bearer capability. To keep a metrics collector off the app's port, set `METRICS_PORT`: `/metrics` is then served on that port alone, and a firewall or network rule can let the collector reach only it.

---

## Quality Profiles

Recommended OBS bitrate targets below are for the stable H.264 relay path. The table shows the `Balanced` baseline; `Crisp` adds about 15% and `Max` adds about 30%, with tuned OBS output capped at 45 Mbps.

| Profile | Resolution | H.264 30fps | H.264 60fps |
|---|---|---|---|
| 1080p | 1920x1080 | 12 Mbps | 15 Mbps |
| 1440p | 2560x1440 | 18 Mbps | 24 Mbps |
| 4K | 3840x2160 | 30 Mbps | 40 Mbps |

- The default profile is auto-detected from the host screen resolution.
- Browser/WebRTC profile caps are 1080p `8 / 12 Mbps`, 1440p `14 / 21 Mbps`, and 4K `26 / 36 Mbps`.
- The OBS relay's ceiling is the OBS bitrate itself; it starts lower only when the public link was measured to carry less.
- AV1 rooms currently use the same resolution, FPS, and tuning envelopes; the table above remains the compatibility baseline for H.264 relay rooms.

---

## Configuration

Copy `.env.example` to `.env` and edit as needed. Key options:

### Server

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Browser server port |
| `BIND_HOST` | `127.0.0.1` | Bind address |
| `OPEN_BROWSER` | `false` from source, `true` in packaged builds | Open the host page automatically on startup or duplicate launch |
| `LOCAL_HTTPS` | `false` | Serve the local app over self-signed HTTPS instead of HTTP |
| `HTTPS_CERT_DIR` | `./certs` | TLS certificate directory when `LOCAL_HTTPS=true` |
| `PEERS_PORT` | - | Port of an internal listener, on every interface, for a firewall agent that opens the media port only to the people using it: it answers `GET /peers` with their IPv4 addresses (see [Host (Server)](#host-server)). Off unless set; it must differ from `PORT` and needs `PEERS_TOKEN` |
| `PEERS_TOKEN` | - | The bearer token for `PEERS_PORT`: at least 32 high-entropy characters. With `PEERS_PORT` set and no valid token, Nextra refuses to start |
| `EXTERNAL_SUPERVISOR` | `false` | Set to `true` when a service manager, systemd or a container restart policy restarts Nextra after it exits. A media-engine (mediasoup worker) crash then ends the process with exit code 1 and Nextra starts no replacement of its own. See [Operations and supported scale](#operations-and-supported-scale) |

### OBS / WHIP

| Variable | Default | Description |
|---|---|---|
| `WHIP_ENABLED` | `true` | Enable WHIP ingest endpoint |
| `PUBLIC_WHIP_ENABLED` | `false` | Also mount WHIP on the main/public server (under `/whip`, with the same host-token check). A Host page opened over HTTPS on a public address then gives OBS that address instead of the loopback one, so a host on another computer can stream from OBS. The dedicated loopback endpoint stays available either way |
| `PUBLIC_WHIP_RATE_LIMIT_MAX` | `5` | Public WHIP start attempts per IP per window, and as many short test streams of the OBS setup (an IPv6 client counts by its /64; at most 10,000 clients are tracked, oldest dropped first) |
| `PUBLIC_WHIP_MAX_PENDING_STARTS` | `2` | Global cap on concurrent public WHIP startups before SDP/media allocation |
| `WHIP_HTTP_PORT` | `3001` | HTTP port for WHIP endpoint |
| `WHIP_BIND_HOST` | `127.0.0.1` | Bind address for the plaintext OBS-compatible WHIP endpoint |
| `WHIP_ALLOW_INSECURE_REMOTE` | `false` | Explicitly acknowledge a non-loopback plaintext WHIP bind; use only behind an encrypted VPN or TLS reverse proxy |
| `FFMPEG_PATH` | bundled FFmpeg, else `ffmpeg` | Path to FFmpeg; packaged releases use their pinned bundled copy, source checkouts use PATH. Use an absolute trusted path for unattended deployments |
| `FALLBACK_FRAGMENT_DURATION_MS` | `50` | Relay fragment duration in ms; a fragment is sent when complete, so this is delay the viewer sees |
| `FALLBACK_AUDIO_BITRATE` | `192k` | Audio bitrate for relay remux |
| `FALLBACK_AUDIO_OFFSET_MS` | `0` | Relay A/V fine-tune: positive plays audio later, negative earlier. Normally 0 (audio and video keep their own timestamps) |
| `MAX_FALLBACK_VIEWERS` | `50` | Max concurrent relay viewers |
| `MAX_FALLBACK_PIPELINES` | `2` | Max simultaneous FFmpeg fallback pipelines on one server |

### WHEP

| Variable | Default | Description |
|---|---|---|
| `WHEP_ENABLED` | `false` | Enable standards-based WHEP viewer egress at `/whep/watch/<room-code>` |
| `WHEP_RATE_LIMIT_MAX` | `5` | Max WHEP session creation attempts per IP per window |
| `WHEP_RATE_LIMIT_WINDOW_MS` | `60000` | WHEP rate-limit window in ms |
| `WHEP_MAX_GLOBAL_SESSIONS` | `30` | Max concurrent WHEP sessions across the server |

A WHEP player decodes only the payload type numbers of its own offer. When a player numbers the room's codecs differently from the server's media router (Chromium and Firefox both do), the server serves it from a router made for that numbering, with the room's media piped into it over loopback UDP (a port pair on `127.0.0.1` from 49152-65535, not from the RTC range). Players that number codecs alike, such as all Chromium-based browsers, share that router; it closes with its last player. A room serves at most 4 such numberings at once and the server 16; another player then gets HTTP 503.

Browsers also number the RTP header extensions their own way, and the media engine cannot send with other numbers than its own. So a browser playing over WHEP sends no bandwidth feedback, and its quality is not lowered on a slow connection. Lost packets are sent again. Viewers on a connection slower than the room's bitrate should use the Nextra viewer page.

### TURN / AV1

| Variable | Default | Description |
|---|---|---|
| `TURN_URL` | - | Global TURN URLs used when a room does not provide its own TURN config |
| `TURN_SECRET` | - | Shared secret for ephemeral TURN credentials |
| `TURN_USERNAME` | - | Static TURN username when not using shared-secret auth |
| `TURN_CREDENTIAL` | - | Static TURN credential when not using shared-secret auth |
| `CLOUDFLARE_TURN_KEY_ID` | - | Optional Cloudflare TURN key id for the AV1 BYOK modal autofill |
| `CLOUDFLARE_TURN_API_TOKEN` | - | Server-side Cloudflare API token used to mint short-lived TURN credentials |
| `CLOUDFLARE_TURN_TTL_SECONDS` | `21600` | TTL for generated Cloudflare TURN credentials |

Notes:

- `TURN_URL` can contain multiple comma-separated `turn:` or `turns:` URLs.
- Cloudflare TURN autofill uses the operator boundary; remote operators sign in with the host password on the Host page, or send `X-Nextra-Operator-Token`.
- The browser never receives the long-lived Cloudflare API token; it only gets short-lived TURN credentials.

### Public Sharing

| Variable | Default | Description |
|---|---|---|
| `AUTO_PUBLIC_TUNNEL` | `false` from source, `true` in packaged builds | Auto-start Cloudflare tunnel |
| `CLOUDFLARED_TUNNEL_TOKEN` | - | Run a stable named Cloudflare tunnel; requires `SHARE_BASE_URL` |
| `SHARE_BASE_URL` | - | Public URL for a named tunnel or your own reverse proxy |
| `PUBLIC_TUNNEL_PROVIDER` | `cloudflared` | Tunnel provider |
| `TRUST_X_FORWARDED_HEADERS` | `false` | Take the client's address from `X-Forwarded-For` on requests that a proxy on this machine (a loopback peer) relays. Requests addressed to `SHARE_BASE_URL` or to Nextra's own tunnel are read this way without it |
| `TRUSTED_PROXY_CIDRS` | - | Comma-separated IPv4/IPv6 addresses or CIDRs of reverse proxies you run on other addresses than loopback (for example `10.42.0.0/16`). `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host` from those peers are read without `TRUST_X_FORWARDED_HEADERS`, and their requests are always treated as relayed, never as the local operator. Loopback addresses and `/0` are refused at startup |
| `TRUST_PROXY` | `false` | How many proxies sit in front of Nextra: the client is that many entries from the right of `X-Forwarded-For` (`2` takes the entry before the last). `true`, `false`, an address or a subnet list count as one. Also sets Express's `trust proxy` |
| `TRUST_CLOUDFLARE_CONNECTING_IP` | `false` | Take the client's address from `CF-Connecting-IP` on requests from a loopback peer. Set it only when every such request comes through a `cloudflared` tunnel you run yourself: nginx, Caddy and other proxies pass on a `CF-Connecting-IP` the client wrote. Nextra's own tunnel (`AUTO_PUBLIC_TUNNEL` or `CLOUDFLARED_TUNNEL_TOKEN`) is trusted without it, for requests addressed to its URL while it runs |

### Rooms & Limits

| Variable | Default | Description |
|---|---|---|
| `MAX_VIEWERS_PER_ROOM` | `10` | Conservative direct WebRTC viewer limit; raise only after load testing |
| `MAX_ACTIVE_ROOMS` | `10` | Conservative single-worker room limit; raise only after load testing |
| `CREATE_ROOM_RATE_LIMIT_MAX` | `10` | Room creation attempts per IP per window |
| `JOIN_RATE_LIMIT_MAX` | `20` | Viewer join or auto-rejoin attempts per IP per window |
| `HOST_UPLOAD_MBPS` | `36` | Assumed host upload bandwidth |
| `RELAY_VIDEO_BITS_PER_SECOND` | `45000000` | Max relay video bitrate ceiling. No tuning is needed: a relay viewer that falls behind skips ahead to the next keyframe, and when every relay viewer falls behind the host lowers the relay bitrate (down to 2.5 Mbps) and raises it 25% after every 30 quiet seconds |
| `RELAY_FLUSH_INTERVAL_MS` | `300` | Relay socket flush interval in ms |
| `RELAY_PUBLIC_LINK_KBPS` | `0` | What one connection through the public link carries, in kbps. `0` measures it when the link comes up; set a value to skip the measurement. The OBS relay starts at 70% of it |
| `RELAY_SOCKET_MAX_BUFFERED_BYTES` | `16777216` | Per-viewer relay send-buffer hard cap; a viewer past it is disconnected and rejoins (MP4 relay viewers normally skip ahead long before this). A late viewer's bootstrap, sent once at its start, is not counted |
| `MAX_CONNECTIONS_PER_IP` | `60` | Rate limit: connections per IP |
| `SOCKET_PING_TIMEOUT_MS` | `60000` | Grace period before a quiet watcher socket is considered disconnected |
| `METRICS_BROADCAST_INTERVAL_MS` | `5000` | Room metrics broadcast interval |
| `ALLOW_REMOTE_MEDIA_CONTROL` | `false` | Permit hosts to opt viewers into remote Play/Pause keyboard control |
| `OPERATOR_TOKEN` | - | The host password: at least 32 high-entropy characters. Required for remote room creation, sensitive JSON metrics, and TURN minting. A remote host enters it on the Host page (HTTPS only); API clients send it as `X-Nextra-Operator-Token` |
| `TRUSTED_LAN_CIDRS` | - | Comma-separated explicit operator IPs or IPv4 CIDRs; private addresses are not trusted automatically |
| `OPERATOR_HOSTNAMES` | - | Comma-separated extra host names (no scheme or port) you open Nextra under on this machine or a trusted LAN. IP addresses, `localhost` and the machine's own name always count; a request under any other name is never treated as the local operator, which keeps other websites from reading operator data through a DNS name pointed at your machine |
| `ALLOW_INSECURE_TRUSTED_LAN_RELAY` | `false` | Permit plaintext Socket.IO relay bytes only on `TRUSTED_LAN_CIDRS`; WebRTC DTLS does not protect relay payloads |
| `METRICS_TOKEN` | - | Bearer capability for `/metrics` when OpenMetrics is enabled |
| `ENABLE_OPENMETRICS` | `false` | Enable token-gated Prometheus/OpenMetrics output at `/metrics`; requires `METRICS_TOKEN` |
| `METRICS_PORT` | - | Port of an internal listener, on every interface, that answers `GET /metrics` with `Authorization: Bearer <METRICS_TOKEN>` and nothing else; the main port then no longer serves `/metrics`. Off unless set. Needs `ENABLE_OPENMETRICS=true` and a `METRICS_TOKEN` of at least 32 high-entropy characters |
| `LOG_LEVEL` | `info` | Minimum server log level: `debug`, `info`, `warn`, or `error` |
| `LOG_FORMAT` | text | Set to `json` for structured JSON logs with HTTP request correlation fields |
| `MEDIA_DEBUG_LOGS` | `false` | Verbose media-pipeline logging; keep off during normal streams |

See `.env.example` for the full list.

---

## Security and Privacy

- WebRTC viewing, OBS WHIP ingest and WHEP playback are encrypted in transit with DTLS-SRTP. Relay media travels over the page connection and is encrypted only as far as that connection is: public links use HTTPS that ends at the tunnel provider, so relay media is not end-to-end encrypted to the host, and a local link is plain HTTP unless `LOCAL_HTTPS=true`
- Room-code based access with no user accounts; hosts may opt into an additional room passphrase
- Rate limiting and connection limits on signaling
- OBS WebSocket communication is localhost-only
- Remote media control is host-controllable per room
- Media is not persisted by Nextra
- Cloudflare TURN API tokens remain server-side; only short-lived TURN credentials are sent to the host UI
- Room creation is loopback-only by default. Remote hosts need the operator capability: they sign in on the Host page with the host password (`OPERATOR_TOKEN`), over HTTPS only, and hold an `HttpOnly` session cookie for at most 12 hours. Public viewers never receive host authority.
- Rotate `OPERATOR_TOKEN` by replacing it and restarting Nextra. The restart ends every host sign-in session, and existing in-memory rooms keep their room-scoped host tokens only until it ends them too.
- On HTTP, Socket.IO WebM/fMP4 relay payloads are plaintext. Leave insecure relay disabled except on a declared trusted home LAN; use HTTPS for every other non-loopback path.
- `.env`, TLS keys, and binaries are gitignored

Important limits:

- By default, anyone with the room code or share link can attempt to join. Hosts can set an optional passphrase in the host **Settings** panel; browser viewers are prompted after entering the code, while WHEP clients send `Authorization: Bearer <passphrase>`. Only a salted scrypt hash is kept in ephemeral room state.
- Passphrase hashing runs asynchronously. Pending room creations count toward `MAX_ACTIVE_ROOMS`, and an existing room remains active unless its fully prepared replacement succeeds.
- **Allow recovery after reload** stores the room code and reclaim token in tab-scoped session storage and preserves an opted-in room for the host reconnect grace (30 seconds by default). This only reclaims a room from the same running server process; a process replacement ends every in-memory room. OBS remains attached during same-process recovery; browser capture requires clicking **Resume Sharing** and selecting a screen again. Explicit stop still ends the room immediately, also when the host's connection is down at that moment: the page, while it stays open, sends the stop with the room's host token as soon as it reconnects, so viewers do not wait out the grace.
- Every Local/Public viewer link names one in-memory room. Explicit Host stop or a Nextra process restart retires that link; starting again creates a new room code and link. Joined viewers can copy the canonical current link, but protected-room passphrases are never embedded in it.
- Tunnel providers, TURN servers, ISPs, and network operators are external parties.
- Treat this as secure-by-default self-hosted software, not a zero-trust system.

Operational security:

- A quick tunnel pointing at self-signed local HTTPS may need cloudflared's local-origin `--no-tls-verify`; this relaxes only cloudflared-to-Nextra certificate verification, so never use it for an unrelated upstream.
- Alert when `/readyz` is non-ready, the media-worker PID changes unexpectedly, relay restart/error counters rise, or the tunnel remains in an error/backoff state.
- Run under a single-process supervisor. Unexpected unhandled rejections and uncaught exceptions log a shutdown reason and exit non-zero; mediasoup worker death exits non-zero too when `EXTERNAL_SUPERVISOR=true` is set, and otherwise Nextra starts a replacement process itself. Either event ends all in-memory rooms.
- Rotate logs outside the process, restrict file access, and redact room codes, bearer capabilities, public capability URLs, TURN credentials, and request headers before sharing diagnostics.
- The Host page's **Troubleshooting diagnostics** export downloads an allowlisted JSON snapshot of readiness, safe configuration flags, topology counts, runtime utilization, and current errors. It excludes room codes, room/public links, credentials, authorization headers, and raw room lists; review the file before sharing it outside your organization.
- Store `OPERATOR_TOKEN`, `METRICS_TOKEN`, TURN secrets, tunnel tokens, and OBS credentials in protected environment/service-secret storage, never in command history, URLs, or source control. The host page keeps the OBS WebSocket password you type, and TURN values only when you tick the option to remember them, in that browser tab's session storage until the tab closes; it never puts them in a URL or a log. The host password is not stored by the page at all: a sign-in leaves only the session cookie, which page scripts cannot read.

---

## Troubleshooting

| Problem | Solution |
|---|---|
| No public link | Wait a few seconds after startup; packaged builds include `cloudflared`. In dev, set `AUTO_PUBLIC_TUNNEL=true` and make sure `cloudflared` exists in the project root or on PATH. |
| Host preflight blocks startup | Follow the path-specific message: Browser hosting needs desktop capture support on localhost/HTTPS; OBS needs the WHIP listener ready; AV1 additionally needs valid TURN credentials, OBS auto-configuration, and a reachable public media address when sharing publicly. Tunnel startup/failure is only a warning when the local/LAN room can still run. |
| Viewers cannot connect | Check host firewall, keep the host app running, and verify whether the room expects TURN or relay. |
| OBS H.264 viewer is black | Try **Switch to Relay Mode** or refresh. H.264 rooms can fall back to relay. |
| AV1 room will not start | AV1 requires an AV1-capable GPU, **Use BYOK TURN (AV1)**, a valid TURN config, and OBS auto-configuration. |
| Public viewers cannot join an AV1 room | Configure `PUBLIC_IP` and a non-loopback `RTC_LISTEN_IP`, plus suitable ICE/TURN connectivity, or use H.264 relay mode. |
| Viewer browser says AV1 is unsupported | Its loaded WebRTC receive capabilities do not include `video/AV1`; use a compatible browser/device or switch the host back to H.264. |
| OBS auto-config fails | Make sure OBS is running and WebSocket is enabled in **Tools > WebSocket Server Settings**. H.264 rooms can fall back to manual WHIP; AV1 rooms cannot. |
| OBS keeps streaming after the room ends | WHIP has no server-initiated stop, so Nextra stops OBS over obs-websocket when you stop sharing, close the host page, or the server shuts down gracefully. A killed or crashed server cannot signal anything; OBS keeps retrying until you stop it. The next **Start sharing** stops any stream still running, then runs a short test stream so OBS lets go of the encoder it set up for the old one, before it touches OBS settings. |
| Audio missing | Ensure OBS is capturing audio in the Audio Mixer. For browser capture, use Chrome or Edge. |
| Buffering or stalls | Lower the quality profile or frame rate. H.264 rooms can use relay; AV1 rooms need a stable TURN-backed WebRTC path. |
| Host status bar says the relay was lowered | Every relay viewer was falling behind, so the host's upload (or the tunnel) could not carry the full bitrate. Nothing to fix: quality returns step by step once the connection keeps up. For more than one or two viewers, use a server with a public IP instead of the public link. |
| Host page says OBS is sending a keyframe only every few seconds | OBS is not using the settings Nextra chose, so viewers wait that long for a picture and OBS adds delay of its own. Restart OBS, then start sharing again. If it persists, set them by hand in **Settings > Output > Streaming**: keyframe interval 1 s, no B-frames, look-ahead off. |
| Picture is green or garbled after changing resolution | OBS kept an encoder from an earlier stream. Nextra clears it with a short test stream each time you start sharing; if the host page reports that the test stream could not run, restart OBS. |
| One public-link viewer freezes or jumps ahead | That viewer's connection is slower than the stream; they skip ahead to stay live instead of falling behind. Other viewers are not affected. |
| iPhone/iPad viewer says the browser cannot play the relay stream | iPhone relay playback needs iOS 17.1 or later and a host on Chrome, Edge, or Brave, which record the relay as H.264 MP4. Hosts that can only record WebM/VP8 (for example Firefox) serve a relay iPhones cannot play. |
| macOS says the app "cannot be opened" or "is damaged" | Run the `chmod` and `xattr` commands from [macOS Quick Start](#macos-apple-silicon) in the folder that holds the download. |
| Port 3000 already in use | Another copy of Nextra is still running. Stop it (close its window or press Ctrl+C in its Terminal) and start again. |
| App closes immediately (Windows) | Check `%LOCALAPPDATA%\\Nextra\\logs\\startup-latest.log`. |
| App closes immediately (macOS) | Check `$TMPDIR/Nextra/logs/startup-latest.log` (run `echo $TMPDIR` in Terminal for the exact path). |
| Poor quality | Lower resolution/framerate, use a wired connection, and reduce host desktop load. |

## Operations and supported scale

The default limits are intentionally conservative for one desktop process: 10 rooms, 10 direct viewers per room, and 2 simultaneous FFmpeg fallback pipelines. They are safety limits, not a benchmark guarantee. Raise them only after measuring CPU, memory, relay throughput, and event-loop delay on the target host through the local `/api/metrics` endpoint.

Maintainers and operators can use `npm run benchmark:runtime` with a real room/media topology and `npm run churn:runtime` for optional hardware-specific capacity and long-running room/transport validation. The benchmark requires a named `webrtc`, `relay`, or `mixed` scenario and rejects runs that do not contain the expected producers/consumers or active relay bytes. Its JSON summary records the machine/runtime identity and remaining headroom against every configured threshold. These measurements are not required for an open-source release and must not be presented as portable results unless they were actually observed on the named target host.

With the matching live topology already open, representative commands are:

```powershell
# Browser/WebRTC host with five actively consuming viewers
npm run benchmark:runtime -- --scenario=webrtc --label=1080p60-5-viewers --require-consumers=5 --duration-ms=300000

# OBS H.264 room with five viewers already switched to Relay mode
npm run benchmark:runtime -- --scenario=relay --label=1080p60-h264-relay-5-viewers --require-relay-viewers=5 --require-fallback-pipelines=1 --min-relay-bytes=1048576 --duration-ms=300000
```

Run each profile on the deployment hardware, keep the complete JSON output with the profile name, and increase the conservative limits only when signalling, event-loop, CPU, memory, and relay-byte checks all retain acceptable headroom. A run with sockets but no flowing media fails topology validation rather than becoming a capacity claim.

For a loopback-only test server using Nextra's self-signed local HTTPS certificate, `--allow-insecure-tls` disables certificate verification for that benchmark run, for both its Socket.IO connections and its `/api/metrics` requests; `NODE_TLS_REJECT_UNAUTHORIZED=0` is not needed. `npm run churn:runtime` has no such option and always verifies the certificate, so point it at a plain `http://` URL or a certificate the machine trusts. Never use `--allow-insecure-tls` against a remote or untrusted host. The JSON result records when TLS verification was disabled.

Production supervision means exactly one replica; a restart ends all in-memory rooms. Keep the verified `caxa` packaging path for Windows x64 and macOS arm64 until either fails its gate or a supported platform change requires a replacement.

- `/healthz` is an unauthenticated process-liveness check.
- `/readyz` returns 200 only when every component required by the active profile is ready: HTTP, Socket.IO, the mediasoup worker, the production SPA bundle, and WHIP when enabled. Development marks the Vite-served SPA as external; disabled WHIP and optional FFmpeg/NVENC fallback do not block readiness. A 503 response includes each component's required flag, state, and WHIP startup error when present.
- An uncaught exception or mediasoup worker death ends the process. Run production deployments under a supervisor such as Windows Service management, systemd, or a container restart policy, and set `EXTERNAL_SUPERVISOR=true`: after a mediasoup worker death, connected clients are told their room ended and Nextra exits with code 1 for the supervisor to restart it. A worker death during the first `WORKER_RECOVERY_MIN_UPTIME_SECONDS` (30 by default) of a run also exits 1, supervised or not, and is never restarted by Nextra itself, so a worker that cannot start does not loop.
- Without `EXTERNAL_SUPERVISOR` (a desktop run, `node server.js` in a terminal, the packaged app), Nextra keeps the app usable after a mediasoup worker death: it ends the rooms, releases the port, and starts a replacement Nextra as an ordinary child process. The replacement writes to the same console (or the same output the launcher captured), so a startup failure is visible, and the original process stays alive until the replacement ends and exits with the replacement's exit code. A supervisor that watches the original PID therefore sees a running server, not a clean exit. Do not combine this with a supervisor: declare the supervisor instead.
  - Signals on Linux and macOS: Ctrl+C or a closed terminal reaches both processes (same process group); `kill <pid>` of the original alone (SIGINT, SIGTERM, SIGHUP) is passed on to the replacement. A SIGKILL of the original leaves the replacement running.
  - Signals on Windows: Ctrl+C, Ctrl+Break and closing the console window reach both processes through the console. Stopping the original with `taskkill` or Task Manager does not stop the replacement; use `taskkill /PID <pid> /T` to stop both.
- Repeated FFmpeg failure is isolated to its room. Tunnel failures use bounded exponential restart backoff and do not stop LAN service.

Version tags with or without the historical `v` prefix run the complete Windows and
macOS CI gates, package each platform's executable, generate a SHA-256 checksum for
each, smoke-test the exact unsigned artifacts, and publish or refresh a single
GitHub Release with all four files (both artifacts and both checksums)
automatically. The release notes identify the unsigned status per platform, tested
browser scope, checksum instructions, and tagged corresponding source.
Pull-request CI runs the same packaging and smoke path on both platforms without
publishing. Windows may warn when launching an unsigned executable; macOS
Gatekeeper quarantines the downloaded artifact until you clear the quarantine
attribute (see Quick Start above). The packaged smoke replaces the mediasoup
worker, waits for the replacement process, proves a short decoded-frame Host/view
flow in Chromium, shuts the app down, and fails on leftover caxa extraction or
cloudflared processes.

---

## Architecture

```text
Browser (Host)                    Server                         Browser (Viewer)
+--------------+    WebRTC     +----------------+    WebRTC    +--------------+
| Screen       | ------------> | mediasoup SFU  | ----------> | Video player |
| capture      |               |                |             |              |
| MediaRecorder| -- MP4/WebM ->| Relay fan-out  | -- chunks ->| MSE player   |
+--------------+   Socket.IO   | (per-viewer    |  Socket.IO  | (Managed-    |
                               |  skip-ahead)   |             |  MediaSource |
OBS Studio                     | FFmpeg relay   | -- fMP4 --> |  on iPhone)  |
+--------------+     WHIP      | (H.264 OBS)    |             +--------------+
| Scenes/NDI   | ------------> | WHIP endpoint  |
| Encoder      |    HTTP/RTP   | (port 3001)    |
+--------------+               +----------------+
```

The FFmpeg relay is H.264-only. AV1 OBS rooms stay on mediasoup/WebRTC with room-scoped TURN.

---

## For Developers

```bash
npm install          # install dependencies
npm run dev          # development: hot reload (client + server)
npm run build        # build the client into dist/
npm start            # run the production server (serves dist/; build first)
npm run lint         # lint code
npm test             # unit and real server/subprocess integration tests
npm run test:e2e     # Chromium decoded-frame and browser lifecycle tests
npm run package      # build the host platform's packaged executable + sha256
```

`npm run package` builds the packaged executable for the platform it runs on
(`Nextra.exe` on Windows, `Nextra-macos-arm64` on macOS), writes its matching
`.sha256` checksum, and bundles runtime dependencies.

Remote Play/Pause control uses the native Windows media-key fallback by default and
`xdotool` on Linux. The dynamically detected `@nut-tree-fork/nut-js` integration is
optional and is not part of the supported default installation.

Packaging also downloads a pinned static FFmpeg 9.0.2 build for the target
(`scripts/ffmpeg-manifest.json`: gyan.dev for Windows x64, Martin Riedl for macOS
arm64), verifies its SHA-256 before extracting it, and bundles it. Verified
archives are cached in the OS temp directory for later local packaging runs.

On macOS, package with the official Node.js binary from nodejs.org. Homebrew's
Node links `libnode` dynamically, so a package built with it starts and then
fails with `Library not loaded: @rpath/libnode.*.dylib`.

If `cloudflared` is not available locally, packaging downloads the exact immutable
release declared in `scripts/cloudflared-manifest.json`. Packaging rejects the
asset unless its pinned SHA-256 matches; on Windows it also requires a valid
Authenticode signature (macOS binaries have no equivalent check, consistent with
D09's unsigned/non-notarized scope).

> Note: do not commit packaged executables (`Nextra.exe`, `Nextra-macos-arm64`) to git. Distribute them via [GitHub Releases](../../releases).

---

## License

Nextra is licensed under the [GNU Affero General Public License v3.0](LICENSE)
(AGPL-3.0). You may use, study, and modify it; if you run a modified version as a
network service, you must offer its source to that service's users. Licensing on
other terms is available from the author.

Packaged releases also include third-party programs under their own licenses:
FFmpeg (GPL-3.0-or-later, text in `licenses/FFmpeg-GPL-3.0.txt`) and Cloudflare
`cloudflared` (Apache-2.0). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
and [SOURCE.md](SOURCE.md).
