// lib/whipRoutes.js - WHIP HTTP endpoints for OBS ingest
'use strict';

const { Router } = require('express');
const express = require('express');
const crypto = require('crypto');
const net = require('net');
const config = require('../config');
const { findRoomByCode } = require('./rooms');
const { parseOffer, validateCodecs, missingSsrcSections, toMediasoupRtpParameters, createAnswer, parseDtlsParameters } = require('./whip');
const { createWebRtcTransport } = require('./mediasoup');
const { normalizeIp, parseForwardedFirst, parseForwardedProto, shouldTrustForwardedHeaders, getTrustedForwardedClientIp, resolveTrustedHopCount } = require('./network');
const { extractNalUnitsFromRtp, collectParameterSets, buildSpropParameterSets } = require('./h264Sprop');
const { setWhipSessionCloser } = require('./roomLifecycle');
const { sessionRegistry } = require('./sessionRegistry');
const { timingSafeTokenEqual } = require('./network');

/** Socket.IO server reference — set via setIo() after server init. */
let io = null;
let startFallbackRelay = async () => {};
let stopFallbackRelay = (room) => {
    const pipeline = room?._mediaPipeline;
    try { pipeline?.closeFallback(); } catch { }
    try { room?.fallbackWorker?.stop(); } catch { }
    if (room) room.fallbackWorker = null;
};
let emitHostMetrics = () => {};

/**
 * Set the Socket.IO server instance so WHIP can emit new-producer events.
 */
function setIo(ioInstance) {
    io = ioInstance;
}

function setMediaLifecycle(controller = {}) {
    if (typeof controller.startFallbackRelay === 'function') startFallbackRelay = controller.startFallbackRelay;
    if (typeof controller.stopFallbackRelay === 'function') stopFallbackRelay = controller.stopFallbackRelay;
    if (typeof controller.emitHostMetrics === 'function') emitHostMetrics = controller.emitHostMetrics;
}

let whipAllowedOriginCheck = null;

