/**
 * LinkShades Local Server
 * 
 * Revive your orphaned LinkShade smart blinds with local control!
 * No cloud required - works completely offline.
 * 
 * Features:
 * - WebSocket server for shade communication
 * - REST API for integration
 * - Home Assistant MQTT discovery (auto-detects shades!)
 * - Web dashboard for manual control
 * 
 * Command format discovered: {"chipID":<id>,"command":73-100}
 * - 73 = Fully closed
 * - 100 = Fully open
 *
 * Connection model (observed, fw 22): the shade expects a text reply to every
 * status frame. If none arrives within 10s it closes the socket (code 1000) and
 * reconnects ~1s later, forever. WebSocket pings do NOT count. Replying with
 * {"chipID":<id>} (no command) keeps the connection open indefinitely, so the
 * server acks every status. Commands that can't be written right now are queued
 * and delivered as the reply to the next status frame.
 * 
 * GitHub: https://github.com/YOUR_USERNAME/linkshades-local
 * License: MIT
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const dns = require('dns').promises;

function getLocalIP() {
    for (const ifaces of Object.values(os.networkInterfaces())) {
        for (const iface of ifaces) {
            if (iface.family === 'IPv4' && !iface.internal) return iface.address;
        }
    }
    return 'localhost';
}

// =============================================================================
// CONFIGURATION - Edit these values for your setup
// =============================================================================
const CONFIG = {
    // Server settings
    PORT: process.env.PORT || 4000,
    
    // MQTT settings for Home Assistant (optional)
    MQTT_ENABLED: process.env.MQTT_ENABLED === 'true' || false,
    MQTT_HOST: process.env.MQTT_HOST || 'localhost',
    MQTT_PORT: parseInt(process.env.MQTT_PORT) || 1883,
    MQTT_USER: process.env.MQTT_USER || '',
    MQTT_PASS: process.env.MQTT_PASS || '',
    MQTT_TOPIC_PREFIX: process.env.MQTT_TOPIC_PREFIX || 'linkshades',
    
    // Shade calibration - adjust these for your shade
    // These values represent the command range (not position)
    SHADE_MIN: parseInt(process.env.SHADE_MIN) || 73,  // Command value for fully closed
    SHADE_MAX: parseInt(process.env.SHADE_MAX) || 100, // Command value for fully open
    
    // Data storage
    DATA_FILE: process.env.DATA_FILE || './shades_data.json',

    // Verbose per-connection WebSocket logging
    DEBUG_WS: process.env.DEBUG_WS === 'true'
};

// Shade connection timing (see header comment)
const ACK_STATUS = process.env.SHADE_ACK !== 'false'; // reply {"chipID"} to each status
// The *_MS env overrides exist so tests can run these timers fast.
const envMs = (name, dflt) => Number(process.env[name]) || dflt;
const PING_INTERVAL_MS = envMs('PING_INTERVAL_MS', 30000); // liveness ping; the shade answers with pong
const DEAD_AFTER_MS = envMs('DEAD_AFTER_MS', 75000);       // no bytes from the shade this long = dead socket
const ONLINE_GRACE_MS = envMs('ONLINE_GRACE_MS', 30000);   // seen within this window = online (covers reconnects)
const QUEUE_TTL_MS = envMs('QUEUE_TTL_MS', 60000);         // drop queued commands older than this
const SWEEP_MS = envMs('SWEEP_MS', 5000);                  // presence sweep interval

// =============================================================================
// MQTT CLIENT (optional - for Home Assistant)
// =============================================================================
let mqttClient = null;

async function setupMQTT() {
    if (!CONFIG.MQTT_ENABLED) {
        console.log('[MQTT] Disabled - set MQTT_ENABLED=true to enable');
        return;
    }
    
    try {
        const mqtt = require('mqtt');
        
        const options = {
            host: CONFIG.MQTT_HOST,
            port: CONFIG.MQTT_PORT,
            username: CONFIG.MQTT_USER || undefined,
            password: CONFIG.MQTT_PASS || undefined
        };
        
        mqttClient = mqtt.connect(options);
        
        mqttClient.on('connect', () => {
            console.log(`[MQTT] Connected to ${CONFIG.MQTT_HOST}:${CONFIG.MQTT_PORT}`);
            
            // Subscribe to command topics
            mqttClient.subscribe(`${CONFIG.MQTT_TOPIC_PREFIX}/+/set`, (err) => {
                if (!err) console.log('[MQTT] Subscribed to command topics');
            });

            // Shades stay connected for hours and only report on change, so
            // (re)announce every known shade whenever the broker connection comes up.
            for (const [chipID, shade] of Object.entries(shadesDB.shades)) {
                publishShadeDiscovery(chipID, shade);
                if (shade.rawPosition != null) publishShadeState(chipID, shade.rawPosition, isOnline(chipID));
            }
        });
        
        mqttClient.on('message', (topic, message) => {
            // Handle commands from Home Assistant
            // Topic format: linkshades/{chipID}/set
            const parts = topic.split('/');
            const match = parts.length === 3 && parts[0] === CONFIG.MQTT_TOPIC_PREFIX &&
                /^\d+$/.test(parts[1]) && parts[2] === 'set' ? [topic, parts[1]] : null;
            if (match) {
                const chipID = match[1];
                const payload = message.toString().trim().toUpperCase();
                // HA sends OPEN/CLOSE/STOP on command_topic and a number on set_position_topic
                let position;
                if (payload === 'OPEN') position = 100;
                else if (payload === 'CLOSE') position = 0;
                else if (payload === 'STOP') {
                    console.log(`[MQTT] STOP for ${chipID} ignored (no known stop command)`);
                    return;
                } else position = Number(payload);
                if (!Number.isFinite(position) || position < 0 || position > 100) {
                    console.log(`[MQTT] Ignoring invalid payload for ${chipID}: ${message}`);
                    return;
                }
                console.log(`[MQTT] Command received: shade ${chipID} -> ${position}%`);
                sendCommand(chipID, percentToCommand(position));
            }
        });
        
        mqttClient.on('error', (err) => {
            console.log(`[MQTT] Error: ${err.message}`);
        });
        
    } catch (err) {
        console.log('[MQTT] mqtt package not installed. Run: npm install mqtt');
    }
}

function publishShadeDiscovery(chipID, shade) {
    if (!mqttClient || !mqttClient.connected) return;
    
    // Home Assistant MQTT Discovery
    const discoveryTopic = `homeassistant/cover/linkshade_${chipID}/config`;
    const config = {
        name: shade.name || `LinkShade ${chipID}`,
        unique_id: `linkshade_${chipID}`,
        device_class: 'shade',
        command_topic: `${CONFIG.MQTT_TOPIC_PREFIX}/${chipID}/set`,
        position_topic: `${CONFIG.MQTT_TOPIC_PREFIX}/${chipID}/position`,
        set_position_topic: `${CONFIG.MQTT_TOPIC_PREFIX}/${chipID}/set`,
        availability_topic: `${CONFIG.MQTT_TOPIC_PREFIX}/${chipID}/available`,
        position_open: 100,
        position_closed: 0,
        payload_available: 'online',
        payload_not_available: 'offline',
        device: {
            identifiers: [`linkshade_${chipID}`],
            name: shade.name || `LinkShade ${chipID}`,
            model: shade.model || 'LinkShade',
            sw_version: shade.firmware ? `v${shade.firmware}` : 'unknown',
            manufacturer: 'LinkShades (Local)'
        }
    };
    
    mqttClient.publish(discoveryTopic, JSON.stringify(config), { retain: true });
    console.log(`[MQTT] Published discovery for shade ${chipID}`);
}

function publishShadeState(chipID, position, online) {
    if (!mqttClient || !mqttClient.connected) return;
    
    const percent = positionToPercent(position);
    
    // Publish position
    mqttClient.publish(
        `${CONFIG.MQTT_TOPIC_PREFIX}/${chipID}/position`,
        String(percent),
        { retain: true }
    );
    
    // Publish availability
    mqttClient.publish(
        `${CONFIG.MQTT_TOPIC_PREFIX}/${chipID}/available`,
        online ? 'online' : 'offline',
        { retain: true }
    );
}

// =============================================================================
// UTILITY FUNCTIONS
// =============================================================================

// Convert user percentage (0-100) to shade command (SHADE_MIN-SHADE_MAX)
function percentToCommand(percent) {
    const range = CONFIG.SHADE_MAX - CONFIG.SHADE_MIN;
    return Math.round(CONFIG.SHADE_MIN + (percent * range / 100));
}

// Convert shade command to user percentage
function commandToPercent(command) {
    const range = CONFIG.SHADE_MAX - CONFIG.SHADE_MIN;
    return Math.round((command - CONFIG.SHADE_MIN) * 100 / range);
}

// Convert raw position (0-1000) to user percentage. The shade reports
// position in the same units as commands x10, so undo the calibration too.
function positionToPercent(position) {
    if (typeof position !== 'number' || !Number.isFinite(position)) return null;
    return Math.max(0, Math.min(100, commandToPercent(position / 10)));
}

// =============================================================================
// DATA STORAGE
// =============================================================================
let shadesDB = { shades: {} };

function loadData() {
    try {
        if (fs.existsSync(CONFIG.DATA_FILE)) {
            shadesDB = JSON.parse(fs.readFileSync(CONFIG.DATA_FILE, 'utf8'));
            console.log(`[DB] Loaded ${Object.keys(shadesDB.shades).length} shade(s)`);
        }
    } catch (err) {
        console.log('[DB] Starting with fresh database');
    }
}

function saveData() {
    try {
        fs.writeFileSync(CONFIG.DATA_FILE, JSON.stringify(shadesDB, null, 2));
        lastSaveAt = Date.now();
    } catch (err) {
        console.log(`[DB] Error saving: ${err.message}`);
    }
}

let lastSaveAt = 0;
function saveDataThrottled() {
    if (Date.now() - lastSaveAt > 60000) saveData();
}

loadData();
// Presence is runtime state; nothing is connected yet after a restart.
for (const shade of Object.values(shadesDB.shades)) shade.online = false;

// Presence sweep: mark shades offline once they miss the grace window.
setInterval(() => {
    for (const [chipID, shade] of Object.entries(shadesDB.shades)) {
        if (shade.online && !isOnline(chipID)) {
            shade.online = false;
            console.log(`[SHADE] ${chipID}: OFFLINE (no poll for ${ONLINE_GRACE_MS / 1000}s)`);
            saveData();
            if (mqttClient?.connected) {
                mqttClient.publish(`${CONFIG.MQTT_TOPIC_PREFIX}/${chipID}/available`, 'offline', { retain: true });
            }
        }
    }
    for (const [chipID, p] of pendingCommands) {
        if (Date.now() - p.queuedAt > QUEUE_TTL_MS) {
            pendingCommands.delete(chipID);
            console.log(`[QUEUE] ${chipID}: dropped stale command ${JSON.stringify(p.payload)}`);
        }
    }
}, SWEEP_MS).unref();

// =============================================================================
// WEBSOCKET SERVER
// =============================================================================
const connectedShades = new Map();
let wsConnSeq = 0;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function parseWebSocketFrame(buffer) {
    if (buffer.length < 2) return null;
    const firstByte = buffer[0];
    const secondByte = buffer[1];
    const opcode = firstByte & 0x0F;
    const masked = (secondByte & 0x80) !== 0;
    let payloadLength = secondByte & 0x7F;
    let offset = 2;

    if (payloadLength === 126) {
        if (buffer.length < 4) return null;
        payloadLength = buffer.readUInt16BE(2);
        offset = 4;
    } else if (payloadLength === 127) {
        if (buffer.length < 10) return null;
        payloadLength = Number(buffer.readBigUInt64BE(2));
        offset = 10;
    }

    let maskKey = null;
    if (masked) {
        if (buffer.length < offset + 4) return null;
        maskKey = buffer.slice(offset, offset + 4);
        offset += 4;
    }

    if (buffer.length < offset + payloadLength) return null;

    let payload = buffer.slice(offset, offset + payloadLength);
    if (masked && maskKey) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) {
            payload[i] ^= maskKey[i % 4];
        }
    }

    return { opcode, payload, totalLength: offset + payloadLength };
}

function sendWebSocketFrame(socket, data, opcode = 0x1) {
    if (socket.destroyed) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    let frame;

    if (payload.length < 126) {
        frame = Buffer.alloc(2 + payload.length);
        frame[0] = 0x80 | opcode;
        frame[1] = payload.length;
        payload.copy(frame, 2);
    } else if (payload.length < 65536) {
        frame = Buffer.alloc(4 + payload.length);
        frame[0] = 0x80 | opcode;
        frame[1] = 126;
        frame.writeUInt16BE(payload.length, 2);
        payload.copy(frame, 4);
    } else {
        frame = Buffer.alloc(10 + payload.length);
        frame[0] = 0x80 | opcode;
        frame[1] = 127;
        frame.writeBigUInt64BE(BigInt(payload.length), 2);
        payload.copy(frame, 10);
    }

    socket.write(frame);
}

function sendToShade(socket, data) {
    const json = JSON.stringify(data);
    console.log(`[WS] >>> ${json}`);
    sendWebSocketFrame(socket, json);
}

const pendingCommands = new Map(); // chipID -> { payload, queuedAt }

function isOnline(chipID) {
    if (connectedShades.has(chipID)) return true;
    const seen = Date.parse(shadesDB.shades[chipID]?.lastSeen || '');
    return Number.isFinite(seen) && Date.now() - seen < ONLINE_GRACE_MS;
}

// A socket is safe to write if it's open and (unless acks are off) the shade
// isn't about to time out an unanswered status.
function liveSocket(chipID) {
    const ws = connectedShades.get(chipID);
    if (!ws || ws.destroyed || !ws.writable) return null;
    if (!ACK_STATUS && Date.now() - ws.lastStatusAt > 8500) return null;
    return ws;
}

// Deliver a payload now if possible, otherwise queue it (latest wins) for the
// shade's next poll. Returns 'sent' | 'queued' | 'offline'.
function sendPayload(chipID, payload) {
    const ws = liveSocket(chipID);
    if (ws) {
        sendToShade(ws, payload);
        return 'sent';
    }
    if (!isOnline(chipID)) return 'offline';
    pendingCommands.set(chipID, { payload, queuedAt: Date.now() });
    console.log(`[QUEUE] ${chipID}: ${JSON.stringify(payload)} (waiting for next poll)`);
    return 'queued';
}

function sendCommand(chipID, command) {
    const shade = shadesDB.shades[chipID];
    const result = sendPayload(chipID, { chipID: parseInt(chipID), command });
    if (shade && result !== 'offline') {
        shade.targetCommand = command;
        shade.targetPosition = commandToPercent(command);
    }
    return result;
}

// Reply to a status frame: a queued command if there is one, else a plain ack.
function replyToStatus(chipID, socket) {
    const p = pendingCommands.get(chipID);
    if (p) {
        pendingCommands.delete(chipID);
        if (Date.now() - p.queuedAt <= QUEUE_TTL_MS) {
            sendToShade(socket, p.payload);
            return;
        }
        console.log(`[QUEUE] ${chipID}: dropped stale command ${JSON.stringify(p.payload)}`);
    }
    if (ACK_STATUS) sendWebSocketFrame(socket, JSON.stringify({ chipID: parseInt(chipID) }));
}

// =============================================================================
// HTTP SERVER & API
// =============================================================================
const server = http.createServer(async (req, res) => {
    const url = req.url;
    console.log(`[HTTP] ${req.method} ${url} from ${req.socket.remoteAddress}`);

    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    
    if (req.method === 'OPTIONS') {
        res.writeHead(200);
        res.end();
        return;
    }

    // Health check
    if (url === '/api/health') {
        const localIP = getLocalIP();
        let dnsResolved = null;
        let dnsMatch = false;
        try {
            const addrs = await dns.resolve4('shade.linkshades.com');
            dnsResolved = addrs[0];
            dnsMatch = addrs.includes(localIP);
        } catch (e) {
            dnsResolved = null;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            status: 'ok',
            connectedShades: connectedShades.size,
            totalShades: Object.keys(shadesDB.shades).length,
            mqttEnabled: CONFIG.MQTT_ENABLED,
            mqtt: mqttClient?.connected || false,
            dnsResolved,
            dnsMatch,
            serverIP: localIP
        }));
        return;
    }

    // List all shades
    if (url === '/api/shades') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const shades = Object.values(shadesDB.shades).map(s => ({
            ...s,
            online: isOnline(s.chipID),
            pendingCommand: pendingCommands.get(s.chipID)?.payload.command ?? null
        }));
        res.end(JSON.stringify(shades));
        return;
    }

    // Set position (percentage)
    if (url.match(/^\/api\/shades\/(\d+)\/position$/) && req.method === 'POST') {
        const chipID = url.match(/^\/api\/shades\/(\d+)\/position$/)[1];
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { position } = JSON.parse(body);
                if (typeof position !== 'number' || !Number.isFinite(position) || position < 0 || position > 100) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'position must be a number between 0 and 100' }));
                    return;
                }
                const command = percentToCommand(position);
                console.log(`[API] Shade ${chipID}: ${position}% -> command ${command}`);

                const status = sendCommand(chipID, command);
                if (status !== 'offline') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status, chipID, position, command }));
                } else {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'offline', chipID }));
                }
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    // Send raw command
    if (url.match(/^\/api\/shades\/(\d+)\/command$/) && req.method === 'POST') {
        const chipID = url.match(/^\/api\/shades\/(\d+)\/command$/)[1];
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { command } = JSON.parse(body);
                if (typeof command !== 'number' || !Number.isFinite(command)) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'command must be a number' }));
                    return;
                }
                console.log(`[API] Shade ${chipID}: raw command ${command}`);

                const status = sendCommand(chipID, command);
                if (status !== 'offline') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status, chipID, command }));
                } else {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'offline', chipID }));
                }
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    // Test endpoint (any JSON)
    if (url.match(/^\/api\/shades\/(\d+)\/test$/) && req.method === 'POST') {
        const chipID = url.match(/^\/api\/shades\/(\d+)\/test$/)[1];
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const data = JSON.parse(body);
                const status = sendPayload(chipID, data);
                if (status !== 'offline') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status, data }));
                } else {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ status: 'offline' }));
                }
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    // Dashboard
    if (url === '/' || url === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(getDashboardHTML());
        return;
    }

    res.writeHead(404);
    res.end('Not Found');
});

server.on('connection', (socket) => {
    if (CONFIG.DEBUG_WS) console.log(`[TCP] Connection from ${socket.remoteAddress}`);
});

// WebSocket upgrade handler
server.on('upgrade', (req, socket, head) => {
    const connId = ++wsConnSeq;
    const connStart = Date.now();
    const debug = (msg) => { if (CONFIG.DEBUG_WS) console.log(`[WS#${connId}] ${msg} @${((Date.now() - connStart) / 1000).toFixed(2)}s`); };
    debug(`connect from ${socket.remoteAddress} ${req.url} ua=${req.headers['user-agent']}`);
    socket.lastRxAt = Date.now();

    const key = req.headers['sec-websocket-key'];
    const protocol = req.headers['sec-websocket-protocol'];

    if (!key) {
        socket.destroy();
        return;
    }

    const acceptKey = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');

    const responseHeaders = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey}`
    ];
    if (protocol) responseHeaders.push(`Sec-WebSocket-Protocol: ${protocol}`);

    socket.write(responseHeaders.join('\r\n') + '\r\n\r\n');

    let shadeChipID = null;
    let buffer = Buffer.alloc(0);

    const liveness = setInterval(() => {
        if (Date.now() - socket.lastRxAt > DEAD_AFTER_MS) {
            console.log(`[WS#${connId}] no traffic from ${shadeChipID || socket.remoteAddress} for ${DEAD_AFTER_MS / 1000}s, dropping`);
            socket.destroy();
            return;
        }
        sendWebSocketFrame(socket, Buffer.alloc(0), 0x9);
    }, PING_INTERVAL_MS);

    socket.on('data', (data) => {
        socket.lastRxAt = Date.now();
        buffer = Buffer.concat([buffer, data]);

        while (buffer.length >= 2) {
            const frame = parseWebSocketFrame(buffer);
            if (!frame) break;

            buffer = buffer.slice(frame.totalLength);

            if (frame.opcode === 0x8) {
                debug(`close frame code=${frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 'none'}`);
                socket.end();
                return;
            }
            if (frame.opcode === 0x9) {
                sendWebSocketFrame(socket, frame.payload, 0xA);
                continue;
            }
            if (frame.opcode === 0xA) continue;

            if (frame.opcode === 0x1 || frame.opcode === 0x2) {
                const message = frame.payload.toString('utf8');
                debug(`<<< ${message}`);

                try {
                    const data = JSON.parse(message);
                    
                    if (data.chipID) {
                        const chipID = String(data.chipID);
                        shadeChipID = chipID;
                        const prev = connectedShades.get(chipID);
                        if (prev && prev !== socket) prev.destroy(); // stale connection from the last poll
                        connectedShades.set(chipID, socket);

                        // Update database
                        if (!shadesDB.shades[chipID]) {
                            shadesDB.shades[chipID] = {
                                chipID: chipID,
                                name: `LinkShade ${chipID}`,
                                firstSeen: new Date().toISOString()
                            };
                        }
                        
                        const shade = shadesDB.shades[chipID];
                        const wasOnline = shade.online === true && isOnline(chipID);
                        const changed = !wasOnline || shade.rawPosition !== data.position ||
                            shade.model !== data.model || shade.firmware !== data.version;
                        shade.lastSeen = new Date().toISOString();
                        shade.online = true;
                        shade.model = data.model;
                        shade.firmware = data.version;
                        shade.rawPosition = data.position;
                        shade.currentPosition = positionToPercent(data.position);

                        if (changed) {
                            console.log(`[SHADE] ${chipID}: ${wasOnline ? '' : 'ONLINE '}pos=${data.position} (${shade.currentPosition}%), model=${data.model}, fw=${data.version}`);
                            saveData();
                            publishShadeDiscovery(chipID, shade);
                            publishShadeState(chipID, data.position, true);
                        } else {
                            saveDataThrottled();
                        }

                        socket.lastStatusAt = Date.now();
                        replyToStatus(chipID, socket);
                    }
                } catch (e) {
                    console.log(`[WS] Parse error: ${e.message}`);
                }
            }
        }
    });

    socket.on('close', (hadError) => {
        clearInterval(liveness);
        debug(`closed chip=${shadeChipID || 'unknown'} hadError=${hadError}`);
        // Only drop the map entry if it still points at this socket; the shade
        // usually reconnects before the old socket finishes closing.
        if (shadeChipID && connectedShades.get(shadeChipID) === socket) {
            connectedShades.delete(shadeChipID);
        }
        // Offline transitions are handled by the presence sweep, not per-close.
    });

    socket.on('error', (err) => console.log(`[WS] Error: ${err.message}`));
});

// =============================================================================
// WEB DASHBOARD
// =============================================================================
function getDashboardHTML() {
    const serverIP = getLocalIP();
    return `<!DOCTYPE html>
<html>
<head>
    <title>LinkShades Local Control</title>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta charset="UTF-8">
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #1a1a2e; color: #eee; padding: 20px; min-height: 100vh; }
        .container { max-width: 500px; margin: 0 auto; }
        h1 { text-align: center; margin-bottom: 20px; font-size: 1.5em; }
        .card { background: #16213e; padding: 20px; border-radius: 12px; margin-bottom: 15px; box-shadow: 0 4px 6px rgba(0,0,0,0.3); }
        .online { color: #4ade80; }
        .offline { color: #f87171; }
        .shade-name { font-size: 1.2em; font-weight: 600; }
        .shade-info { font-size: 0.85em; opacity: 0.7; margin: 5px 0; }
        .position-display { font-size: 3.5em; text-align: center; margin: 20px 0; font-weight: 300; }
        .slider { width: 100%; height: 8px; border-radius: 4px; background: #334155; -webkit-appearance: none; margin: 20px 0; }
        .slider::-webkit-slider-thumb { -webkit-appearance: none; width: 28px; height: 28px; background: #3b82f6; border-radius: 50%; cursor: pointer; }
        .buttons { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 15px 0; }
        .btn { padding: 16px; border: none; border-radius: 8px; background: #3b82f6; color: white; cursor: pointer; font-size: 16px; font-weight: 500; transition: all 0.2s; }
        .btn:hover { background: #2563eb; transform: translateY(-1px); }
        .btn:active { transform: translateY(0); }
        .btn-close { background: #6366f1; }
        .btn-close:hover { background: #4f46e5; }
        .btn-open { background: #22c55e; }
        .btn-open:hover { background: #16a34a; }
        .preset-buttons { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
        .preset-buttons .btn { padding: 12px 8px; font-size: 14px; background: #334155; }
        .preset-buttons .btn:hover { background: #475569; }
        .log { background: #0f172a; padding: 12px; border-radius: 8px; font-size: 11px; max-height: 180px; overflow-y: auto; font-family: monospace; }
        .section-title { font-size: 0.9em; font-weight: 600; margin-bottom: 10px; opacity: 0.8; }
        .test-input { width: 100%; padding: 10px; border: 1px solid #334155; border-radius: 6px; background: #0f172a; color: #eee; font-family: monospace; font-size: 12px; margin-bottom: 10px; }
        .steps { display: flex; flex-direction: column; gap: 12px; }
        .step { display: flex; align-items: flex-start; gap: 12px; }
        .step-icon { width: 24px; height: 24px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 13px; flex-shrink: 0; margin-top: 1px; background: #334155; color: #94a3b8; }
        .step.done .step-icon { background: #166534; color: #4ade80; }
        .step.waiting .step-icon { background: #1e3a5f; color: #60a5fa; }
        .step.error .step-icon { background: #7f1d1d; color: #f87171; }
        .step-label { font-size: 0.95em; font-weight: 500; }
        .step-sub { font-size: 0.78em; opacity: 0.6; margin-top: 2px; }
        .step.done .step-sub { opacity: 0.5; }
        @keyframes spin { to { transform: rotate(360deg); } }
        .spin { display: inline-block; animation: spin 1.2s linear infinite; }
        .dns-hint { background: #0f172a; border-radius: 8px; padding: 14px; margin-top: 0; }
        .dns-hint code { background: #1e293b; padding: 2px 6px; border-radius: 4px; font-size: 0.85em; color: #93c5fd; }
        .dns-hint ul { margin: 8px 0 0 16px; font-size: 0.85em; opacity: 0.75; line-height: 1.8; }
        .dns-hint .dns-arrow { font-size: 0.85em; margin: 10px 0 0; opacity: 0.8; }
    </style>
</head>
<body>
    <div class="container">
        <h1>🏠 LinkShades Control</h1>
        
        <div class="card">
            <div class="steps">
                <div class="step done">
                    <div class="step-icon">✓</div>
                    <div>
                        <div class="step-label">Server running</div>
                        <div class="step-sub">Listening on port 4000 — you're connected</div>
                    </div>
                </div>
                <div class="step waiting" id="stepDns">
                    <div class="step-icon"><span class="spin">↻</span></div>
                    <div>
                        <div class="step-label">DNS redirect</div>
                        <div class="step-sub" id="stepDnsSub">Point shade.linkshades.com → this server</div>
                    </div>
                </div>
                <div class="step waiting" id="stepShade">
                    <div class="step-icon"><span class="spin">↻</span></div>
                    <div>
                        <div class="step-label">Waiting for shade</div>
                        <div class="step-sub" id="stepShadeSub">Power-cycle shade after DNS is set</div>
                    </div>
                </div>
                <div class="step" id="stepMqtt" style="display:none">
                    <div class="step-icon" id="stepMqttIcon">○</div>
                    <div>
                        <div class="step-label">MQTT</div>
                        <div class="step-sub" id="stepMqttSub">Checking...</div>
                    </div>
                </div>
            </div>
        </div>

        <div class="card" id="dnsCard">
            <div class="section-title">📡 Network Setup Required</div>
            <div class="dns-hint">
                <p style="font-size:0.85em">Add a DNS rewrite so your shade can find this server:</p>
                <ul>
                    <li><strong>Domain:</strong> <code>shade.linkshades.com</code></li>
                    <li><strong>Answer:</strong> <code id="serverIp">${serverIP}</code></li>
                </ul>
                <p class="dns-arrow">→ AdGuard: <em>Filters → DNS Rewrites</em></p>
                <p class="dns-arrow">→ Pi-hole: <em>Local DNS → DNS Records</em></p>
                <p class="dns-arrow">→ Router: <em>Custom DNS / Hosts entry</em></p>
            </div>
            <p style="font-size:0.8em;opacity:0.55;margin-top:12px">Then power-cycle your shade — it should appear within 30 seconds.</p>
        </div>

        <div id="shades"></div>

        <div class="card">
            <div class="section-title">Activity Log</div>
            <div class="log" id="log"><span style="opacity:0.4">No activity yet</span></div>
        </div>

        <div class="card">
            <div class="section-title">🔧 Raw Command</div>
            <input type="text" class="test-input" id="testChipID" placeholder="Shade ID">
            <input type="text" class="test-input" id="testCmd" value='{"command":100}'>
            <button class="btn" onclick="sendTest()" style="width:100%">Send Command</button>
        </div>
    </div>
    
    <script>
        function log(msg) {
            const el = document.getElementById('log');
            const time = new Date().toLocaleTimeString();
            if (el.querySelector('span')) el.innerHTML = '';
            el.innerHTML = time + ': ' + msg + '\\n' + el.innerHTML;
            if (el.innerHTML.length > 5000) el.innerHTML = el.innerHTML.substring(0, 5000);
        }
        
        async function sendTest() {
            const cmd = document.getElementById('testCmd').value;
            const chipID = document.getElementById('testChipID').value.trim();
            if (!chipID) { log('Error: enter a shade ID first'); return; }
            log('>>> ' + cmd);
            try {
                const r = await fetch('/api/shades/' + chipID + '/test', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: cmd
                });
                const d = await r.json();
                log('Sent: ' + JSON.stringify(d.data || d));
            } catch(e) {
                log('Error: ' + e.message);
            }
        }
        
        function setStep(id, state, sub) {
            const el = document.getElementById(id);
            el.className = 'step ' + state;
            const icon = el.querySelector('.step-icon');
            if (state === 'done')    icon.innerHTML = '✓';
            else if (state === 'waiting') icon.innerHTML = '<span class="spin">↻</span>';
            else if (state === 'error')   icon.innerHTML = '✕';
            else icon.innerHTML = '○';
            if (sub !== undefined) document.getElementById(id + 'Sub').textContent = sub;
        }

        async function loadShades() {
            try {
                const [health, shades] = await Promise.all([
                    fetch('/api/health').then(r => r.json()),
                    fetch('/api/shades').then(r => r.json())
                ]);

                // DNS step (server-verified)
                if (health.dnsMatch) {
                    setStep('stepDns', 'done', 'shade.linkshades.com → ' + health.dnsResolved);
                    document.getElementById('dnsCard').style.display = 'none';
                } else if (health.dnsResolved) {
                    setStep('stepDns', 'error', 'Resolves to ' + health.dnsResolved + ', expected ' + health.serverIP);
                } else {
                    setStep('stepDns', 'error', 'shade.linkshades.com not resolving — check DNS');
                }

                // MQTT step
                const mqttStep = document.getElementById('stepMqtt');
                if (health.mqttEnabled) {
                    mqttStep.style.display = '';
                    if (health.mqtt) {
                        setStep('stepMqtt', 'done', 'Connected to broker');
                    } else {
                        setStep('stepMqtt', 'error', 'Cannot reach MQTT broker');
                    }
                }

                const anyOnline = shades.some(s => s.online);
                const knownShades = shades.length > 0;

                // Shade step
                if (anyOnline) {
                    const count = shades.filter(s => s.online).length;
                    setStep('stepShade', 'done', count + ' shade' + (count > 1 ? 's' : '') + ' connected');
                } else if (knownShades) {
                    setStep('stepShade', 'error', 'Shade offline — power-cycle to reconnect');
                } else {
                    setStep('stepShade', 'waiting', 'Power-cycle shade after DNS is set');
                }

                // Auto-fill raw command chipID
                const testChipIDInput = document.getElementById('testChipID');
                if (!testChipIDInput.value && shades.length > 0) testChipIDInput.value = shades[0].chipID;

                // Shade cards
                if (shades.length === 0) {
                    document.getElementById('shades').innerHTML = '';
                    return;
                }
                let html = '';
                for (const s of shades) {
                    html += \`
                        <div class="card">
                            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
                                <span class="shade-name">\${s.name || 'LinkShade'}</span>
                                <span class="\${s.online ? 'online' : 'offline'}">● \${s.online ? 'Online' : 'Offline'}</span>
                            </div>
                            <div class="shade-info">ID: \${s.chipID} | Model: \${s.model || '?'} | FW: \${s.firmware || '?'}</div>
                            <div class="shade-info">Raw position: \${s.rawPosition != null ? Math.round(s.rawPosition) : '?'}\${s.pendingCommand != null ? ' · command queued for next poll' : ''}</div>
                            <div class="position-display">\${s.currentPosition != null ? s.currentPosition : '—'}%</div>
                            <input type="range" class="slider" min="0" max="100" value="\${s.currentPosition || 0}"
                                   onchange="setPosition('\${s.chipID}', this.value)" \${s.online ? '' : 'disabled'}>
                            <div class="buttons">
                                <button class="btn btn-close" onclick="setPosition('\${s.chipID}', 0)" \${s.online ? '' : 'disabled'}>⬇️ Close</button>
                                <button class="btn btn-open" onclick="setPosition('\${s.chipID}', 100)" \${s.online ? '' : 'disabled'}>⬆️ Open</button>
                            </div>
                            <div class="section-title">Presets</div>
                            <div class="preset-buttons">
                                <button class="btn" onclick="setPosition('\${s.chipID}', 25)" \${s.online ? '' : 'disabled'}>25%</button>
                                <button class="btn" onclick="setPosition('\${s.chipID}', 50)" \${s.online ? '' : 'disabled'}>50%</button>
                                <button class="btn" onclick="setPosition('\${s.chipID}', 75)" \${s.online ? '' : 'disabled'}>75%</button>
                                <button class="btn" onclick="setPosition('\${s.chipID}', 90)" \${s.online ? '' : 'disabled'}>90%</button>
                            </div>
                        </div>
                    \`;
                }
                document.getElementById('shades').innerHTML = html;
            } catch(e) {
                log('Error loading: ' + e.message);
            }
        }
        
        async function sendCmd(chipID, command) {
            log('>>> command: ' + command);
            try {
                await fetch('/api/shades/' + chipID + '/command', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({ command })
                });
                setTimeout(loadShades, 1500);
            } catch(e) {
                log('Error: ' + e.message);
            }
        }
        
        async function setPosition(chipID, percent) {
            log('>>> position: ' + percent + '%');
            try {
                const r = await fetch('/api/shades/' + chipID + '/position', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({ position: parseInt(percent) })
                });
                const j = await r.json();
                log('<<< ' + (j.status || j.error) + (j.command != null ? ' (command ' + j.command + ')' : ''));
                setTimeout(loadShades, 1500);
            } catch(e) {
                log('Error: ' + e.message);
            }
        }
        
        loadShades();
        setInterval(loadShades, 3000);
    </script>
</body>
</html>`;
}

// =============================================================================
// START SERVER
// =============================================================================
server.listen(CONFIG.PORT, '0.0.0.0', async () => {
    console.log('');
    console.log('╔═══════════════════════════════════════════════════════════╗');
    console.log('║         LinkShades Local Server - Running!                ║');
    console.log('╠═══════════════════════════════════════════════════════════╣');
    console.log(`║  Dashboard:  http://localhost:${CONFIG.PORT}                        ║`);
    console.log(`║  API:        http://localhost:${CONFIG.PORT}/api/shades             ║`);
    console.log('╠═══════════════════════════════════════════════════════════╣');
    console.log(`║  Shade Range: ${CONFIG.SHADE_MIN} (closed) to ${CONFIG.SHADE_MAX} (open)              ║`);
    console.log('╠═══════════════════════════════════════════════════════════╣');
    console.log('║  Commands:                                                ║');
    console.log('║    {"chipID":ID,"command":73-100}                         ║');
    console.log('╚═══════════════════════════════════════════════════════════╝');
    console.log('');
    
    await setupMQTT();
});
