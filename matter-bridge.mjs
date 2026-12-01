#!/usr/bin/env node
/**
 * LinkShades → Matter bridge
 *
 * Exposes one LinkShade as a standalone Matter Window Covering device so Alexa
 * (or Apple Home / Google Home) can control it locally. It talks to server.js over
 * its REST API, so a Matter problem can never take down shade control.
 *
 * Matter's convention is "percent CLOSED": 0% = fully open, 100% = fully closed.
 * server.js uses "percent OPEN". All conversion happens in openToMatter/matterToOpen.
 *
 * Config (environment, usually via .env):
 *   LINKSHADES_URL          server.js base URL           (http://127.0.0.1:4000)
 *   MATTER_SHADE_ID         chipID to expose              (first known shade)
 *   MATTER_SHADE_NAME       name shown in the Alexa app   ("Shade")
 *   MATTER_PORT             Matter UDP port               (5540)
 *   MATTER_PASSCODE         setup PIN                     (random, persisted)
 *   MATTER_DISCRIMINATOR    12-bit discriminator          (random, persisted)
 *   MATTER_SWAP_OPEN_CLOSE  invert direction if a controller gets it backwards (false)
 *   MATTER_STORAGE          storage dir                   (./.matter-storage)
 */

import { Environment, ServerNode, StorageService, VendorId, Logger } from "@matter/main";
import { WindowCoveringDevice } from "@matter/main/devices/window-covering";
import { WindowCoveringServer, MovementType } from "@matter/main/behaviors/window-covering";
import { WindowCovering } from "@matter/main/clusters/window-covering";
import { randomInt } from "node:crypto";

const env = process.env;
const BASE = (env.LINKSHADES_URL || "http://127.0.0.1:4000").replace(/\/$/, "");
const SWAP = env.MATTER_SWAP_OPEN_CLOSE === "true";
const POLL_MS = 3000;

Logger.level = env.MATTER_LOG_LEVEL || "notice";
Environment.default.vars.set("storage.path", env.MATTER_STORAGE || new URL(".matter-storage", import.meta.url).pathname);
const log = (...a) => console.log("[MATTER]", ...a);

// ---- position conversion ---------------------------------------------------
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
// percent open (0-100, server.js) -> Matter percent100ths closed (0-10000)
const openToMatter = open => {
    const closed = 100 - clamp(open, 0, 100);
    return Math.round((SWAP ? 100 - closed : closed) * 100);
};
// Matter percent100ths closed -> percent open (integer, server.js)
const matterToOpen = p100 => {
    const closed = clamp(p100, 0, 10000) / 100;
    return Math.round(SWAP ? closed : 100 - closed);
};

