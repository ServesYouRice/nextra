// server.js - Entry point: Express + Socket.io + Mediasoup
// quiet: dotenv's own "injected env" line is not JSON and would be the first line of the JSON log.
require('dotenv').config({ quiet: true });
const { installConsoleLogger, runWithLogContext } = require('./lib/logger');
installConsoleLogger();
const express = require('express');
const http = require('http');
const https = require('https');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { Server } = require('socket.io');
const helmet = require('helmet');
const compression = require('compression');
const { monitorEventLoopDelay } = require('perf_hooks');
const config = require('./config');
const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
eventLoopDelay.enable();

// Resolved run mode. Development origins (the Vite dev server on :5173) are
// opt-in via the --dev flag (npm run dev:server) or NODE_ENV/APP_ENV=development.
// `npm start` sets none of these, so a production start never enables them.
const isDevMode = process.argv.includes('--dev')
    || process.env.NODE_ENV === 'development'
    || process.env.APP_ENV === 'development';
const { createMediasoupWorker, describeRtcPorts, setWorkerDeathHandler } = require('./lib/mediasoup');
const {
    registerSocketHandlers,
    startJoinCleanup,
    stopJoinCleanup,
    getSocketRuntimeMetrics,
    destroyRoomWithReason,
    startFallbackRelay,
    stopFallbackRelay,
    setRelayCapacityKbps,
    emitHostMetrics,
} = require('./lib/socket');
const { createRelayCapacityProbe } = require('./lib/relayCapacityProbe');
const { describeVideoPorts } = require('./lib/videoPorts');
const { listObsVideoEncoders, restoreStreamEncoderSettings, writeStreamEncoderSettings } = require('./lib/obsProfile');
const { startRoomCleanup, stopRoomCleanup, getAllRoomStats } = require('./lib/rooms');
const { getOrCreateCert } = require('./lib/https');
const { startCloudflareTunnel } = require('./lib/tunnel');
const { TunnelSupervisor } = require('./lib/tunnelSupervisor');
const { fetchCloudflareTurnCredentials } = require('./lib/cloudflareTurn');
const {
    normalizeIp,
    parseForwardedFirst,
    parseForwardedProto,
    isLocalHostname,
    isLocalClientIp,
    isLoopbackIp,
    classifyClient,
    timingSafeTokenEqual,
} = require('./lib/network');
const { createRequestIdentity, normalizeOrigin, parseUrlHostParts } = require('./lib/requestIdentity');
const { createOperatorSessions, readOperatorSessionIds } = require('./lib/operatorSessions');
const { createOperatorSessionRouter } = require('./lib/operatorSignIn');
const {
    createWhipRouter,
    rateLimitBucketKey,
    setIo: setWhipIo,
    setMediaLifecycle: setWhipMediaLifecycle,
} = require('./lib/whipRoutes');
const { createWhepRouter } = require('./lib/whepRoutes');
const { INTERNAL_BIND_HOST, createInternalListener } = require('./lib/internalListener');
const { createPeersServer, listMediaPeers } = require('./lib/mediaPeers');
const { sessionRegistry } = require('./lib/sessionRegistry');
const { warmNvencProbe, getNvencProbeStatus } = require('./lib/ffmpegRelay');
const { findAvailablePort } = require('./lib/portResolver');
const {
    clientHostForBoundAddress,
    formatHostForUrl,
    isBoundToIpv6Loopback,
    probeHostsForBindHost,
} = require('./lib/listenerHost');
const { resolveExecutablePath } = require('./lib/executable');
const { renderOpenMetrics } = require('./lib/openMetrics');
const { decideWorkerDeathAction, launchReplacementProcess } = require('./lib/workerRecovery');
const { createShutdownCoordinator } = require('./lib/shutdownCoordinator');
const { ROOM_STATE_CODES, createRoomState } = require('./lib/roomState');
const { ExpiringTracker } = require('./lib/expiringTracker');
const { execFile, execFileSync } = require('child_process');

setWhipMediaLifecycle({ startFallbackRelay, stopFallbackRelay, emitHostMetrics });

let requestFatalShutdown = null;

function handleUnexpectedProcessError(shutdownReason, error) {
    console.error(`[fatal] shutdownReason=${shutdownReason}:`, error?.stack || error?.message || error);
    if (requestFatalShutdown) {
        requestFatalShutdown(shutdownReason, error).catch((shutdownError) => {
            console.error('[fatal] Fatal shutdown cleanup failed:', shutdownError?.stack || shutdownError);
            try { cleanupGlobalResources(); } catch { }
            process.exit(1);
        });
        return;
    }
    try { cleanupGlobalResources(); } catch { }
    process.exit(1);
}

// Process-level safety net. A genuinely unowned rejection or uncaught exception
// leaves runtime state indeterminate, so both paths end rooms, clean up, and exit
// non-zero for the documented external supervisor to restart the process.
process.on('unhandledRejection', (reason) => {
    handleUnexpectedProcessError('unhandled-rejection', reason);
});
process.on('uncaughtException', (err) => {
    handleUnexpectedProcessError('uncaught-exception', err);
});

const app = express();
let ioServer = null;
let runtimeWhipHttpPort = config.WHIP_HTTP_PORT;
let whipHttpStatus = config.WHIP_ENABLED ? 'starting' : 'disabled';
let whipHttpError = '';
let whipHttpServer = null;
// The internal listener a firewall agent polls (PEERS_PORT), while it runs.
let peersServer = null;
// The internal listener a metrics collector reads (METRICS_PORT), while it runs.
let metricsServer = null;
// What server.address() reported once each listener was up. URLs for clients on
// this machine follow it, because 'localhost' may have bound ::1 or 127.0.0.1.
let boundAppAddress = null;
let boundWhipAddress = null;
let serviceReady = false;
let requestGracefulShutdown = null;
const RELAY_PROBE_PATH = '/api/relay-probe';
// A new quick-tunnel hostname can take half a minute to resolve.
const RELAY_PROBE_ATTEMPTS = 6;
const relayCapacityProbe = createRelayCapacityProbe();
let relayProbeTimer = null;
const publicTunnel = new TunnelSupervisor({
    config,
    startTunnel: startCloudflareTunnel,
    normalizeBaseUrl,
    getLocalProtocol,
    isServiceReady: () => serviceReady,
    onChange: (snapshot) => {
        emitServerConfigToAll(ioServer);
        scheduleRelayCapacityProbe(snapshot);
    },
});

// Everyone on the public link shares one path out of this machine. Measure it
// once the link is up so the OBS relay starts at a bitrate that fits (see
// lib/relayCapacityProbe.js). A configured value skips the measurement.
function scheduleRelayCapacityProbe(snapshot, attempt = 1) {
    if (relayProbeTimer) clearTimeout(relayProbeTimer);
    relayProbeTimer = null;
    if (config.RELAY_PUBLIC_LINK_KBPS > 0) return;
    if (snapshot?.status !== 'active' || !snapshot.baseUrl) {
        setRelayCapacityKbps(null);
        return;
    }
    const baseUrl = snapshot.baseUrl;
    // A fresh quick-tunnel hostname takes a moment to resolve.
    relayProbeTimer = setTimeout(async () => {
        relayProbeTimer = null;
        const result = await relayCapacityProbe.measure(baseUrl, RELAY_PROBE_PATH);
        if (publicTunnel.snapshot().baseUrl !== baseUrl) return;
        if (result.status === 'failed' && attempt < RELAY_PROBE_ATTEMPTS) {
            scheduleRelayCapacityProbe(snapshot, attempt + 1);
            return;
        }
        if (result.status === 'failed') {
            console.warn(`[Relay] Could not measure the public link (${result.reason}); the relay starts at full bitrate and lowers it if viewers fall behind.`);
        } else if (result.status === 'fast') {
            console.log('[Relay] The public link is faster than any relay bitrate.');
        }
        setRelayCapacityKbps(result.kbps);
    }, attempt === 1 ? 2500 : 6000);
    relayProbeTimer.unref?.();
}

function getPublicTunnelState() {
    return publicTunnel.snapshot();
}

app.use((req, _res, next) => {
    const requestId = String(req.headers['x-request-id'] || crypto.randomUUID()).slice(0, 128);
    runWithLogContext({ requestId, method: req.method, path: req.path }, next);
});

function getLocalProtocol() {
    return config.LOCAL_HTTPS ? 'https' : 'http';
}

// The address a client on this machine uses to reach the app listener.
function getAppClientHost() {
    return clientHostForBoundAddress(config.BIND_HOST, boundAppAddress);
}

function getHostPageUrl(protocol = getLocalProtocol(), host = getAppClientHost()) {
    return `${protocol}://${formatHostForUrl(host)}:${config.PORT}/#host`;
}

function openBrowser(url) {
    if (!config.OPEN_BROWSER || !url) return;

    try {
        if (process.platform === 'win32') {
            execFileSync('cmd.exe', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true });
            return;
        }

        const child = process.platform === 'darwin'
            ? execFile('open', [url])
            : execFile('xdg-open', [url]);
        if (typeof child.unref === 'function') child.unref();
    } catch (err) {
        console.warn(`Could not open browser automatically: ${err.message}`);
    }
}

if (config.TRUST_PROXY !== false) {
    app.set('trust proxy', config.TRUST_PROXY);
}

// gzip/deflate compression for HTTP responses (static assets, API, SPA HTML).
app.use(compression());

app.use((req, res, next) => {
    res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
    next();
});

