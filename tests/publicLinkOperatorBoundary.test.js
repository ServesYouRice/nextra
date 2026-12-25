const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { io: createSocketClient } = require('socket.io-client');
const { claimServerPorts } = require('./serverPorts');

const projectRoot = path.resolve(__dirname, '..');
const SHARE_BASE_URL = 'https://nextra-proof.trycloudflare.com';
const OPERATOR_TOKEN = 'public-link-operator-token-0123456789abcdef';
// What cloudflared adds to every request it relays from the public link to the local listener.
const TUNNEL_HEADERS = {
    host: 'nextra-proof.trycloudflare.com',
    'cf-connecting-ip': '203.0.113.9',
    'cf-ray': '8f00000000000000-AMS',
    'cdn-loop': 'cloudflare',
    'x-forwarded-proto': 'https',
    'x-forwarded-for': '203.0.113.9',
};

async function waitForReady(baseUrl, child, getOutput, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`server exited before readiness (code ${child.exitCode})\n${getOutput()}`);
        try {
            const response = await fetch(`${baseUrl}/readyz`);
            if (response.ok) return;
        } catch {
            // The listener may not exist yet while mediasoup initializes.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`server did not become ready within ${timeoutMs}ms\n${getOutput()}`);
}

/** A GET from this machine with exactly these headers; fetch() cannot set Host, which is what the tunnel forwards. */
function getFromLoopback(port, pathname, headers) {
    return new Promise((resolve, reject) => {
        const request = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (response) => {
            response.resume();
            response.on('end', () => resolve(response.statusCode));
        });
        request.once('error', reject);
        request.end();
    });
}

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

/** The packaged app's public link: plain HTTP on loopback, a known share URL, forwarded headers not trusted. */
async function startPublicLinkServer(t, env = {}) {
    const { port, rtcPort } = await claimServerPorts();
    const baseUrl = `http://127.0.0.1:${port}`;
    const testDistDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nextra-public-link-dist-'));
    await fs.writeFile(path.join(testDistDir, 'index.html'), '<!doctype html><div id="root"></div>');
    let output = '';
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
            LAN_IP: '127.0.0.1',
            RTC_LISTEN_IP: '127.0.0.1',
            RTC_MIN_PORT: String(rtcPort),
            RTC_MAX_PORT: String(rtcPort),
            LOCAL_HTTPS: 'false',
            OPEN_BROWSER: 'false',
            AUTO_DETECT_PUBLIC_IP: 'false',
            AUTO_PUBLIC_TUNNEL: 'false',
            CLOUDFLARED_TUNNEL_TOKEN: '',
            SHARE_BASE_URL,
            WHIP_ENABLED: 'false',
            WHEP_ENABLED: 'false',
            OPERATOR_TOKEN,
            TRUSTED_LAN_CIDRS: '',
            TRUST_X_FORWARDED_HEADERS: 'false',
            NEXTRA_SMOKE_TEST: '1',
            NEXTRA_TEST_DIST_DIR: testDistDir,
            LOG_LEVEL: 'warn',
            ...env,
        },
    });
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    t.after(async () => {
        if (child.exitCode === null) child.kill();
        await fs.rm(testDistDir, { recursive: true, force: true });
    });
    await waitForReady(baseUrl, child, () => output);
    return { port, baseUrl };
}

test('requests relayed through the public link never get the local operator\'s rights', { concurrency: false, timeout: 40_000 }, async (t) => {
    const { port, baseUrl } = await startPublicLinkServer(t);

    // The host's own browser on this machine stays the operator without a token.
    assert.equal(await getFromLoopback(port, '/api/metrics', { host: `127.0.0.1:${port}` }), 200);

    // A viewer's script through the tunnel, sending no Origin or Referer.
    assert.equal(await getFromLoopback(port, '/api/metrics', TUNNEL_HEADERS), 403, 'tunnel request without Origin got operator metrics');
    // The share host alone, whatever the scheme the local listener sees.
    assert.equal(await getFromLoopback(port, '/api/metrics', { host: TUNNEL_HEADERS.host }), 403, 'share Host without Origin got operator metrics');
    // Cloudflare's headers with an Origin and Host that claim to be local.
    assert.equal(await getFromLoopback(port, '/api/metrics', {
        host: `127.0.0.1:${port}`,
        origin: baseUrl,
        'cf-connecting-ip': '203.0.113.9',
        'cf-ray': '8f00000000000000-AMS',
    }), 403, 'Cloudflare-relayed request with a local Origin got operator metrics');
    // The operator token still works through the tunnel.
    assert.equal(await getFromLoopback(port, '/api/metrics', { ...TUNNEL_HEADERS, 'x-nextra-operator-token': OPERATOR_TOKEN }), 200);

    // The same over Socket.IO: a relayed socket cannot create rooms without the token.
    const socket = await connectSocket(baseUrl, { Origin: baseUrl, 'cf-connecting-ip': '203.0.113.9', 'cf-ray': '8f00000000000000-AMS' });
    t.after(() => socket.close());
    const denied = await socketRequest(socket, 'create-room', { ingestMode: 'browser' });
    assert.equal(denied.success, false, 'relayed socket created a room without the operator token');
    assert.match(denied.error, /Operator authorization/);
    const created = await socketRequest(socket, 'create-room', { ingestMode: 'browser', operatorToken: OPERATOR_TOKEN });
    assert.equal(created.success, true);
});

