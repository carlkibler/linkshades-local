# Setup & Reset Process Guide

This document walks through the full process of getting orphaned Linkshades blinds working
with this local server — including how to verify everything is ready before touching the blind,
what you'll see in the logs at each stage, and the difference between a power cycle and a
factory reset.

---

## How It All Works

The blind has its WiFi credentials stored in firmware. On every boot it:

1. Connects to your home WiFi (credentials already stored)
2. Does a DNS lookup for `shade.linkshades.com`
3. Opens a WebSocket connection to that address on port 4000
4. Sends a status message with its chip ID and current position
5. Waits for a reply. This server acks every status, so the connection stays open and
   commands go straight through. Without a reply the shade hangs up after 10s and
   reconnects (see the README's Protocol section).

The cloud is dead, so step 3 used to fail. This project replaces step 3 by intercepting the
DNS lookup and pointing it at your own server. **The blind never knows the difference.**

No app is required after initial setup. No cloud account. No re-flashing.

---

## Step 1: Verify the Server Is Ready

Before touching the blind at all, confirm the server is up and the DNS is working.

**Check the server:**
```bash
curl http://<your-server-ip>:4000/api/health
```
Expected response:
```json
{"status":"ok","connectedShades":0,"totalShades":0,"mqtt":true}
```
If this fails, the blind has nowhere to connect to — fix the server first.

**Check DNS is intercepted:**
```bash
# Replace with your AdGuard/Pi-hole IP
dig +short shade.linkshades.com @<dns-server-ip>
```
Expected: your server's IP address.

If it resolves to something else (or the old dead cloud IP `142.93.88.116`), your DNS
rewrite isn't active. Fix that before proceeding.

**Watch the server logs live** (open this in a terminal and leave it running):
```bash
journalctl -u linkshades -f
# or if running manually:
node server.js
```

---

## Step 2: Power Cycle First (Try This Before a Full Reset)

A factory reset wipes the blind's WiFi credentials. You almost certainly don't need that.

**Just unplug the blind for 10 seconds and plug it back in.**

On reconnect, the blind does a fresh DNS lookup. If the DNS rewrite is in place, it'll find
your local server instead of the dead cloud. That's it.

**What you'll see in the logs within ~30 seconds:**

```
[SHADE] 3398828: ONLINE pos=850 (85%), model=wired, fw=24
[MQTT] Published discovery for shade 3398828
```

(Set `DEBUG_WS=true` in `.env` to see every connection and frame as well.)

Then open `http://<your-server-ip>:4000` — the blind should appear in the dashboard with
its current position. Try Open/Close.

If this works: **you're done. Skip the factory reset section entirely.**

---

## Step 3: Factory Reset (Only If Power Cycle Didn't Work)

You need a factory reset if:
- The blind never connects after a power cycle (may have stale cached IP in firmware)
- The blind is on a WiFi network you no longer have access to
- You're setting up a blind that was previously someone else's

**What a factory reset does:**
- Wipes stored WiFi credentials
- Returns the blind to "new device" mode (creates its own temporary WiFi hotspot)
- After reset you MUST re-provision the WiFi before it can connect to your server

### Reset Procedure

The exact button behavior isn't officially documented (the Linkshades website is offline),
but based on the hardware and community reports:

1. With the blind powered on, locate the button on the motor head
2. Hold it for approximately **10 seconds** until you see one of:
   - The motor briefly twitches/jogs
   - An LED flashes rapidly
3. Release the button
4. Power cycle the blind (unplug 10 seconds, replug)

### Re-Provisioning WiFi After a Reset

After a factory reset, the blind can no longer reach your WiFi. You need to give it
credentials again. The original Linkshades app (iOS/Android) did this, but the app
may no longer be available or functional.

**Options:**

**Option A — Original app (if still available):**
The blind likely enters SoftAP mode after reset, creating a temporary WiFi network
(look for something like `LinkShades-XXXXXX` in your WiFi list). The app connects to
this, sends your home WiFi credentials, and the blind joins your network.

**Option B — Manual SoftAP provisioning:**
If the app is unavailable, try connecting directly to the blind's temporary hotspot:
1. Look for a new WiFi network after the reset (name pattern unknown — check for
   unfamiliar networks)
2. Connect your phone/laptop to it
3. A captive portal may open automatically, or try browsing to `192.168.4.1`
4. Enter your home WiFi SSID and password

**Option C — Don't reset (preferred):**
Avoid this situation by using a power cycle instead of a factory reset whenever possible.
If you still have the original Linkshades app installed, keep it around for re-provisioning.

---

## Troubleshooting

### Blind connects but the log shows the old cloud IP

Your DNS rewrite isn't being used. Check which DNS server the blind is using — it may be
hardcoded to `8.8.8.8` or your router rather than AdGuard. Force all DNS through AdGuard
at the router level, or add a firewall rule redirecting UDP/53 to AdGuard.

### Shade disconnects and reconnects every ~10 seconds

The shade isn't getting a reply to its status messages. Make sure `SHADE_ACK` isn't set
to `false` and you're running the current `server.js`. With `DEBUG_WS=true`, each cycle
shows as `close frame code=1000 @10.04s`.

### Blind connects, appears in dashboard, but won't move

The default command range is 73 (closed) to 100 (open). Your blind may be calibrated
differently. Use the Raw Command box in the dashboard to probe — try sending `70`, `75`,
`85`, `95` and observe if/when the blind moves. Then set `SHADE_MIN` and `SHADE_MAX` in
`.env` accordingly.

### Nothing appears in the logs at all

- Confirm the blind is on the same network/VLAN as the server
- Confirm port 4000 is not firewalled: `ss -tlnp | grep 4000`
- Confirm the blind actually did a DNS lookup (check AdGuard's query log for
  `shade.linkshades.com`)