app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", (_req, res) => `'nonce-${res.locals.cspNonce}'`],
            styleSrc: ["'self'"],
            fontSrc: ["'self'"],
            connectSrc: [
                "'self'",
                'ws://127.0.0.1:4455',
                'ws://localhost:4455',
                'ws://[::1]:4455',
            ],
            imgSrc: ["'self'", 'data:', 'blob:'],
            mediaSrc: ["'self'", 'blob:'],
            workerSrc: ["'self'", 'blob:'],
            // The directive follows the scheme this listener really serves. On
            // plain HTTP it would make some browsers (Safari on localhost) fetch
            // the app's own resources over TLS from a plaintext port, so it is
            // sent only when LOCAL_HTTPS is on. Operators who explicitly allow
            // plaintext relay on a declared LAN must also be able to load the
            // SPA over HTTP on that LAN, so that setting turns it off too.
            upgradeInsecureRequests: config.LOCAL_HTTPS && !config.ALLOW_INSECURE_TRUSTED_LAN_RELAY ? [] : null,
        },
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: config.LOCAL_HTTPS ? { maxAge: 31536000, includeSubDomains: false } : false,
}));

function getRemoteAddressFromReq(req) {
    return normalizeIp(
        req?.socket?.remoteAddress
        || req?.connection?.remoteAddress
        || 'unknown'
    );
}

function normalizeBaseUrl(url) {
    const normalized = normalizeOrigin(url);
    return normalized.replace(/\/$/, '');
}

function getOriginHostname(origin) {
    const normalized = normalizeOrigin(origin);
    if (!normalized) return '';
    try {
        return new URL(normalized).hostname;
    } catch {
        return '';
    }
}

function isPublicOrigin(origin) {
    const hostname = getOriginHostname(origin);
    return !!hostname && !isLocalHostname(hostname, config.LAN_IP);
}

function getKnownPublicShareOrigins() {
    return [
        normalizeBaseUrl(config.SHARE_BASE_URL),
        getPublicTunnelState().baseUrl,
    ].filter((origin) => origin && isPublicOrigin(origin));
}

// The URL of the cloudflared tunnel Nextra launched (quick or named), while it runs: the one relay whose
// CF-Connecting-IP is Cloudflare's record of the viewer. A SHARE_BASE_URL on its own may front any proxy.
function getManagedTunnelOrigin() {
    const { status, baseUrl } = getPublicTunnelState();
    return status === 'active' && baseUrl && isPublicOrigin(baseUrl) ? baseUrl : '';
}

// Names, besides IP literals and localhost, that address this machine for operator checks: its own hostname and the
// OPERATOR_HOSTNAMES setting. See isOperatorAddressedRequest in lib/requestIdentity.js.
const operatorHostnames = [...new Set([
    os.hostname(),
    `${os.hostname()}.local`,
    ...config.OPERATOR_HOSTNAMES,
].map((name) => String(name || '').trim().toLowerCase()).filter(Boolean))];

// Who a request or socket comes from; see lib/requestIdentity.js. The tunnel and any same-host proxy relay from
// loopback, and a proxy named in TRUSTED_PROXY_CIDRS relays from its own address, so a relayed request is classified
// as a known proxy, never as the local operator.
const {
    isKnownPublicShareOrigin,
    isKnownPublicShareRequest,
    isRelayedFromLoopback,
    isRelayedByTrustedProxy,
    isOperatorAddressedRequest,
    shouldTrustRequestForwardedHeaders,
    getClientIpFromHeaders,
} = createRequestIdentity({
    getKnownPublicShareOrigins,
    getTrustForwardedHeaders: () => config.TRUST_X_FORWARDED_HEADERS,
    getTrustProxy: () => config.TRUST_PROXY,
    getManagedTunnelOrigin,
    getTrustCloudflareClientIp: () => config.TRUST_CLOUDFLARE_CONNECTING_IP,
    getOperatorHostnames: () => operatorHostnames,
    getTrustedProxyCidrs: () => config.TRUSTED_PROXY_CIDRS,
});

function getRequestClientIp(req) {
    return getClientIpFromHeaders(req?.headers || {}, getRemoteAddressFromReq(req));
}

// Whether a request or socket reached this listener through a relay (a proxy named in TRUSTED_PROXY_CIDRS, the
// public link, a proxy on this machine) or under a name that is not this machine's. The trusted-proxy test comes
// first and needs no header: such a peer is a relay even when its own address is inside TRUSTED_LAN_CIDRS.
function isRelayedClient(headers, remoteAddress) {
    return isRelayedByTrustedProxy(remoteAddress)
        || isKnownPublicShareRequest(headers)
        || isRelayedFromLoopback(headers, remoteAddress)
        || !isOperatorAddressedRequest(headers, remoteAddress);
}

function getRequestClientClassification(req) {
    const headers = req?.headers || {};
    const remoteAddress = getRemoteAddressFromReq(req);
    return classifyClient({
        ip: getRequestClientIp(req),
        trustedLanCidrs: config.TRUSTED_LAN_CIDRS,
        viaKnownProxy: isRelayedClient(headers, remoteAddress),
    });
}

function getSocketRemoteAddress(socket) {
    return socket?.request?.socket?.remoteAddress
        || socket?.conn?.remoteAddress
        || socket?.handshake?.address
        || '';
}

function getSocketClientClassification(socket) {
    const headers = socket?.handshake?.headers || {};
    const remoteAddress = getSocketRemoteAddress(socket);
    return classifyClient({
        ip: getSocketHandshakeIp(socket),
        trustedLanCidrs: config.TRUSTED_LAN_CIDRS,
        viaKnownProxy: isRelayedClient(headers, remoteAddress),
    });
}

function extractOperatorToken(req) {
    return typeof req?.headers?.['x-nextra-operator-token'] === 'string'
        ? req.headers['x-nextra-operator-token'].trim()
        : '';
}

function isLocalOperatorClient(classification) {
    return classification?.kind === 'loopback' || classification?.kind === 'trusted-lan';
}

function isOperatorAuthorized(classification, providedToken = '') {
    if (isLocalOperatorClient(classification)) return true;
    return timingSafeTokenEqual(providedToken, config.OPERATOR_TOKEN);
}

// Host sign-in: a host on another computer proves the host password (OPERATOR_TOKEN) once at
// POST /api/operator/session and then holds a session id in an HttpOnly cookie (lib/operatorSessions.js,
// lib/operatorSignIn.js). A live session authorizes wherever isOperatorAuthorized decides, after the local and
// token rules, which stay as they are.
const operatorSessions = createOperatorSessions();

function hasOperatorSession(headers = {}) {
    return readOperatorSessionIds(headers?.cookie).some((id) => operatorSessions.isValid(id));
}

// The origin a request was addressed to: its Host under the scheme it arrived with (a trusted proxy's
// X-Forwarded-Proto included).
function getHostOriginFromHeaders(headers = {}, remoteAddress = '', encrypted = false) {
    let proto = encrypted ? 'https' : 'http';

    if (shouldTrustRequestForwardedHeaders(headers, remoteAddress)) {
        const forwardedProto = parseForwardedProto(headers['x-forwarded-proto']);
        if (forwardedProto) {
            proto = forwardedProto;
        }
    }

    const hostHeader = typeof headers.host === 'string' ? headers.host : '';
    const hostParts = parseUrlHostParts(hostHeader);
    if (!hostParts) return '';

    return `${proto}://${hostParts.hostWithPort}`;
}

// Whether an Origin header names Nextra's own page: the origin the request itself was addressed to, or a public
// share origin in use now. A missing or unreadable Origin never does.
function isOwnOrShareOrigin(originHeader, headers, remoteAddress, encrypted) {
    const origin = normalizeOrigin(typeof originHeader === 'string' ? originHeader.trim() : '');
    if (!origin) return false;
    const ownOrigin = normalizeOrigin(getHostOriginFromHeaders(headers, remoteAddress, encrypted));
    return origin === ownOrigin || isKnownPublicShareOrigin(origin);
}

function isSameOriginRequest(req) {
    const headers = req?.headers || {};
    return isOwnOrShareOrigin(headers.origin, headers, getRemoteAddressFromReq(req), !!req?.socket?.encrypted);
}

// A browser attaches the session cookie on its own, so a request that holds nothing else must come from Nextra's
// own page. SameSite=Strict already keeps the cookie off requests another site starts; this is the second lock,
// and it also covers what SameSite does not: a page on a sibling subdomain, which is the same site.
// - Sec-Fetch-Site, where the browser sends it, must say the request is same-origin or typed by the user.
// - A request that changes something must name its origin. Browsers send none on a same-origin GET, so a read
//   is refused only when it names another origin.
function isSessionRequestOriginAllowed(req) {
    const headers = req?.headers || {};
    const fetchSite = typeof headers['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'].trim().toLowerCase() : '';
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
    const originHeader = headers.origin;
    const hasOrigin = Array.isArray(originHeader) || (typeof originHeader === 'string' && originHeader.trim() !== '');
    if (!hasOrigin) return req?.method === 'GET' || req?.method === 'HEAD';
    return isSameOriginRequest(req);
}

// How a request holds operator rights. `local` is the operator's own machine or trusted LAN, which needs no
// sign-in; `session` is true only when the rights come from a host sign-in session and nothing else.
function getRequestOperatorAccess(req) {
    const classification = getRequestClientClassification(req);
    const local = isLocalOperatorClient(classification);
    if (isOperatorAuthorized(classification, extractOperatorToken(req))) {
        return { authorized: true, local, session: false };
    }
    const session = hasOperatorSession(req?.headers) && isSessionRequestOriginAllowed(req);
    return { authorized: session, local, session };
}

function isOperatorRequestAuthorized(req) {
    return getRequestOperatorAccess(req).authorized;
}