// ---- server.js API ---------------------------------------------------------
async function api(path, body) {
    const res = await fetch(BASE + path, body === undefined ? {} : {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res.json();
}

async function pickShade() {
    for (;;) {
        try {
            const shades = await api("/api/shades");
            const shade = env.MATTER_SHADE_ID
                ? shades.find(s => s.chipID === String(env.MATTER_SHADE_ID))
                : shades[0];
            if (shade) return shade;
            log(`waiting for shade ${env.MATTER_SHADE_ID || "(any)"} to appear in ${BASE}`);
        } catch (e) {
            log(`server.js not reachable (${e.message}), retrying`);
        }
        await new Promise(r => setTimeout(r, 5000));
    }
}

// ---- persistent commissioning identity -------------------------------------
async function identity() {
    const storage = Environment.default.get(StorageService);
    const mgr = await storage.open("linkshades-bridge");
    const ctx = mgr.createContext("identity");
    const passcode = Number(env.MATTER_PASSCODE) || await ctx.get("passcode", validPasscode());
    const discriminator = Number(env.MATTER_DISCRIMINATOR) || await ctx.get("discriminator", randomInt(0, 4096));
    const uniqueId = await ctx.get("uniqueId", `linkshades-${Date.now()}`);
    await ctx.set({ passcode, discriminator, uniqueId });
    await mgr.close();
    return { passcode, discriminator, uniqueId };
}

function validPasscode() {
    // Spec forbids trivial passcodes like 11111111, 12345678, 87654321
    const banned = new Set([0, 11111111, 22222222, 33333333, 44444444, 55555555,
        66666666, 77777777, 88888888, 99999999, 12345678, 87654321]);
    let p;
    do p = randomInt(1, 99999999); while (banned.has(p));
    return p;
}

// ---- the device ------------------------------------------------------------
let chipID;
let moveStartedAt = 0;      // when the last controller command went out
const MOVE_TIMEOUT_MS = 180000;   // a full 0->100% run takes ~2 min (48% took 56s)

class LinkShadeCoveringServer extends WindowCoveringServer.with(
    WindowCovering.Feature.Lift,
    WindowCovering.Feature.PositionAwareLift,
) {
    // Called for UpOrOpen, DownOrClose and GoToLiftPercentage.
    async handleMovement(type, _reversed, _direction, targetPercent100ths) {
        if (type !== MovementType.Lift || targetPercent100ths === undefined) return;
        const open = matterToOpen(targetPercent100ths);
        moveStartedAt = Date.now();
        log(`controller asked for ${(targetPercent100ths / 100).toFixed(0)}% closed -> ${open}% open`);
        try {
            const r = await api(`/api/shades/${chipID}/position`, { position: open });
            log(`server.js: ${r.status}${r.command != null ? ` (command ${r.command})` : ""}`);
        } catch (e) {
            log(`command failed: ${e.message}`);
        }
        // Position updates arrive via polling when the shade reports in.
    }

    // There's no known stop command for LinkShades. Hold the target where it is.
    async handleStopMovement() {
        log("stop requested; LinkShades has no stop command, ignoring");
        return super.handleStopMovement();
    }
}

const shade = await pickShade();
chipID = shade.chipID;
const name = env.MATTER_SHADE_NAME || "Shade";
const { passcode, discriminator, uniqueId } = await identity();
const startPos = openToMatter(shade.currentPosition ?? 100);

const server = await ServerNode.create({
    id: "linkshades",
    network: { port: Number(env.MATTER_PORT) || 5540 },
    commissioning: { passcode, discriminator },
    productDescription: { name, deviceType: WindowCoveringDevice.deviceType },
    basicInformation: {
        vendorName: "LinkShades Local",
        vendorId: VendorId(0xfff1),          // CSA test vendor
        productName: "LinkShade",
        productLabel: "LinkShade",
        productId: 0x8000,
        nodeLabel: name,
        serialNumber: `linkshade-${chipID}`,
        uniqueId,
        hardwareVersion: 1,
        softwareVersion: 1,
    },
});

const covering = await server.add(WindowCoveringDevice.with(LinkShadeCoveringServer), {
    id: `shade-${chipID}`,
    windowCovering: {
        type: WindowCovering.WindowCoveringType.Rollershade,
        endProductType: WindowCovering.EndProductType.RollerShade,
        currentPositionLiftPercent100ths: startPos,
        targetPositionLiftPercent100ths: startPos,
        configStatus: {
            operational: true,
            onlineReserved: true,
            liftMovementReversed: false,
            liftPositionAware: true,
            tiltPositionAware: false,
            liftEncoderControlled: false,
            tiltEncoderControlled: false,
        },
    },
});

// ---- keep Matter state in sync with the shade ------------------------------
let lastReported;
setInterval(async () => {
    try {
        const s = (await api("/api/shades")).find(x => x.chipID === chipID);
        if (!s || s.currentPosition == null) return;
        const pos = openToMatter(s.currentPosition);
        const changed = pos !== lastReported;
        const timedOut = moveStartedAt && Date.now() - moveStartedAt > MOVE_TIMEOUT_MS;
        if (!changed && !timedOut) return;
        lastReported = pos;
        moveStartedAt = 0;
        // The shade only reports when a move finishes (or on its 60s heartbeat), so a
        // new position means "arrived". Snap target to it so controllers see Stopped
        // even when calibration rounding lands a percent off the requested target.
        await covering.act(agent => {
            const st = agent.windowCovering.state;
            st.currentPositionLiftPercent100ths = pos;
            st.targetPositionLiftPercent100ths = pos;
        });
        log(`shade reports ${s.currentPosition}% open (Matter ${pos / 100}% closed)${timedOut && !changed ? " [move timed out]" : ""}`);
    } catch (e) {
        // server.js restarts are normal; stay quiet unless it persists
        if (!globalThis.__pollErr) log(`poll failed: ${e.message}`);
        globalThis.__pollErr = true;
        return;
    }
    globalThis.__pollErr = false;
}, POLL_MS).unref();

await server.start();

const { qrPairingCode, manualPairingCode } = server.state.commissioning.pairingCodes;
log(`exposing shade ${chipID} as "${name}" (swapOpenClose=${SWAP})`);
if (!server.lifecycle.isCommissioned) {
    log(`NOT PAIRED YET. In the Alexa app: Devices → + → Add Device → Matter, then`);
    log(`  manual pairing code: ${manualPairingCode}`);
    log(`  QR payload:          ${qrPairingCode}`);
} else {
    log("already paired with a controller");
}
