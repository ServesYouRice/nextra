// The media port's allow-list. On a server, a firewall agent admits to the media port only the addresses Nextra
// reports as in use. With PEERS_PORT set, Nextra reports them on an internal listener: GET /peers with
// `Authorization: Bearer <PEERS_TOKEN>` answers {"v":1,"peers":[...]}.
//
// What is tested below, on the pure functions and on the real server:
// 1. The list holds the client address, as the request identity resolves it, of the host of every room while its
//    connection is up, of every viewer connection that joined a room, and of every WHIP and WHEP session.
// 2. An address is added when its connection joins or its session starts and removed when it leaves, disconnects or
//    ends, or when the room ends.
// 3. IPv4 only: a mapped IPv6 address is reported as its IPv4 address, any other IPv6 address not at all. Each
//    address once, at most 64, the hosts and OBS first.
// 4. Only GET /peers with the token is answered: 404 for anything else, 401 without the right token. The main port
//    does not serve /peers.
// 5. Nextra refuses to start with PEERS_PORT and without a valid PEERS_TOKEN; without PEERS_PORT nothing listens.
// 6. No address from the list and never the token reaches the log.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const express = require('express');
const { io: createSocketClient } = require('socket.io-client');

const config = require('../config');
const { MAX_MEDIA_PEERS, createPeersServer, listMediaPeers, toMediaPeerAddress } = require('../lib/mediaPeers');
const { createRoom, destroyRoom } = require('../lib/rooms');
const { createWhepRouter } = require('../lib/whepRoutes');
const { sessionRegistry } = require('../lib/sessionRegistry');
const { claimServerPorts } = require('./serverPorts');

const projectRoot = path.resolve(__dirname, '..');
const configPath = path.join(projectRoot, 'config.js');
const PEERS_TOKEN = 'media-peers-token-0123456789abcdefghij';
const OPERATOR_TOKEN = 'media-peers-operator-token-0123456789abcdef';
const IPV4_IN_TEXT = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/;

function request(port, { method = 'GET', pathname = '/peers', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.once('error', reject);
        req.end(body);
    });
}

const withToken = (token = PEERS_TOKEN) => ({ authorization: `Bearer ${token}` });

test('toMediaPeerAddress keeps IPv4, gives a mapped IPv6 address as its IPv4 address and drops every other identity', () => {
    for (const [identity, expected] of [
        ['203.0.113.7', '203.0.113.7'],
        // Private and loopback addresses are reported: the firewall agent filters them itself.
        ['10.42.0.9', '10.42.0.9'],
        ['127.0.0.1', '127.0.0.1'],
        ['::ffff:203.0.113.7', '203.0.113.7'],
        ['::FFFF:203.0.113.7', '203.0.113.7'],
        ['0:0:0:0:0:ffff:203.0.113.7', '203.0.113.7'],
        ['::ffff:cb00:7107', '203.0.113.7'],
        ['::ffff:0.0.0.0', '0.0.0.0'],
        ['2001:db8::7', ''],
        ['::1', ''],
        ['fe80::1%eth0', ''],
        // IPv4-compatible and NAT64 addresses carry an IPv4 address too, but are no mapped addresses.
        ['::203.0.113.7', ''],
        ['64:ff9b::203.0.113.7', ''],
        // What the request identity gives when it can name no address.
        ['unknown', ''],
        ['public-share-proxy', ''],
        ['public-share:203.0.113.7', ''],
        ['', ''],
        [' 203.0.113.7', ''],
        [undefined, ''],
        [null, ''],
    ]) {
        assert.equal(toMediaPeerAddress(identity), expected, `${identity}`);
    }
});

