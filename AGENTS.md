# AGENTS.md

Guidance for coding agents working in this repository. Read the README's Protocol section
first: it's the contract this code exists to honor.

## What this is

A single-file Node.js server (`server.js`) that impersonates the defunct LinkShades cloud
at `shade.linkshades.com:4000`, so orphaned LinkShades blinds can be controlled locally.
It began as a copy of `The0ne23/Linkshades-LocaL` and is maintained independently.
The README credits them; keep that credit.

## This controls physical hardware in someone's house

- **A command moves a real blind.** Don't send position or command requests to a live
  shade unless the task needs it. Prefer no-op tests: send the position the shade already
  reports (check `GET /api/shades` first). Restore the original position afterward, and
  say what you moved.
- **Never send text frames to a shade that you haven't reasoned about.** The firmware's
  JSON handling is unknown. Known-safe frames: `{"chipID":N}` (ack) and
  `{"chipID":N,"command":C}` with C in the calibrated range. The `/test` endpoint sends
  arbitrary JSON, so treat it like a loaded tool.
- **Never send a full close or open to test something** when a few percent proves the
  same thing.

## Run and verify

```bash
npm install
npm start                       # node server.js, port 4000
node --check server.js          # the only static check; there's no linter or test suite
```

**Smoke-test changes off the live port.** Copy `server.js` and `shades_data.json` into a
scratch directory, symlink `node_modules`, and run with `PORT=4010`. That instance never
sees a real shade, so it checks startup, the REST paths, validation, offline handling, and
the dashboard HTML without touching hardware. Never run a second instance against the real
`shades_data.json`.

**Live verification** happens through the journal. Set `DEBUG_WS=true` in `.env` to log
every frame, close code, and connection age (`[WS#n] … @12.34s`). Turn it back off when
you're done: it's noisy.

## Deployment

The reference deployment runs `server.js` as a systemd system service
(`Restart=always`, `EnvironmentFile=.env`) and the Matter bridge as a systemd user unit
(`deploy/linkshades-matter.service`). Network prerequisites outside this repo: a DNS
rewrite `shade.linkshades.com → <server-ip>`, and a firewall that allows LAN TCP 4000
and UDP 5540.

- **To deploy a server change:** `node --check server.js`, then restart the service.
  The shade reconnects within about 10s.
- **To deploy a bridge change:** `systemctl --user restart linkshades-matter`.

**Site-specific details** (hosts, IPs, shade IDs, how to reach the dashboard) live in
`AGENTS.local.md`, which is gitignored. Read it if it exists. Never commit those details:
this repository is public.

## Matter bridge (`matter-bridge.mjs`)

- It's a separate process (systemd **user** unit `linkshades-matter`, defined in
  `deploy/`) and talks only to `server.js` REST. Keep it decoupled.
- **Never delete `.matter-storage/`** without being asked: that unpairs the shade from
  the owner's Alexa.
- Matter uses percent closed; `openToMatter`/`matterToOpen` are the only conversion
  points. `MATTER_SWAP_OPEN_CLOSE` exists for Alexa's reported direction quirk.
- **Test with a throwaway controller,** not Alexa: commission with the manual pairing code
  using `@project-chip/matter.js` `CommissioningController`, read or command the window
  covering, then `removeNode(nodeId, true)` so only the owner's fabrics remain. Matter allows
  multiple controllers at once, so this works even while Alexa is paired.
- Needs Node ≥ 20; Node 18 fails at import (`fs.openAsBlob`).

## Invariants in the code

- **Every status frame gets exactly one text reply:** a queued command if one is pending,
  otherwise `{"chipID":N}` (`replyToStatus`). Without it the shade reconnects every 10s.
  `SHADE_ACK=false` exists only to observe that loop.
- **Pings are for liveness, not keepalive.** The shade pongs but ignores pings for its
  idle timer. The 30s ping keeps `lastRxAt` fresh, and 75s of silence drops the socket.
- **Treat `connectedShades` as owned per socket.** On close, delete the entry only if
  it still points at the closing socket; a fresh connection may already have replaced it.
- **Online means "has a live socket, or was seen in the last 30s."** Offline transitions
  and MQTT `offline` come only from the 5s presence sweep, never from a single socket
  close.
- **Calibration applies both ways:** `percentToCommand` for outbound, and
  `positionToPercent` (raw / 10 → `commandToPercent`, clamped) for display and MQTT.
  Reported position ≈ command × 10.
- **Commands go through `sendCommand` / `sendPayload`.** They return
  `sent | queued | offline`; queued commands keep only the newest, expire after 60s, and
  go out as the reply to the next status. Don't write to sockets directly from new code.
- `shades_data.json` is saved on meaningful change, and otherwise at most once a minute.

## Open questions worth investigating

- **The STOP command.** None is known. HA's `STOP` is ignored.
- **Per-shade calibration.** `SHADE_MIN`/`SHADE_MAX` are global today.
- **What `firstLoad` means** in the status frame.
- **Reflashing.** The chip is Espressif, so an ESPHome reflash is plausible; see
  `docs/future-work.md`.

## Conventions

- Keep it one file with no framework and no build step, unless there's a strong reason
  to change that.
- Write log lines with a bracketed area tag (`[SHADE]`, `[QUEUE]`, `[MQTT]`, `[WS#n]`).
  Steady-state traffic is silent unless `DEBUG_WS` is set; state changes always log.
- Record protocol discoveries in the README's Protocol section, with the firmware
  version you observed them on.
