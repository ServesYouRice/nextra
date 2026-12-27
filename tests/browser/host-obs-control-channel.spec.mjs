import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientBuildDir } from './clientBuild.mjs';

const require = createRequire(import.meta.url);
const { claimServerPorts } = require('../serverPorts.js');

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// These tests need a server with WHIP on (the host view only configures OBS once
// the WHIP endpoint is ready), which the shared Playwright web server turns off.
// So the spec starts its own on ports it claims, and serves the same build as
// that web server unless NEXTRA_TEST_DIST_DIR names another (clientBuildDir
// refuses a dist older than the client source).
let server = null;
let serverOutput = '';

async function startServer() {
    const distDir = clientBuildDir(projectRoot);
    const { port, rtcPort } = await claimServerPorts();
    const { port: whipPort } = await claimServerPorts();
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
            LOCAL_HTTPS: 'false',
            OPEN_BROWSER: 'false',
            AUTO_DETECT_PUBLIC_IP: 'false',
            AUTO_PUBLIC_TUNNEL: 'false',
            CLOUDFLARED_TUNNEL_TOKEN: '',
            SHARE_BASE_URL: '',
            WHIP_ENABLED: 'true',
            WHIP_BIND_HOST: '127.0.0.1',
            WHIP_HTTP_PORT: String(whipPort),
            WHEP_ENABLED: 'false',
            RTC_LISTEN_IP: '127.0.0.1',
            RTC_MIN_PORT: String(rtcPort),
            RTC_MAX_PORT: String(rtcPort),
            NEXTRA_SMOKE_TEST: '1',
            NEXTRA_TEST_DIST_DIR: distDir,
            LOG_LEVEL: 'info',
            // This file starts more rooms in a minute than one host may.
            CREATE_ROOM_RATE_LIMIT_MAX: '100',
        },
    });
    serverOutput = '';
    child.stdout.on('data', (chunk) => { serverOutput += chunk.toString(); });
    child.stderr.on('data', (chunk) => { serverOutput += chunk.toString(); });

    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 30_000;
    for (;;) {
        if (child.exitCode !== null) throw new Error(`server exited early (code ${child.exitCode})\n${serverOutput}`);
        if (Date.now() > deadline) throw new Error(`server was not ready in time\n${serverOutput}`);
        // The WHIP line is printed once its listener is up.
        if (/WHIP:\s+\S+\/whip\/broadcast\//.test(serverOutput)) {
            try {
                if ((await fetch(`${baseUrl}/readyz`)).ok) break;
            } catch { /* not listening yet */ }
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { child, baseUrl };
}

async function stopServer({ child, baseUrl }) {
    if (child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
        await fetch(`${baseUrl}/api/test/shutdown`, { method: 'POST' });
    } catch {
        child.kill();
    }
    const timer = setTimeout(() => child.kill(), 7_000);
    await exited;
    clearTimeout(timer);
}

test.beforeAll(async () => {
    server = await startServer();
});

test.afterAll(async () => {
    if (server) await stopServer(server);
});

// A stand-in for OBS's obs-websocket server on its default port. `mode` decides
// what the next connections meet: 'down' refuses them like a closed OBS, 'up'
// answers them, and 'hold' answers them but keeps the stream-service write
// pending until release() so a test can act while a configure is in flight
// (once per connection: after release() it answers like 'up'). 'mute' lets a
// connection in and then answers no request. OBS has one stream output:
// `streaming` and `server` are its state, and `log` lists every request OBS
// carried out, across connections, in the order it did.
async function installObsStub(page) {
    const obs = {
        mode: 'down',
        connections: [],
        streaming: false,
        server: null,
        log: [],
        held: [],
        get live() {
            return obs.connections.filter((connection) => !connection.closed);
        },
        release() {
            for (const reply of obs.held.splice(0)) reply();
        },
    };
    await page.routeWebSocket(/:4455\/?$/, (ws) => {
        const connection = { id: obs.connections.length, mode: obs.mode, messages: [], closed: false };
        obs.connections.push(connection);
        ws.onClose(() => { connection.closed = true; });
        if (obs.mode === 'down') {
            connection.closed = true;
            ws.close({ code: 1011, reason: 'OBS is not running' });
            return;
        }
        ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '30.2.0', rpcVersion: 1 } }));
        ws.onMessage((raw) => {
            const message = JSON.parse(String(raw));
            if (message.op === 1) {
                ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
                return;
            }
            if (message.op !== 6) return;
            const { requestType, requestId, requestData } = message.d;
            connection.messages.push(requestType);
            const reply = () => {
                if (connection.closed) return;
                if (requestType === 'StartStream') obs.streaming = true;
                if (requestType === 'StopStream') obs.streaming = false;
                if (requestType === 'SetStreamServiceSettings') {
                    obs.server = requestData?.streamServiceSettings?.server ?? null;
                }
                obs.log.push({ connection: connection.id, requestType, server: obs.server });
                ws.send(JSON.stringify({
                    op: 7,
                    d: {
                        requestType,
                        requestId,
                        requestStatus: { result: true, code: 100 },
                        responseData: requestType === 'GetStreamStatus'
                            ? { outputActive: obs.streaming, outputReconnecting: false }
                            : {},
                    },
                }));
            };
            if (connection.mode === 'mute') return;
            if (connection.mode === 'hold' && requestType === 'SetStreamServiceSettings') {
                obs.held.push(() => {
                    connection.mode = 'up';
                    reply();
                });
            } else {
                reply();
            }
        });
    });
    return obs;
}