test('listMediaPeers reports hosts, OBS, viewers and WHEP sessions once each, senders first, only while they take part', () => {
    // Connected sockets and their clients; a socket that is not here has disconnected.
    const connected = new Map([
        ['host-a', '198.51.100.1'],
        ['viewer-1', '203.0.113.11'],
        ['viewer-2', '::ffff:203.0.113.12'],
        ['viewer-3', '2001:db8::13'],
        ['viewer-4', '203.0.113.11'],
        ['viewer-b', '203.0.113.21'],
        ['viewer-also-host', '198.51.100.1'],
        ['viewer-unknown', 'unknown'],
    ]);
    const getSocketClientIp = (socketId) => connected.get(socketId) || '';
    const roomA = {
        hostSocketId: 'host-a',
        whipClientIp: null,
        viewers: new Set(['viewer-1', 'viewer-2', 'viewer-3', 'viewer-4', 'viewer-unknown']),
        whepSessions: new Map([['whep-1', { clientIp: '203.0.113.31' }]]),
    };
    // Its host is waiting out the reconnect window; OBS still streams into it.
    const roomB = {
        hostSocketId: 'host-b-gone',
        whipClientIp: '::ffff:198.51.100.2',
        viewers: new Set(['viewer-b', 'viewer-also-host']),
        whepSessions: new Map(),
    };
    const rooms = new Map([['AAAAAA', roomA], ['BBBBBB', roomB]]);

    assert.deepEqual(listMediaPeers(rooms, getSocketClientIp), [
        '198.51.100.1', '198.51.100.2',
        '203.0.113.11', '203.0.113.12', '203.0.113.31', '203.0.113.21',
    ]);

    // viewer-4 has viewer-1's address, so the address stays until both are gone.
    roomA.viewers.delete('viewer-1');
    assert.ok(listMediaPeers(rooms, getSocketClientIp).includes('203.0.113.11'));
    connected.delete('viewer-4');
    assert.ok(!listMediaPeers(rooms, getSocketClientIp).includes('203.0.113.11'));
    // A WHEP session that ends and an OBS session that closes leave the list.
    roomA.whepSessions.clear();
    roomB.whipClientIp = null;
    assert.deepEqual(listMediaPeers(rooms, getSocketClientIp), ['198.51.100.1', '203.0.113.12', '203.0.113.21']);
    // A room that ends takes its addresses along.
    rooms.delete('BBBBBB');
    assert.deepEqual(listMediaPeers(rooms, getSocketClientIp), ['198.51.100.1', '203.0.113.12']);
    rooms.delete('AAAAAA');
    assert.deepEqual(listMediaPeers(rooms, getSocketClientIp), []);
});

test('listMediaPeers puts every room\'s host and OBS before any viewer, so a cap cuts only viewers', () => {
    const viewerAddress = (n) => `203.0.${Math.floor(n / 250)}.${(n % 250) + 1}`;
    const rooms = new Map();
    for (const [code, hostIp, whipIp] of [['AAAAAA', '198.51.100.1', null], ['BBBBBB', '198.51.100.2', '198.51.100.3']]) {
        const viewers = new Set();
        for (let n = 0; n < 40; n += 1) viewers.add(`${code}-viewer-${n}`);
        rooms.set(code, { hostSocketId: `${code}-host`, whipClientIp: whipIp, viewers, whepSessions: new Map(), hostIp });
    }
    const getSocketClientIp = (socketId) => {
        const [code, role, n] = socketId.split('-');
        if (role === 'host') return rooms.get(code).hostIp;
        return viewerAddress(Number(n) + (code === 'BBBBBB' ? 40 : 0));
    };
    const peers = listMediaPeers(rooms, getSocketClientIp);
    assert.equal(peers.length, 83);
    assert.deepEqual(peers.slice(0, 3), ['198.51.100.1', '198.51.100.2', '198.51.100.3']);
    assert.equal(new Set(peers).size, peers.length);
});

/** A peers listener on loopback with this list behind it; the log lines it writes are collected. */
async function startPeersListener(t, listPeers) {
    const logged = [];
    const logger = {
        log: (line) => logged.push(line),
        warn: (line) => logged.push(line),
        error: (line) => logged.push(line),
    };
    const server = createPeersServer({ token: PEERS_TOKEN, listPeers, logger });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return { port: server.address().port, logged };
}