// A socket's handshake is one request and creating a room changes state, so a socket that holds only the session
// cookie must have sent an Origin that is this server's own or a public share origin.
function isSessionSocketOriginAllowed(socket) {
    const headers = socket?.handshake?.headers || {};
    return isOwnOrShareOrigin(
        headers.origin,
        headers,
        getSocketRemoteAddress(socket),
        !!socket?.request?.socket?.encrypted
    );
}

function isOperatorSocketAuthorized(socket, providedToken = '') {
    const handshakeToken = typeof socket?.handshake?.auth?.operatorToken === 'string'
        ? socket.handshake.auth.operatorToken
        : '';
    if (isOperatorAuthorized(getSocketClientClassification(socket), providedToken || handshakeToken)) return true;
    return hasOperatorSession(socket?.handshake?.headers) && isSessionSocketOriginAllowed(socket);
}

// HTTPS as the client sees it: TLS on this listener, or X-Forwarded-Proto: https (wss on a WebSocket upgrade) from a
// proxy whose forwarded headers are trusted.
function isRequestExternallySecure(req) {
    if (req?.socket?.encrypted) return true;
    const headers = req?.headers || {};
    if (!shouldTrustRequestForwardedHeaders(headers, getRemoteAddressFromReq(req))) return false;
    return parseForwardedProto(headers['x-forwarded-proto']) === 'https';
}

function isSocketExternallySecure(socket) {
    if (socket?.request?.socket?.encrypted) return true;
    const headers = socket?.handshake?.headers || {};
    const remoteAddress = socket?.request?.socket?.remoteAddress
        || socket?.conn?.remoteAddress
        || socket?.handshake?.address
        || '';
    if (!shouldTrustRequestForwardedHeaders(headers, remoteAddress)) return false;
    return parseForwardedProto(headers['x-forwarded-proto']) === 'https';
}

function isRelayAuthorizedForSocket(socket) {
    if (isSocketExternallySecure(socket)) return true;
    const classification = getSocketClientClassification(socket);
    if (classification.kind === 'loopback') return true;
    return classification.kind === 'trusted-lan'
        && config.ALLOW_INSECURE_TRUSTED_LAN_RELAY === true;
}

function shouldExposeLanUrl(req) {
    if (config.EXPOSE_LAN_URL) return true;
    return isLocalClientIp(getRequestClientIp(req));
}

// Set when PUBLIC_IP was looked up and not set by the operator.
let publicIpDetected = false;

function getVideoPortsForSocket(socket) {
    return describeVideoPorts({
        rtcListenIp: config.RTC_LISTEN_IP,
        publicIp: config.PUBLIC_IP,
        publicIpDetected,
        lanIp: config.LAN_IP,
        clientIp: getSocketHandshakeIp(socket),
        onThisMachine: getSocketClientClassification(socket).kind === 'loopback',
    });
}

function getHasTurnServer() {
    return config.iceServersIncludeTurn(config.getIceServers());
}

function isAllowedSocketOrigin(origin) {
    const normalized = normalizeOrigin(origin);
    if (!normalized) return false;

    const allowed = getAllowedOrigins();
    if (allowed.has(normalized)) return true;

    return config.ALLOW_TRYCLOUDFLARE_ORIGINS
        && /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(normalized)
        && isKnownPublicShareOrigin(normalized);
}

function getSocketRequestHostOrigin(req) {
    return getHostOriginFromHeaders(req?.headers || {}, getRemoteAddressFromReq(req), !!req?.socket?.encrypted);
}

function validateSocketHandshakeRequest(req) {
    const originHeader = typeof req?.headers?.origin === 'string' ? req.headers.origin : '';
    const normalizedOrigin = normalizeOrigin(originHeader);

    if (normalizedOrigin) {
        if (isAllowedSocketOrigin(normalizedOrigin)) {
            return { ok: true };
        }

        return {
            ok: false,
            reason: `Blocked CORS origin: ${originHeader}`,
        };
    }

    if (config.ALLOW_SOCKET_NO_ORIGIN) {
        return { ok: true };
    }

    const refererHeader = typeof req?.headers?.referer === 'string'
        ? req.headers.referer
        : (typeof req?.headers?.referrer === 'string' ? req.headers.referrer : '');
    const refererOrigin = normalizeOrigin(refererHeader);
    if (refererOrigin && isAllowedSocketOrigin(refererOrigin)) {
        return { ok: true };
    }

    const hostOrigin = getSocketRequestHostOrigin(req);
    if (hostOrigin && isAllowedSocketOrigin(hostOrigin)) {
        return { ok: true };
    }

    return {
        ok: false,
        reason: 'Blocked socket connection with missing or untrusted Origin header.',
    };
}

function getAllowedOrigins() {
    const localProtocol = getLocalProtocol();
    const origins = new Set([
        `${localProtocol}://localhost:${config.PORT}`,
        `${localProtocol}://127.0.0.1:${config.PORT}`,
    ]);

    // A listener on the IPv6 loopback is reached, and its host page opened,
    // through [::1] only.
    if (isBoundToIpv6Loopback(config.BIND_HOST, boundAppAddress)) {
        origins.add(`${localProtocol}://${formatHostForUrl('::1')}:${config.PORT}`);
    }

    if (config.LAN_IP) {
        origins.add(`${localProtocol}://${config.LAN_IP}:${config.PORT}`);
    }

    if (config.PUBLIC_IP && config.PUBLIC_IP !== config.LAN_IP) {
        origins.add(`${localProtocol}://${config.PUBLIC_IP}:${config.PORT}`);
    }

    if (isDevMode) {
        origins.add('http://localhost:5173');
        origins.add('http://127.0.0.1:5173');
    }

    config.EXTRA_ALLOWED_ORIGINS
        .split(',')
        .map((origin) => normalizeOrigin(origin.trim()))
        .filter(Boolean)
        .forEach((origin) => origins.add(origin));

    const manualShareBase = normalizeBaseUrl(config.SHARE_BASE_URL);
    if (manualShareBase) origins.add(manualShareBase);
    if (getPublicTunnelState().baseUrl) origins.add(getPublicTunnelState().baseUrl);

    return origins;
}

function getShareBaseUrl(req) {
    if (getPublicTunnelState().baseUrl) {
        return getPublicTunnelState().baseUrl;
    }

    const manualShareBase = normalizeBaseUrl(config.SHARE_BASE_URL);
    if (manualShareBase) {
        return manualShareBase;
    }

    if (shouldTrustRequestForwardedHeaders(req.headers || {}, getRemoteAddressFromReq(req))) {
        const proto = parseForwardedProto(req.headers['x-forwarded-proto']);
        const forwardedHost = parseForwardedFirst(req.headers['x-forwarded-host']);
        const hostParts = parseUrlHostParts(forwardedHost);
        if (proto && hostParts && !isLocalHostname(hostParts.hostname, config.LAN_IP)) {
            return `${proto}://${hostParts.hostWithPort}`;
        }
    }

    const reqProto = req.protocol === 'https' ? 'https' : 'http';
    const hostHeader = req.get('host') || '';
    const hostParts = parseUrlHostParts(hostHeader);
    if (hostParts && !isLocalHostname(hostParts.hostname, config.LAN_IP)) {
        return `${reqProto}://${hostParts.hostWithPort}`;
    }

    if (config.PUBLIC_IP && config.PUBLIC_IP !== config.LAN_IP) {
        return `${getLocalProtocol()}://${config.PUBLIC_IP}:${config.PORT}`;
    }

    return '';
}

function getLocalBaseUrl() {
    const bindHost = (config.BIND_HOST || '').toLowerCase();
    const localProtocol = getLocalProtocol();
    if (bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1' || bindHost === '[::1]') {
        return `${localProtocol}://localhost:${config.PORT}`;
    }
    if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::') {
        return `${localProtocol}://${formatHostForUrl(config.BIND_HOST)}:${config.PORT}`;
    }
    return `${localProtocol}://${config.LAN_IP}:${config.PORT}`;
}

function getLoopbackBaseUrl(protocol = getLocalProtocol(), host = getAppClientHost()) {
    return `${protocol}://${formatHostForUrl(host)}:${config.PORT}`;
}

async function probeExistingNextraInstance(protocol = getLocalProtocol(), host = getAppClientHost()) {
    return new Promise((resolve) => {
        const client = protocol === 'https' ? https : http;
        const requestOptions = {
            hostname: host,
            port: config.PORT,
            path: '/api/config',
            timeout: 1500,
            headers: {
                accept: 'application/json',
            },
        };
        if (protocol === 'https') {
            requestOptions.rejectUnauthorized = false;
        }

        const req = client.get(
            requestOptions,
            (res) => {
                if (res.statusCode !== 200) {
                    res.resume();
                    resolve(null);
                    return;
                }

                let body = '';
                res.setEncoding('utf8');
                res.on('data', (chunk) => {
                    body += chunk;
                    if (body.length > 8192) {
                        body = body.slice(0, 8192);
                    }
                });
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(body);
                        const looksLikeNextra = parsed
                            && typeof parsed === 'object'
                            && Object.prototype.hasOwnProperty.call(parsed, 'publicShareStatus')
                            && Object.prototype.hasOwnProperty.call(parsed, 'hostUploadMbps');
                        resolve(looksLikeNextra ? parsed : null);
                    } catch {
                        resolve(null);
                    }
                });
            }
        );

        req.on('timeout', () => req.destroy(new Error('probe timeout')));
        req.on('error', () => resolve(null));
    });
}