function setCorsHeaders(res) {
    // OBS and other non-browser WHIP clients don't send an Origin and ignore CORS.
    // For browser-based callers, reflect only origins the server already trusts
    // instead of a blanket '*'. Bearer-token auth remains the primary protection.
    const origin = res.req?.headers?.origin;
    if (origin && (typeof whipAllowedOriginCheck !== 'function' || whipAllowedOriginCheck(origin))) {
        res.set('Access-Control-Allow-Origin', origin);
        res.set('Vary', 'Origin');
    }
    res.set('Access-Control-Allow-Methods', 'POST, DELETE, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.set('Access-Control-Expose-Headers', 'Location');
}

/** The bearer token of an Authorization header, or '' when the header is missing or not a Bearer one. */
function bearerTokenFromRequest(req) {
    const authHeader = req?.headers?.authorization || '';
    return authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
}

function getRemoteAddressForReq(req) {
    return normalizeIp(
        req?.socket?.remoteAddress
        || req?.connection?.remoteAddress
        || 'unknown'
    );
}

function parseHostHeader(value) {
    const host = parseForwardedFirst(value);
    if (!host || host.includes('/') || host.includes('\\') || /\s/.test(host)) return '';

    try {
        return new URL(`http://${host}`).host;
    } catch {
        return '';
    }
}

function getWhipLocationBase(req) {
    let proto = req?.socket?.encrypted ? 'https' : 'http';
    let host = parseHostHeader(req?.headers?.host) || `localhost:${config.WHIP_HTTP_PORT}`;

    if (shouldTrustForwardedHeaders(getRemoteAddressForReq(req), config.TRUST_X_FORWARDED_HEADERS, config.TRUSTED_PROXY_CIDRS)) {
        const forwardedProto = parseForwardedProto(req?.headers?.['x-forwarded-proto']);
        const forwardedHost = parseHostHeader(req?.headers?.['x-forwarded-host']);
        if (forwardedProto) proto = forwardedProto;
        if (forwardedHost) host = forwardedHost;
    }

    return `${proto}://${host}`;
}

/**
 * Close any existing WHIP transport and producers on a room.
 */
function closeWhipSession(room) {
    room.whipGeneration = null;
    room.whipStarting = false;
    if (room.whipGraceTimer) {
        clearTimeout(room.whipGraceTimer);
        room.whipGraceTimer = null;
    }
    if (room.whipEstablishTimer) {
        clearTimeout(room.whipEstablishTimer);
        room.whipEstablishTimer = null;
    }
    room.whipReconnecting = false;
    // Tear down the prewarmed fallback relay tied to this WHIP session, also one that is still starting: its
    // worker is assigned only at the end of the start, and a start left running against this session's closed
    // producers would occupy the room's pipeline and keep the next session's relay from starting.
    if (room.fallbackWorker || (room._mediaPipeline && room._mediaPipeline.state !== 'idle')) {
        try { stopFallbackRelay(room); } catch { }
    }
    // Parameter sets belong to the session that captured them: a later session must not inherit them.
    room.fallbackH264Sprop = null;
    room.fallbackH264Sps = null;
    room.fallbackH264Pps = null;
    if (room.whipProducer) {
        if (!room._mediaPipeline?.releaseWhip('video-producer')) {
            try { room.whipProducer.close(); } catch { }
        }
        room.whipProducer = null;
    }
    if (room.whipAudioProducer) {
        if (!room._mediaPipeline?.releaseWhip('audio-producer')) {
            try { room.whipAudioProducer.close(); } catch { }
        }
        room.whipAudioProducer = null;
    }
    if (room.whipTransport) {
        if (!room._mediaPipeline?.releaseWhip('transport')) {
            try { room.whipTransport.close(); } catch { }
        }
        room.whipTransport = null;
    }
    if (room.whipResourceId) {
        sessionRegistry.unregisterWhipResource(room.whipResourceId);
        room.whipResourceId = null;
    }
    room.whipSessionId = null;
    room.whipClientIp = null;
    room.whipConnected = false;
    room.whipReconnecting = false;
}

setWhipSessionCloser(closeWhipSession);

/**
 * Close a WHIP transport. While the room still points at it, the room's reference
 * and the media pipeline's ownership go with it (the two are always set together).
 * A transport the room no longer points at is closed directly: the pipeline's
 * 'transport' entry then belongs to the session that replaced it.
 */
function releaseWhipTransport(room, transport) {
    if (room && room.whipTransport === transport) {
        if (!room._mediaPipeline?.releaseWhip('transport')) {
            try { transport.close(); } catch { }
        }
        room.whipTransport = null;
        return;
    }
    try { transport.close(); } catch { }
}

/**
 * Capture H.264 SPS/PPS from the OBS producer's RTP stream and store them on the
 * room as sprop-parameter-sets. Used when the WHIP offer does not advertise them,
 * so the FFmpeg fallback relay can still learn the video dimensions. If a relay is
 * already running without sprop, it is restarted so it picks up the parameter sets.
 */
async function captureSpropFromStream(mediasoupRouter, room) {
    const producer = room.whipProducer;
    if (!producer) return;

    let transport = null;
    let consumer = null;
    let acc = { sps: null, pps: null };
    let finished = false;
    let packetCount = 0;
    let timer = null;
    let kfTimer = null;
    const nalTypesSeen = new Set();

    const cleanup = () => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (kfTimer) clearInterval(kfTimer);
        try { if (consumer) consumer.close(); } catch {}
        try { if (transport) transport.close(); } catch {}
    };

    timer = setTimeout(() => {
        if (!room.fallbackH264Sprop) {
            console.warn(`[WHIP] sprop stream capture timed out for room ${room.code}: ${packetCount} RTP packets, NAL types seen [${[...nalTypesSeen].sort((a, b) => a - b).join(',')}] (no SPS/PPS)`);
        }
        cleanup();
    }, 12000);

    try {
        transport = await mediasoupRouter.createDirectTransport();
        consumer = await transport.consume({
            producerId: producer.id,
            rtpCapabilities: mediasoupRouter.rtpCapabilities,
        });
    } catch (err) {
        cleanup();
        throw err;
    }

    consumer.on('rtp', (packet) => {
        // A capture whose producer has been replaced by a later session must not write to the room.
        if (finished || room.fallbackH264Sprop || room.whipProducer !== producer) { cleanup(); return; }
        packetCount++;
        const nals = extractNalUnitsFromRtp(packet);
        for (const nal of nals) { if (nal.length) nalTypesSeen.add(nal[0] & 0x1f); }
        acc = collectParameterSets(nals, acc);
        if (acc.sps && acc.pps) {
            room.fallbackH264Sprop = buildSpropParameterSets(acc.sps, acc.pps);
            // Keep the raw NAL bytes so the relay's depacketizer can inject them
            // before every keyframe (OBS sends parameter sets only once at start).
            room.fallbackH264Sps = Buffer.from(acc.sps);
            room.fallbackH264Pps = Buffer.from(acc.pps);
            console.log(`[WHIP] Captured H264 sprop-parameter-sets from stream for room ${room.code} after ${packetCount} packets: sps=${acc.sps.length}B pps=${acc.pps.length}B`);
            // NOTE: do not touch the relay here. The prewarmed relay catches the same
            // keyframe (with in-band SPS) on its own consumer; stopping/restarting it
            // would kill the prewarm and lose the one keyframe OBS sends. This capture
            // only records the parameter sets as a seed for future use.
            cleanup();
        }
    });

    // Nudge OBS to emit a parameter-set-bearing keyframe, repeatedly until done.
    kfTimer = setInterval(() => {
        if (finished) { clearInterval(kfTimer); return; }
        consumer.requestKeyFrame().catch(() => {});
    }, 1000);
    try { await consumer.requestKeyFrame(); } catch {}
}

/**
 * The client of a request when createWhipRouter is given no getClientIp (server.js passes the request identity of
 * lib/requestIdentity.js). The same settings apply: the TRUST_PROXY hop count, TRUSTED_PROXY_CIDRS, and
 * CF-Connecting-IP only under TRUST_CLOUDFLARE_CONNECTING_IP, since this fallback knows nothing of a tunnel Nextra
 * started. Without a trusted proxy it is the connecting address.
 */
function getRequestIp(req) {
    const remoteAddress = getRemoteAddressForReq(req);
    const forwardedIp = getTrustedForwardedClientIp(
        req?.headers || {},
        remoteAddress,
        config.TRUST_X_FORWARDED_HEADERS,
        {
            trustedHopCount: resolveTrustedHopCount(config.TRUST_PROXY),
            trustCloudflareClientIp: config.TRUST_CLOUDFLARE_CONNECTING_IP === true,
            trustedProxyCidrs: config.TRUSTED_PROXY_CIDRS,
        }
    );
    return forwardedIp || remoteAddress;
}

/** The most client buckets the public rate limiter keeps at once; the oldest go first beyond it. */
const MAX_TRACKED_RATE_LIMIT_CLIENTS = 10000;

/**
 * The limiter key of a client address. An IPv6 client is bucketed by its /64, because one subscriber holds a whole
 * /64 and could otherwise start every attempt from a fresh address with a fresh budget. IPv4 addresses, IPv4-mapped
 * IPv6 addresses (as the IPv4 address) and identities that are not addresses ('unknown', 'public-share-proxy') are
 * their own key.
 */