test('the peers listener answers GET /peers with the token, and only that', async (t) => {
    const { port } = await startPeersListener(t, () => ['203.0.113.7', '198.51.100.9']);

    const answer = await request(port, { headers: withToken() });
    assert.equal(answer.status, 200);
    assert.equal(answer.text, '{"v":1,"peers":["203.0.113.7","198.51.100.9"]}');
    assert.equal(answer.headers['content-type'], 'application/json');
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.equal(Object.keys(answer.headers).some((name) => name.startsWith('access-control-')), false);
    // The scheme is case-insensitive (RFC 9110), and a query string names the same resource.
    assert.equal((await request(port, { headers: { authorization: `bearer ${PEERS_TOKEN}` } })).status, 200);
    assert.equal((await request(port, { pathname: '/peers?x=1', headers: withToken() })).status, 200);

    // A missing or wrong token: 401, and nothing about why.
    for (const [label, headers] of [
        ['no token', {}],
        ['an empty bearer', { authorization: 'Bearer ' }],
        ['another token', withToken('another-token-0123456789abcdefghijklmn')],
        ['the token with a character more', withToken(`${PEERS_TOKEN}x`)],
        ['the token cut short', withToken(PEERS_TOKEN.slice(0, -1))],
        ['the token under another scheme', { authorization: `Basic ${PEERS_TOKEN}` }],
        ['the token without a scheme', { authorization: PEERS_TOKEN }],
    ]) {
        const refused = await request(port, { headers: { ...headers, origin: 'https://example.com' } });
        assert.equal(refused.status, 401, label);
        assert.equal(refused.text, '', label);
        assert.equal(refused.headers['www-authenticate'], 'Bearer', label);
        assert.equal(refused.headers['cache-control'], 'no-store', label);
        assert.equal(refused.headers['access-control-allow-origin'], undefined, label);
    }

    // Any other path or method: 404, with or without the token, before the token is looked at.
    for (const [method, pathname] of [
        ['GET', '/'], ['GET', '/peers/'], ['GET', '/peers/x'], ['GET', '/PEERS'], ['GET', '/api/peers'],
        ['GET', '/healthz'], ['POST', '/peers'], ['PUT', '/peers'], ['DELETE', '/peers'], ['OPTIONS', '/peers'],
        ['HEAD', '/peers'],
    ]) {
        for (const headers of [{}, withToken()]) {
            const missing = await request(port, { method, pathname, headers });
            assert.equal(missing.status, 404, `${method} ${pathname}`);
            assert.equal(missing.text, '', `${method} ${pathname}`);
            assert.equal(missing.headers['cache-control'], 'no-store', `${method} ${pathname}`);
        }
    }
});

test('the peers listener reports at most 64 addresses and logs a cut list by count only', async (t) => {
    let list = Array.from({ length: 100 }, (_, n) => `203.0.113.${n + 1}`);
    const { port, logged } = await startPeersListener(t, () => list);

    const answer = JSON.parse((await request(port, { headers: withToken() })).text);
    assert.equal(MAX_MEDIA_PEERS, 64);
    assert.deepEqual(answer, { v: 1, peers: list.slice(0, 64) });
    assert.equal(logged.length, 1);
    assert.match(logged[0], /100 client addresses use the media port; only the first 64 are reported/);
    // The same cut again is not logged again; its end is, once. Exactly 64 is no cut.
    await request(port, { headers: withToken() });
    assert.equal(logged.length, 1);
    list = list.slice(0, 64);
    assert.deepEqual(JSON.parse((await request(port, { headers: withToken() })).text).peers, list);
    assert.equal(logged.length, 2);
    assert.match(logged[1], /reported again \(64\)/);
    list = list.slice(0, 3);
    await request(port, { headers: withToken() });
    assert.equal(logged.length, 2);
    for (const line of logged) {
        assert.doesNotMatch(line, IPV4_IN_TEXT);
        assert.ok(!line.includes(PEERS_TOKEN));
    }
});

test('the peers listener answers 500 without a body when the list cannot be made', async (t) => {
    const { port, logged } = await startPeersListener(t, () => { throw new Error('no registry'); });
    const failed = await request(port, { headers: withToken() });
    assert.equal(failed.status, 500);
    assert.equal(failed.text, '');
    assert.match(logged.join('\n'), /Could not list the media peers: no registry/);
});

const WHEP_OFFER = [
    'v=0',
    'o=- 123456 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
    'a=setup:actpass',
    'a=ice-ufrag:testufrag',
    'a=ice-pwd:testpwd1234567890123456',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'c=IN IP4 0.0.0.0',
    'a=mid:0',
    'a=recvonly',
    'a=rtcp-mux',
    'a=rtpmap:96 H264/90000',
    'a=fmtp:96 profile-level-id=42e01f;packetization-mode=1',
    '',
].join('\r\n');