test('a host relayed through the public link can neither read nor write the settings of an OBS on the server\'s machine', { concurrency: false, timeout: 40_000 }, async (t) => {
    // An OBS on this machine, in a folder of its own: a log that lists its encoders and one profile.
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'nextra-public-link-obs-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const obsDir = process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'obs-studio')
        : path.join(home, 'obs-studio');
    const profileDir = path.join(obsDir, 'basic', 'profiles', 'Streaming');
    const encoderFile = path.join(profileDir, 'streamEncoder.json');
    const before = JSON.stringify({ bitrate: 6000 });
    await fs.mkdir(path.join(obsDir, 'logs'), { recursive: true });
    await fs.mkdir(profileDir, { recursive: true });
    await fs.writeFile(path.join(obsDir, 'logs', '2026-01-01 10-00-00.txt'), [
        '10:00:00.000: Available Encoders:',
        '10:00:00.000:   Video Encoders:',
        '10:00:00.000: \t- obs_x264 (x264)',
        '10:00:00.000:   Audio Encoders:',
        '',
    ].join('\n'));
    await fs.writeFile(path.join(profileDir, 'basic.ini'), '[General]\nName=Streaming\n');
    await fs.writeFile(encoderFile, before);

    const { baseUrl } = await startPublicLinkServer(t, {
        HOME: home, USERPROFILE: home, APPDATA: home, XDG_CONFIG_HOME: home, WHIP_ENABLED: 'true', WHIP_BIND_HOST: '127.0.0.1', WHIP_HTTP_PORT: String((await claimServerPorts()).port),
    });
    const hostObsRoom = async (extraHeaders) => {
        const socket = await connectSocket(baseUrl, { Origin: baseUrl, ...extraHeaders });
        t.after(() => socket.close());
        const created = await socketRequest(socket, 'create-room', { ingestMode: 'obs', operatorToken: OPERATOR_TOKEN });
        assert.equal(created.success, true, created.error);
        return socket;
    };
    const write = { profileName: 'Streaming', settings: { rate_control: 'CBR', bitrate: 8000 } };

    // The operator token makes it a host, but not one that sits at this machine.
    const relayed = await hostObsRoom({ 'cf-connecting-ip': '203.0.113.9', 'cf-ray': '8f00000000000000-AMS' });
    assert.deepEqual(await socketRequest(relayed, 'obs-encoders'), { success: true, encoders: null });
    assert.deepEqual(await socketRequest(relayed, 'obs-encoder-settings', write), { success: true, applied: false, reason: 'not-local' });
    assert.equal(await fs.readFile(encoderFile, 'utf8'), before);

    // The host's own browser on this machine can do both.
    const local = await hostObsRoom({});
    assert.deepEqual(await socketRequest(local, 'obs-encoders'), { success: true, encoders: ['obs_x264'] });
    const applied = await socketRequest(local, 'obs-encoder-settings', write);
    assert.equal(applied.applied, true, applied.reason);
    assert.equal(JSON.parse(await fs.readFile(encoderFile, 'utf8')).bitrate, 8000);

    // Putting the file back is as local as writing it.
    const restore = { profileName: 'Streaming', settings: applied.previous };
    assert.deepEqual(await socketRequest(relayed, 'obs-encoder-settings', restore), { success: true, applied: false, reason: 'not-local' });
    assert.equal(JSON.parse(await fs.readFile(encoderFile, 'utf8')).bitrate, 8000);
    assert.equal((await socketRequest(local, 'obs-encoder-settings', restore)).applied, true);
    assert.equal(await fs.readFile(encoderFile, 'utf8'), before);
});
