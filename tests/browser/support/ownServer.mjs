import { spawn } from 'node:child_process';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientBuildDir } from '../clientBuild.mjs';

const require = createRequire(import.meta.url);
const { claimServerPorts } = require('../../serverPorts.js');
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function request(url, method = 'GET') {
    return new Promise((resolve, reject) => {
        const req = https.request(url, { method, rejectUnauthorized: false }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
        });
        req.once('error', reject);
        req.end();
    });
}

// A Nextra server for one spec, over HTTPS on ports of its own, with the build
// the shared web server serves. `settings(port, rtcPort)` returns the environment under
// test. The returned stop() ends it.
export async function startOwnServer(settings) {
    const distDir = clientBuildDir(projectRoot);
    const { port, rtcPort } = await claimServerPorts();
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
            PUBLIC_IP: '',
            LOCAL_HTTPS: 'true',
            OPEN_BROWSER: 'false',
            AUTO_DETECT_PUBLIC_IP: 'false',
            AUTO_PUBLIC_TUNNEL: 'false',
            CLOUDFLARED_TUNNEL_TOKEN: '',
            TRUSTED_LAN_CIDRS: '',
            TRUSTED_PROXY_CIDRS: '',
            TURN_URL: '',
            WHIP_ENABLED: 'false',
            WHEP_ENABLED: 'false',
            RTC_LISTEN_IP: '127.0.0.1',
            RTC_MIN_PORT: String(rtcPort),
            RTC_MAX_PORT: String(rtcPort),
            NEXTRA_SMOKE_TEST: '1',
            NEXTRA_TEST_DIST_DIR: distDir,
            LOG_LEVEL: 'info',
            ...settings(port, rtcPort),
        },
    });
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });

    const url = `https://127.0.0.1:${port}`;
    const deadline = Date.now() + 30_000;
    for (;;) {
        if (child.exitCode !== null) throw new Error(`server exited early (code ${child.exitCode})\n${output}`);
        if (Date.now() > deadline) {
            child.kill();
            throw new Error(`server was not ready in time\n${output}`);
        }
        try {
            if (await request(`${url}/readyz`) === 200) break;
        } catch { /* not listening yet */ }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const stop = async () => {
        if (child.exitCode !== null) return;
        const exited = new Promise((resolve) => child.once('exit', resolve));
        try {
            await request(`${url}/api/test/shutdown`, 'POST');
        } catch {
            child.kill();
        }
        const timer = setTimeout(() => child.kill(), 7_000);
        await exited;
        clearTimeout(timer);
    };
    return { port, url, stop };
}

// Shares a moving canvas from the host page, with no picker, and returns the room code.
export async function shareCanvas(page, url) {
    await page.addInitScript(() => {
        const createCapture = () => {
            const canvas = document.createElement('canvas');
            canvas.width = 640;
            canvas.height = 360;
            const context = canvas.getContext('2d');
            let frame = 0;
            const draw = () => {
                frame += 1;
                context.fillStyle = `hsl(${frame % 360} 80% 45%)`;
                context.fillRect(0, 0, canvas.width, canvas.height);
                context.fillStyle = '#fff';
                context.fillRect((frame * 7) % 600, 100, 40, 160);
                window.setTimeout(draw, 33);
            };
            draw();
            return canvas.captureStream(30);
        };
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getDisplayMedia: async () => createCapture() },
        });
    });
    await page.goto(`${url}/#host`);
    await page.getByRole('button', { name: 'Start Sharing' }).click();
    const link = page.locator('.copy-field-value', { hasText: '#watch/' }).first();
    await link.waitFor();
    return /#watch\/([A-Z0-9]{6})/.exec(await link.innerText())[1];
}