/** A WHEP router over a stand-in media router whose transports and consumers only record that they closed. */
function createWhepHarness() {
    const mediasoupRouter = {
        rtpCapabilities: {
            codecs: [{
                kind: 'video',
                mimeType: 'video/H264',
                preferredPayloadType: 96,
                clockRate: 90000,
                parameters: { 'profile-level-id': '42e01f', 'packetization-mode': 1 },
                rtcpFeedback: [],
            }],
            headerExtensions: [],
        },
        canConsume: () => true,
    };
    let transports = 0;
    const createWebRtcTransport = async () => {
        const transport = new EventEmitter();
        transports += 1;
        transport.id = `peers-transport-${transports}`;
        transport.close = () => {};
        transport.connect = async () => {};
        transport.consume = async () => {
            const consumer = new EventEmitter();
            consumer.id = `peers-consumer-${transports}`;
            consumer.kind = 'video';
            consumer.rtpParameters = {
                codecs: [{
                    payloadType: 96,
                    mimeType: 'video/H264',
                    clockRate: 90000,
                    parameters: { 'profile-level-id': '42e01f', 'packetization-mode': 1 },
                    rtcpFeedback: [],
                }],
                headerExtensions: [],
                encodings: [{ ssrc: 12345678 }],
            };
            consumer.resume = async () => {};
            consumer.close = () => {};
            return consumer;
        };
        return {
            transport,
            params: {
                iceParameters: { usernameFragment: 'serverufrag', password: 'serverpwd' },
                iceCandidates: [{ protocol: 'udp', ip: '127.0.0.1', port: 40000, type: 'host' }],
                dtlsParameters: { fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB:CC' }] },
            },
        };
    };
    return { mediasoupRouter, createWebRtcTransport };
}

test('a WHEP session is reported from its start until it ends, and until its room ends', { concurrency: false }, async (t) => {
    const previous = config.WHEP_ENABLED;
    config.WHEP_ENABLED = true;
    const clients = ['::ffff:203.0.113.41', '203.0.113.42', '2001:db8::43'];
    const { mediasoupRouter, createWebRtcTransport } = createWhepHarness();
    const app = express();
    app.use('/whep', createWhepRouter(mediasoupRouter, { getClientIp: () => clients.shift(), createWebRtcTransport }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const room = await createRoom('peers-whep-host');
    room.producer = { id: 'peers-video', closed: false, close() {} };
    t.after(async () => {
        destroyRoom(room.code);
        config.WHEP_ENABLED = previous;
        await new Promise((resolve) => server.close(resolve));
    });
    // The host's connection is not part of this test.
    const peers = () => listMediaPeers(sessionRegistry.rooms, () => '');
    const watch = () => request(server.address().port, {
        method: 'POST',
        pathname: `/whep/watch/${room.code}`,
        headers: { 'content-type': 'application/sdp' },
        body: WHEP_OFFER,
    });

    assert.deepEqual(peers(), []);
    const first = await watch();
    assert.equal(first.status, 201, first.text);
    assert.deepEqual(peers(), ['203.0.113.41']);
    assert.equal((await watch()).status, 201);
    assert.equal((await watch()).status, 201);
    assert.deepEqual(peers(), ['203.0.113.41', '203.0.113.42']);

    const ended = await request(server.address().port, { method: 'DELETE', pathname: first.headers.location });
    assert.equal(ended.status, 200);
    assert.deepEqual(peers(), ['203.0.113.42']);
    destroyRoom(room.code);
    assert.deepEqual(peers(), []);
});

function connectSocket(baseUrl, extraHeaders) {
    return new Promise((resolve, reject) => {
        const socket = createSocketClient(baseUrl, { transports: ['websocket'], extraHeaders, reconnection: false, timeout: 5_000 });
        socket.once('connect', () => resolve(socket));
        socket.once('connect_error', (err) => {
            socket.close();
            reject(err);
        });
    });
}

function socketRequest(socket, event, payload = {}) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`${event} acknowledgement timed out`)), 5_000);
        socket.emit(event, payload, (response) => {
            clearTimeout(timeout);
            resolve(response);
        });
    });
}