// Another Nextra on this port, as { protocol, host } (host being what a client on
// this machine puts in the URL), or null. A Nextra bound to the other loopback
// family does not hold our address, so each protocol tries every candidate host.
// The candidates are probed together, so the wait stays one probe timeout per
// protocol however many there are.
async function findRunningNextraInstance() {
    const primaryProtocol = getLocalProtocol();
    const alternateProtocol = primaryProtocol === 'https' ? 'http' : 'https';
    const hosts = probeHostsForBindHost(config.BIND_HOST, boundAppAddress);

    for (const protocol of [primaryProtocol, alternateProtocol]) {
        const results = await Promise.all(hosts.map((host) => probeExistingNextraInstance(protocol, host)));
        const index = results.findIndex(Boolean);
        if (index !== -1) return { protocol, host: hosts[index] };
    }

    return null;
}

async function exitIfAlreadyRunning() {
    const running = await findRunningNextraInstance();
    if (!running) return false;

    console.log(`Nextra is already running at ${getLoopbackBaseUrl(running.protocol, running.host)}.`);
    openBrowser(getHostPageUrl(running.protocol, running.host));
    process.exit(0);
    return true;
}

function getShareBaseUrlFromHeaders(headers = {}, remoteAddress = '') {
    if (shouldTrustRequestForwardedHeaders(headers, remoteAddress)) {
        const proto = parseForwardedProto(headers['x-forwarded-proto']);
        const forwardedHost = parseForwardedFirst(headers['x-forwarded-host']);
        const hostParts = parseUrlHostParts(forwardedHost);
        if (proto && hostParts && !isLocalHostname(hostParts.hostname, config.LAN_IP)) {
            return `${proto}://${hostParts.hostWithPort}`;
        }
    }

    const hostHeader = typeof headers.host === 'string' ? headers.host : '';
    const hostParts = parseUrlHostParts(hostHeader);
    if (hostParts && !isLocalHostname(hostParts.hostname, config.LAN_IP)) {
        return `${getLocalProtocol()}://${hostParts.hostWithPort}`;
    }

    return '';
}

function getShareBaseUrlForSocket(socket) {
    if (getPublicTunnelState().baseUrl) {
        return getPublicTunnelState().baseUrl;
    }

    const manualShareBase = normalizeBaseUrl(config.SHARE_BASE_URL);
    if (manualShareBase) {
        return manualShareBase;
    }

    const headerBase = getShareBaseUrlFromHeaders(
        socket?.handshake?.headers || {},
        socket?.request?.socket?.remoteAddress || socket?.conn?.remoteAddress || socket?.handshake?.address || ''
    );
    if (headerBase) {
        return headerBase;
    }

    if (config.PUBLIC_IP && config.PUBLIC_IP !== config.LAN_IP) {
        return `${getLocalProtocol()}://${config.PUBLIC_IP}:${config.PORT}`;
    }

    return '';
}

function getSocketHandshakeIp(socket) {
    return getClientIpFromHeaders(socket?.handshake?.headers || {}, getSocketRemoteAddress(socket));
}

function shouldExposeLanForSocket(socket) {
    if (config.EXPOSE_LAN_URL) return true;
    return isLocalClientIp(getSocketHandshakeIp(socket));
}

// The address a client on this machine (OBS, the host page) uses to reach the WHIP listener.
function getWhipHttpClientHost() {
    return clientHostForBoundAddress(config.WHIP_BIND_HOST, boundWhipAddress);
}

function getWhipHttpBaseUrl() {
    return `http://${formatHostForUrl(getWhipHttpClientHost())}:${runtimeWhipHttpPort}`;
}

function buildSocketConfigPayload(socket) {
    return {
        hostUploadMbps: config.HOST_UPLOAD_MBPS,
        shareBaseUrl: getShareBaseUrlForSocket(socket),
        lanUrl: shouldExposeLanForSocket(socket) ? getLocalBaseUrl() : '',
        hasTurnServer: getHasTurnServer(),
        remoteMediaControlEnabled: config.ALLOW_REMOTE_MEDIA_CONTROL,
        // Whether this client can reach the video ports; the viewer page chooses its first mode by it.
        videoPorts: getVideoPortsForSocket(socket),
        publicAv1Supported: config.RTC_LISTEN_IP !== '127.0.0.1' && !!config.PUBLIC_IP,
        cloudflareTurnAutofillAvailable: isOperatorSocketAuthorized(socket)
            && config.hasCloudflareTurnCredentialSource(),
        mediaMaxChunkSize: config.MEDIA_MAX_CHUNK_SIZE,
        relayFlushIntervalMs: config.RELAY_FLUSH_INTERVAL_MS,
        relayVideoBitsPerSecond: config.RELAY_VIDEO_BITS_PER_SECOND,
        publicShareStatus: getPublicTunnelState().status,
        publicShareError: getPublicTunnelState().error,
        whipHttpHost: getWhipHttpClientHost(),
        whipHttpPort: runtimeWhipHttpPort,
        whipHttpStatus,
        whipHttpError,
        whipHttpUrl: getWhipHttpBaseUrl(),
        publicWhipEnabled: config.PUBLIC_WHIP_ENABLED,
    };
}

function emitServerConfigToSocket(socket) {
    if (!socket || typeof socket.emit !== 'function') return;
    socket.emit('server-config', buildSocketConfigPayload(socket));
}

function emitServerConfigToAll(io) {
    if (!io) return;
    io.sockets.sockets.forEach((socket) => emitServerConfigToSocket(socket));
}

function extractMetricsToken(req) {
    const authHeader = typeof req.headers.authorization === 'string'
        ? req.headers.authorization.trim()
        : '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
        return authHeader.slice(7).trim();
    }

    const headerToken = typeof req.headers['x-metrics-token'] === 'string'
        ? req.headers['x-metrics-token'].trim()
        : '';
    if (headerToken) return headerToken;

    return '';
}

function isMetricsTokenAuthorized(req) {
    const expected = config.METRICS_TOKEN;
    if (!expected) return false;
    const provided = extractMetricsToken(req);
    return timingSafeTokenEqual(provided, expected);
}

// Summarize the process's active libuv resources for the churn/leak suite.
// `total` and the per-type breakdown (e.g. ChildProcess, TCPSocketWrap, Timeout)
// should return to a stable baseline after rooms and clients are torn down; a
// monotonic climb across churn cycles indicates a leaked handle.
function getActiveResourceMetrics() {
    let active = [];
    try {
        active = process.getActiveResourcesInfo();
    } catch {
        // Keep the empty fallback when resource inspection is unavailable.
    }
    const byType = {};
    for (const kind of active) {
        byType[kind] = (byType[kind] || 0) + 1;
    }
    return { total: active.length, byType };
}

async function loadCloudflareTurnCredentials() {
    const turnSource = config.getCloudflareTurnCredentialSource();
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 10_000);
    try {
        return await fetchCloudflareTurnCredentials({
            ...turnSource,
            signal: abortController.signal,
        });
    } finally {
        clearTimeout(timeout);
    }
}

app.get('/api/config', (req, res) => {
    const operatorAccess = getRequestOperatorAccess(req);
    // The answer depends on who asks (and now on their sign-in), so no cache may hand it to anyone else or keep
    // it past a sign-in or sign-out.
    res.set('Cache-Control', 'no-store');
    res.json({
        hostUploadMbps: config.HOST_UPLOAD_MBPS,
        shareBaseUrl: getShareBaseUrl(req),
        lanUrl: shouldExposeLanUrl(req) ? getLocalBaseUrl() : '',
        hasTurnServer: getHasTurnServer(),
        cloudflareTurnAutofillAvailable: operatorAccess.authorized
            && config.hasCloudflareTurnCredentialSource(),
        // What the host page needs to choose between the host controls and the sign-in panel. These three are the
        // only place a client can tell whether a host password is set.
        // - operatorAuthorized: this request has operator rights, by any means.
        // - operatorSignInAvailable: a host password is set and this client is not already the local operator.
        // - operatorSession: the rights come from a sign-in session, so the page can offer "Sign out".
        operatorAuthorized: operatorAccess.authorized,
        operatorSignInAvailable: !!config.OPERATOR_TOKEN && !operatorAccess.local,
        operatorSession: operatorAccess.session,
        // NOTE: ICE servers (with ephemeral TURN credentials) are intentionally
        // NOT exposed here. This endpoint is unauthenticated, so shipping TURN
        // credentials would hand them to any caller. Clients receive room-scoped
        // ICE servers via the create-send-transport / create-recv-transport socket
        // responses (getRoomIceServers), which require room membership first.
        mediaMaxChunkSize: config.MEDIA_MAX_CHUNK_SIZE,
        relayFlushIntervalMs: config.RELAY_FLUSH_INTERVAL_MS,
        relayVideoBitsPerSecond: config.RELAY_VIDEO_BITS_PER_SECOND,
        publicShareStatus: getPublicTunnelState().status,
        publicShareError: getPublicTunnelState().error,
        whipEnabled: config.WHIP_ENABLED,
        whipHttpHost: getWhipHttpClientHost(),
        whipHttpPort: runtimeWhipHttpPort,
        whipHttpStatus,
        whipHttpError,
        whipHttpUrl: getWhipHttpBaseUrl(),
        publicWhipEnabled: config.PUBLIC_WHIP_ENABLED,
        whepEnabled: config.WHEP_ENABLED,
    });
});

app.use('/api/operator/session', createOperatorSessionRouter({
    sessions: operatorSessions,
    getOperatorToken: () => config.OPERATOR_TOKEN,
    isLocalClient: (req) => isLocalOperatorClient(getRequestClientClassification(req)),
    isSecureRequest: isRequestExternallySecure,
    isSameOriginRequest,
    // The limit follows the client a proxy vouches for, never the proxy; an IPv6 client is counted by its /64.
    getClientId: (req) => rateLimitBucketKey(getRequestClientIp(req)),
}));

