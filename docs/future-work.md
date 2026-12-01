# Future Work & Hardware Hacking

## Custom Firmware (Loading Code onto the Blind Itself)

Nobody has published a teardown of Linkshades hardware yet. One clue without a
screwdriver: a wired shade's WiFi MAC starts with `3c:71:bf`, which is **Espressif**. The
WebSocket client identifies itself as `arduino-WebSocket-Client`, the Links2004
arduinoWebSockets library. So it's an ESP8266 or ESP32 running Arduino firmware, and the
ESPHome/Tasmota path below is the likely one.

### What's likely inside

Based on the product class (WiFi wired motor, circa 2019-2022), almost certainly one of:

- **Tuya module** (BK7231, WBR1/WBR3, CB3S) — by far the most common in this exact
  product category. Zemismart and similar blind motors use these.
- **ESP8266 or ESP32** — older and more DIY-friendly; would make flashing easy.

### Path if it's a Tuya/Beken module

Flash [OpenBK7231T](https://github.com/openshwprojects/OpenBK7231T_App) — an open-source
Tasmota-equivalent for Beken chips. The Zemismart blind motor community has done this on
nearly identical hardware. References:

- [Zemismart Tasmota templates](https://templates.blakadder.com/zemismart_YH002.html)
- [OpenBK7231T firmware](https://github.com/openshwprojects/OpenBK7231T_App)

### Path if it's ESP8266/ESP32

Standard Tasmota or ESPHome flashing via UART. ESPHome has existing blind motor components.
Tasmota has a shutters/blinds module.

### How to identify the chip

1. Open the motor housing (usually a few screws or friction-fit clips on the end cap)
2. Photograph the PCB clearly — get the part number on the largest non-motor chip
3. Look for a small rectangular WiFi module with a PCB antenna trace
4. Common markings: `ESP-12`, `ESP32-WROOM`, `WBR3`, `CB3S`, `BK7231`
5. Post findings as a GitHub issue with photos — someone will recognize it

### The OTA angle (no screwdriver required)

Since we control `shade.linkshades.com`, if the blind polls an OTA endpoint on boot,
we could potentially serve it a firmware update over the network without opening the
hardware at all.

Watch the server logs carefully after the blind connects — look for any HTTP requests
beyond the initial WebSocket upgrade. If the blind checks something like
`/api/ota` or `/firmware/check`, we can experiment with serving a response.

To capture all traffic from the blind:
```bash
# On the server, watch for any non-WebSocket requests
# (add request logging to server.js for unknown URLs)
```

A `404` handler that logs unknown paths would reveal any OTA polling the firmware does.

---

## Server Improvements

### Persist shade names across restarts

Currently names reset if `shades_data.json` is deleted. Names should survive.

### Position feedback loop

Solved: once the server acks statuses, the shade stays connected and sends a status when a
move finishes. The server also records `targetPosition`/`targetCommand` for each command.
A way to *request* a status on demand is still unknown.

### Investigate undocumented commands

The known command range is 73–100. Values outside this range are documented as "ignored"
but this hasn't been thoroughly tested. There may be undocumented commands for:
- Requesting a status update
- Setting speed
- Triggering a calibration run
- Reading limit switches

The blind's `firstLoad` field in the status message (`"firstLoad": false`) hints at
initialization logic worth understanding.

### Group control

Control multiple shades simultaneously with a single API call. Useful for rooms with
several blinds that should move together.

### `.env.example` file

The repo has `.env` but no `.env.example`. New users have to read the README to know
what variables exist. Add an example file.
