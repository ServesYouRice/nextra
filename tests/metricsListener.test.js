'use strict';

// The metrics on a port of their own (METRICS_PORT): GET /metrics with
// `Authorization: Bearer <METRICS_TOKEN>` is answered there and nothing else is,
// and the app's port then no longer serves /metrics. Without METRICS_PORT the
// app's port serves them as before.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createInternalListener } = require('../lib/internalListener');
const { claimServerPorts } = require('./serverPorts');

const projectRoot = path.resolve(__dirname, '..');
const METRICS_TOKEN = 'metrics-token-0123456789abcdefghijklmn';
const withToken = (token = METRICS_TOKEN) => ({ authorization: `Bearer ${token}` });

async function startServer(t, env) {
    const { port, rtcPort } = await claimServerPorts();
    const { port: metricsPort } = await claimServerPorts();
    const distDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nextra-metrics-dist-'));
    await fs.writeFile(path.join(distDir, 'index.html'), '<!doctype html><div id="root"></div>');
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
            RTC_LISTEN_IP: '127.0.0.1',
            RTC_MIN_PORT: String(rtcPort),
            RTC_MAX_PORT: String(rtcPort),
            LOCAL_HTTPS: 'false',
            OPEN_BROWSER: 'false',
            AUTO_DETECT_PUBLIC_IP: 'false',
            AUTO_PUBLIC_TUNNEL: 'false',
            CLOUDFLARED_TUNNEL_TOKEN: '',
            SHARE_BASE_URL: '',
            WHIP_ENABLED: 'false',
            WHEP_ENABLED: 'false',
            PEERS_PORT: '',
            ENABLE_OPENMETRICS: 'true',
            METRICS_TOKEN,
            METRICS_PORT: String(metricsPort),
            NEXTRA_SMOKE_TEST: '1',
            NEXTRA_TEST_DIST_DIR: distDir,
            ...env,
        },
    });
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    t.after(async () => {
        if (child.exitCode === null) {
            child.kill();
            await new Promise((resolve) => child.once('exit', resolve));
        }
        await fs.rm(distDir, { recursive: true, force: true });
    });
    const deadline = Date.now() + 25_000;
    for (;;) {
        if (child.exitCode !== null) throw new Error(`server exited before readiness (code ${child.exitCode})\n${output}`);
        try {
            if ((await fetch(`http://127.0.0.1:${port}/readyz`)).ok) break;
        } catch {
            // The listener may not exist yet while mediasoup initializes.
        }
        if (Date.now() > deadline) throw new Error(`server did not become ready\n${output}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { app: `http://127.0.0.1:${port}`, metrics: `http://127.0.0.1:${metricsPort}`, output: () => output };
}

test('with METRICS_PORT the metrics are served on that port alone, to a caller with the token', { concurrency: false, timeout: 60_000 }, async (t) => {
    const server = await startServer(t);

    const answer = await fetch(`${server.metrics}/metrics`, { headers: withToken() });
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get('content-type'), /^application\/openmetrics-text; version=1\.0\.0/);
    assert.equal(answer.headers.get('cache-control'), 'no-store');
    assert.match(await answer.text(), /# EOF\n$/);

    for (const headers of [{}, withToken(`${METRICS_TOKEN}x`), { 'x-metrics-token': METRICS_TOKEN }]) {
        const refused = await fetch(`${server.metrics}/metrics`, { headers });
        assert.equal(refused.status, 401);
        assert.equal(await refused.text(), '');
    }
    // Nothing of the app is there, sign-in and rooms included.
    for (const [method, pathname] of [
        ['GET', '/'], ['GET', '/healthz'], ['GET', '/api/config'], ['GET', '/api/metrics'],
        ['GET', '/socket.io/?EIO=4&transport=polling'], ['POST', '/api/operator/session'], ['POST', '/metrics'],
    ]) {
        const missing = await fetch(`${server.metrics}${pathname}`, { method, headers: withToken() });
        assert.equal(missing.status, 404, `${method} ${pathname}`);
        assert.equal(await missing.text(), '', `${method} ${pathname}`);
    }

    const onAppPort = await fetch(`${server.app}/metrics`, { headers: withToken() });
    assert.equal(onAppPort.status, 404);
    assert.doesNotMatch(await onAppPort.text(), /# EOF/);
    assert.ok(!server.output().includes(METRICS_TOKEN), 'the log names the metrics token');
});

test('without METRICS_PORT the app\'s port serves the metrics as before', { concurrency: false, timeout: 60_000 }, async (t) => {
    const server = await startServer(t, { METRICS_PORT: '' });
    const answer = await fetch(`${server.app}/metrics`, { headers: withToken() });
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get('content-type'), /^application\/openmetrics-text; version=1\.0\.0/);
    assert.match(await answer.text(), /# EOF\n$/);
    assert.equal((await fetch(`${server.app}/metrics`)).status, 401);
    await assert.rejects(fetch(`${server.metrics}/metrics`, { headers: withToken() }));
    assert.doesNotMatch(server.output(), /Metrics listener/);
});

test('an answer that cannot be made is a 500 without a body, and the listener goes on', async (t) => {
    const errors = [];
    let fail = true;
    const server = createInternalListener({
        path: '/metrics',
        token: METRICS_TOKEN,
        answer: () => {
            if (fail) throw new Error('no numbers');
            return { contentType: 'text/plain', body: 'é' };
        },
        onError: (error) => errors.push(error.message),
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
    const url = `http://127.0.0.1:${server.address().port}/metrics`;

    const failed = await fetch(url, { headers: withToken() });
    assert.equal(failed.status, 500);
    assert.equal(await failed.text(), '');
    assert.deepEqual(errors, ['no numbers']);
    fail = false;
    assert.equal(await (await fetch(url, { headers: withToken() })).text(), 'é');
});

test('config refuses METRICS_PORT on a port in use by another listener, without a strong token, or with the metrics off', () => {
    const load = (env) => spawnSync(process.execPath, [
        '-e', `process.stdout.write(String(require(${JSON.stringify(path.join(projectRoot, 'config.js'))}).METRICS_PORT))`,
    ], {
        encoding: 'utf8',
        env: {
            ...process.env, PORT: '3000', PEERS_PORT: '', PEERS_TOKEN: '', ENABLE_OPENMETRICS: 'true', METRICS_TOKEN, METRICS_PORT: '3011', ...env,
        },
    });
    assert.equal(load({}).stdout, '3011');
    assert.equal(load({ METRICS_PORT: ' ', METRICS_TOKEN: '', ENABLE_OPENMETRICS: '' }).stdout, 'null');
    for (const [env, message] of [
        [{ METRICS_PORT: '0' }, /Invalid METRICS_PORT: expected a whole number from 1 to 65535, received 0/],
        [{ METRICS_PORT: '65536' }, /Invalid METRICS_PORT: .* received 65536/],
        [{ METRICS_PORT: '3011abc' }, /Invalid METRICS_PORT: .* received 3011abc/],
        [{ METRICS_PORT: '3000' }, /Invalid METRICS_PORT: it must differ from PORT \(3000\)/],
        [{ PEERS_PORT: '3011', PEERS_TOKEN: 'p'.repeat(32) }, /Invalid METRICS_PORT: it must differ from PEERS_PORT \(3011\)/],
        [{ ENABLE_OPENMETRICS: 'false' }, /Invalid METRICS_PORT: set ENABLE_OPENMETRICS=true/],
        [{ METRICS_TOKEN: '' }, /Invalid METRICS_TOKEN/],
        [{ METRICS_TOKEN: 'x'.repeat(31) }, /Invalid METRICS_TOKEN/],
    ]) {
        const result = load(env);
        assert.notEqual(result.status, 0, `${JSON.stringify(env)} was accepted`);
        assert.match(result.stderr, message);
    }
});