let cachedCloudflareTurnCredentials = null;
// Absolute ms when the cached credentials expire, and the end of the window in
// which the cache is still served (one minute before that expiry).
let cachedCloudflareTurnCredentialsExpiresAtMs = 0;
let cachedCloudflareTurnCredentialsExpiresAt = 0;
const TURN_MINT_WINDOW_MS = 10_000;
const cloudflareTurnMintByIp = new ExpiringTracker(TURN_MINT_WINDOW_MS);
let cloudflareTurnMintCleanupInterval = setInterval(() => {
    cloudflareTurnMintByIp.prune();
}, TURN_MINT_WINDOW_MS);
cloudflareTurnMintCleanupInterval.unref?.();

app.post('/api/cloudflare-turn-credentials', async (req, res) => {
    if (!isOperatorRequestAuthorized(req)) {
        res.status(403).json({ error: 'Operator authorization is required for TURN credential minting.' });
        return;
    }

    if (!config.hasCloudflareTurnCredentialSource()) {
        res.status(404).json({ error: 'Cloudflare TURN autofill is not configured on this server.' });
        return;
    }

    const requestOrigin = normalizeOrigin(req.headers.origin || '');
    if (!requestOrigin || !isAllowedSocketOrigin(requestOrigin)) {
        res.status(403).json({ error: 'A trusted same-origin request is required.' });
        return;
    }

    const clientIp = getRequestClientIp(req);
    const now = Date.now();
    if (cloudflareTurnMintByIp.hasActive(clientIp)) {
        res.status(429).json({ error: 'TURN credentials were requested too recently.' });
        return;
    }

    if (cachedCloudflareTurnCredentials && now < cachedCloudflareTurnCredentialsExpiresAt) {
        // Advertise the lifetime that is left, not the one the provider issued.
        const remainingSeconds = Math.max(
            1,
            Math.floor((cachedCloudflareTurnCredentialsExpiresAtMs - Date.now()) / 1000),
        );
        res.set('Cache-Control', 'no-store');
        res.json({ ...cachedCloudflareTurnCredentials, ttlSeconds: remainingSeconds });
        return;
    }

    cloudflareTurnMintByIp.record(clientIp);

    try {
        const mintedAt = Date.now();
        const result = await loadCloudflareTurnCredentials();
        const payload = {
            provider: 'cloudflare',
            ttlSeconds: result.ttlSeconds,
            turnConfig: result.turnConfig,
        };
        cachedCloudflareTurnCredentials = payload;
        cachedCloudflareTurnCredentialsExpiresAtMs = mintedAt + result.ttlSeconds * 1000;
        cachedCloudflareTurnCredentialsExpiresAt = mintedAt + Math.max(0, (result.ttlSeconds - 60) * 1000);
        res.set('Cache-Control', 'no-store');
        res.json(payload);
    } catch (err) {
        const statusCode = err?.name === 'AbortError' ? 504 : 502;
        res.status(statusCode).json({
            error: err?.message || 'Failed to fetch Cloudflare TURN credentials.',
        });
    }
});

app.get('/api/metrics', async (req, res) => {
    const operatorAuthorized = isOperatorRequestAuthorized(req);
    if (!operatorAuthorized) {
        res.status(403).json({ error: 'Operator authorization is required for sensitive metrics.' });
        return;
    }

    const rooms = getAllRoomStats();
    const includeSensitiveRoomFields = operatorAuthorized;
    const roomList = includeSensitiveRoomFields
        ? rooms
        : rooms.map(({ code: _code, hostSocketId: _hostSocketId, ...room }) => room);
    const totalViewers = rooms.reduce((sum, room) => sum + room.viewerCount, 0);
    const totalRelayViewers = rooms.reduce((sum, room) => sum + room.relayViewerCount, 0);
    const totalWhepViewers = rooms.reduce((sum, room) => sum + (room.whepViewerCount || 0), 0);
    const totalConsumers = rooms.reduce((sum, room) => sum + room.mediasoupConsumerCount, 0);
    let mediaWorkerResourceUsage = null;
    if (worker && !worker.closed) {
        try {
            mediaWorkerResourceUsage = await worker.getResourceUsage();
        } catch (err) {
            console.warn(`[Metrics] Could not sample mediasoup worker resource usage: ${err.message}`);
        }
    }

    const payload = {
        generatedAt: new Date().toISOString(),
        runtimeShareBaseUrl: getPublicTunnelState().baseUrl,
        process: {
            pid: process.pid,
            uptimeSec: Math.floor(process.uptime()),
            memory: process.memoryUsage(),
            cpuUsageMicroseconds: process.cpuUsage(),
            eventLoopDelayMs: {
                mean: Number.isFinite(eventLoopDelay.mean) ? eventLoopDelay.mean / 1e6 : 0,
                p95: eventLoopDelay.percentile(95) / 1e6,
                max: eventLoopDelay.max / 1e6,
            },
            // Active-resource counts let the churn/leak suite detect leaked
            // handles, timers, sockets, and child processes across create/destroy
            // cycles. getActiveResourcesInfo is a stable public API (Node 17.3+).
            resources: getActiveResourceMetrics(),
        },
        rooms: {
            active: rooms.length,
            totalViewers,
            totalRelayViewers,
            totalWhepViewers,
            totalMediasoupConsumers: totalConsumers,
            list: roomList,
            sensitiveFieldsIncluded: includeSensitiveRoomFields,
        },
        sockets: getSocketRuntimeMetrics(),
        fallbackRelay: {
            nvencProbe: getNvencProbeStatus(),
        },
        mediaWorker: {
            pid: worker && !worker.closed ? worker.pid : null,
            resourceUsage: mediaWorkerResourceUsage,
        },
    };
    res.json(payload);
    // Benchmark clients can request interval-local histogram values. Access is
    // already protected by the metrics authorization above; normal dashboard
    // reads retain the existing process-lifetime histogram semantics.
    if (req.query.resetEventLoopDelay === 'true') eventLoopDelay.reset();
});

const OPENMETRICS_CONTENT_TYPE = 'application/openmetrics-text; version=1.0.0; charset=utf-8';

function renderCurrentOpenMetrics() {
    const rooms = getAllRoomStats();
    const processMetrics = {
        uptimeSec: Math.floor(process.uptime()),
        memory: process.memoryUsage(),
        eventLoopDelayMs: {
            p95: eventLoopDelay.percentile(95) / 1e6,
        },
    };
    return renderOpenMetrics({
        processMetrics,
        rooms: {
            active: rooms.length,
            totalViewers: rooms.reduce((sum, room) => sum + room.viewerCount, 0),
            totalRelayViewers: rooms.reduce((sum, room) => sum + room.relayViewerCount, 0),
            totalWhepViewers: rooms.reduce((sum, room) => sum + (room.whepViewerCount || 0), 0),
            totalMediasoupConsumers: rooms.reduce((sum, room) => sum + room.mediasoupConsumerCount, 0),
        },
        sockets: getSocketRuntimeMetrics(),
    });
}

app.get('/metrics', (req, res) => {
    // With METRICS_PORT set the metrics are served there and nowhere else, so a network rule can keep their
    // collector off this port.
    if (config.METRICS_PORT !== null) {
        res.status(404).type('text/plain').send('Not found.\n');
        return;
    }
    if (!config.ENABLE_OPENMETRICS) {
        res.status(404).type('text/plain').send('OpenMetrics exporter is disabled.\n');
        return;
    }
    if (!config.METRICS_TOKEN) {
        res.status(503).type('text/plain').send('METRICS_TOKEN is required when OpenMetrics is enabled.\n');
        return;
    }
    if (!isMetricsTokenAuthorized(req)) {
        res.status(401).set('WWW-Authenticate', 'Bearer').type('text/plain').send('Metrics token required.\n');
        return;
    }

    res.set('Cache-Control', 'no-store').type(OPENMETRICS_CONTENT_TYPE).send(renderCurrentOpenMetrics());
});

app.get('/api/package-info', (req, res) => {
    if (!isLocalClientIp(getRequestClientIp(req))) {
        res.status(403).json({ error: 'Package information is only available locally.' });
        return;
    }
    const exists = (name) => fs.existsSync(path.join(__dirname, name));
    res.set('Cache-Control', 'no-store').json({
        version: require('./package.json').version,
        packaged: process.env.NEXTRA_PACKAGED === '1',
        artifacts: {
            license: exists('LICENSE'),
            notices: exists('THIRD_PARTY_NOTICES.md'),
            sourceInstructions: exists('SOURCE.md'),
            sbom: exists('SBOM.cdx.json'),
            ffmpeg: exists(process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
        },
    });
});

// Kept behind an explicit process-local test flag so release CI can exercise the
// real graceful-shutdown path without exposing a production control endpoint.
app.post('/api/test/shutdown', (req, res) => {
    if (process.env.NEXTRA_SMOKE_TEST !== '1' || !isLocalClientIp(getRequestClientIp(req))) {
        res.status(404).end();
        return;
    }
    if (!requestGracefulShutdown) {
        res.status(503).json({ error: 'Shutdown handler is not ready.' });
        return;
    }
    res.status(202).json({ status: 'shutting-down' });
    requestGracefulShutdown('SMOKE_TEST').catch((err) => {
        handleUnexpectedProcessError('graceful-shutdown-failed', err);
    });
});

// Test-only destructive transition used by the real subprocess recovery gate.
// The endpoint is absent unless the explicitly local smoke-test mode is active.
app.post('/api/test/kill-media-worker', (req, res) => {
    if (process.env.NEXTRA_SMOKE_TEST !== '1' || !isLocalClientIp(getRequestClientIp(req))) {
        res.status(404).end();
        return;
    }
    if (!worker || worker.closed || !Number.isInteger(worker.pid)) {
        res.status(503).json({ error: 'Media worker is unavailable.' });
        return;
    }
    const workerPid = worker.pid;
    res.status(202).json({ status: 'terminating', workerPid });
    setImmediate(() => {
        try { process.kill(workerPid, 'SIGKILL'); } catch (err) {
            console.error(`[recovery-test] Could not kill worker ${workerPid}: ${err.message}`);
        }
    });
});

app.get(`${RELAY_PROBE_PATH}/:token`, relayCapacityProbe.handler);

app.get('/healthz', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ status: 'ok' });
});