/**
 * A real server.js on loopback. Its clients come through a proxy on this machine: X-Forwarded-For from loopback is
 * trusted (TRUST_X_FORWARDED_HEADERS), so each test client names its own address. `env` may be a function of the
 * claimed ports. Everything the server logs is collected, at the most detailed level.
 */
async function startServer(t, env = {}) {
    const { port, rtcPort } = await claimServerPorts();
    const { port: peersPort } = await claimServerPorts();
    const distDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nextra-media-peers-dist-'));
    await fs.writeFile(path.join(distDir, 'index.html'), '<!doctype html><div id="root"></div>');
    const server = { port, peersPort, output: '' };
    const child = spawn(process.execPath, ['server.js'], {
        cwd: projectRoot,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
            ...process.env,
            NODE_ENV: 'test',
            APP_ENV: 'test',
            PORT: String(port),
            BIND_HOST: '127.0.0.1',
            RTC_LISTEN_IP: '127.0.0.1',
            RTC_MIN_PORT: String(rtcPort),
            RTC_MAX_PORT: String(rtcPort),
            LOCAL_HTTPS: 'false',
            OPEN_BROWSER: 'false',
            AUTO_DETECT_PUBLIC_IP: 'false',
            AUTO_PUBLIC_TUNNEL: 'false',
            CLOUDFLARED_TUNNEL_TOKEN: '',
            SHARE_BASE_URL: '',
            EXTRA_ALLOWED_ORIGINS: '',
            WHIP_ENABLED: 'false',
            PUBLIC_WHIP_ENABLED: 'false',
            WHEP_ENABLED: 'false',
            OPERATOR_TOKEN,
            OPERATOR_HOSTNAMES: '',
            TRUSTED_PROXY_CIDRS: '',
            TRUST_PROXY: '',
            TRUST_X_FORWARDED_HEADERS: 'true',
            TRUST_CLOUDFLARE_CONNECTING_IP: 'false',
            PEERS_PORT: String(peersPort),
            PEERS_TOKEN,
            NEXTRA_SMOKE_TEST: '1',
            NEXTRA_TEST_DIST_DIR: distDir,
            LOG_LEVEL: 'debug',
            ...(typeof env === 'function' ? env({ port, peersPort }) : env),
        },
    });
    child.stdout.on('data', (chunk) => { server.output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { server.output += chunk.toString(); });
    t.after(async () => {
        if (child.exitCode === null) {
            child.kill();
            await new Promise((resolve) => child.once('exit', resolve));
        }
        await fs.rm(distDir, { recursive: true, force: true });
    });
    const deadline = Date.now() + 25_000;
    for (;;) {
        if (child.exitCode !== null) throw new Error(`server exited before readiness (code ${child.exitCode})\n${server.output}`);
        try {
            if ((await fetch(`http://127.0.0.1:${port}/readyz`)).ok) break;
        } catch {
            // The listener may not exist yet while mediasoup initializes.
        }
        if (Date.now() > deadline) throw new Error(`server did not become ready\n${server.output}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return server;
}

async function readPeers(peersPort) {
    const answer = await request(peersPort, { headers: withToken() });
    assert.equal(answer.status, 200, answer.text);
    const body = JSON.parse(answer.text);
    assert.deepEqual(Object.keys(body), ['v', 'peers']);
    assert.equal(body.v, 1);
    return body.peers;
}

/** Polls until the list is `expected`: a disconnect or a timer ends on the server a moment after the client acts. */
async function waitForPeers(peersPort, expected, label) {
    const deadline = Date.now() + 10_000;
    let peers = await readPeers(peersPort);
    while (JSON.stringify(peers) !== JSON.stringify(expected) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        peers = await readPeers(peersPort);
    }
    assert.deepEqual(peers, expected, label);
}

/** The TCP listeners the server process holds, from its operator metrics (asked from loopback, as the host). */
async function listeningServerCount(port) {
    const metrics = await request(port, { pathname: '/api/metrics', headers: { host: `127.0.0.1:${port}` } });
    assert.equal(metrics.status, 200, metrics.text);
    return JSON.parse(metrics.text).process.resources.byType.TCPServerWrap || 0;
}

test('on the real server the list follows the host and the viewers as they join, leave and disconnect, and empties when a room ends', { concurrency: false, timeout: 90_000 }, async (t) => {
    const server = await startServer(t, { HOST_RECONNECT_GRACE_MS: '3000' });
    const { port, peersPort } = server;
    const baseUrl = `http://127.0.0.1:${port}`;
    const sockets = [];
    t.after(() => sockets.forEach((socket) => socket.close()));
    const connectFrom = async (clientIp) => {
        const socket = await connectSocket(baseUrl, { Origin: baseUrl, 'x-forwarded-for': clientIp });
        sockets.push(socket);
        return socket;
    };
    const join = async (socket, code) => {
        const joined = await socketRequest(socket, 'join-room', { code });
        assert.equal(joined.success, true, joined.error);
    };

    // The app listener and the peers listener, and no other.
    assert.equal(await listeningServerCount(port), 2);
    assert.deepEqual(await readPeers(peersPort), []);

    // A signed-in host is reported once it hosts a room, not before.
    const host = await connectFrom('198.51.100.10');
    assert.deepEqual(await readPeers(peersPort), []);
    const created = await socketRequest(host, 'create-room', { ingestMode: 'browser', operatorToken: OPERATOR_TOKEN });
    assert.equal(created.success, true, created.error);
    assert.deepEqual(await readPeers(peersPort), ['198.51.100.10']);

    // Viewers are reported once they join: a mapped IPv6 address as its IPv4 address, another IPv6 address not at
    // all, and an address two viewers share once.
    const first = await connectFrom('203.0.113.21');
    const mapped = await connectFrom('::FFFF:203.0.113.22');
    const ipv6 = await connectFrom('2001:db8::23');
    const sameAsFirst = await connectFrom('203.0.113.21');
    assert.deepEqual(await readPeers(peersPort), ['198.51.100.10']);
    for (const viewer of [first, mapped, ipv6, sameAsFirst]) await join(viewer, created.code);
    assert.deepEqual(await readPeers(peersPort), ['198.51.100.10', '203.0.113.21', '203.0.113.22']);

    // One of two viewers on an address leaves: the address stays for the other (which joined after the mapped one,
    // so it now comes later), and goes when that one disconnects.
    assert.deepEqual(await socketRequest(first, 'leave-room'), { success: true });
    assert.deepEqual(await readPeers(peersPort), ['198.51.100.10', '203.0.113.22', '203.0.113.21']);
    sameAsFirst.close();
    await waitForPeers(peersPort, ['198.51.100.10', '203.0.113.22'], 'a disconnected viewer is still reported');

    // A host whose connection drops is not reported while the room waits for it; its viewers are. When the
    // reconnect window ends, the room ends and its viewers leave the list.
    host.close();
    await waitForPeers(peersPort, ['203.0.113.22'], 'a disconnected host is still reported');
    await waitForPeers(peersPort, [], 'the viewers of a room that timed out are still reported');

    // A room whose host stops ends at once, and takes its addresses along.
    const secondHost = await connectFrom('198.51.100.30');
    const second = await socketRequest(secondHost, 'create-room', { ingestMode: 'browser', operatorToken: OPERATOR_TOKEN });
    assert.equal(second.success, true, second.error);
    const viewer = await connectFrom('203.0.113.31');
    await join(viewer, second.code);
    assert.deepEqual(await readPeers(peersPort), ['198.51.100.30', '203.0.113.31']);
    assert.deepEqual(await socketRequest(secondHost, 'leave-room'), { success: true });
    assert.deepEqual(await readPeers(peersPort), []);

    // Nothing the server wrote names a reported address or the token.
    for (const address of ['198.51.100.10', '203.0.113.21', '203.0.113.22', '198.51.100.30', '203.0.113.31']) {
        assert.ok(!server.output.includes(address), `the log names ${address}:\n${server.output}`);
    }
    assert.ok(!server.output.includes(PEERS_TOKEN), 'the log names the peers token');
});

test('on the real server the peers port answers only GET /peers with the token, and the main port does not serve /peers', { concurrency: false, timeout: 60_000 }, async (t) => {
    const { port, peersPort } = await startServer(t);
    const sockets = [];
    t.after(() => sockets.forEach((socket) => socket.close()));
    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await connectSocket(baseUrl, { Origin: baseUrl, 'x-forwarded-for': '198.51.100.40' });
    sockets.push(host);
    assert.equal((await socketRequest(host, 'create-room', { ingestMode: 'browser', operatorToken: OPERATOR_TOKEN })).success, true);
    assert.deepEqual(await readPeers(peersPort), ['198.51.100.40']);

    for (const headers of [{}, withToken('wrong-token-0123456789abcdefghijklmnop'), { authorization: PEERS_TOKEN }]) {
        const refused = await request(peersPort, { headers });
        assert.equal(refused.status, 401);
        assert.equal(refused.text, '');
    }
    for (const [method, pathname] of [['GET', '/'], ['GET', '/healthz'], ['GET', '/api/config'], ['POST', '/peers']]) {
        const missing = await request(peersPort, { method, pathname, headers: withToken() });
        assert.equal(missing.status, 404, `${method} ${pathname}`);
        assert.equal(missing.text, '', `${method} ${pathname}`);
    }

    // On the main port /peers is a path like any other the app does not know, token or not.
    const unknown = await request(port, { pathname: '/no-such-page', headers: { host: `127.0.0.1:${port}` } });
    for (const headers of [{}, withToken()]) {
        const answer = await request(port, { pathname: '/peers', headers: { host: `127.0.0.1:${port}`, ...headers } });
        assert.equal(answer.status, unknown.status);
        assert.equal(answer.headers['content-type'], unknown.headers['content-type']);
        assert.equal(answer.text, unknown.text);
        assert.ok(!answer.text.includes('198.51.100.40'));
    }
});

const WHIP_OFFER = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=ice-ufrag:testufrag',
    'a=ice-pwd:testpwd1234567890123456',
    'a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00',
    'a=setup:actpass',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'c=IN IP4 0.0.0.0',
    'a=mid:0',
    'a=sendonly',
    'a=rtpmap:96 H264/90000',
    'a=fmtp:96 profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1',
    'a=ssrc:1111 cname:test',
    '',
].join('\r\n');