function rateLimitBucketKey(ip) {
    if (typeof ip !== 'string' || net.isIPv6(ip) === false) return ip;

    let text = ip.split('%')[0].toLowerCase();
    const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
    if (dotted) {
        const [, a, b, c, d] = dotted.map(Number);
        text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const [head, tail] = text.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const fill = tail === undefined ? 0 : 8 - left.length - right.length;
    const groups = [...left, ...Array(fill).fill('0'), ...right].map((group) => parseInt(group, 16));

    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
        return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    }
    return `${groups.slice(0, 4).map((group) => group.toString(16)).join(':')}::/64`;
}

/**
 * A per-client attempt limiter whose state stays bounded: it is fed before authentication, so any address can add to
 * it. A client may make `getMax()` attempts in each `getWindowMs()` window; later attempts in the window are limited.
 *
 * - Entries sit in the map in the order their windows end: a window that ends is deleted and inserted again when its
 *   client returns, so the oldest entry is also the first to expire.
 * - Expired entries are swept out at most once per window, whoever calls, so addresses that never return do not stay.
 * - The map never holds more than `maxTracked` entries: a new client at the cap pushes out the oldest one, which is
 *   an expired entry whenever there is one. A client pushed out starts a fresh window on its next attempt.
 *
 * `getMax` and `getWindowMs` are read on every attempt so a setting changed at run time applies at once.
 */
function createClientRateLimiter({ getMax, getWindowMs, maxTracked = MAX_TRACKED_RATE_LIMIT_CLIENTS, now = Date.now }) {
    const cap = Number.isInteger(maxTracked) && maxTracked >= 1 ? maxTracked : MAX_TRACKED_RATE_LIMIT_CLIENTS;
    const entries = new Map();
    let nextSweepAt = 0;

    function sweepExpired(at) {
        for (const [key, entry] of entries) {
            if (at > entry.resetAt) entries.delete(key);
        }
    }

    return {
        /** Counts an attempt by `ip`; true when that attempt exceeds the limit. */
        isLimited(ip) {
            const key = rateLimitBucketKey(ip);
            const at = now();
            const windowMs = getWindowMs();
            if (at >= nextSweepAt) {
                sweepExpired(at);
                nextSweepAt = at + windowMs;
            }

            let entry = entries.get(key);
            if (entry && at > entry.resetAt) {
                entries.delete(key);
                entry = undefined;
            }
            if (!entry) {
                while (entries.size >= cap) entries.delete(entries.keys().next().value);
                entry = { count: 0, resetAt: at + windowMs };
                entries.set(key, entry);
            }
            entry.count += 1;
            return entry.count > getMax();
        },
        get size() {
            return entries.size;
        },
    };
}

/**
 * Create a WHIP router that uses the given mediasoup router.
 * @param {object} mediasoupRouter - The mediasoup Router instance
 * @returns {Router} Express router
 */