app.post('/api/test/unhandled-rejection', (req, res) => {
    if (process.env.NEXTRA_SMOKE_TEST !== '1' || !isLocalClientIp(getRequestClientIp(req))) {
        res.status(404).end();
        return;
    }
    res.status(202).json({ status: 'triggered' });
    setImmediate(() => Promise.reject(new Error('injected unhandled rejection')));
});

function isSpaReady() {
    try {
        return fs.statSync(indexHtmlPath).isFile();
    } catch {
        return false;
    }
}

app.get('/readyz', (_req, res) => {
    const components = {
        http: {
            required: true,
            status: serviceReady ? 'ready' : 'not-ready',
        },
        socketIo: {
            required: true,
            status: ioServer ? 'ready' : 'not-ready',
        },
        mediaWorker: {
            required: true,
            status: worker && !worker.closed ? 'ready' : 'not-ready',
        },
        spa: {
            required: !isDevMode,
            status: isDevMode ? 'external' : (isSpaReady() ? 'ready' : 'missing'),
        },
        whip: {
            required: config.WHIP_ENABLED,
            status: whipHttpStatus,
            ...(whipHttpError ? { error: whipHttpError } : {}),
        },
    };
    const ready = Object.values(components)
        .filter((component) => component.required)
        .every((component) => component.status === 'ready');
    res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({
        status: ready ? 'ready' : 'not-ready',
        components,
        fallbackRelay: {
            nvencProbe: getNvencProbeStatus(),
        },
    });
});

const testDistDir = process.env.NODE_ENV === 'test' && process.env.NEXTRA_SMOKE_TEST === '1'
    ? process.env.NEXTRA_TEST_DIST_DIR
    : '';
const distDir = testDistDir ? path.resolve(testDistDir) : path.join(__dirname, 'dist');
const indexHtmlPath = path.join(distDir, 'index.html');
const buildRequiredCssPath = path.join(__dirname, 'public', 'build-required.css');
let indexHtmlTemplate = null;
let indexHtmlMtimeMs = 0;

function getIndexHtml(nonce) {
    // Re-read when dist/index.html changes on disk so an in-place rebuild (which
    // replaces the HTML and its hashed asset references) is picked up without a
    // server restart. Otherwise a cached old HTML would reference purged asset
    // filenames and 404 the entry chunk. The mtime stat is cheap and this path
    // only runs on HTML navigations (static assets are served separately).
    try {
        const mtimeMs = fs.statSync(indexHtmlPath).mtimeMs;
        if (!indexHtmlTemplate || mtimeMs !== indexHtmlMtimeMs) {
            indexHtmlTemplate = fs.readFileSync(indexHtmlPath, 'utf-8');
            indexHtmlMtimeMs = mtimeMs;
        }
    } catch {
        indexHtmlTemplate = null;
        indexHtmlMtimeMs = 0;
        return null;
    }
    return indexHtmlTemplate.replace(/<script/g, `<script nonce="${nonce}"`);
}

app.use(express.static(distDir, {
    index: false,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            res.set('Cache-Control', 'no-store, max-age=0');
            res.set('Pragma', 'no-cache');
            res.set('Expires', '0');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            // Vite emits content-hashed filenames under /assets — safe to cache hard.
            res.set('Cache-Control', 'public, max-age=31536000, immutable');
        }
    },
}));
// Kept outside dist so the source-tree error page remains styled precisely when
// the production bundle has not been built yet.
app.get('/build-required.css', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=86400').sendFile(buildRequiredCssPath);
});
// Unknown /api/* paths must return a JSON 404, not fall through to the SPA
// catch-all below (which would send a 200 HTML document and break callers doing
// res.json()). Every real /api route is registered above this point, so reaching
// here means the path is unknown. (WHIP/WHEP routers mount later at runtime, so
// they are deliberately NOT included here — intercepting them would break ingest.)
app.use('/api', (req, res) => {
    res.status(404).json({ error: 'Not found' });
});
app.get('/{*splat}', (req, res) => {
    const requestPath = req.path || '';
    if (
        requestPath === '/api' || requestPath.startsWith('/api/')
        || requestPath === '/whip' || requestPath.startsWith('/whip/')
        || requestPath === '/whep' || requestPath.startsWith('/whep/')
        || requestPath === '/assets' || requestPath.startsWith('/assets/')
        || /\/[^/]+\.[A-Za-z0-9]{1,12}$/.test(requestPath)
    ) {
        res.status(404).json({ error: 'Not found' });
        return;
    }
    const html = getIndexHtml(res.locals.cspNonce);
    res.set('Cache-Control', 'no-store, max-age=0');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    if (html) {
        res.type('html').send(html);
    } else {
        // No built client found (dist/index.html missing). This happens when
        // running `npm start` from source without building first.
        res.status(503).type('html').send(
            '<!doctype html><meta charset="utf-8">'
            + '<title>Nextra - build required</title>'
            + '<link rel="stylesheet" href="/build-required.css">'
            + '<body>'
            + '<h1>Nextra is not built yet</h1>'
            + '<p>The production client bundle (<code>dist/</code>) was not found. '
            + 'This usually means <code>npm start</code> was run from source without building first.</p>'
            + '<p>Build it once, then start again:</p>'
            + '<pre>npm run build\nnpm start</pre>'
            + '<p>For development with hot reload, run <code>npm run dev</code> instead.</p>'
            + '</body>'
        );
    }
});

const connectionTracker = new Map(); // IP -> { count, resetAt }
const MAX_CONNECTIONS_PER_IP = config.MAX_CONNECTIONS_PER_IP;
const CONNECTION_WINDOW_MS = config.CONNECTION_WINDOW_MS;

function getSocketClientIp(rawSocket) {
    const req = rawSocket.request;
    const remoteAddress = req?.socket?.remoteAddress || req?.connection?.remoteAddress || '';

    return getClientIpFromHeaders(req?.headers || {}, remoteAddress);
}

async function detectPublicIpIfEnabled() {
    if (config.PUBLIC_IP) {
        return;
    }

    if (!config.AUTO_DETECT_PUBLIC_IP) {
        return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
        const response = await fetch('https://api.ipify.org', { signal: controller.signal });
        const detected = (await response.text()).trim();
        if (detected) {
            config.PUBLIC_IP = detected;
            publicIpDetected = true;
        }
    } catch {
        console.warn('Could not auto-detect public IP (ipify request failed).');
    } finally {
        clearTimeout(timeout);
    }
}

async function maybeStartPublicTunnel() {
    return publicTunnel.start();
}

let worker = null;
let connectionCleanupInterval = null;

function cleanupGlobalResources() {
    serviceReady = false;
    if (relayProbeTimer) clearTimeout(relayProbeTimer);
    relayProbeTimer = null;
    publicTunnel.close();
    stopRoomCleanup();
    stopJoinCleanup();
    cloudflareTurnMintByIp.clear();
    if (cloudflareTurnMintCleanupInterval) {
        clearInterval(cloudflareTurnMintCleanupInterval);
        cloudflareTurnMintCleanupInterval = null;
    }
    if (connectionCleanupInterval) {
        clearInterval(connectionCleanupInterval);
        connectionCleanupInterval = null;
    }

    if (whipHttpServer) {
        try { whipHttpServer.close(); } catch { }
        whipHttpServer = null;
    }
    boundWhipAddress = null;

    if (peersServer) {
        try { peersServer.close(); } catch { }
        peersServer = null;
    }

    if (metricsServer) {
        try { metricsServer.close(); } catch { }
        metricsServer = null;
    }

    if (worker) {
        try { worker.close(); } catch { }
        worker = null;
    }

    ioServer = null;
    runtimeWhipHttpPort = config.WHIP_HTTP_PORT;
    whipHttpStatus = config.WHIP_ENABLED ? 'starting' : 'disabled';
    whipHttpError = '';
}

async function handleAppServerError(err) {
    console.error(`${getLocalProtocol().toUpperCase()} server error: ${err.message}`);
    if (err.code === 'EADDRINUSE') {
        const running = await findRunningNextraInstance();
        if (running) {
            console.log(`Nextra is already running at ${getLoopbackBaseUrl(running.protocol, running.host)}.`);
            openBrowser(getHostPageUrl(running.protocol, running.host));
            cleanupGlobalResources();
            process.exit(0);
            return;
        }

        console.error(`Port ${config.PORT} is already in use on ${config.BIND_HOST}.`);
        cleanupGlobalResources();
        process.exit(1);
        return;
    }

    cleanupGlobalResources();
    process.exit(1);
}

function setWhipHttpRuntimeState(status, error = '') {
    whipHttpStatus = status;
    whipHttpError = error;
    if (ioServer) {
        emitServerConfigToAll(ioServer);
    }
}

function listenServer(server, port, host) {
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            server.removeListener('error', onError);
            server.removeListener('listening', onListening);
        };
        const onError = (err) => {
            cleanup();
            reject(err);
        };
        const onListening = () => {
            cleanup();
            resolve();
        };

        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
    });
}