test('on the real server OBS publishing over public WHIP is reported from the session start until OBS ends it', { concurrency: false, timeout: 60_000 }, async (t) => {
    const { port: whipPort } = await claimServerPorts();
    const server = await startServer(t, {
        WHIP_ENABLED: 'true',
        PUBLIC_WHIP_ENABLED: 'true',
        WHIP_HTTP_PORT: String(whipPort),
        WHIP_BIND_HOST: '127.0.0.1',
    });
    const { port, peersPort } = server;
    const sockets = [];
    t.after(() => sockets.forEach((socket) => socket.close()));
    const baseUrl = `http://127.0.0.1:${port}`;
    const host = await connectSocket(baseUrl, { Origin: baseUrl, 'x-forwarded-for': '198.51.100.50' });
    sockets.push(host);
    const created = await socketRequest(host, 'create-room', { ingestMode: 'obs', operatorToken: OPERATOR_TOKEN });
    assert.equal(created.success, true, created.error);
    assert.deepEqual(await readPeers(peersPort), ['198.51.100.50']);

    const whip = (method, pathname, body) => request(port, {
        method,
        pathname,
        headers: {
            host: `127.0.0.1:${port}`,
            'content-type': 'application/sdp',
            'x-forwarded-for': '198.51.100.51',
            authorization: `Bearer ${created.hostToken}`,
        },
        body,
    });
    const published = await whip('POST', `/whip/broadcast/${created.code}`, WHIP_OFFER);
    assert.equal(published.status, 201, published.text);
    assert.deepEqual(await readPeers(peersPort), ['198.51.100.50', '198.51.100.51']);

    const ended = await whip('DELETE', new URL(published.headers.location).pathname);
    assert.equal(ended.status, 200, ended.text);
    assert.deepEqual(await readPeers(peersPort), ['198.51.100.50']);
    assert.ok(!server.output.includes('198.51.100.51'), `the log names the OBS address:\n${server.output}`);
});

