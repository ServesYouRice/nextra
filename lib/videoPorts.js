// lib/videoPorts.js - Can this viewer reach the server's video ports?
// The viewer's page starts with direct video (WebRTC) or with the relay by it.
'use strict';

const { normalizeIp, isLocalClientIp, isLoopbackIp } = require('./network');

// Addresses that only work inside some network: private ranges, link-local and
// the shared range (100.64.0.0/10) that providers and private overlays use.
function isInternalAddress(ip) {
    const normalized = normalizeIp(ip);
    if (!normalized || normalized === 'unknown' || isLocalClientIp(normalized)) return true;
    return /^169\.254\.\d+\.\d+$/.test(normalized)
        || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(normalized);
}

/**
 * 'open': the settings say this viewer can reach the video ports. 'closed': no
 * address the server offers for video can be reached from where this viewer is.
 * 'unknown': neither is certain.
 *
 * @param {object} opts
 * @param {string} opts.rtcListenIp - RTC_LISTEN_IP
 * @param {string|null} opts.publicIp - PUBLIC_IP, set by the operator or detected
 * @param {boolean} opts.publicIpDetected - it was detected: the address is right, but nobody said its ports are open
 * @param {string} opts.lanIp - LAN_IP
 * @param {string} opts.clientIp - the viewer's own address
 * @param {boolean} opts.onThisMachine - the viewer's browser runs on the server's machine
 */
function describeVideoPorts({ rtcListenIp, publicIp, publicIpDetected, lanIp, clientIp, onThisMachine }) {
    if (onThisMachine) return 'open';
    if (isLoopbackIp(rtcListenIp)) return 'closed';
    if (publicIp && !publicIpDetected) return 'open';
    // A rented server often has its public address on the machine itself.
    if (!isInternalAddress(lanIp)) return 'open';
    if (publicIp || isInternalAddress(clientIp)) return 'unknown';
    return 'closed';
}

module.exports = { describeVideoPorts };