async function startWhipHttpServer(whipRouter) {
    if (!whipRouter) {
        setWhipHttpRuntimeState('disabled');
        return;
    }

    setWhipHttpRuntimeState('starting');

    const whipApp = express();
    whipApp.use((req, res, next) => {
        console.log(`[WHIP-HTTP] ${req.method} ${req.url} from ${req.ip}`);
        next();
    });
    whipApp.use('/whip', whipRouter);

    try {
        const resolvedPort = await findAvailablePort({
            preferredPort: config.WHIP_HTTP_PORT,
            host: config.WHIP_BIND_HOST,
            reservedPorts: [config.PORT],
            maxAttempts: 25,
        });

        const server = http.createServer(whipApp);
        await listenServer(server, resolvedPort, config.WHIP_BIND_HOST);
        whipHttpServer = server;
        boundWhipAddress = server.address();
        runtimeWhipHttpPort = resolvedPort;
        if (resolvedPort !== config.WHIP_HTTP_PORT) {
            console.warn(`[Startup] WHIP HTTP port ${config.WHIP_HTTP_PORT} was unavailable; using ${resolvedPort}.`);
        }

        server.on('error', (err) => {
            const message = `WHIP HTTP server failed: ${err.message}`;
            console.warn(`${message} - OBS auto-start is disabled until this is fixed.`);
            setWhipHttpRuntimeState('error', message);
        });

        setWhipHttpRuntimeState('ready');
        console.log(`   WHIP:    ${getWhipHttpBaseUrl()}/whip/broadcast/<roomCode>`);
        console.log('');
    } catch (err) {
        const message = `WHIP HTTP server failed: ${err.message}`;
        console.warn(`${message} - OBS auto-start is disabled until this is fixed.`);
        runtimeWhipHttpPort = config.WHIP_HTTP_PORT;
        setWhipHttpRuntimeState('error', message);
        console.log('');
    }
}

// The listener a firewall agent polls for the client addresses that use the media port (lib/mediaPeers.js), each
// resolved as the rate limits and the sign-in lockout resolve it. It starts before the app listener, and a port it
// cannot bind stops the start: an agent that cannot read the list admits nobody to the media port.
async function startPeersServer(io) {
    const server = createPeersServer({
        token: config.PEERS_TOKEN,
        listPeers: () => listMediaPeers(sessionRegistry.rooms, (socketId) => {
            const socket = io.sockets.sockets.get(socketId);
            return socket ? getSocketHandshakeIp(socket) : '';
        }),
    });
    try {
        await listenServer(server, config.PEERS_PORT, INTERNAL_BIND_HOST);
    } catch (err) {
        throw new Error(`The peers listener could not use PEERS_PORT ${config.PEERS_PORT}: ${err.message}`, { cause: err });
    }
    server.on('error', (err) => {
        console.error(`[Peers] Listener error: ${err.message}`);
    });
    peersServer = server;
    console.log(`[Startup] Peers listener on ${INTERNAL_BIND_HOST}:${config.PEERS_PORT} (GET /peers with PEERS_TOKEN)`);
}

// The listener a metrics collector reads when METRICS_PORT is set: /metrics and nothing else, so the collector needs no
// way to the app's port. A port it cannot bind stops the start, as for the peers listener: the setting asked for it.
async function startMetricsServer() {
    const server = createInternalListener({
        path: '/metrics',
        token: config.METRICS_TOKEN,
        answer: () => ({ contentType: OPENMETRICS_CONTENT_TYPE, body: renderCurrentOpenMetrics() }),
        onError: (err) => console.error(`[Metrics] Could not render the metrics: ${err?.message || err}`),
    });
    try {
        await listenServer(server, config.METRICS_PORT, INTERNAL_BIND_HOST);
    } catch (err) {
        throw new Error(`The metrics listener could not use METRICS_PORT ${config.METRICS_PORT}: ${err.message}`, { cause: err });
    }
    server.on('error', (err) => {
        console.error(`[Metrics] Listener error: ${err.message}`);
    });
    metricsServer = server;
    console.log(`[Startup] Metrics listener on ${INTERNAL_BIND_HOST}:${config.METRICS_PORT} (GET /metrics with METRICS_TOKEN)`);
}