test('without PEERS_PORT nothing listens for the peers, also with a PEERS_TOKEN set', { concurrency: false, timeout: 60_000 }, async (t) => {
    const server = await startServer(t, { PEERS_PORT: '' });
    assert.equal(await listeningServerCount(server.port), 1, 'a listener besides the app listener is open');
    await assert.rejects(request(server.peersPort, { headers: withToken() }), { code: 'ECONNREFUSED' });
    assert.doesNotMatch(server.output, /Peers listener/);
});

function loadConfigWith(env) {
    return spawnSync(process.execPath, [
        '-e', `const c = require(${JSON.stringify(configPath)}); process.stdout.write(JSON.stringify([c.PEERS_PORT, c.PEERS_TOKEN]))`,
    ], { encoding: 'utf8', env: { ...process.env, PORT: '3000', PEERS_PORT: '', PEERS_TOKEN: '', ...env } });
}

test('config reads PEERS_PORT and PEERS_TOKEN, and leaves the listener off without PEERS_PORT', () => {
    for (const [env, expected] of [
        [{}, [null, '']],
        [{ PEERS_PORT: '   ' }, [null, '']],
        [{ PEERS_TOKEN: 'short' }, [null, 'short']],
        [{ PEERS_PORT: '3010', PEERS_TOKEN }, [3010, PEERS_TOKEN]],
        [{ PEERS_PORT: ' 65535 ', PEERS_TOKEN: ` ${PEERS_TOKEN} ` }, [65535, PEERS_TOKEN]],
        [{ PEERS_PORT: '1', PEERS_TOKEN }, [1, PEERS_TOKEN]],
    ]) {
        const result = loadConfigWith(env);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), expected, JSON.stringify(env));
    }
});

