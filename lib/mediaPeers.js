// lib/mediaPeers.js - The client addresses that use the media port, for a firewall that admits only them
'use strict';

const net = require('net');
const { createInternalListener } = require('./internalListener');

/** The one path the peers listener answers. */
const PEERS_PATH = '/peers';
/** The most addresses one answer holds. */
const MAX_MEDIA_PEERS = 64;

/**
 * The IPv4 address a client identity names, or '' when it names none. The identity is what the request identity
 * (lib/requestIdentity.js) gives for a request or socket. An IPv4-mapped IPv6 address (::ffff:a.b.c.d, in any
 * spelling) names its IPv4 address; any other IPv6 address names none, and neither does an identity that is no
 * address ('unknown', 'public-share-proxy'). Nothing else is filtered: the firewall agent drops private ranges itself.
 */
function toMediaPeerAddress(identity) {
    if (typeof identity !== 'string') return '';
    if (net.isIPv4(identity)) return identity;
    if (!net.isIPv6(identity)) return '';
    let hostname;
    try {
        // The URL parser writes every spelling of an IPv6 address one way: a mapped one as [::ffff:hhhh:hhhh].
        hostname = new URL(`http://[${identity}]`).hostname;
    } catch {
        // An address with a zone index (fe80::1%eth0).
        return '';
    }
    const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(hostname);
    if (!mapped) return '';
    const [high, low] = [mapped[1], mapped[2]].map((group) => Number.parseInt(group, 16));
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/**
 * The IPv4 addresses whose WebRTC media reaches the media port now, each once, in order of priority: the senders of
 * every room first (its host's connection, its OBS over WHIP), then the receivers (every viewer connection that joined
 * it, every WHEP session). Each of them has a WebRTC transport, and every transport shares the media port
 * (lib/mediasoup.js). A cap that cuts the list therefore leaves out a viewer, never a room's source.
 *
 * - `rooms` is the room registry (sessionRegistry.rooms). A room is in it from its creation until it ends, a viewer
 *   is in `room.viewers` from its join until it leaves or disconnects, and a WHEP session is in `room.whepSessions`
 *   from its start until it ends or expires, so an address is in the list exactly while it takes part.
 * - `getSocketClientIp(socketId)` is the client of a connected Socket.IO connection, or '' for one that is gone: a
 *   host waiting out its reconnect window is not reported until its new connection reclaims the room.
 * - A WHIP session's client is `room.whipClientIp` and a WHEP session's `session.clientIp`, recorded when each started.
 *   The WHIP encoder-reset probe is left out: only the loopback WHIP listener takes one, from OBS beside Nextra.
 */
function listMediaPeers(rooms, getSocketClientIp) {
    const senders = [];
    const receivers = [];
    for (const room of rooms.values()) {
        senders.push(getSocketClientIp(room.hostSocketId), room.whipClientIp);
        for (const socketId of room.viewers) receivers.push(getSocketClientIp(socketId));
        for (const session of room.whepSessions?.values() || []) receivers.push(session.clientIp);
    }
    const peers = new Set();
    for (const identity of [...senders, ...receivers]) {
        const address = toMediaPeerAddress(identity);
        if (address) peers.add(address);
    }
    return [...peers];
}

/**
 * The listener a firewall agent polls (PEERS_PORT): `GET /peers` with the token (lib/internalListener.js) answers
 * `{"v":1,"peers":[...]}`, the first MAX_MEDIA_PEERS addresses of `listPeers()` (listMediaPeers). Nothing here logs an
 * address or the token; a cut list is logged by count.
 */
function createPeersServer({ token, listPeers, logger = console }) {
    let cut = false;
    return createInternalListener({
        path: PEERS_PATH,
        token,
        answer() {
            const peers = listPeers();
            if ((peers.length > MAX_MEDIA_PEERS) !== cut) {
                cut = !cut;
                if (cut) {
                    logger.warn(`[Peers] ${peers.length} client addresses use the media port; only the first ${MAX_MEDIA_PEERS} are reported, so the others cannot reach it directly.`);
                } else {
                    logger.log(`[Peers] Every client address that uses the media port is reported again (${peers.length}).`);
                }
            }
            return {
                contentType: 'application/json',
                body: JSON.stringify({ v: 1, peers: peers.slice(0, MAX_MEDIA_PEERS) }),
            };
        },
        onError: (err) => logger.error(`[Peers] Could not list the media peers: ${err?.message || err}`),
    });
}

module.exports = {
    MAX_MEDIA_PEERS,
    PEERS_PATH,
    createPeersServer,
    listMediaPeers,
    toMediaPeerAddress,
};