(async () => {
    await exitIfAlreadyRunning();
    await detectPublicIpIfEnabled();

    console.log(`LAN IP: ${config.LAN_IP}`);
    if (config.PUBLIC_IP) {
        console.log(`Public IP: ${config.PUBLIC_IP}`);
    } else {
        console.log('Public IP: not set (use SHARE_BASE_URL or enable AUTO_DETECT_PUBLIC_IP)');
    }
    if (config.TRUST_X_FORWARDED_HEADERS) {
        console.log('Forwarded header trust: enabled for loopback proxy peers only.');
    }
    if (config.TRUSTED_PROXY_CIDRS) {
        console.log(`Trusted reverse proxies: ${config.TRUSTED_PROXY_CIDRS}. Requests from them are always treated as relayed, never as the local operator.`);
    }
    if (config.TRUST_CLOUDFLARE_CONNECTING_IP) {
        console.log('CF-Connecting-IP trust: enabled for loopback proxy peers; use it only behind cloudflared.');
    }
    if (config.WHIP_ALLOW_INSECURE_REMOTE
        && config.WHIP_BIND_HOST.toLowerCase() !== 'localhost'
        && !isLoopbackIp(config.WHIP_BIND_HOST)) {
        console.warn('[Security] Plaintext WHIP is bound beyond loopback by explicit acknowledgement. Protect it with an encrypted VPN or TLS reverse proxy.');
    }
    if (config.ALLOW_INSECURE_TRUSTED_LAN_RELAY) {
        console.warn(`[Security] Socket.IO relay payloads are plaintext on HTTP for trusted LAN ${config.TRUSTED_LAN_CIDRS}. WebRTC DTLS does not protect relay bytes.`);
    }

    let appServer = null;
    // One coordinator owns both ways the process ends (a requested stop and a fatal
    // error), so a fatal error during a graceful shutdown still ends it with 1.
    const shutdownCoordinator = createShutdownCoordinator({
        notifyRoomsEnded: (kind) => {
            if (!ioServer) return false;
            ioServer.emit('room-ended', kind === 'fatal'
                ? createRoomState(
                    ROOM_STATE_CODES.SERVER_FATAL,
                    'The server stopped unexpectedly. This room ended; create or join a new room after it restarts.'
                )
                : createRoomState(
                    ROOM_STATE_CODES.SERVER_SHUTDOWN,
                    'The server stopped. This room ended; create or join a new room.'
                ));
            return true;
        },
        onShutdownStart: () => { serviceReady = false; },
        cleanup: cleanupGlobalResources,
        closeServer: (onClosed) => appServer.close(onClosed),
        exit: (code) => process.exit(code),
    });
    requestFatalShutdown = (shutdownReason) => shutdownCoordinator.requestFatal(shutdownReason);
    if (config.LOCAL_HTTPS) {
        const { cert, key } = await getOrCreateCert();
        appServer = https.createServer({ cert, key }, app);
    } else {
        appServer = http.createServer(app);
    }

    const result = await createMediasoupWorker();
    worker = result.worker;
    console.log(`Mediasoup Worker PID: ${worker.pid}`);

    // Resolve and pin FFmpeg before any capability probe or relay process uses
    // it. This prevents later PATH changes from selecting a different binary.
    let ffmpegAvailable = false;
    if (config.WHIP_ENABLED) {
        try {
            const resolvedFfmpegPath = resolveExecutablePath(config.FFMPEG_PATH);
            if (!resolvedFfmpegPath) throw new Error(`could not resolve ${config.FFMPEG_PATH}`);
            const versionOutput = execFileSync(resolvedFfmpegPath, ['-version'], {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
            });
            const version = String(versionOutput).split(/\r?\n/, 1)[0].trim() || 'version unknown';
            config.FFMPEG_PATH = resolvedFfmpegPath;
            ffmpegAvailable = true;
            console.log(`[Startup] FFmpeg found — OBS fallback available (${version}; ${resolvedFfmpegPath})`);
        } catch (err) {
            console.warn(`[Startup] FFmpeg not found — OBS fallback will not work (${err.message})`);
        }
    }

    // Resolve the one-time encoder capability check in the background so the
    // first fallback viewer does not wait up to the probe timeout. NVENC is an
    // optimization, not a readiness dependency: libx264 remains the fallback.
    if (config.WHIP_ENABLED && ffmpegAvailable) {
        warmNvencProbe()
            .then((available) => {
                console.log(`[Startup] FFmpeg NVENC relay encoder: ${available ? 'available' : 'unavailable; libx264 will be used'}`);
            })
            .catch((err) => {
                console.warn(`[Startup] FFmpeg NVENC probe failed: ${err.message}`);
            });
    }

    // If the mediasoup worker subprocess dies, the media engine and every
    // in-memory room are gone. Tell connected clients that their room ended, then
    // recover one way or the other, never both:
    // - EXTERNAL_SUPERVISOR set: exit 1 and let the supervisor restart Nextra;
    // - otherwise: start a replacement as a visible child (output inherited), wait
    //   for it, and exit with its exit code (see lib/workerRecovery.js).
    // A crash during startup exits 1 without a restart, so it cannot loop.
    setWorkerDeathHandler(() => {
        const recoveryAction = decideWorkerDeathAction({
            isShuttingDown: shutdownCoordinator.isShuttingDown(),
            uptimeSeconds: process.uptime(),
            minimumUptimeSeconds: config.WORKER_RECOVERY_MIN_UPTIME_SECONDS,
            supervised: config.EXTERNAL_SUPERVISOR,
        });
        if (recoveryAction === 'ignore') return;

        if (recoveryAction === 'exit') {
            console.error('[recovery] Media engine crashed during startup - not auto-restarting to avoid a crash loop.');
            cleanupGlobalResources();
            process.exit(1);
            return;
        }

        // The coordinator waits for the notice to flush before it tears anything down.
        const notifyRoomsMediaWorkerFatal = () => {
            if (!ioServer) return false;
            ioServer.emit('room-ended', createRoomState(
                ROOM_STATE_CODES.MEDIA_WORKER_FATAL,
                'The media engine restarted. This room ended; create or join a new room.'
            ));
            return true;
        };
        const onRecoveryError = (err) => handleUnexpectedProcessError('worker-recovery-failed', err);

        if (recoveryAction === 'exit-for-supervisor') {
            console.error('[recovery] Media engine (mediasoup worker) crashed. Ending active rooms and exiting with code 1 for the external supervisor to restart Nextra.');
            shutdownCoordinator.requestFatal('media-worker-died', { notifyRooms: notifyRoomsMediaWorkerFatal })
                .catch(onRecoveryError);
            return;
        }

        console.error('[recovery] Media engine (mediasoup worker) crashed. Ending active rooms and restarting Nextra automatically.');
        shutdownCoordinator.requestRestart('media-worker-died', {
            notifyRooms: notifyRoomsMediaWorkerFatal,
            launchReplacement: launchReplacementProcess,
        }).catch(onRecoveryError);
    });

    // Mount WHIP routes on the main app and a separate HTTP server.
    // OBS cannot connect to self-signed HTTPS reliably, so we expose WHIP over HTTP.
    // Media is still encrypted via DTLS/WebRTC.
    let whipRouter = null;
    if (config.WHIP_ENABLED) {
        whipRouter = createWhipRouter(result.router, { isAllowedOrigin: isAllowedSocketOrigin, getClientIp: getRequestClientIp });
        if (config.PUBLIC_WHIP_ENABLED) {
            app.use('/whip', createWhipRouter(result.router, {
                isAllowedOrigin: isAllowedSocketOrigin,
                publicEndpoint: true,
                getClientIp: getRequestClientIp,
            }));
        }
    }

    // Mount WHEP routes on the main browser-facing server.
    if (config.WHEP_ENABLED) {
        const whepRouter = createWhepRouter(result.router, { getClientIp: getRequestClientIp, isAllowedOrigin: isAllowedSocketOrigin });
        app.use('/whep', whepRouter);
        console.log('   WHEP:    /whep/watch/<roomCode>');
    }

    const io = new Server(appServer, {
        path: config.SOCKET_PATH,
        maxHttpBufferSize: config.SOCKET_MAX_HTTP_BUFFER_SIZE,
        pingInterval: config.SOCKET_PING_INTERVAL_MS,
        pingTimeout: config.SOCKET_PING_TIMEOUT_MS,
        allowRequest: (req, callback) => {
            const validation = validateSocketHandshakeRequest(req);
            if (!validation.ok) {
                console.warn(validation.reason);
                return callback(validation.reason, false);
            }

            return callback(null, true);
        },
        cors: {
            origin: (origin, cb) => {
                if (!origin) {
                    return cb(null, true);
                }

                if (isAllowedSocketOrigin(origin)) {
                    return cb(null, true);
                }

                cb(new Error('Origin not allowed'));
            },
            methods: ['GET', 'POST'],
        },
    });
    ioServer = io;
    setWhipIo(io);

    startRoomCleanup({
        onStaleRoom: (room) => destroyRoomWithReason(
            io,
            room.code,
            'Room timed out',
            false,
            ROOM_STATE_CODES.ROOM_TIMED_OUT
        ),
    });

    io.engine.on('connection', (rawSocket) => {
        const ip = getSocketClientIp(rawSocket);
        const now = Date.now();
        const record = connectionTracker.get(ip) || { count: 0, resetAt: now + CONNECTION_WINDOW_MS };

        if (now > record.resetAt) {
            record.count = 0;
            record.resetAt = now + CONNECTION_WINDOW_MS;
        }

        record.count += 1;
        connectionTracker.set(ip, record);

        if (record.count > MAX_CONNECTIONS_PER_IP) {
            console.warn(`Rate limited socket connection from ${ip} (${record.count} in current window)`);
            rawSocket.close();
        }
    });

    io.on('connection', (socket) => {
        emitServerConfigToSocket(socket);
        socket.on('request-server-config', () => {
            emitServerConfigToSocket(socket);
        });
    });

    connectionCleanupInterval = setInterval(() => {
        const now = Date.now();
        for (const [ip, record] of connectionTracker) {
            if (now > record.resetAt) connectionTracker.delete(ip);
        }
    }, 300000);

    registerSocketHandlers(io, result.router, {
        getClientIp: getSocketHandshakeIp,
        authorizeCreateRoom: (socket, data) => isOperatorSocketAuthorized(socket, data?.operatorToken),
        authorizeRelay: (socket) => isRelayAuthorizedForSocket(socket),
        // OBS's profile folder is only this machine's to write, and only for a
        // host page that is on this machine too.
        applyObsEncoderSettings: (socket, payload) => {
            if (getSocketClientClassification(socket).kind !== 'loopback') return { ok: false, reason: 'not-local' };
            const result = writeStreamEncoderSettings(payload);
            if (result.ok) console.log(`[OBS] Wrote stream encoder settings to ${result.path}`);
            return result;
        },
        // Putting the file back is as local as writing it.
        restoreObsEncoderSettings: (socket, payload) => {
            if (getSocketClientClassification(socket).kind !== 'loopback') return { ok: false, reason: 'not-local' };
            const result = restoreStreamEncoderSettings(payload);
            if (result.ok) console.log(`[OBS] Put stream encoder settings back at ${result.path}`);
            return result;
        },
        listObsEncoders: (socket) => (getSocketClientClassification(socket).kind === 'loopback' ? listObsVideoEncoders() : null),
    });
    startJoinCleanup();
    if (config.PEERS_PORT !== null) await startPeersServer(io);
    if (config.METRICS_PORT !== null) await startMetricsServer();

    appServer.on('error', (err) => {
        handleAppServerError(err).catch((handlerError) => {
            handleUnexpectedProcessError('server-error-handler-failed', handlerError);
        });
    });

    appServer.listen(config.PORT, config.BIND_HOST, () => {
        boundAppAddress = appServer.address();
        serviceReady = true;
        console.log(`\nNextra running (${getLocalProtocol().toUpperCase()}):`);
        console.log(`   Bind:    ${config.BIND_HOST}:${config.PORT}`);
        console.log(`   Mode:    ${isDevMode ? 'development (Vite dev origins enabled)' : 'production'}`);
        console.log(`   Media:   RTC listen ${config.RTC_LISTEN_IP}${config.RTC_LISTEN_IP === '127.0.0.1' ? ' (local only)' : `, announce ${config.PUBLIC_IP || config.LAN_IP}`}`);
        console.log(`   Local:   ${getLoopbackBaseUrl()}`);
        console.log(`   Access:  ${getLocalBaseUrl()}`);
        const manualShareBase = normalizeBaseUrl(config.SHARE_BASE_URL);
        if (config.CLOUDFLARED_TUNNEL_TOKEN) {
            console.log(`   Public:  starting named cloudflared tunnel for ${manualShareBase}...`);
        } else if (manualShareBase) {
            console.log(`   Public:  ${manualShareBase}`);
        } else if (config.PUBLIC_IP && config.PUBLIC_IP !== config.LAN_IP) {
            console.log(`   Public:  ${getLocalProtocol()}://${config.PUBLIC_IP}:${config.PORT}`);
        } else if (config.AUTO_PUBLIC_TUNNEL) {
            console.log('   Public:  starting automatic cloudflared tunnel...');
        } else {
            console.log('   Public:  configured via SHARE_BASE_URL only');
        }
        console.log(`   RTC:     ${describeRtcPorts()}`);

        // Start HTTP server for WHIP (OBS rejects self-signed HTTPS certs).
        startWhipHttpServer(whipRouter).catch((err) => {
            handleUnexpectedProcessError('whip-listener-start-failed', err);
        });

        maybeStartPublicTunnel().catch((err) => {
            console.error(`[Tunnel] Startup failed: ${err?.message || err}`);
        });
        openBrowser(getHostPageUrl());
    });

    // The coordinator arms the force-exit timer first (open connections, such as
    // the prewarmed relay or socket.io clients, can keep the listener from closing)
    // and turns an error inside the shutdown into the fatal path. The catch below
    // is for a rejection that still gets past it.
    requestGracefulShutdown = (signal) => shutdownCoordinator.requestGraceful(signal);
    const onStopSignal = (signal) => {
        requestGracefulShutdown(signal).catch((err) => {
            handleUnexpectedProcessError('graceful-shutdown-failed', err);
        });
    };

    process.on('SIGINT', () => onStopSignal('SIGINT'));
    process.on('SIGTERM', () => onStopSignal('SIGTERM'));
    // Windows console-close (SIGHUP) and Ctrl+Break (SIGBREAK) take the same
    // shutdown path so the worker dying during teardown is flagged as an
    // intentional stop and never triggers the auto-restart.
    process.on('SIGHUP', () => onStopSignal('SIGHUP'));
    process.on('SIGBREAK', () => onStopSignal('SIGBREAK'));
})().catch((err) => {
    console.error(`Fatal startup error: ${err?.stack || err?.message || err}`);
    cleanupGlobalResources();
    process.exit(1);
});
