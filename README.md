# LinkShades Local Server

Local control for LinkShades smart blinds after the LinkShades cloud went dark.
One Node.js file stands in for `shade.linkshades.com:4000`. Your blinds connect to it
instead of the cloud, and you control them from a web dashboard, a REST API, or Home
Assistant over MQTT. No account, no internet, no reflashing.

## History and credit

LinkShades sold WiFi motorized shades whose only control path ran through their cloud.
When the company shut down, the shades kept retrying a server that no longer answered.

[The0ne23](https://github.com/The0ne23) did the hard part: worked out the WebSocket
protocol and published the original
[Linkshades-LocaL](https://github.com/The0ne23/Linkshades-LocaL) server in December 2025.
This repository started from that code, and the status and command formats are their work.
Thank you.

This version is maintained separately and goes further:

- **Stable connections.** The original server never answered the shade's status
  messages, so the shade hung up and reconnected every 10 seconds. This server acks each
  status, and the shade stays on one connection.
- **Commands queue while the shade reconnects** instead of failing.
- **Accurate positions.** The dashboard shows the same 0–100% you set. The original
  showed the raw value, so after you asked for 80% it read 95%.
- **Home Assistant fixes.** `OPEN`/`CLOSE`/`STOP` no longer turn into `NaN` commands,
  shades are re-announced when the MQTT broker reconnects, and availability no longer
  flaps every 10 seconds.
- **Liveness detection.** A 30s ping/pong check drops dead sockets, so a shade that
  loses power shows offline.

## How it works

```
 blind ──DNS: shade.linkshades.com?──▶ your DNS (AdGuard, Pi-hole, router)
       ◀──── answer: your server's IP ─┘
 blind ──WebSocket ws://…:4000/ ──────▶ server.js ◀── dashboard / REST / MQTT
```

Each shade stores its WiFi credentials and the hostname `shade.linkshades.com`. On boot it
resolves that name, opens a WebSocket to port 4000, and reports its position. Point the name
at your own machine and the shade never knows the cloud is gone.

## Requirements

- A machine on the same LAN as the shades that stays on: a Linux server, a Raspberry Pi,
  or a NAS with Node.js
- Node.js 20 or newer (24 LTS recommended). `server.js` needs only `mqtt`, and only
  when MQTT is enabled; the Matter bridge needs `@matter/main`.
- Control of the DNS your shades use: AdGuard Home, Pi-hole, or router DNS overrides
- Shades that are already on your WiFi. If one was factory reset, see
  [SETUP.md](SETUP.md#step-3-factory-reset-only-if-power-cycle-didnt-work).

## Setup

### 1. Install and run the server

```bash
git clone <this repository> linkshades-local
cd linkshades-local
npm install
cp .env.example .env      # edit as needed; defaults work for a first run
npm start
```

Open `http://<server-ip>:4000`. The dashboard shows a setup checklist: server up, DNS
pointed here, shade connected.

### 2. Open port 4000 to the LAN

The shade connects *to* the server, so the server's firewall must accept TCP 4000 from
your LAN. On Ubuntu with UFW:

```bash
sudo ufw allow from 192.168.1.0/24 to any port 4000 proto tcp
```

This is easy to miss: DNS can be redirected correctly while every connection gets
dropped silently.

### 3. Redirect `shade.linkshades.com` to the server

**AdGuard Home:** Filters → DNS rewrites → add `shade.linkshades.com` → `<server-ip>`.
If you edit `AdGuardHome.yaml` directly, stop AdGuard first: it rewrites the file on
shutdown and overwrites edits made while it's running.

**Pi-hole:** Local DNS → DNS Records → `shade.linkshades.com` → `<server-ip>`.

**Router or firewall:** add a DNS override for the hostname, or DNAT the old cloud IP
`142.93.88.116:4000` to `<server-ip>:4000`.

Check it from any machine that uses the same DNS:

```bash
dig +short shade.linkshades.com            # should print <server-ip>
curl http://<server-ip>:4000/api/health    # "dnsMatch": true
```

The shades must use this DNS server. If your DHCP hands out `8.8.8.8` or the router
instead, the shade never asks AdGuard. Point DHCP's DNS at AdGuard.

### 4. Power-cycle the shades

Unplug each shade for 10 seconds. On boot it re-resolves the hostname and connects within
about 30 seconds. The server log shows:

```
[SHADE] 3398828: ONLINE pos=1000 (100%), model=wired, fw=22
```

The shade appears in the dashboard. Try a preset button.

### 5. Calibrate

Commands are integers, and the shade reports position as command × 10. The bottom of
travel varies by shade and window. `SHADE_MIN` is the command for fully closed and
`SHADE_MAX` for fully open (defaults 73 and 100). The server maps your 0–100% onto that
range.

1. Use the Calibrate panel on the shade's card (or `POST /command`). Send `100`, then step down: `90`, `80`, `75`,
   `73`, …
2. Stop at the value where the shade is fully closed. The shade ignores commands below
   its own lower limit, so if a value does nothing, you've gone past it.
3. Set `SHADE_MIN` (and `SHADE_MAX` if 100 isn't fully open) in `.env` and restart.

Calibration is global, so all shades share one range.

### 6. Run it as a service

```ini
# /etc/systemd/system/linkshades.service
[Unit]
Description=LinkShades Local Control Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=<user>
WorkingDirectory=/path/to/linkshades-local
EnvironmentFile=/path/to/linkshades-local/.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
SyslogIdentifier=linkshades

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now linkshades
journalctl -u linkshades -f
```

After editing `server.js` or `.env`, run `sudo systemctl restart linkshades`. Because of
`Restart=always`, killing the process as its own user also restarts it.

## Using it

### Dashboard

`http://<server-ip>:4000` shows each shade with its position, a slider, open and close
buttons, presets, and an activity log. Updates stream in live over Server-Sent Events
(`/api/events`); the page falls back to polling every 3s if the stream drops. After a
command the card shows "Moving to N%" until the shade reports its next status. Tap the
pencil to rename a shade. Each card has a collapsed **Calibrate** panel (step a raw
command up or down and send it) and the page ends with a collapsed "Advanced: raw JSON"
box that sends arbitrary JSON to the shade. When the shade can't take a command right
away, the log says `queued`, and the command goes out as the reply to the shade's next
status.

### REST API

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/health` | — | server, DNS, and MQTT status, plus `calibration: {min, max}` |
| GET | `/api/shades` | — | every known shade (see fields below) |
| GET | `/api/events` | — | Server-Sent Events stream: the `/api/shades` array on every state change, plus a keepalive comment every 25s |
| POST | `/api/shades/{chipID}/name` | `{"name": "Bedroom"}` | rename (1–40 chars after trimming, else 400); persisted, and MQTT discovery is republished |
| POST | `/api/shades/{chipID}/position` | `{"position": 0-100}` | calibrated move |
| POST | `/api/shades/{chipID}/command` | `{"command": N}` | raw command, no calibration |
| POST | `/api/shades/{chipID}/test` | any JSON | sent to the shade as is, for protocol research |

Write calls return `status: "sent"`, `"queued"` (delivered on the next status, dropped
after 60s), or `"offline"` (not seen in 30s; nothing is queued).

Shade fields: `chipID`, `name`, `online`, `model`, `firmware`, `rawPosition` (0–1000 as
reported), `currentPosition` (calibrated %), `targetPosition` and `targetCommand` (last
command sent), `pendingCommand`, `moving` (a command was sent and the shade hasn't reported since; runtime only), `firstSeen`, `lastSeen`.

```bash
curl -X POST http://<server-ip>:4000/api/shades/3398828/position \
     -H 'Content-Type: application/json' -d '{"position": 50}'
```

### Home Assistant (MQTT)

Set these in `.env` and restart:

```bash
MQTT_ENABLED=true
MQTT_HOST=<broker-ip>
MQTT_USER=homeassistant
MQTT_PASS=<password>
```

Each shade appears in Home Assistant as a `cover` via MQTT discovery
(`homeassistant/cover/linkshade_<chipID>/config`), with position, open, close, and
availability. Topics, with the default `linkshades` prefix:

| Topic | Direction | Payload |
|---|---|---|
| `linkshades/<chipID>/set` | HA → server | `OPEN`, `CLOSE`, or `0`–`100` (`STOP` is ignored; no stop command is known) |
| `linkshades/<chipID>/position` | server → HA | calibrated `0`–`100`, retained |
| `linkshades/<chipID>/available` | server → HA | `online` / `offline`, retained |

If you'd rather skip MQTT, a `rest_command` that calls the position endpoint works with a
template cover.

### Alexa, Apple Home, Google Home (Matter)

`matter-bridge.mjs` presents a shade as a standard **Matter window covering**. Pair it once
and Alexa controls it locally as blinds ("Alexa, set the shade to 40%"), with no skill,
AWS account, or cloud involved. It runs as its own process and talks to `server.js` over
the REST API, so a Matter problem can't take down shade control.

Requirements:

- Node.js 20 or newer (matter.js needs `fs.openAsBlob`; Node 18 fails at import)
- UDP 5540 open to the LAN, IPv4 and IPv6. mDNS (UDP 5353) is allowed by UFW's
  default rules.
- A Matter controller: most Echo devices (2nd gen or newer), a HomePod or Apple TV, or a
  Google Nest hub

```bash
node matter-bridge.mjs     # or run deploy/linkshades-matter.service (systemd user unit)
```

On first start it prints a QR code and an 11-digit **manual pairing code**. In the Alexa
app: **Devices → + → Add Device → Matter**. When asked for a QR code, choose to enter the
code instead, and type the manual code. The pairing identity is kept in `.matter-storage/`.
Delete that folder to factory-reset the bridge, which gives it a new code and requires
pairing again.

| Variable | Default | Meaning |
|---|---|---|
| `LINKSHADES_URL` | `http://127.0.0.1:4000` | where `server.js` listens |
| `MATTER_SHADE_ID` | first known shade | chipID to expose |
| `MATTER_SHADE_NAME` | `Shade` | name shown in the controller app |
| `MATTER_PORT` | `5540` | Matter UDP port |
| `MATTER_PASSCODE` / `MATTER_DISCRIMINATOR` | random, persisted | pairing identity |
| `MATTER_SWAP_OPEN_CLOSE` | `false` | invert direction if a controller gets open and close backwards |
| `MATTER_STORAGE` | `./.matter-storage` | fabric and identity storage |

Matter measures position as percent *closed* (0 = open); the bridge converts. The shade
reports only when a move finishes, so the bridge treats any new position as "arrived" and
marks the movement stopped. A move with no report within 180s is also marked stopped (a full run takes about 2 minutes).
`STOP` is accepted but does nothing, because no stop command is known.

One bridge process exposes one shade. For more shades, run another instance with its own
`MATTER_SHADE_ID`, `MATTER_PORT`, and `MATTER_STORAGE`.

## Configuration

All settings come from environment variables, usually in `.env`.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4000` | Listen port. Shades always dial 4000, so change this only behind a port forward. |
| `SHADE_MIN` | `73` | Command for fully closed |
| `SHADE_MAX` | `100` | Command for fully open |
| `SHADE_ACK` | `true` | Ack each status so the shade stays connected. Set `false` to watch the raw 10s reconnect loop. |
| `DEBUG_WS` | `false` | Log every connection, frame, close code, and timing |
| `MQTT_ENABLED` | `false` | Turn on Home Assistant integration |
| `MQTT_HOST` / `MQTT_PORT` | `localhost` / `1883` | Broker |
| `MQTT_USER` / `MQTT_PASS` | empty | Broker credentials |
| `MQTT_TOPIC_PREFIX` | `linkshades` | Topic root |

Shade names and last-known state live in `shades_data.json` next to `server.js`.

## Protocol

Everything here was observed on firmware 22 (`model: "wired"`). The shade is an Espressif
ESP8266/ESP32 running the Arduino `arduinoWebSockets` client
(`user-agent: arduino-WebSocket-Client`, subprotocol `arduino`).

**Shade → server: status**
```json
{"chipID":3398828,"position":1000,"firstLoad":false,"version":22,"model":"wired"}
```
Sent on connect, when a move finishes, and as a heartbeat every 60 seconds. `position`
is 0–1000 and may be fractional (`949.99`).

**Server → shade: command**
```json
{"chipID":3398828,"command":95}
```
Moves the shade to position ≈ command × 10. Values below the shade's lower limit are
ignored.

**Server → shade: ack**
```json
{"chipID":3398828}
```

**The rule that matters:** the shade expects a *text* reply to every status. If none
arrives within 10 seconds it sends a normal close (code 1000) and reconnects about a second
later, forever. WebSocket pings don't count: the shade answers them with a pong and still
hangs up. The ack has no `command`, so it can't move anything. Even firmware that read a
missing command as `0` would ignore it, because 0 is below the limit. A command is a valid
reply too, so the server answers each status with any queued command, or else an ack.

The shade has never made a plain HTTP request to this server. There's no sign of OTA or
firmware checks, only the WebSocket.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| AdGuard shows the shade querying `shade.linkshades.com` about every 11s, but no `[SHADE]` line appears | Firewall on the server (step 2), or AP client isolation blocking WiFi → wired TCP |
| No DNS queries from the shade at all | The shade isn't using your DNS server (DHCP DNS setting), or it isn't on WiFi |
| `dig` returns `142.93.88.116` | The rewrite is missing or disabled, or a stale cache. Flush caches. |
| Shade connects and reconnects every ~10s | `SHADE_ACK=false`, or an old server version |
| Dashboard position looks wrong | `SHADE_MIN`/`SHADE_MAX` don't match this shade. Recalibrate. |
| Command returns `queued` and nothing happens within a minute | The shade stopped reporting. Power-cycle it. |

[NOTES.md](NOTES.md) walks through connection problems one network layer at a time, and
[SETUP.md](SETUP.md) covers power cycling, factory reset, and WiFi re-provisioning.
For a full trace of a connection, set `DEBUG_WS=true`.

## Tests

Black-box tests start `server.js` on a free port with a temporary data file and fast
timers, then drive it with a fake shade over WebSocket. They need no dependencies and run
in a few seconds on Node 22+ (for the built-in `WebSocket` client).

```bash
npm test        # node --test test/*.test.mjs
```

## Project layout

```
server.js            the whole server: WebSocket, REST, MQTT, dashboard HTML
matter-bridge.mjs    Matter window covering bridge (Alexa, Apple Home, Google Home)
deploy/              systemd user unit for the bridge
.env.example         configuration template
shades_data.json     runtime state (created automatically)
SETUP.md             first-time setup, power cycle vs. factory reset
NOTES.md             field notes and layered network diagnostics
docs/future-work.md  hardware and firmware ideas
AGENTS.md            guidance for coding agents working on this repo
test/                black-box protocol tests with a fake shade
```

## License

The upstream project's README said "GNU" and the source header said "MIT", and upstream
has no LICENSE file. Until that's settled, treat the original code as the upstream
author's.

*Not affiliated with LinkShades.*
