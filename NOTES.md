# Setup Notes & Hard-Won Learnings

Community tips for getting this running. Candidates for folding into the main README.

---

## DNS Rewrite: Verify the IP is Actually Alive

The most common silent failure: you set up the DNS rewrite months ago pointing at a server IP
that has since changed. The shade will "successfully" resolve the hostname and then get no
response.

Before power-cycling your shade, confirm the rewrite points somewhere real:

```bash
# Does the hostname resolve to your server?
nslookup shade.linkshades.com

# Is something actually listening on port 4000?
curl http://<your-server-ip>:4000/api/health
```

If you get `{"status":"ok",...}` — you're good. If not, fix the DNS or the server before
resetting the shade.

---

## AdGuard Home DNS Rewrite

AdGuard is the easiest way to intercept the hostname without touching your router. Add a
custom DNS rewrite under **Filters → DNS Rewrites**:

- Domain: `shade.linkshades.com`
- Answer: `<your-server-ip>`

Or edit `/opt/AdGuardHome/AdGuardHome.yaml` directly under the `rewrites:` key:

```yaml
rewrites:
  - domain: shade.linkshades.com
    answer: 192.168.1.10
    enabled: true
```

Then restart: `sudo systemctl restart AdGuardHome`

Verify with: `dig +short shade.linkshades.com @<adguard-ip>`

---

## Running as a systemd Service

For a persistent server that survives reboots:

```ini
# /etc/systemd/system/linkshades.service
[Unit]
Description=LinkShades Local Control Server
After=network.target
Wants=network-online.target

[Service]
Type=simple
User=<your-user>
Group=<your-user>
WorkingDirectory=/path/to/Linkshades-LocaL
EnvironmentFile=/path/to/Linkshades-LocaL/.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=linkshades

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now linkshades
# Watch logs live:
journalctl -u linkshades -f
```

---

## Resetting a Shade to Re-Pair

If the shade is stuck trying to reach the old cloud (or a previous local server IP), factory
reset it:

1. Hold the pairing/reset button until the motor twitches or the LED flashes rapidly
2. Power cycle the shade
3. Within ~30 seconds it should appear in the dashboard as a new WebSocket connection

The logs will show:
```
[SHADE] <chipID>: ONLINE pos=<raw> (<pct>%), model=wired, fw=<ver>
```

---

## Diagnosing "Shade Won't Connect" Step by Step

The dashboard now verifies DNS automatically. If the DNS step is green but the shade step
stays spinning, work through these layers in order.

### Layer 1: Is the shade on the network at all?

Check AdGuard's query log filtered to the shade's IP. If you see repeated queries for
`shade.linkshades.com` every ~11 seconds, the shade is alive and actively retrying — DNS is
working. If you see nothing, the shade isn't on WiFi yet.

### Layer 2: DNS resolves but shade still doesn't connect?

DNS (UDP port 53) and WebSocket (TCP port 4000) are different transports. DNS working does
not mean TCP works. The shade can successfully look up the IP and still fail to connect if
something is blocking TCP between the shade and your server.

Set `DEBUG_WS=true` and check the server logs for `[TCP] Connection from <shade-ip>`. If you see the DNS retries in
AdGuard but no TCP entries in the server log, the TCP connection is being dropped in the
network — not a server problem.

### Layer 3: Verify L3 connectivity

From the server, ping the shade:

```bash
ping <shade-ip>
```

If ping fails, the shade isn't reachable at the IP level. If ping succeeds but TCP still
doesn't arrive, something is selectively blocking TCP — most likely AP client isolation.

### Layer 4: AP/Client Isolation (the most common cause)

If the shade is on WiFi and the server is on wired ethernet, many APs block TCP connections
from WiFi clients to wired LAN devices by default. This is called "AP isolation" or "client
isolation."

Symptoms:
- AdGuard shows repeated DNS queries from the shade every ~11 seconds (it's retrying)
- Server can ping the shade successfully
- No `[TCP] Connection from` ever appears in server logs (with `DEBUG_WS=true`)
- DNS (UDP) works; TCP doesn't

DNS still works because AdGuard may be reached via the router, not directly through the AP.

**Fix for TP-Link Omada EAPs:**
Open the Omada app → your network → Wireless → edit your 2.4GHz SSID → disable
**Client Isolation** → save.

**Fix for other APs:**
Look for "AP Isolation", "Client Isolation", or "Wireless Isolation" in your AP/router
settings and disable it for the SSID the shade is on.

### Layer 5: Is your DHCP handing out AdGuard as DNS?

Your Mac might resolve `shade.linkshades.com` correctly (via Tailscale DNS or manual config)
while the shade uses a completely different DNS server handed out by your router's DHCP.

Verify: check AdGuard's query log for queries from the shade's IP. If nothing appears, the
shade is using a different DNS server (e.g. Google's 8.8.8.8) and never asks AdGuard at all.

Fix: in your router's DHCP settings, set the DNS server handed to clients to your AdGuard
IP. On some routers this is under LAN → DHCP → DNS Server.

---

## MQTT Port Default

The server defaults to MQTT port `1883`. If your broker (e.g. Mosquitto, Home Assistant's
built-in broker) runs on a non-standard port, set `MQTT_PORT` in your `.env`.

---

## Position Reporting

The shade sends a status on connect, when a move finishes, and as a 60-second heartbeat. The dashboard reflects the latest status. If it ever looks stale, power-cycling
the shade forces a fresh report.

(Older notes said the shade reports position only on connect. That was an artifact of the
server never acking statuses: the shade kept reconnecting, so the connect status was the
only one anyone saw.)

---

## The `.env` File

Copy `.env.example` (or create `.env`) next to `server.js`. Minimal working example:

```bash
PORT=4000
MQTT_ENABLED=false
SHADE_MIN=73
SHADE_MAX=100
```

Add MQTT credentials only if you're integrating with Home Assistant.