test('config refuses PEERS_PORT without a valid PEERS_TOKEN, outside 1 to 65535, or on the main port', () => {
    for (const [env, message] of [
        [{ PEERS_PORT: '3010' }, /Invalid PEERS_TOKEN: PEERS_PORT requires a token of at least 32 high-entropy characters/],
        [{ PEERS_PORT: '3010', PEERS_TOKEN: 'a'.repeat(31) }, /Invalid PEERS_TOKEN/],
        [{ PEERS_PORT: '3010', PEERS_TOKEN: `   ${'a'.repeat(31)}   ` }, /Invalid PEERS_TOKEN/],
        [{ PEERS_PORT: '0', PEERS_TOKEN }, /Invalid PEERS_PORT: expected a whole number from 1 to 65535, received 0/],
        [{ PEERS_PORT: '65536', PEERS_TOKEN }, /Invalid PEERS_PORT: .* received 65536/],
        [{ PEERS_PORT: '-1', PEERS_TOKEN }, /Invalid PEERS_PORT: .* received -1/],
        [{ PEERS_PORT: '3010.5', PEERS_TOKEN }, /Invalid PEERS_PORT: .* received 3010\.5/],
        [{ PEERS_PORT: '3010abc', PEERS_TOKEN }, /Invalid PEERS_PORT: .* received 3010abc/],
        [{ PEERS_PORT: 'peers', PEERS_TOKEN }, /Invalid PEERS_PORT: .* received peers/],
        [{ PEERS_PORT: '3000', PEERS_TOKEN }, /Invalid PEERS_PORT: it must differ from PORT \(3000\)/],
    ]) {
        const result = loadConfigWith(env);
        assert.notEqual(result.status, 0, `${JSON.stringify(env)} was accepted`);
        assert.match(result.stderr, message);
        assert.ok(!result.stderr.includes(PEERS_TOKEN), 'the error names the token');
    }
});

test('server.js refuses to start with PEERS_PORT and without a valid PEERS_TOKEN', () => {
    for (const token of ['', 'too-short-for-a-peers-token']) {
        const result = spawnSync(process.execPath, ['server.js'], {
            cwd: projectRoot,
            encoding: 'utf8',
            timeout: 20_000,
            env: { ...process.env, PORT: '3000', PEERS_PORT: '3010', PEERS_TOKEN: token, OPEN_BROWSER: 'false', NODE_ENV: 'test' },
        });
        assert.notEqual(result.status, 0, `server.js started with PEERS_TOKEN=${JSON.stringify(token)}`);
        assert.match(result.stderr, /Invalid PEERS_TOKEN/);
        assert.doesNotMatch(result.stdout, /Nextra running/);
    }
});
