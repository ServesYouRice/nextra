import { test, expect } from '@playwright/test';
import { shareCanvas, startOwnServer } from './support/ownServer.mjs';

// The viewer page starts with direct video when the server says its video ports
// are open to that viewer, and with the relay when it says they are closed,
// whatever the address in the address bar looks like. On this machine both
// would connect, so the mode a viewer ends in is the one the page tried first.

// Reads as a tunnel's address, and as any other site's.
const TUNNEL_NAME = 'nextra.cloudflare.test';
const PLAIN_NAME = 'video.example.test';

test.use({
    launchOptions: {
        args: [
            '--autoplay-policy=no-user-gesture-required',
            `--host-resolver-rules=MAP ${TUNNEL_NAME} 127.0.0.1, MAP ${PLAIN_NAME} 127.0.0.1`,
        ],
    },
    // No proxy of the environment can reach names that only this browser knows.
    proxy: { server: 'http://127.0.0.1:9', bypass: `${TUNNEL_NAME},${PLAIN_NAME},127.0.0.1` },
});

async function watch(browser, settings, name, expectedMode) {
    const server = await startOwnServer((port, rtcPort) => ({
        SHARE_BASE_URL: `https://${name}:${port}`,
        // PUBLIC_IP needs a range of two ports; with one address only the first is bound.
        RTC_MAX_PORT: String(rtcPort + 1),
        ...settings,
    }));
    try {
        const host = await browser.newPage();
        const code = await shareCanvas(host, server.url);
        const viewer = await browser.newPage();
        const log = [];
        viewer.on('console', (message) => log.push(message.text()));
        await viewer.goto(`https://${name}:${server.port}/#watch/${code}`);
        await viewer.getByRole('button', { name: 'Join Room' }).click();
        await expect(viewer.getByText(expectedMode)).toBeVisible();
        await expect.poll(() => viewer.locator('video').evaluate((video) => video.videoWidth)).toBeGreaterThan(0);
        await viewer.close();
        await host.close();
        return log;
    } finally {
        await server.stop();
    }
}

test('a viewer of a server with open video ports starts with direct video, also through a tunnel address', async ({ browser }) => {
    const log = await watch(browser, { RTC_LISTEN_IP: '0.0.0.0', PUBLIC_IP: '127.0.0.1' }, TUNNEL_NAME, /webrtc mode active/i);
    expect(log.filter((line) => /starting relay playback/i.test(line))).toEqual([]);
});

test('a viewer who cannot reach the video ports starts with the relay, also under a name of the server\'s own', async ({ browser }) => {
    const log = await watch(browser, { RTC_LISTEN_IP: '127.0.0.1' }, PLAIN_NAME, /relay mode active/i);
    expect(log.filter((line) => /starting mediasoup playback/i.test(line))).toEqual([]);
});