function createWhipRouter(mediasoupRouter, options = {}) {
    if (typeof options.isAllowedOrigin === 'function') {
        whipAllowedOriginCheck = options.isAllowedOrigin;
    }

    const router = Router();
    const createTransport = typeof options.createWebRtcTransport === 'function'
        ? options.createWebRtcTransport
        : createWebRtcTransport;
    const publicEndpoint = options.publicEndpoint === true;
    const getClientIp = typeof options.getClientIp === 'function'
        ? options.getClientIp
        : getRequestIp;
    const createPublicRateLimiter = () => createClientRateLimiter({
        getMax: () => config.PUBLIC_WHIP_RATE_LIMIT_MAX,
        getWindowMs: () => config.PUBLIC_WHIP_RATE_LIMIT_WINDOW_MS,
        maxTracked: options.maxTrackedClients,
    });
    const publicRateLimiter = createPublicRateLimiter();
    let publicPendingStarts = 0;

    const isPublicRateLimited = (ip) => publicRateLimiter.isLimited(ip);

    // CORS preflight
    router.options('/broadcast/:roomCode', (req, res) => {
        setCorsHeaders(res);
        res.status(204).end();
    });

    // POST /whip/broadcast/:roomCode — OBS sends SDP offer
    router.post(
        '/broadcast/:roomCode',
        express.raw({ type: 'application/sdp', limit: '10kb' }),
        async (req, res) => {
            let pendingTransport = null;
            let claimedRoom = null;
            let sessionGeneration = null;
            let ownsPublicReservation = false;
            let requestCancelled = false;
            const releasePublicReservation = () => {
                if (!ownsPublicReservation) return;
                ownsPublicReservation = false;
                publicPendingStarts = Math.max(0, publicPendingStarts - 1);
            };
            const cancelPendingStart = () => {
                if (res.writableEnded) return;
                requestCancelled = true;
                if (pendingTransport) {
                    releaseWhipTransport(claimedRoom, pendingTransport);
                    pendingTransport = null;
                }
                if (claimedRoom?.whipGeneration === sessionGeneration) {
                    claimedRoom.whipGeneration = null;
                    claimedRoom.whipStarting = false;
                }
                releasePublicReservation();
            };
            req.once('aborted', cancelPendingStart);
            res.once('close', cancelPendingStart);
            try {
                if (!config.WHIP_ENABLED) {
                    setCorsHeaders(res);
                    return res.status(404).json({ error: 'WHIP ingest is not enabled' });
                }
                if (publicEndpoint && !config.PUBLIC_WHIP_ENABLED) {
                    setCorsHeaders(res);
                    return res.status(404).json({ error: 'Public WHIP ingest is not enabled' });
                }
                if (publicEndpoint && isPublicRateLimited(getClientIp(req))) {
                    setCorsHeaders(res);
                    return res.status(429).json({ error: 'Too many public WHIP start attempts' });
                }

                const { roomCode } = req.params;
                const room = findRoomByCode(roomCode);
                if (!room) {
                    setCorsHeaders(res);
                    return res.status(404).json({ error: 'Room not found' });
                }

                if (room.ingestMode !== 'obs') {
                    setCorsHeaders(res);
                    return res.status(403).json({ error: 'Room is not configured for OBS ingest' });
                }

                // Verify host ownership via Bearer token
                if (!timingSafeTokenEqual(bearerTokenFromRequest(req), room.hostToken)) {
                    setCorsHeaders(res);
                    return res.status(403).json({ error: 'Invalid or missing authorization token' });
                }

                if (room.whipStarting) {
                    setCorsHeaders(res);
                    return res.status(409).json({ error: 'A WHIP session is already starting for this room' });
                }
                if (publicEndpoint) {
                    if (publicPendingStarts >= config.PUBLIC_WHIP_MAX_PENDING_STARTS) {
                        setCorsHeaders(res);
                        return res.status(503).json({ error: 'Public WHIP start capacity reached' });
                    }
                    publicPendingStarts += 1;
                    ownsPublicReservation = true;
                }
                // Replace existing session if OBS reconnects
                if (room.whipSessionId) {
                    console.log(`[WHIP] Replacing session ${room.whipSessionId} for room ${roomCode}`);
                    if (room.whipGraceTimer) {
                        clearTimeout(room.whipGraceTimer);
                        room.whipGraceTimer = null;
                    }
                    room.whipReconnecting = false;
                    closeWhipSession(room);
                }

                room.whipStarting = true;
                sessionGeneration = crypto.randomBytes(12).toString('hex');
                room.whipGeneration = sessionGeneration;
                claimedRoom = room;

                // Parse and validate the SDP offer
                const sdpBody = Buffer.isBuffer(req.body) ? req.body.toString('utf-8') : String(req.body);
                console.log(`[WHIP] SDP offer has audio: ${/m=audio/.test(sdpBody)}`);
                const parsed = parseOffer(sdpBody, { preferAv1: room.obsAv1Mode });
                if (parsed.audio) {
                    console.log(`[WHIP] Audio codecs:`, JSON.stringify(parsed.audio.codecs));
                    console.log(`[WHIP] Audio selectedCodec:`, JSON.stringify(parsed.audio.selectedCodec));
                } else {
                    // Log the raw audio section for debugging
                    const audioIdx = sdpBody.indexOf('m=audio');
                    if (audioIdx >= 0) console.log(`[WHIP] Raw audio SDP:\n${sdpBody.substring(audioIdx, audioIdx + 300)}`);
                }

                if (parsed.video) {
                    console.log(`[WHIP] Video codecs:`, JSON.stringify(parsed.video.codecs.map(c => c.name)));
                    console.log(`[WHIP] Video selectedCodec:`, JSON.stringify(parsed.video.selectedCodec));
                    console.log(`[WHIP] Video fmtp (raw):`, JSON.stringify(parsed.video.fmtp));
                }

                const codecCheck = validateCodecs(parsed, {
                    allowAv1: room.obsAv1Mode,
                    requiredVideoCodec: room.obsAv1Mode ? 'av1' : 'h264',
                });
                if (!codecCheck.valid) {
                    setCorsHeaders(res);
                    return res.status(409).json({
                        error: room.obsAv1Mode
                            ? 'OBS WHIP ingest currently requires AV1 video for this room.'
                            : 'OBS WHIP ingest currently requires H.264 video.',
                        warnings: codecCheck.warnings,
                    });
                }
                if (codecCheck.warnings.length > 0) {
                    console.log(`[WHIP] Codec warnings for room ${roomCode}:`, codecCheck.warnings);
                }

                // A producer is matched to its RTP by SSRC only (no mid, rid or header
                // extensions are mapped), so an offer without a=ssrc for a section we
                // produce cannot work: refuse it before any transport exists.
                const sectionsWithoutSsrc = missingSsrcSections(parsed);
                if (sectionsWithoutSsrc.length > 0) {
                    console.log(`[WHIP] Offer for room ${roomCode} has no a=ssrc in: ${sectionsWithoutSsrc.join(', ')} — returning 400`);
                    setCorsHeaders(res);
                    return res.status(400).json({
                        error: `The WHIP offer must declare an SSRC (a=ssrc) in its ${sectionsWithoutSsrc.join(' and ')} section; offers without one are not supported.`,
                        sections: sectionsWithoutSsrc,
                    });
                }

                // Create WebRtcTransport for the WHIP connection
                console.log(`[WHIP] Creating WebRtcTransport for room ${roomCode}...`);
                const { transport, params } = await createTransport(mediasoupRouter);
                pendingTransport = transport;
                if (requestCancelled || room.whipGeneration !== sessionGeneration) {
                    transport.close();
                    pendingTransport = null;
                    throw new Error('WHIP session was superseded during startup');
                }
                room.whipTransport = transport;
                room._mediaPipeline?.ownWhip('transport', transport);
                console.log(`[WHIP] Transport created: ${transport.id}`);

                // Generation fence. The room's WHIP fields, the pipeline's WHIP ownership
                // and the resource registration belong to this start only while the room
                // still carries its generation and its transport. A step that completes
                // after the start was cancelled, or after the session was closed or
                // replaced by a newer POST, must write none of them.
                const isCurrentSession = () => room.whipGeneration === sessionGeneration
                    && room.whipTransport === transport;
                const isCurrentStart = () => !requestCancelled && isCurrentSession();
                let dtlsState = 'new';
                let iceState = 'new';
                let wentLive = false;
                const isCurrentConnected = () => isCurrentSession() && dtlsState === 'connected';
                // Ends this generation's session if it is still the room's: relay,
                // producers, transport and resource go, and the host is told. A stale
                // generation has nothing of its own left on the room, so it does nothing.
                const teardownGeneration = (reason) => {
                    if (!isCurrentSession()) return false;
                    console.log(`[WHIP] Closing session for room ${roomCode}: ${reason}`);
                    stopFallbackRelay(room);
                    closeWhipSession(room);
                    room.fallbackAvailable = false;
                    if (io) emitHostMetrics(io, roomCode);
                    return true;
                };
                // Hands a producer an await returned to the room and the pipeline, or, when
                // the session was superseded or DTLS went down meanwhile, closes it here
                // without touching either: ownWhip() would release a newer session's producer.
                const commitProducer = (field, ownerName, producer) => {
                    if (!isCurrentConnected()) {
                        try { producer.close(); } catch { }
                        return false;
                    }
                    room[field] = producer;
                    room._mediaPipeline?.ownWhip(ownerName, producer);
                    return true;
                };
                // The session lost its media path (DTLS failed or closed, or ICE consent
                // expired without a DTLS close): tell the host, and end the session unless
                // the path is back within the grace period.
                const beginGracePeriod = (reason) => {
                    if (!isCurrentSession()) return;
                    console.log(`[WHIP] ${reason} for room ${roomCode} — starting grace period`);
                    room.whipConnected = false;
                    room.whipReconnecting = true;
                    if (io) emitHostMetrics(io, roomCode);

                    // Start grace timer — if OBS doesn't reconnect in time, clean up
                    if (room.whipGraceTimer) clearTimeout(room.whipGraceTimer);
                    const graceTimer = setTimeout(() => {
                        if (room.whipGraceTimer === graceTimer) room.whipGraceTimer = null;
                        if (!isCurrentSession() || room.whipConnected) return;
                        console.log(`[WHIP] Grace period expired for room ${roomCode} — closing session`);
                        teardownGeneration('grace period expired');
                    }, config.WHIP_GRACE_TIMEOUT_MS);
                    room.whipGraceTimer = graceTimer;
                };
                // ICE is back inside the grace period. DTLS failed or closed cannot recover
                // (the grace period then runs out), so only a DTLS that is still up counts.
                const endGracePeriod = () => {
                    if (!isCurrentSession() || !room.whipReconnecting) return;
                    if (dtlsState === 'failed' || dtlsState === 'closed') return;
                    console.log(`[WHIP] ICE ${iceState} again for room ${roomCode} — grace period over`);
                    if (room.whipGraceTimer) {
                        clearTimeout(room.whipGraceTimer);
                        room.whipGraceTimer = null;
                    }
                    room.whipReconnecting = false;
                    // A session that never went live is still being set up: its producers
                    // set whipConnected when they are in place.
                    if (wentLive) room.whipConnected = true;
                    if (io) emitHostMetrics(io, roomCode);
                };
                // After the 201 a peer that never completes ICE/DTLS fires none of the
                // transport events above, so nothing else would ever end the session.
                const startEstablishTimer = () => {
                    if (dtlsState !== 'new' && dtlsState !== 'connecting') return;
                    if (room.whipEstablishTimer) clearTimeout(room.whipEstablishTimer);
                    const establishTimer = setTimeout(() => {
                        if (room.whipEstablishTimer === establishTimer) room.whipEstablishTimer = null;
                        if (!isCurrentSession() || dtlsState === 'connected') return;
                        console.warn(`[WHIP] Session for room ${roomCode} never completed ICE/DTLS within ${config.WHIP_GRACE_TIMEOUT_MS}ms`);
                        teardownGeneration('ICE/DTLS establishment timed out');
                    }, config.WHIP_GRACE_TIMEOUT_MS);
                    establishTimer.unref?.();
                    room.whipEstablishTimer = establishTimer;
                };

                // Connect transport with remote DTLS parameters from the offer
                const remoteDtls = parseDtlsParameters(parsed);
                console.log(`[WHIP] remoteDtls:`, JSON.stringify(remoteDtls));
                console.log(`[WHIP] parsed.video fingerprint:`, JSON.stringify(parsed.video?.fingerprint));
                console.log(`[WHIP] parsed.video setup:`, parsed.video?.setup);
                if (!remoteDtls) {
                    console.log(`[WHIP] No DTLS fingerprint — returning 400`);
                    releaseWhipTransport(room, transport);
                    pendingTransport = null;
                    setCorsHeaders(res);
                    return res.status(400).json({ error: 'No DTLS fingerprint in offer' });
                }
                // Prepare producers once DTLS connects — register listener BEFORE
                // calling transport.connect() to avoid missing the 'connected' event.
                // Every produced section has its a=ssrc (checked above, before the transport).
                const rtpParams = toMediasoupRtpParameters(parsed);

                transport.on('dtlsstatechange', async (state) => {
                    dtlsState = state;
                    // A transport the room no longer uses (cancelled, closed or replaced by a
                    // newer POST) neither starts nor ends anything for the current session.
                    // A safeguard: mediasoup delivers no events for a transport once closed.
                    if (!isCurrentSession()) return;
                    if (state === 'connected') {
                        if (room.whipEstablishTimer) {
                            clearTimeout(room.whipEstablishTimer);
                            room.whipEstablishTimer = null;
                        }
                        let live = false;
                        try {
                            if (rtpParams.video) {
                                const producer = await transport.produce({
                                    kind: 'video',
                                    rtpParameters: rtpParams.video,
                                });
                                if (!commitProducer('whipProducer', 'video-producer', producer)) return;
                                console.log(`[WHIP] Video producer created for room ${roomCode}; rtcpFeedback=${JSON.stringify(producer.rtpParameters.codecs[0].rtcpFeedback)}`);
                            }
                            if (rtpParams.audio) {
                                const producer = await transport.produce({
                                    kind: 'audio',
                                    rtpParameters: rtpParams.audio,
                                });
                                if (!commitProducer('whipAudioProducer', 'audio-producer', producer)) return;
                                console.log(`[WHIP] Audio producer created for room ${roomCode}`);
                            }
                            // Live only if the generation is current and DTLS is still up after every await
                            if (!isCurrentConnected()) return;
                            // A session whose ICE went down while its producers were being made
                            // is live but not connected; the grace period decides its fate.
                            room.whipConnected = iceState !== 'disconnected';
                            live = true;
                            wentLive = true;
                            room.obsVideoCodec = codecCheck.videoCodec;
                            room.fallbackCodec = codecCheck.videoCodec === 'h264' ? codecCheck.videoCodec : null;
                            room.fallbackAudioCodec = codecCheck.videoCodec === 'h264' && rtpParams.audio ? 'aac' : null;

                            // Immediately notify host that OBS connected
                            console.log(`[WHIP] Notifying host for room ${roomCode}, io=${!!io}, whipConnected=${room.whipConnected}`);
                            if (io) {
                                emitHostMetrics(io, roomCode);
                            }

                            // Notify already-joined viewers that producers are now available
                            if (io) {
                                if (room.whipProducer) {
                                    io.to(roomCode).emit('new-producer', {
                                        producerId: room.whipProducer.id,
                                        kind: 'video',
                                    });
                                }
                                if (room.whipAudioProducer) {
                                    io.to(roomCode).emit('new-producer', {
                                        producerId: room.whipAudioProducer.id,
                                        kind: 'audio',
                                    });
                                }
                            }
                            // Store actual H264 profile-level-id for correct MSE MIME type
                            if (codecCheck.videoCodec === 'h264' && parsed.video?.selectedCodec?.profileLevelId) {
                                room.fallbackH264Profile = parsed.video.selectedCodec.profileLevelId.toLowerCase();
                            } else {
                                room.fallbackH264Profile = null;
                            }
                            // Capture H264 SPS/PPS (sprop-parameter-sets) from the offer so the
                            // fallback relay can hand them to FFmpeg out-of-band. OBS does not
                            // always repeat parameter sets in-band, which leaves FFmpeg unable to
                            // determine video dimensions ("unspecified size") and blocks the MP4
                            // init segment. Requires both SPS and PPS (comma-separated) to be useful.
                            // Raw SPS/PPS from an earlier session must not seed this one's relay.
                            room.fallbackH264Sps = null;
                            room.fallbackH264Pps = null;
                            if (codecCheck.videoCodec === 'h264' && parsed.video?.selectedCodec) {
                                const videoFmtp = parsed.video.fmtp?.[parsed.video.selectedCodec.payloadType] || {};
                                const sprop = (videoFmtp['sprop-parameter-sets'] || '').trim();
                                room.fallbackH264Sprop = (sprop && sprop.includes(',')) ? sprop : null;
                            } else {
                                room.fallbackH264Sprop = null;
                            }
                            console.log(`[WHIP] Fallback H264 sprop-parameter-sets for room ${roomCode}: ${room.fallbackH264Sprop ? 'captured from offer' : 'NOT present in offer'}`);
                            // If the offer didn't advertise SPS/PPS, capture them from the
                            // producer's RTP so the relay can still set video dimensions.
                            if (codecCheck.videoCodec === 'h264' && !room.fallbackH264Sprop && room.whipProducer) {
                                captureSpropFromStream(mediasoupRouter, room)
                                    .catch((err) => console.warn(`[WHIP] sprop stream capture failed for room ${roomCode}: ${err.message}`));
                            }
                            
                            // Prewarm the fallback relay as soon as OBS connects so it
                            // catches OBS's initial keyframe. OBS emits parameter sets + an
                            // IDR once at stream start and does not reliably deliver a
                            // keyframe to late-joining consumers, so a relay started later
                            // (on viewer join) would never receive video. The relay buffers
                            // its output and serves viewers when they arrive.
                            if (room.relayAllowed && codecCheck.videoCodec === 'h264') {
                                startFallbackRelay(room, mediasoupRouter, io)
                                    .catch(err => console.error('[WHIP] Failed to prewarm fallback relay on connect:', err));
                            }
                        } catch (err) {
                            if (live) {
                                console.error(`[WHIP] Going live failed for room ${roomCode}:`, err);
                                return;
                            }
                            // A session without its producers never goes live, and with DTLS
                            // still up no grace timer would ever end it: close it now.
                            console.error(`[WHIP] Producer creation failed for room ${roomCode}:`, err);
                            teardownGeneration('producer creation failed');
                        }
                    } else if (state === 'failed' || state === 'closed') {
                        beginGracePeriod(`DTLS ${state}`);
                    }
                });

                // ICE consent expiry (OBS crash, network drop, laptop sleep) is reported
                // here only: the DTLS state stays 'connected' without a close_notify.
                transport.on('icestatechange', (state) => {
                    iceState = state;
                    if (!isCurrentSession()) return;
                    if (state === 'disconnected') {
                        beginGracePeriod('ICE disconnected');
                    } else if (state === 'connected' || state === 'completed') {
                        endGracePeriod();
                    }
                });

                console.log(`[WHIP] Connecting transport with DTLS role=${remoteDtls.role} fingerprint=${remoteDtls.fingerprints[0]?.algorithm}...`);
                try {
                    await transport.connect({ dtlsParameters: remoteDtls });
                    console.log(`[WHIP] Transport connected`);
                } catch (connectErr) {
                    console.error(`[WHIP] transport.connect() FAILED:`, connectErr.message, connectErr.stack);
                    throw connectErr;
                }
                // The request may have been cancelled, or the room's session closed or
                // replaced, while connect() was pending: then publish nothing.
                if (!isCurrentStart()) {
                    releaseWhipTransport(room, transport);
                    pendingTransport = null;
                    throw new Error('WHIP session was superseded during transport connect');
                }

                // Build proper WebRTC SDP answer using transport's ICE/DTLS params
                const sdpAnswer = createAnswer(parsed, {
                    iceParameters: params.iceParameters,
                    iceCandidates: params.iceCandidates,
                    dtlsParameters: params.dtlsParameters,
                });
                console.log(`[WHIP] SDP answer created (${sdpAnswer.length} bytes)`);

                // Generate resource ID
                const resourceId = crypto.randomBytes(16).toString('hex');
                const sessionId = crypto.randomBytes(8).toString('hex');

                room.whipSessionId = sessionId;
                // OBS sends its media from this address once it has the answer, so the media port must admit it
                // from now until the session closes (lib/mediaPeers.js).
                room.whipClientIp = getClientIp(req);
                room.whipResourceId = resourceId;
                sessionRegistry.registerWhipResource(resourceId, room.code);
                pendingTransport = null;
                startEstablishTimer();

                setCorsHeaders(res);
                res.status(201)
                    .set('Content-Type', 'application/sdp')
                    .set('Location', `${getWhipLocationBase(req)}/whip/broadcast/${resourceId}`)
                    .send(sdpAnswer);

                console.log(`[WHIP] Session ${sessionId} started for room ${roomCode}`);
            } catch (err) {
                console.error('[WHIP] POST /broadcast error:', err);
                if (pendingTransport) {
                    releaseWhipTransport(claimedRoom, pendingTransport);
                    pendingTransport = null;
                }
                setCorsHeaders(res);
                res.status(500).json({ error: 'Internal server error' });
            } finally {
                req.off('aborted', cancelPendingStart);
                res.off('close', cancelPendingStart);
                if (claimedRoom && claimedRoom.whipGeneration === sessionGeneration) {
                    claimedRoom.whipStarting = false;
                }
                releasePublicReservation();
            }
        },
    );

    // DELETE /whip/broadcast/:resourceId — OBS signals end of session
    router.delete('/broadcast/:resourceId', (req, res) => {
        try {
            const { resourceId } = req.params;
            const roomCode = sessionRegistry.roomCodeForWhipResource(resourceId);
            if (!roomCode) {
                setCorsHeaders(res);
                return res.status(404).json({ error: 'WHIP session not found' });
            }

            const room = findRoomByCode(roomCode);
            if (!room) {
                sessionRegistry.unregisterWhipResource(resourceId);
                setCorsHeaders(res);
                return res.status(404).json({ error: 'Room no longer exists' });
            }

            if (room.whipResourceId !== resourceId) {
                setCorsHeaders(res);
                return res.status(404).json({ error: 'WHIP session not found' });
            }

            // Only the host may end the session: check the token before anything is torn down.
            if (!timingSafeTokenEqual(bearerTokenFromRequest(req), room.hostToken)) {
                setCorsHeaders(res);
                return res.status(403).json({ error: 'Invalid or missing authorization token' });
            }

            console.log(`[WHIP] DELETE session for room ${roomCode}`);
            // Stop fallback relay — OBS session ending means no more media (Canonical Rule 6)
            stopFallbackRelay(room);
            closeWhipSession(room);
            // Tell the host, as the ICE and DTLS teardown paths do, so its page stops showing a live ingest.
            if (io) emitHostMetrics(io, roomCode);

            setCorsHeaders(res);
            res.status(200).json({ ok: true });
        } catch (err) {
            console.error('[WHIP] DELETE /broadcast error:', err);
            setCorsHeaders(res);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    // ── The encoder-reset probe (section-49e0545c60d121dd3e784d86/Q-002) ──
    //
    // Before it changes OBS's video settings, the host page's OBS setup (configureObsStream in
    // src/lib/obsWebSocket.js) runs a short test stream so that OBS lets go of an encoder an earlier stream left
    // set up. It sends that stream here, to the room's WHIP URL with /probe added, and not to the room, because
    // the host has not chosen to go live and OBS may be showing anything (a whole desktop). A probe is answered
    // and its transport connected as a WHIP start is, so OBS sees a stream that runs, but nothing is made of it:
    // no producer (mediasoup drops RTP that matches none), no relay, no event to viewers or to the host page, and
    // the room's own WHIP session, if it has one, is not touched.
    //
    // A room has at most one probe, and a newer one replaces it. A probe ends with OBS's DELETE (the host's token
    // only), when its DTLS fails or closes, and at the latest when its lifetime is over. The public router has it too,
    // for an OBS that reaches the server over its public address. There a probe is limited as a start is: the same
    // number of attempts per client, counted apart so that test streams use up no start, and one cap on all that are
    // being set up.
    const publicProbeRateLimiter = createPublicRateLimiter();
    const WHIP_PROBE_LIFETIME_MS = 15000;
    const probeLifetimeMs = Number.isFinite(options.probeLifetimeMs) && options.probeLifetimeMs > 0
        ? options.probeLifetimeMs
        : WHIP_PROBE_LIFETIME_MS;
    // room code -> { roomCode, resourceId, token, transport, timer, closed }
    const probes = new Map();

    const closeProbe = (probe) => {
        if (probe.closed) return;
        probe.closed = true;
        clearTimeout(probe.timer);
        if (probes.get(probe.roomCode) === probe) probes.delete(probe.roomCode);
        if (probe.transport) {
            try { probe.transport.close(); } catch { }
        }
    };

    router.post(
        '/broadcast/:roomCode/probe',
        express.raw({ type: 'application/sdp', limit: '10kb' }),
        async (req, res) => {
            const refuse = (status, error) => {
                setCorsHeaders(res);
                return res.status(status).json({ error });
            };
            if (!config.WHIP_ENABLED) return refuse(404, 'WHIP ingest is not enabled');
            if (publicEndpoint) {
                if (!config.PUBLIC_WHIP_ENABLED) return refuse(404, 'Public WHIP ingest is not enabled');
                if (publicProbeRateLimiter.isLimited(getClientIp(req))) {
                    return refuse(429, 'Too many public WHIP probe attempts');
                }
            }

            const { roomCode } = req.params;
            const room = findRoomByCode(roomCode);
            if (!room) return refuse(404, 'Room not found');
            if (room.ingestMode !== 'obs') return refuse(403, 'Room is not configured for OBS ingest');
            const token = bearerTokenFromRequest(req);
            if (!timingSafeTokenEqual(token, room.hostToken)) {
                return refuse(403, 'Invalid or missing authorization token');
            }

            const sdpBody = Buffer.isBuffer(req.body) ? req.body.toString('utf-8') : String(req.body);
            // The probe takes the encoder OBS still has, which is the point of it: H.264 or AV1, whatever
            // the room itself streams.
            const parsed = parseOffer(sdpBody, { preferAv1: true });
            if (!validateCodecs(parsed, { allowAv1: true }).valid) {
                return refuse(409, 'The WHIP probe takes H.264 or AV1 video.');
            }
            const remoteDtls = parseDtlsParameters(parsed);
            if (!remoteDtls) return refuse(400, 'No DTLS fingerprint in offer');

            if (publicEndpoint && publicPendingStarts >= config.PUBLIC_WHIP_MAX_PENDING_STARTS) {
                return refuse(503, 'Public WHIP start capacity reached');
            }

            const previous = probes.get(roomCode);
            if (previous) closeProbe(previous);
            const probe = {
                roomCode,
                resourceId: crypto.randomBytes(16).toString('hex'),
                token,
                transport: null,
                timer: null,
                closed: false,
            };
            probes.set(roomCode, probe);
            probe.timer = setTimeout(() => closeProbe(probe), probeLifetimeMs);
            probe.timer.unref?.();
            // OBS gave up on the request before its answer: nothing of it stays.
            const onClose = () => {
                if (!res.writableEnded) closeProbe(probe);
            };
            res.once('close', onClose);

            if (publicEndpoint) publicPendingStarts += 1;
            try {
                const { transport, params } = await createTransport(mediasoupRouter);
                if (probe.closed) {
                    try { transport.close(); } catch { }
                    return refuse(409, 'The WHIP probe was replaced or ended while it started');
                }
                probe.transport = transport;
                transport.on('dtlsstatechange', (state) => {
                    if (state === 'failed' || state === 'closed') closeProbe(probe);
                });
                await transport.connect({ dtlsParameters: remoteDtls });
                if (probe.closed) return refuse(409, 'The WHIP probe was replaced or ended while it started');

                const sdpAnswer = createAnswer(parsed, {
                    iceParameters: params.iceParameters,
                    iceCandidates: params.iceCandidates,
                    dtlsParameters: params.dtlsParameters,
                });
                setCorsHeaders(res);
                res.status(201)
                    .set('Content-Type', 'application/sdp')
                    .set('Location', `${getWhipLocationBase(req)}/whip/broadcast/${roomCode}/probe/${probe.resourceId}`)
                    .send(sdpAnswer);
                console.log(`[WHIP] Encoder-reset probe ${probe.resourceId} for room ${roomCode} started; it is forwarded to no one`);
            } catch (err) {
                console.error('[WHIP] POST /broadcast/:roomCode/probe error:', err);
                closeProbe(probe);
                if (!res.headersSent) refuse(500, 'Internal server error');
            } finally {
                if (publicEndpoint) publicPendingStarts = Math.max(0, publicPendingStarts - 1);
                res.off('close', onClose);
            }
        },
    );

    router.delete('/broadcast/:roomCode/probe/:resourceId', (req, res) => {
        setCorsHeaders(res);
        const probe = probes.get(req.params.roomCode);
        if (!probe || probe.resourceId !== req.params.resourceId) {
            return res.status(404).json({ error: 'WHIP probe not found' });
        }
        if (!timingSafeTokenEqual(bearerTokenFromRequest(req), probe.token)) {
            return res.status(403).json({ error: 'Invalid or missing authorization token' });
        }
        closeProbe(probe);
        console.log(`[WHIP] Encoder-reset probe ${probe.resourceId} for room ${probe.roomCode} deleted`);
        return res.status(200).json({ ok: true });
    });

    return router;
}

module.exports = {
    createWhipRouter,
    closeWhipSession,
    setIo,
    setMediaLifecycle,
    createClientRateLimiter,
    rateLimitBucketKey,
    MAX_TRACKED_RATE_LIMIT_CLIENTS,
};