// "Set OBS up for me" sits inside the closed "More options" disclosure: open it,
// then untick the switch.
async function untickSetObsUp(page) {
    await page.locator('#hostMoreOptions').evaluate((el) => { el.open = true; });
    await page.locator('#obsApplySettings').uncheck();
}

// Starts sharing in OBS mode against the stub. Applying OBS settings is off so
// that the configure is a short exchange. Resolves once the start's own
// control channel attempt has been reported, the failure the next steps build on.
async function startObsSharing(page, baseUrl) {
    await page.goto(`${baseUrl}/#host`);
    await page.locator('#obsMode').check();
    await untickSetObsUp(page);
    const channelFailed = page.waitForEvent('console', (message) => (
        message.text().includes('OBS control channel unavailable')
    ));
    await page.getByRole('button', { name: 'Start Sharing' }).click();
    await channelFailed;
    await expect(page.getByRole('alert').filter({ hasText: /OBS WebSocket/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry Auto-Configure OBS' })).toBeVisible();
}

test('Retry Auto-Configure OBS opens a control channel that pagehide stops OBS through', async ({ page }) => {
    const obs = await installObsStub(page);
    await startObsSharing(page, server.baseUrl);
    // OBS was unreachable for the start: its configure and its channel both failed.
    expect(obs.connections.length).toBe(2);
    expect(obs.live).toHaveLength(0);

    obs.mode = 'up';
    await page.getByRole('button', { name: 'Retry Auto-Configure OBS' }).click();
    await expect(page.locator('.obs-status-line.is-ok')).toContainText('OBS configured');

    // The retry's configure connection has ended; one connection stays open, and
    // that is what the unload handler can still write to.
    await expect.poll(() => obs.live.length, { message: 'open OBS connections after the retry' }).toBe(1);
    const [channel] = obs.live;
    const connectionsBefore = obs.connections.length;

    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));

    await expect.poll(() => channel.messages.at(-1), { message: 'last request on the control channel' }).toBe('StopStream');
    expect(obs.connections.length, 'connections opened by the teardown').toBe(connectionsBefore);
});

test('a control channel that never opened does not stand in the way of the stopObsStream fallback', async ({ page }) => {
    const obs = await installObsStub(page);
    await startObsSharing(page, server.baseUrl);
    const connectionsBefore = obs.connections.length;

    await page.getByRole('button', { name: 'Stop Sharing' }).click();

    // With the dead channel still in the ref, Stop would hand the stop to it and
    // open nothing; the fallback is a fresh connection to OBS.
    await expect.poll(() => obs.connections.length, { message: 'connections opened by Stop' }).toBe(connectionsBefore + 1);
});

test('a Retry that ends after Stop Sharing opens no control channel', async ({ page }) => {
    const obs = await installObsStub(page);
    await startObsSharing(page, server.baseUrl);

    obs.mode = 'hold';
    await page.getByRole('button', { name: 'Retry Auto-Configure OBS' }).click();
    await expect.poll(() => obs.held.length, { message: 'retry reached the stream-service write' }).toBe(1);

    const connectionsBeforeStop = obs.connections.length;
    await page.getByRole('button', { name: 'Stop Sharing' }).click();
    // The retry is still configuring OBS, so Stop sends nothing now: the retry
    // stops OBS once it has ended, through a fresh connection (it has not given
    // Stop a channel).
    await page.waitForTimeout(500);
    expect(obs.connections.length, 'connections opened by Stop').toBe(connectionsBeforeStop);
    obs.mode = 'up';
    const connectionsBeforeRelease = obs.connections.length;
    const retryConnection = obs.connections.find((connection) => connection.mode === 'hold');
    obs.release();
    // The retry runs to its end; nothing of it may outlive the session.
    await expect.poll(() => retryConnection.closed, { message: 'retry connection ended' }).toBe(true);
    await page.waitForTimeout(500);

    expect(obs.connections.length, 'connections opened after the retry ended').toBe(connectionsBeforeRelease + 1);
    expect(obs.connections.at(-1).messages, 'requests on that connection').toEqual(['StopStream']);
    await expect.poll(() => obs.live.length, { message: 'open OBS connections' }).toBe(0);
});

// The WHIP URL the host view shows for its room, which is what a configure writes into OBS.
async function whipUrlOnPage(page) {
    const value = await page.locator('.copy-field', { hasText: 'WHIP URL' }).locator('.copy-field-value').textContent();
    return value?.trim();
}

// Starts sharing in OBS mode on the host view that is open, with OBS holding the
// configure at its stream-service write. Connections opened later are answered.
async function startHeldObsConfigure(page, obs) {
    await page.locator('#obsMode').check();
    await untickSetObsUp(page);
    obs.mode = 'hold';
    await page.getByRole('button', { name: 'Start Sharing' }).click();
    await expect.poll(() => obs.held.length, { message: 'configure reached the stream-service write' }).toBe(1);
    const configure = obs.connections.at(-1);
    obs.mode = 'up';
    return { configure, whipUrl: await whipUrlOnPage(page) };
}

// Starts sharing again (OBS answering) and checks that the new session reached
// its OBS step without OBS hearing from the page while the first setup runs.
async function startAgainWhileFirstSetupRuns(page, obs, { connectionsBefore, firstWhipUrl }) {
    await page.locator('#obsMode').check();
    await untickSetObsUp(page);
    await page.getByRole('button', { name: 'Start Sharing' }).click();
    await expect(page.getByText('Streaming via OBS')).toBeVisible();
    const whipUrl = await whipUrlOnPage(page);
    expect(whipUrl, 'the new room\'s WHIP URL').not.toBe(firstWhipUrl);
    // Long enough for a configure that does not wait to open its connection,
    // and short: the held request times out in the page 5 s after it was sent.
    await page.waitForTimeout(500);
    expect.soft(obs.connections.length - connectionsBefore, 'OBS connections opened while the first setup still runs').toBe(0);
    await expect.soft(page.locator('.obs-status-line.is-info'))
        .toContainText('Waiting for the previous OBS setup to finish', { timeout: 500 });
    return whipUrl;
}

// After the first setup is released: the first session's stop lands after
// everything that setup did and before the new setup begins, nothing stops
// the new stream, and OBS ends streaming to the new room with its control
// channel the only connection left open.
async function expectOnlyNewSessionStreams(page, obs, { firstConfigure, secondWhipUrl }) {
    await expect(page.locator('.obs-status-line.is-ok')).toContainText('OBS configured', { timeout: 30_000 });
    // Released before its request timed out, the first setup went on to start a stream.
    expect(firstConfigure.messages, 'requests of the first setup').toContain('StartStream');
    await expect.poll(() => obs.live.length, { message: 'open OBS connections (the new session\'s control channel)' }).toBe(1);
    expect(obs.streaming, 'OBS streaming').toBe(true);
    expect(obs.server, 'OBS stream target').toBe(secondWhipUrl);

    const secondConfigure = obs.log.find((entry) => (
        entry.requestType === 'SetStreamServiceSettings' && entry.server === secondWhipUrl
    ))?.connection;
    const firstEnd = obs.log.findLastIndex((entry) => entry.connection === firstConfigure.id);
    const secondBegin = obs.log.findIndex((entry) => entry.connection === secondConfigure);
    expect(firstEnd, 'the first setup ended before the second began').toBeLessThan(secondBegin);
    expect(
        obs.log.slice(firstEnd + 1, secondBegin).map((entry) => entry.requestType),
        'requests between the two setups',
    ).toEqual(['StopStream']);
    const secondStart = obs.log.findLastIndex((entry) => (
        entry.connection === secondConfigure && entry.requestType === 'StartStream'
    ));
    expect(
        obs.log.slice(secondStart + 1).filter((entry) => entry.requestType === 'StopStream'),
        'stops sent after the new session started its stream',
    ).toHaveLength(0);
}

test('Stop Sharing while a Retry configures OBS stops OBS once that retry ends, not before it', async ({ page }) => {
    const obs = await installObsStub(page);
    await startObsSharing(page, server.baseUrl);

    obs.mode = 'hold';
    await page.getByRole('button', { name: 'Retry Auto-Configure OBS' }).click();
    await expect.poll(() => obs.held.length, { message: 'retry reached the stream-service write' }).toBe(1);
    const retryConnection = obs.connections.at(-1);
    obs.mode = 'up';

    await page.getByRole('button', { name: 'Stop Sharing' }).click();
    await expect(page.getByRole('button', { name: 'Start Sharing' })).toBeVisible();
    obs.release();
    await expect.poll(() => retryConnection.closed, { message: 'retry connection ended' }).toBe(true);

    // The retry went on to start OBS streaming at the room Stop ended, so one
    // stop has to come after it.
    await expect.poll(() => obs.streaming, { message: 'OBS streaming once the retry has ended' }).toBe(false);
    const retryStart = obs.log.findLastIndex((entry) => (
        entry.connection === retryConnection.id && entry.requestType === 'StartStream'
    ));
    expect(retryStart, 'the retry started the stream').toBeGreaterThan(-1);
    expect(
        obs.log.slice(retryStart + 1).filter((entry) => entry.requestType === 'StopStream'),
        'stops sent after the retry started the stream',
    ).toHaveLength(1);
    await expect.poll(() => obs.live.length, { message: 'open OBS connections' }).toBe(0);
});

test('Start Sharing again while the stopped session still configures OBS waits for that setup, whose stop lands first', async ({ page }) => {
    const obs = await installObsStub(page);
    await page.goto(`${server.baseUrl}/#host`);
    const first = await startHeldObsConfigure(page, obs);
    const connectionsBefore = obs.connections.length;

    await page.getByRole('button', { name: 'Stop Sharing' }).click();
    const secondWhipUrl = await startAgainWhileFirstSetupRuns(page, obs, {
        connectionsBefore,
        firstWhipUrl: first.whipUrl,
    });

    obs.release();
    await expectOnlyNewSessionStreams(page, obs, { firstConfigure: first.configure, secondWhipUrl });
});

test('Leave and Stop during OBS setup stops OBS once it ends, and a host view opened again configures OBS only after that stop', async ({ page }) => {
    const obs = await installObsStub(page);
    await page.goto(`${server.baseUrl}/#host`);
    const first = await startHeldObsConfigure(page, obs);
    const connectionsBefore = obs.connections.length;

    await page.evaluate(() => { window.location.hash = '#privacy'; });
    await page.getByRole('button', { name: 'Leave and Stop' }).click();
    await expect(page.getByRole('heading', { name: /Privacy/i })).toBeVisible();
    // The unmount teardown runs one task after the view is removed.
    await page.waitForTimeout(250);

    await page.evaluate(() => { window.location.hash = '#host'; });
    const secondWhipUrl = await startAgainWhileFirstSetupRuns(page, obs, {
        connectionsBefore,
        firstWhipUrl: first.whipUrl,
    });

    obs.release();
    await expectOnlyNewSessionStreams(page, obs, { firstConfigure: first.configure, secondWhipUrl });
});

test('a page the browser brings back during OBS setup offers Retry, and the retry sets OBS up for the same room', async ({ page }) => {
    const obs = await installObsStub(page);
    await page.goto(`${server.baseUrl}/#host`);
    await page.locator('#obsMode').check();
    await page.locator('#hostMoreOptions').evaluate((el) => { el.open = true; });
    // The room is kept when the page goes away, so the page comes back to it.
    await page.locator('#reloadRecoveryEnabled').check();
    const { whipUrl } = await startHeldObsConfigure(page, obs);

    // What the back/forward cache does to a page: it is hidden and shown again as it was.
    await page.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    obs.release();
    const retry = page.getByRole('button', { name: 'Retry Auto-Configure OBS' });
    await expect(retry).toBeVisible();
    await expect(page.locator('.obs-status-line.is-warn')).toContainText('The page was left while OBS was being set up');

    await retry.click();
    await expect(page.locator('.obs-status-line.is-ok')).toContainText('OBS configured', { timeout: 30_000 });
    expect(obs.server, 'OBS stream target').toBe(whipUrl);
    // The retry has a control channel again, and Stop Sharing stops OBS with it.
    await expect.poll(() => obs.live.length, { message: 'open OBS connections' }).toBe(1);
    await page.getByRole('button', { name: 'Stop Sharing' }).click();
    await expect.poll(() => obs.streaming, { message: 'OBS streaming after Stop Sharing' }).toBe(false);
});

test('a stop OBS takes but never confirms is reported to the host', async ({ page }) => {
    const obs = await installObsStub(page);
    await startObsSharing(page, server.baseUrl);
    obs.mode = 'mute';
    await page.getByRole('button', { name: 'Stop Sharing' }).click();
    // Two requests, 5 s each.
    await expect(page.getByRole('alert').filter({ hasText: 'OBS did not confirm that it stopped streaming' }))
        .toBeVisible({ timeout: 20_000 });
    expect(obs.connections.at(-1).messages).toEqual(['StopStream', 'StopStream']);
});

// The steps in the preview, in order, with the text of each row.
function obsSteps(page) {
    return page.locator('.video-container .obs-steps > li');
}

test('the three OBS setup steps show where a failed setup stopped and recover on retry', async ({ page }) => {
    const obs = await installObsStub(page);
    await startObsSharing(page, server.baseUrl);

    const steps = obsSteps(page);
    await expect(steps).toHaveCount(3);
    await expect(steps.nth(0)).toContainText('OBS found on this computer');
    await expect(steps.nth(1)).toContainText('Nextra applies the stream settings');
    await expect(steps.nth(2)).toContainText('OBS starts streaming');
    await expect(steps.nth(0)).toContainText('Needs attention');
    await expect(steps.nth(1)).toContainText('Waiting');
    await expect(steps.nth(2)).toContainText('Waiting');
    // The reason is shown once.
    await expect(page.getByRole('alert').filter({ hasText: /OBS WebSocket/ })).toHaveCount(1);

    // The OBS room has the same invite card as a browser room, as tall as the
    // preview; the manual setup is its last row, and Stop and the quality
    // button share one row under it.
    const manual = page.locator('.invite-card details.obs-manual-details');
    await expect(manual).toHaveCount(1);
    const liveLayout = async () => page.evaluate(() => {
        const box = (selector) => {
            const rect = document.querySelector(selector).getBoundingClientRect();
            return { top: rect.top, bottom: rect.bottom, height: rect.height };
        };
        return { card: box('.invite-card'), stage: box('.video-container'), stop: box('.host-stop'), quality: box('.quality-button') };
    });
    const closed = await liveLayout();
    expect(Math.abs(closed.card.top - closed.stage.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(closed.card.bottom - closed.stage.bottom)).toBeLessThanOrEqual(1);
    expect(Math.abs(closed.stop.top - closed.quality.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(closed.stop.height - closed.quality.height)).toBeLessThanOrEqual(1);

    await expect(manual).not.toHaveAttribute('open', '');
    await page.getByRole('button', { name: 'Set it up by hand' }).click();
    await expect(manual).toHaveAttribute('open', '');
    await expect(manual.locator('summary')).toBeFocused();
    await expect(page.locator('.copy-field', { hasText: 'WHIP URL' })).toBeVisible();
    // Open, it scrolls inside the card: the card keeps the preview's height
    // and its fields come into view.
    const open = await liveLayout();
    expect(Math.abs(open.card.bottom - open.stage.bottom)).toBeLessThanOrEqual(1);
    await expect.poll(() => page.evaluate(() => {
        const card = document.querySelector('.invite-card').getBoundingClientRect();
        const field = document.querySelector('.obs-manual-field').getBoundingClientRect();
        return field.top >= card.top && field.bottom <= card.bottom;
    })).toBe(true);
    await expect(page.getByRole('button', { name: 'Copy WHIP URL' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy bearer token' })).toBeVisible();

    obs.mode = 'up';
    await page.getByRole('button', { name: 'Retry Auto-Configure OBS' }).click();
    await expect(steps.nth(0)).toContainText('Done');
    await expect(steps.nth(1)).toContainText('Done');
    await expect(page.locator('.obs-status-line.is-ok')).toContainText('OBS configured');

    await page.getByRole('button', { name: 'Stop Sharing' }).click();
    await expect.poll(() => obs.live.length, { message: 'open OBS connections' }).toBe(0);
});

test('the OBS setup steps follow a setup that is held at its settings write', async ({ page }) => {
    const obs = await installObsStub(page);
    await page.goto(`${server.baseUrl}/#host`);
    const { configure } = await startHeldObsConfigure(page, obs);

    const steps = obsSteps(page);
    await expect(steps.nth(0)).toContainText('Done');
    await expect(steps.nth(1)).toContainText('Working…');
    await expect(steps.nth(2)).toContainText('Waiting');

    obs.release();
    await expect(steps.nth(1)).toContainText('Done');
    await expect(page.locator('.obs-status-line.is-ok')).toContainText('OBS configured');

    await page.getByRole('button', { name: 'Stop Sharing' }).click();
    await expect.poll(() => configure.closed, { message: 'configure connection ended' }).toBe(true);
    await expect.poll(() => obs.live.length, { message: 'open OBS connections' }).toBe(0);
});
