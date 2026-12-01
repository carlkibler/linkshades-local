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
            broadcast();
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

// "Moving" = a command was sent/queued and the shade hasn't reported since.
// Runtime only (never persisted). Entries expire so a lost command can't leave
// the dashboard showing "Moving" forever.
const MOVING_TTL_MS = 3 * 60 * 1000;
const movingShades = new Map(); // chipID -> startedAt

function isMoving(chipID) {
    const t = movingShades.get(chipID);
    return t !== undefined && Date.now() - t < MOVING_TTL_MS;
}

// Public JSON shape for a shade (shared by /api/shades and /api/events).
function shadeView(s) {
    return {
        ...s,
        online: isOnline(s.chipID),
        pendingCommand: pendingCommands.get(s.chipID)?.payload.command ?? null,
        moving: isMoving(s.chipID)
    };
}

// Server-Sent Events: push the shade list to dashboards whenever state changes.
const sseClients = new Set();
function broadcast() {
    if (sseClients.size === 0) return;
    const msg = `data: ${JSON.stringify(Object.values(shadesDB.shades).map(shadeView))}\n\n`;
    for (const c of sseClients) c.write(msg);
}
setInterval(() => {
    let expired = false;
    for (const [chipID, t] of movingShades) {
        if (Date.now() - t >= MOVING_TTL_MS) { movingShades.delete(chipID); expired = true; }
    }
    if (expired) broadcast();
    for (const c of sseClients) c.write(': keepalive\n\n');
}, 25000).unref();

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
        movingShades.set(chipID, Date.now());
        broadcast();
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
            serverIP: localIP,
            calibration: { min: CONFIG.SHADE_MIN, max: CONFIG.SHADE_MAX }
        }));
        return;
    }

    // List all shades
    if (url === '/api/shades') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(Object.values(shadesDB.shades).map(shadeView)));
        return;
    }

    // Live updates (Server-Sent Events)
    if (url === '/api/events') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        });
        res.write('retry: 3000\n\n');
        res.write(`data: ${JSON.stringify(Object.values(shadesDB.shades).map(shadeView))}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
    }

    // Rename a shade
    if (url.match(/^\/api\/shades\/(\d+)\/name$/) && req.method === 'POST') {
        const chipID = url.match(/^\/api\/shades\/(\d+)\/name$/)[1];
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            const fail = (code, error) => {
                res.writeHead(code, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error }));
            };
            let name;
            try { name = JSON.parse(body).name; } catch (e) { return fail(400, 'invalid JSON'); }
            if (typeof name !== 'string') return fail(400, 'name must be a string');
            name = name.trim();
            if (name.length < 1 || name.length > 40) return fail(400, 'name must be 1-40 characters');
            const shade = shadesDB.shades[chipID];
            if (!shade) return fail(404, 'unknown shade');
            shade.name = name;
            saveData();
            publishShadeDiscovery(chipID, shade);
            broadcast();
            console.log(`[API] Shade ${chipID}: renamed to "${name}"`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok', chipID, name }));
        });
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
                        const positionChanged = shade.rawPosition !== data.position;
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
                        // The move is done when the shade reports a new position or the target.
                        // Not on any status: the 60s heartbeat can land mid-move carrying the
                        // old position (observed: 52%->100% took ~56s). A status with a command
                        // still queued isn't the move finishing either.
                        const atTarget = shade.targetCommand != null &&
                            Math.abs(data.position / 10 - shade.targetCommand) <= 1;
                        if (!pendingCommands.has(chipID) && (positionChanged || atTarget)) {
                            movingShades.delete(chipID);
                        }
                        replyToStatus(chipID, socket);
                        broadcast();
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
<html lang="en">
<head>
    <title>LinkShades Local Control</title>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta charset="UTF-8">
    <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%2316213e'/%3E%3Crect x='6' y='6' width='20' height='4' rx='1' fill='%233b82f6'/%3E%3Crect x='6' y='12' width='20' height='4' rx='1' fill='%233b82f6'/%3E%3Crect x='6' y='18' width='20' height='4' rx='1' fill='%233b82f6' opacity='.5'/%3E%3C/svg%3E">
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #1a1a2e; color: #eee; padding: 20px; min-height: 100vh; }
        .container { max-width: 500px; margin: 0 auto; }
        h1 { text-align: center; margin-bottom: 20px; font-size: 1.5em; }
        .card { background: #16213e; padding: 20px; border-radius: 12px; margin-bottom: 15px; box-shadow: 0 4px 6px rgba(0,0,0,0.3); }
        .online { color: #4ade80; }
        .offline { color: #f87171; }
        .shade-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 6px; }
        .name-wrap { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
        .shade-name { font-size: 1.2em; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .icon-btn { background: none; border: none; color: #94a3b8; cursor: pointer; font-size: 16px; padding: 8px; border-radius: 6px; min-width: 36px; min-height: 36px; }
        .icon-btn:hover { background: #334155; color: #eee; }
        .name-input { flex: 1; min-width: 0; padding: 8px 10px; border: 1px solid #3b82f6; border-radius: 6px; background: #0f172a; color: #eee; font-size: 1em; }
        .status { white-space: nowrap; font-size: 0.9em; }
        .shade-info { font-size: 0.85em; opacity: 0.7; margin: 5px 0; }
        .position-display { font-size: 3.5em; text-align: center; margin: 20px 0 10px; font-weight: 300; }
        .position-display.moving { color: #fbbf24; font-size: 2.2em; margin: 28px 0 18px; }
        .moving-dot { display: inline-block; animation: pulse 1.2s ease-in-out infinite; }
        @keyframes pulse { 50% { opacity: 0.3; } }
        .slider { width: 100%; height: 8px; border-radius: 4px; background: #334155; -webkit-appearance: none; appearance: none; margin: 20px 0; }
        .slider::-webkit-slider-thumb { -webkit-appearance: none; width: 28px; height: 28px; background: #3b82f6; border-radius: 50%; cursor: pointer; }
        .slider::-moz-range-thumb { width: 28px; height: 28px; background: #3b82f6; border: none; border-radius: 50%; cursor: pointer; }
        .slider:disabled { opacity: 0.4; }
        .buttons { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 15px 0; }
        .btn { padding: 16px; border: none; border-radius: 8px; background: #3b82f6; color: white; cursor: pointer; font-size: 16px; font-weight: 500; transition: all 0.2s; }
        .btn:hover { background: #2563eb; transform: translateY(-1px); }
        .btn:active { transform: translateY(0); }
        .btn:disabled { opacity: 0.4; cursor: not-allowed; transform: none; }
        .btn-close { background: #6366f1; }
        .btn-close:hover { background: #4f46e5; }
        .btn-open { background: #22c55e; }
        .btn-open:hover { background: #16a34a; }
        .preset-buttons { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
        .preset-buttons .btn { padding: 12px 8px; font-size: 14px; background: #334155; }
        .preset-buttons .btn:hover { background: #475569; }
        .log { background: #0f172a; padding: 12px; border-radius: 8px; font-size: 11px; max-height: 180px; overflow-y: auto; font-family: monospace; white-space: pre-wrap; }
        .section-title { font-size: 0.9em; font-weight: 600; margin-bottom: 10px; opacity: 0.8; }
        .test-input { width: 100%; padding: 10px; border: 1px solid #334155; border-radius: 6px; background: #0f172a; color: #eee; font-family: monospace; font-size: 12px; margin-bottom: 10px; }
        details { margin-top: 14px; border-top: 1px solid #263550; padding-top: 12px; }
        summary { cursor: pointer; font-size: 0.9em; font-weight: 600; opacity: 0.85; padding: 6px 0; }
        .cal-note { font-size: 0.8em; opacity: 0.65; margin: 8px 0 12px; line-height: 1.7; }
        .cal-note code { background: #1e293b; padding: 2px 6px; border-radius: 4px; color: #93c5fd; }
        .stepper { display: grid; grid-template-columns: repeat(2, 1fr) 1.3fr repeat(2, 1fr); gap: 6px; align-items: stretch; }
        .stepper .btn { padding: 12px 4px; font-size: 14px; background: #334155; }
        .stepper .btn:hover { background: #475569; }
        .stepper .cal-val { text-align: center; font-size: 1.2em; margin: 0; padding: 8px 2px; }
        .cal-send { width: 100%; margin-top: 10px; }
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
        button:focus-visible, input:focus-visible, summary:focus-visible { outline: 2px solid #93c5fd; outline-offset: 2px; }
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
                        <div class="step-label" id="stepDnsLabel">DNS redirect</div>
                        <div class="step-sub" id="stepDnsSub">Point shade.linkshades.com → this server</div>
                    </div>
                </div>
                <div class="step waiting" id="stepShade">
                    <div class="step-icon"><span class="spin">↻</span></div>
                    <div>
                        <div class="step-label" id="stepShadeLabel">Waiting for shade</div>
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
            <div class="log" id="log" aria-live="polite"><span style="opacity:0.4">No activity yet</span></div>
        </div>

        <div class="card">
            <details style="margin:0;border:0;padding:0">
                <summary>Advanced: raw JSON</summary>
                <p class="cal-note">Sends arbitrary JSON straight to the shade hardware. The firmware's handling of unknown frames is untested; stick to <code>{"command":N}</code> in the calibrated range.</p>
                <label for="testChipID" class="section-title" style="display:block">Shade ID</label>
                <input type="text" class="test-input" id="testChipID" placeholder="Shade ID">
                <label for="testCmd" class="section-title" style="display:block">JSON payload</label>
                <input type="text" class="test-input" id="testCmd" value='{"command":100}'>
                <button class="btn" onclick="sendTest()" style="width:100%">Send JSON</button>
            </details>
        </div>
    </div>

    <script>
        var cal = { min: null, max: null };
        var cards = {};        // chipID -> card state + elements

        function log(msg) {
            var el = document.getElementById('log');
            var time = new Date().toLocaleTimeString();
            if (el.querySelector('span')) el.textContent = '';
            el.textContent = (time + ': ' + msg + '\\n' + el.textContent).substring(0, 5000);
        }

        function ago(iso) {
            var t = Date.parse(iso || '');
            if (!isFinite(t)) return 'never';
            var s = Math.max(0, Math.round((Date.now() - t) / 1000));
            if (s < 5) return 'just now';
            if (s < 60) return s + 's ago';
            if (s < 3600) return Math.floor(s / 60) + 'm ago';
            if (s < 86400) return Math.floor(s / 3600) + 'h ago';
            return Math.floor(s / 86400) + 'd ago';
        }

        async function sendTest() {
            var cmd = document.getElementById('testCmd').value;
            var chipID = document.getElementById('testChipID').value.trim();
            if (!chipID) { log('Error: enter a shade ID first'); return; }
            log('>>> ' + cmd);
            try {
                var r = await fetch('/api/shades/' + encodeURIComponent(chipID) + '/test', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: cmd
                });
                var d = await r.json();
                log('Sent: ' + JSON.stringify(d.data || d));
            } catch(e) {
                log('Error: ' + e.message);
            }
        }

        function setStep(id, state, sub, label) {
            var el = document.getElementById(id);
            el.className = 'step ' + state;
            var icon = el.querySelector('.step-icon');
            if (state === 'done')    icon.innerHTML = '✓';
            else if (state === 'waiting') icon.innerHTML = '<span class="spin">↻</span>';
            else if (state === 'error')   icon.innerHTML = '✕';
            else icon.innerHTML = '○';
            if (sub !== undefined) document.getElementById(id + 'Sub').textContent = sub;
            if (label !== undefined) document.getElementById(id + 'Label').textContent = label;
        }

        function applyHealth(health) {
            if (health.calibration) {
                cal = health.calibration;
                for (var id in cards) updateCal(cards[id]);
            }
            if (health.dnsMatch) {
                setStep('stepDns', 'done', 'shade.linkshades.com → ' + health.dnsResolved);
                document.getElementById('dnsCard').style.display = 'none';
            } else if (health.dnsResolved) {
                setStep('stepDns', 'error', 'Resolves to ' + health.dnsResolved + ', expected ' + health.serverIP);
            } else {
                setStep('stepDns', 'error', 'shade.linkshades.com not resolving — check DNS');
            }
            var mqttStep = document.getElementById('stepMqtt');
            if (health.mqttEnabled) {
                mqttStep.style.display = '';
                if (health.mqtt) setStep('stepMqtt', 'done', 'Connected to broker');
                else setStep('stepMqtt', 'error', 'Cannot reach MQTT broker');
            }
        }

        async function loadHealth() {
            try { applyHealth(await (await fetch('/api/health')).json()); }
            catch (e) { log('Error loading health: ' + e.message); }
        }

        function el(tag, cls, text) {
            var e = document.createElement(tag);
            if (cls) e.className = cls;
            if (text != null) e.textContent = text;
            return e;
        }
        function btn(label, aria, cls, onclick) {
            var b = el('button', 'btn ' + (cls || ''), label);
            b.type = 'button';
            if (aria) b.setAttribute('aria-label', aria);
            b.onclick = onclick;
            return b;
        }

        function buildCard(chipID) {
            var c = { chipID: chipID, editing: false, dragging: false, calTouched: false };
            c.root = el('div', 'card');

            var head = el('div', 'shade-head');
            c.nameWrap = el('div', 'name-wrap');
            c.nameEl = el('span', 'shade-name');
            c.renameBtn = el('button', 'icon-btn', '✎');
            c.renameBtn.type = 'button';
            c.renameBtn.onclick = function () { startRename(c); };
            c.nameWrap.append(c.nameEl, c.renameBtn);
            c.statusEl = el('span', 'status');
            head.append(c.nameWrap, c.statusEl);

            c.info = el('div', 'shade-info');
            c.info2 = el('div', 'shade-info');
            c.pos = el('div', 'position-display');
            c.pos.setAttribute('aria-live', 'polite');

            c.slider = el('input', 'slider');
            c.slider.type = 'range'; c.slider.min = 0; c.slider.max = 100; c.slider.value = 0;
            c.slider.oninput = function () { c.dragging = true; };
            c.slider.onchange = function () { c.dragging = false; setPosition(chipID, c.slider.value); };

            var row = el('div', 'buttons');
            c.btnClose = btn('⬇️ Close', 'Close shade', 'btn-close', function () { setPosition(chipID, 0); });
            c.btnOpen = btn('⬆️ Open', 'Open shade', 'btn-open', function () { setPosition(chipID, 100); });
            row.append(c.btnClose, c.btnOpen);

            var presets = el('div', 'preset-buttons');
            c.presetBtns = [25, 50, 75, 90].map(function (p) {
                return btn(p + '%', 'Move shade to ' + p + ' percent', '', function () { setPosition(chipID, p); });
            });
            presets.append.apply(presets, c.presetBtns);

            var det = el('details');
            det.append(el('summary', '', 'Calibrate'));
            c.calNote = el('p', 'cal-note');
            var stepper = el('div', 'stepper');
            c.calVal = el('input', 'test-input cal-val');
            c.calVal.type = 'number'; c.calVal.min = 0; c.calVal.max = 100; c.calVal.value = 100;
            c.calVal.setAttribute('aria-label', 'Raw command value');
            c.calVal.oninput = function () { c.calTouched = true; };
            function step(d) {
                return btn((d > 0 ? '+' : '−') + Math.abs(d), (d > 0 ? 'Increase' : 'Decrease') + ' raw command by ' + Math.abs(d), '', function () {
                    var v = parseInt(c.calVal.value, 10);
                    if (!isFinite(v)) v = cal.max || 100;
                    c.calVal.value = Math.max(0, Math.min(100, v + d));
                    c.calTouched = true;
                });
            }
            stepper.append(step(-5), step(-1), c.calVal, step(1), step(5));
            c.calSend = btn('Send', 'Send raw command value to shade', 'cal-send', function () {
                var v = parseInt(c.calVal.value, 10);
                if (!isFinite(v) || v < 0 || v > 100) { log('Raw command must be 0-100'); return; }
                sendCmd(chipID, v);
            });
            det.append(c.calNote, stepper, c.calSend);

            c.root.append(head, c.info, c.info2, c.pos, c.slider, row, el('div', 'section-title', 'Presets'), presets, det);
            document.getElementById('shades').appendChild(c.root);
            return c;
        }

        function updateCal(c) {
            if (cal.min == null) return;
            c.calNote.textContent = '';
            c.calNote.append('Step the raw command, press Send, and watch the blind. Current range: ',
                el('code', '', 'SHADE_MIN=' + cal.min + ' (closed)'), ' ', el('code', '', 'SHADE_MAX=' + cal.max + ' (open)'),
                '. To change them, set them in .env and restart the server.');
        }

        function startRename(c) {
            if (c.editing) return;
            c.editing = true;
            var input = el('input', 'name-input');
            input.type = 'text'; input.maxLength = 40; input.value = c.shade.name || '';
            input.setAttribute('aria-label', 'Shade name');
            var done = false;
            function finish(save) {
                if (done) return;
                done = true;
                c.editing = false;
                var v = input.value.trim();
                c.nameWrap.replaceChild(c.nameEl, input);
                c.renameBtn.style.display = '';
                if (save && v && v !== c.shade.name) renameShade(c.chipID, v);
            }
            input.onkeydown = function (e) {
                if (e.key === 'Enter') finish(true);
                else if (e.key === 'Escape') finish(false);
            };
            input.onblur = function () { finish(true); };
            c.nameWrap.replaceChild(input, c.nameEl);
            c.renameBtn.style.display = 'none';
            input.focus(); input.select();
        }

        async function renameShade(chipID, name) {
            try {
                var r = await fetch('/api/shades/' + chipID + '/name', {
                    method: 'POST', headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({ name: name })
                });
                var j = await r.json();
                log(r.ok ? 'Renamed to "' + j.name + '"' : 'Rename failed: ' + j.error);
            } catch (e) { log('Error: ' + e.message); }
        }

        function renderShades(shades) {
            var anyOnline = shades.some(function (s) { return s.online; });
            if (anyOnline) {
                var n = shades.filter(function (s) { return s.online; }).length;
                setStep('stepShade', 'done', n + ' shade' + (n > 1 ? 's' : '') + ' connected', 'Shade connected');
            } else if (shades.length) {
                setStep('stepShade', 'error', 'Shade offline — power-cycle to reconnect', 'Shade offline');
            } else {
                setStep('stepShade', 'waiting', 'Power-cycle shade after DNS is set', 'Waiting for shade');
            }

            var testChip = document.getElementById('testChipID');
            if (!testChip.value && shades.length) testChip.value = shades[0].chipID;

            var seen = {};
            shades.forEach(function (s) {
                seen[s.chipID] = true;
                var c = cards[s.chipID] || (cards[s.chipID] = buildCard(s.chipID));
                c.shade = s;
                var off = !s.online;
                if (!c.editing) c.nameEl.textContent = s.name || 'LinkShade';
                c.renameBtn.setAttribute('aria-label', 'Rename ' + (s.name || 'shade'));
                c.statusEl.className = 'status ' + (s.online ? 'online' : 'offline');
                c.statusEl.textContent = '● ' + (s.online ? 'Online' : 'Offline');
                c.info.textContent = 'ID: ' + s.chipID + ' | Model: ' + (s.model || '?') + ' | FW: ' + (s.firmware || '?');
                c.lastSeen = s.lastSeen;
                c.rawPos = s.rawPosition != null ? Math.round(s.rawPosition) : '?';
                c.queued = s.pendingCommand != null;
                if (s.moving && s.targetPosition != null) {
                    c.pos.className = 'position-display moving';
                    c.pos.textContent = '';
                    c.pos.append(el('span', 'moving-dot', '●'), ' Moving to ' + Math.round(s.targetPosition) + '%');
                } else {
                    c.pos.className = 'position-display';
                    c.pos.textContent = (s.currentPosition != null ? s.currentPosition : '—') + '%';
                }
                if (!c.dragging) c.slider.value = s.moving && s.targetPosition != null ? s.targetPosition : (s.currentPosition || 0);
                c.slider.setAttribute('aria-label', 'Position for ' + (s.name || 'shade'));
                [c.slider, c.btnClose, c.btnOpen, c.calSend].concat(c.presetBtns).forEach(function (b) { b.disabled = off; });
                if (!c.calTouched && document.activeElement !== c.calVal) {
                    c.calVal.value = s.targetCommand != null ? s.targetCommand : (cal.max || 100);
                }
                updateCal(c);
                tickCard(c);
            });
            for (var id in cards) {
                if (!seen[id]) { cards[id].root.remove(); delete cards[id]; }
            }
        }

        function tickCard(c) {
            c.info2.textContent = 'Raw position: ' + c.rawPos + ' · Last seen ' + ago(c.lastSeen) +
                (c.queued ? ' · command queued for next poll' : '');
        }
        setInterval(function () { for (var id in cards) tickCard(cards[id]); }, 1000);

        async function postCommand(chipID, path, body) {
            var r = await fetch('/api/shades/' + chipID + '/' + path, {
                method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
            });
            return r.json();
        }

        function refreshSoon() {
            if (!es || es.readyState !== 1) setTimeout(poll, 500);
        }

        async function sendCmd(chipID, command) {
            log('>>> command: ' + command);
            try {
                var j = await postCommand(chipID, 'command', { command: command });
                log('<<< ' + (j.status || j.error));
                refreshSoon();
            } catch(e) { log('Error: ' + e.message); }
        }

        async function setPosition(chipID, percent) {
            log('>>> position: ' + percent + '%');
            try {
                var j = await postCommand(chipID, 'position', { position: parseInt(percent) });
                log('<<< ' + (j.status || j.error) + (j.command != null ? ' (command ' + j.command + ')' : ''));
                refreshSoon();
            } catch(e) { log('Error: ' + e.message); }
        }

        // Live updates: SSE, with polling as the fallback.
        var es = null, pollTimer = null;
        async function poll() {
            try { renderShades(await (await fetch('/api/shades')).json()); }
            catch (e) { log('Error loading: ' + e.message); }
        }
        function startPolling() {
            if (pollTimer) return;
            poll();
            pollTimer = setInterval(poll, 3000);
        }
        function stopPolling() {
            if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        }
        function connectEvents() {
            if (!window.EventSource) { startPolling(); return; }
            es = new EventSource('/api/events');
            es.onopen = stopPolling;
            es.onmessage = function (e) {
                try { renderShades(JSON.parse(e.data)); } catch (err) { log('Bad event: ' + err.message); }
            };
            es.onerror = function () { startPolling(); };  // EventSource retries on its own
        }

        loadHealth();
        setInterval(loadHealth, 15000);
        connectEvents();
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
