import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Widths the README support table claims: small phone, common phone, tablet
// breakpoint, small laptop, laptop/desktop tiers, and wide desktop.
const REFLOW_WIDTHS = [320, 375, 640, 900, 1024, 1280, 1440, 1600, 2560];
// The README widths plus two common Android phone widths inside the 320-364px
// band where a capture row's Resolution toggle used to be squeezed.
const TOGGLE_WIDTHS = [320, 340, 360, 375, 640, 900, 1024, 1280, 1440, 1600, 2560];
const REFLOW_ROUTES = ['/', '/#watch', '/#how-to', '/#host', '/#status', '/#privacy', '/#copyright'];

// The host page is the densest layout: a video stage beside settings cards that
// grow again when OBS ingest is selected. These are the widths where the side
// panel used to squeeze the stage down to a thumbnail.
const HOST_OBS_WIDTHS = [1024, 1280, 1440, 1600];
const MIN_STAGE_WIDTH = 560;

// Going to '/#host' while already on '/#host' is a same-document navigation, so
// React never remounts and the previous ingest mode leaks into the next
// assertion. Routing via another view unmounts HostView and gives a clean one,
// without the socket churn a full document reload costs.
async function remountHost(page) {
    await page.goto('/#watch');
    await expect(page.locator('.join-form')).toBeVisible();
    await page.goto('/#host');
    await expect(page.locator('.host-side-panel')).toBeVisible();
}

// Selecting OBS ingest animates the panels over --transition-panel (420ms).
// Measuring before that settles reads a half-open layout, which is wider than
// the final one and hides exactly the regression these tests exist to catch.
async function settledBox(page, selector) {
    const locator = page.locator(selector);
    let previous = await locator.boundingBox();
    for (let attempt = 0; attempt < 20; attempt += 1) {
        await page.waitForTimeout(100);
        const current = await locator.boundingBox();
        if (previous && current && Math.abs(current.width - previous.width) < 0.5) return current;
        previous = current;
    }
    return previous;
}

// At phone widths the main links sit behind the Menu button.
async function mainLink(page, name) {
    const menuButton = page.getByRole('button', { name: 'Menu' });
    if ((await menuButton.isVisible()) && (await menuButton.getAttribute('aria-expanded')) !== 'true') {
        await menuButton.click();
    }
    return page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name });
}

async function horizontalOverflow(page) {
    return page.evaluate(() => ({
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        innerWidth: window.innerWidth,
        clientWidth: document.documentElement.clientWidth,
    }));
}

test('the room code field has a visible label, hint, invalid state, and busy state', async ({ page }) => {
    await page.goto('/#watch');

    const codeInput = page.getByLabel('Room code');
    await expect(codeInput).toBeVisible();
    await expect(page.locator('label[for="roomCode"]')).toHaveText('Room code');
    await expect(codeInput).toHaveAttribute('aria-describedby', 'joinHint');
    await expect(page.locator('#joinHint')).toHaveText(/6-character room code/);
    await expect(codeInput).not.toHaveAttribute('aria-invalid', 'true');

    await page.getByRole('button', { name: 'Join Room' }).click();
    await expect(codeInput).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('alert')).toHaveText('Please enter a room code.');
    // The error is linked to the field, not just floating above it.
    await expect(codeInput).toHaveAttribute('aria-describedby', 'joinHint watchError');
    await expect(page.locator('#watchError')).toBeVisible();

    await codeInput.fill('ABC');
    await expect(codeInput).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#joinHint')).toHaveText('3/6 characters');

    await page.getByRole('button', { name: 'Join Room' }).click();
    await expect(page.getByRole('alert')).toHaveText('Enter the full 6-character room code.');
    await expect(codeInput).toHaveAttribute('aria-invalid', 'true');
});

test('joining an unknown room reports the failure and leaves the field usable', async ({ page }) => {
    await page.goto('/#watch');

    const codeInput = page.getByLabel('Room code');
    await codeInput.fill('ZZZZZZ');
    await codeInput.press('Enter');

    await expect(page.getByRole('alert')).toBeVisible();
    await expect(codeInput).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Join Room' })).toBeEnabled();
});

test('each route sets its own title and user navigation moves focus without stealing it on load', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle('Nextra — Self-hosted screen sharing');
    // Initial load must leave focus where the browser put it.
    expect(await page.evaluate(() => document.activeElement?.id || '')).not.toBe('main');
    await expect(page.getByTestId('route-announcer')).toHaveText('');

    await (await mainLink(page, 'How to Use')).click();
    await expect(page).toHaveTitle('How to Use · Nextra');
    await expect(page.getByTestId('route-announcer')).toHaveText('How to Use');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id || '')).toBe('main');

    await (await mainLink(page, 'Watch')).click();
    await expect(page).toHaveTitle('Watch · Nextra');
    await expect(page.getByTestId('route-announcer')).toHaveText('Watch');

    await page.goto('/#watch/ABC123');
    await expect(page).toHaveTitle('Watch · Nextra');

    await page.goto('/#does-not-exist');
    await expect(page).toHaveTitle('Page not found · Nextra');
});

test('the status route renders live metrics instead of the error boundary', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/');
    await (await mainLink(page, 'Status')).click();

    await expect(page.getByRole('heading', { name: 'Server Status' })).toBeVisible();
    await expect(page.getByText('Something went wrong')).toHaveCount(0);
    await expect(page.getByText('Active rooms').first()).toBeVisible();
    expect(pageErrors).toEqual([]);
});

test('Host downloads an allowlisted diagnostics JSON file', async ({ page }) => {
    await page.goto('/#host');
    await page.getByText('Troubleshooting diagnostics', { exact: true }).click();
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download redacted diagnostics' }).click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toMatch(/^nextra-diagnostics-.*\.json$/);
    await expect(page.locator('.host-diagnostics [role="status"]')).toContainText('Downloaded nextra-diagnostics-');

    // The file arrives whole, and holds the parts the page promises and no others.
    expect(await download.failure()).toBeNull();
    const text = await readFile(await download.path(), 'utf8');
    const bundle = JSON.parse(text);
    expect(Object.keys(bundle).sort()).toEqual([
        'app', 'clientRuntime', 'configuration', 'errors', 'generatedAt', 'readiness', 'runtime', 'schemaVersion', 'topology',
    ]);
    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.app.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(bundle.configuration).toMatchObject({ ingestMode: 'browser', whipEnabled: false, whepEnabled: false });
    expect(bundle.readiness.status).toBe('ready');
    // Nothing in it names where the page was opened.
    expect(text).not.toContain(new URL(page.url()).host);
});

// Blocked site data, and sandboxed iframes without allow-same-origin, make reading
// window.localStorage throw a SecurityError. HostView and WatchView used to read it
// while their module evaluated, so the lazily loaded route chunk failed to load and
// the route never rendered. The getter below throws like that on every read.
for (const { route, control } of [
    { route: '/#watch', control: (page) => page.getByRole('button', { name: 'Join Room' }) },
    { route: '/#host', control: (page) => page.locator('.host-side-panel') },
]) {
    test(`${route} still renders when reading window.localStorage throws`, async ({ page }) => {
        const pageErrors = [];
        page.on('pageerror', (err) => pageErrors.push(`${err.name}: ${err.message}`));
        await page.addInitScript(() => {
            Object.defineProperty(window, 'localStorage', {
                configurable: true,
                get() {
                    throw new DOMException('The operation is insecure.', 'SecurityError');
                },
            });
        });

        await page.goto(route);
        await expect(control(page)).toBeVisible();
        await expect(page.getByText('Something went wrong')).toHaveCount(0);
        // The init script took effect: a read really throws on this page.
        expect(await page.evaluate(() => {
            try {
                void window.localStorage;
                return 'readable';
            } catch (err) {
                return err.name;
            }
        })).toBe('SecurityError');
        expect(pageErrors).toEqual([]);
    });
}

// VAL-086: the skip link moves focus to <main>; it must not be treated as a
// hash route, which would render NotFound and unmount the current view.
for (const { route, marker } of [
    { route: '/#watch', marker: '.join-form' },
    { route: '/#host', marker: '.host-side-panel' },
]) {
    test(`skip to content on ${route} focuses main and keeps the view mounted`, async ({ page }) => {
        await page.goto(route);
        await expect(page.locator(marker)).toBeVisible();

        // Focus the link directly: the watch view autofocuses its room code
        // field, which would take a Tab from body. Tab order is covered by the
        // keyboard test below.
        const skipLink = page.getByRole('link', { name: 'Skip to content' });
        await skipLink.focus();
        await expect(skipLink).toBeFocused();
        await page.keyboard.press('Enter');

        await expect.poll(() => page.evaluate(() => document.activeElement?.id || '')).toBe('main');
        await expect(page.getByRole('heading', { name: 'Page not found' })).toHaveCount(0);
        await expect(page.locator(marker)).toBeVisible();
        expect(new URL(page.url()).hash).toBe(route.slice(route.indexOf('#')));
        await expect(page.getByTestId('route-announcer')).toHaveText('');
    });
}

test('keyboard users can reach the main content and the join controls', async ({ page }) => {
    await page.goto('/#watch');

    await page.evaluate(() => document.body.focus());
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();

    await page.getByLabel('Room code').focus();
    await page.keyboard.type('ABC123');
    await expect(page.getByLabel('Room code')).toHaveValue('ABC-123');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Join Room' })).toBeFocused();
});

for (const width of REFLOW_WIDTHS) {
    test(`content reflows without horizontal scrolling at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });

        for (const route of REFLOW_ROUTES) {
            await page.goto(route);
            await expect(page.locator('main#main')).toBeVisible();
            // The layout viewport (clientWidth), not innerWidth: a mobile browser
            // widens innerWidth to fit overflowing content, so innerWidth could
            // never see an overflow in the mobile-chrome project.
            const metrics = await horizontalOverflow(page);
            expect(metrics.documentScrollWidth, `${route} at ${width}px`)
                .toBeLessThanOrEqual(metrics.clientWidth + 1);
            expect(metrics.bodyScrollWidth, `${route} at ${width}px`)
                .toBeLessThanOrEqual(metrics.clientWidth + 1);
        }
    });
}

for (const width of [320, 375, 390]) {
    test(`the How to Use page does not scroll sideways at ${width}px once it has rendered`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('/#how-to');
        await expect(page.getByRole('heading', { name: 'How to use Nextra' })).toBeVisible();
        const pre = page.locator('.article-step pre').first();
        await expect(pre).toBeVisible();

        const metrics = await horizontalOverflow(page);
        expect(metrics.documentScrollWidth, `document at ${width}px`)
            .toBeLessThanOrEqual(metrics.clientWidth + 1);
        expect(metrics.bodyScrollWidth, `body at ${width}px`)
            .toBeLessThanOrEqual(metrics.clientWidth + 1);

        const box = await pre.evaluate((el) => ({
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            right: el.getBoundingClientRect().right,
            viewport: document.documentElement.clientWidth,
        }));
        expect(box.scrollWidth, 'the command block scrolls inside itself').toBeGreaterThan(box.clientWidth);
        expect(box.right, 'the command block stays inside the viewport').toBeLessThanOrEqual(box.viewport + 1);
    });
}

// Selecting OBS ingest adds the OBS card and the tuning-profile toggle to the
// host page. The loop above never selects it, so a layout that only overflows
// with OBS on went unnoticed: at 320px the three-cell toggle was wider than the
// column and took the stage, the start button and the capture rows with it, so
// the page ran 12px past the viewport. The bound is the layout viewport
// (clientWidth), not innerWidth: a mobile browser widens innerWidth to fit
// overflowing content, which hid the overflow from the mobile project.
for (const width of REFLOW_WIDTHS) {
    test(`the host page reflows without horizontal scrolling at ${width}px with OBS ingest selected`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await remountHost(page);

        await page.locator('#obsMode').check();
        await expect(page.locator('.settings-wrapper')).toHaveClass(/settings-expanded/);
        await expect(page.locator('.obs-config-panel')).toBeVisible();
        await settledBox(page, '.video-container');

        const metrics = await page.evaluate(() => {
            const right = (selector) => {
                const el = document.querySelector(selector);
                return el ? Math.round(el.getBoundingClientRect().right * 10) / 10 : null;
            };
            return {
                documentScrollWidth: document.documentElement.scrollWidth,
                bodyScrollWidth: document.body.scrollWidth,
                viewportWidth: document.documentElement.clientWidth,
                stageRight: right('.video-container'),
                tuningRight: right('.capture-settings .mode-toggle[aria-label="Picture preset"]'),
            };
        });
        const label = `host with OBS on at ${width}px (stage right edge ${metrics.stageRight}, tuning toggle ${metrics.tuningRight})`;
        expect(metrics.documentScrollWidth, label).toBeLessThanOrEqual(metrics.viewportWidth + 1);
        expect(metrics.bodyScrollWidth, label).toBeLessThanOrEqual(metrics.viewportWidth + 1);
        expect(metrics.stageRight, label).toBeLessThanOrEqual(metrics.viewportWidth + 1);
        expect(metrics.tuningRight, label).toBeLessThanOrEqual(metrics.viewportWidth + 1);
    });
}

// Every toggle on the host page (the capture rows' Resolution and Frame rate,
// the OBS tuning profile, and the live pair while sharing) clips its own cells
// with overflow: hidden, so a toggle wider than its row hides cells without the
// page ever scrolling: at 320px about half of the 1080p cell was cut off and a
// keyboard user could focus a cell they could not see (WCAG 1.4.10 Reflow, 2.4.7
// Focus Visible). A cell counts as visible when it lies inside its toggle's
// padding box (what overflow: hidden clips to) and inside the layout viewport.
// Returns the groups seen, in page order, and one line per cell that fails.
async function hostToggleCells(page) {
    return page.evaluate(() => {
        const viewportWidth = document.documentElement.clientWidth;
        const round = (n) => Math.round(n * 10) / 10;
        const groups = [];
        const hidden = [];
        for (const toggle of document.querySelectorAll('.mode-toggle')) {
            const group = toggle.getAttribute('aria-label');
            groups.push(group);
            const box = toggle.getBoundingClientRect();
            const clipLeft = Math.max(box.left + toggle.clientLeft, 0);
            const clipRight = Math.min(box.left + toggle.clientLeft + toggle.clientWidth, viewportWidth);
            for (const cell of toggle.querySelectorAll('button')) {
                const rect = cell.getBoundingClientRect();
                if (rect.left < clipLeft - 0.5 || rect.right > clipRight + 0.5) {
                    hidden.push(
                        `${group} / ${cell.textContent.trim()}: cell ${round(rect.left)}..${round(rect.right)}`
                        + ` outside the visible ${round(clipLeft)}..${round(clipRight)}`
                        + ` (toggle ${round(box.left)}..${round(box.right)}, viewport ${viewportWidth})`,
                    );
                }
            }
        }
        return { groups, hidden };
    });
}

async function expectHostToggleCellsVisible(page, expectedGroups, label) {
    await settledBox(page, '.controls >> nth=0');
    const { groups, hidden } = await hostToggleCells(page);
    expect(groups, `toggles on the host page ${label}`).toEqual(expectedGroups);
    expect(hidden, `cells cut off by their toggle ${label}`).toEqual([]);
}

for (const width of TOGGLE_WIDTHS) {
    test(`every capture toggle cell is fully visible at ${width}px, idle with OBS off and on`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await remountHost(page);
        await expectHostToggleCellsVisible(page, ['Resolution', 'Frame rate'], `at ${width}px, OBS off`);

        await page.locator('#obsMode').check();
        await expect(page.locator('.settings-wrapper')).toHaveClass(/settings-expanded/);
        await expect(page.locator('.obs-config-panel')).toBeVisible();
        await settledBox(page, '.video-container');
        await expectHostToggleCellsVisible(
            page,
            ['Resolution', 'Frame rate', 'Picture preset'],
            `at ${width}px, OBS on`,
        );
    });
}

// While sharing, the Resolution and Frame rate toggles move up into the
// start/stop row. One room serves every width (the server limits how fast a
// client may create rooms), so this resizes the same page through the widths.
test('every live toggle cell is fully visible at every tested width while sharing', async ({ page }) => {
    await page.addInitScript(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const context = canvas.getContext('2d');
        const draw = () => {
            context.fillStyle = `hsl(${Date.now() % 360} 80% 45%)`;
            context.fillRect(0, 0, canvas.width, canvas.height);
            window.setTimeout(draw, 33);
        };
        draw();
        const stream = canvas.captureStream(30);
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getDisplayMedia: async () => stream },
        });
    });
    await page.goto('/#host');
    await page.getByRole('button', { name: 'Start Sharing' }).click();
    await expect(page.getByText(/Streaming \(/)).toBeVisible();
    await page.getByRole('button', { name: /^Quality/ }).click();

    for (const width of TOGGLE_WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
        await expectHostToggleCellsVisible(page, ['Resolution', 'Frame rate'], `at ${width}px while sharing`);
    }
});

// A laptop-height viewport has to show the host controls without the page
// scrolling: the settings cards are the tallest thing on the page and used to
// keep their full height no matter how short the viewport was.
// Desktop-only: the mobile project emulates a phone, where these viewport sizes
// describe nothing real.
for (const { width, height } of [{ width: 1366, height: 768 }, { width: 1280, height: 720 }]) {
    test(`the host page fits a ${width}x${height} viewport without page scroll`, async ({ page }, testInfo) => {
        test.skip(testInfo.project.name !== 'chromium', 'desktop layout tiers');
        await page.setViewportSize({ width, height });

        for (const obsMode of [false, true]) {
            await remountHost(page);
            if (obsMode) {
                await page.locator('#obsMode').check();
                await expect(page.locator('.settings-wrapper')).toHaveClass(/settings-expanded/);
            }

            // Warning banners are content, not layout: this server runs with
            // WHIP disabled, so selecting OBS raises a preflight notice that a
            // WHIP-capable deployment would never show. Measure the layout by
            // allowing for whatever alerts are actually on screen.
            const metrics = await page.evaluate(() => {
                const alerts = [...document.querySelectorAll('.alert')]
                    .reduce((total, el) => total + el.getBoundingClientRect().height, 0);
                return {
                    scrollHeight: document.documentElement.scrollHeight,
                    innerHeight: window.innerHeight,
                    alerts: Math.ceil(alerts),
                };
            });
            expect(metrics.scrollHeight, `${width}x${height} with OBS ${obsMode ? 'on' : 'off'}`)
                .toBeLessThanOrEqual(metrics.innerHeight + metrics.alerts + 1);
        }
    });
}

for (const width of HOST_OBS_WIDTHS) {
    test(`the host video stage stays usable at ${width}px with OBS ingest selected`, async ({ page }, testInfo) => {
        test.skip(testInfo.project.name !== 'chromium', 'desktop layout tiers');
        await page.setViewportSize({ width, height: 900 });
        await remountHost(page);

        await page.locator('#obsMode').check();
        await expect(page.locator('.settings-wrapper')).toHaveClass(/settings-expanded/);
        await expect(page.locator('.obs-config-panel')).toBeVisible();

        const stage = await settledBox(page, '.video-container');
        expect(stage.width, `video stage at ${width}px with OBS on`)
            .toBeGreaterThanOrEqual(MIN_STAGE_WIDTH);

        const metrics = await horizontalOverflow(page);
        expect(metrics.documentScrollWidth, `host OBS layout at ${width}px`)
            .toBeLessThanOrEqual(metrics.innerWidth + 1);
    });
}

// A viewer joining bumps the host's viewer count, which re-renders HostView
// while the leave-host dialog is open. The dialog's own handlers must not move
// focus on that re-render, and closing it must return focus to the nav link.
test('a viewer joining while the leave-host dialog is open keeps focus on the button in use', async ({ browser, page }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'desktop media flow');
    await page.addInitScript(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const context = canvas.getContext('2d');
        const draw = () => {
            context.fillStyle = `hsl(${Date.now() % 360} 80% 45%)`;
            context.fillRect(0, 0, canvas.width, canvas.height);
            window.setTimeout(draw, 33);
        };
        draw();
        const stream = canvas.captureStream(30);
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getDisplayMedia: async () => stream },
        });
    });

    await page.goto('/#host');
    await page.getByRole('button', { name: 'Start Sharing' }).click();
    await expect(page.getByText(/Streaming \(/)).toBeVisible();
    const localLink = await page.locator('.copy-field', { hasText: 'Local Link' })
        .locator('.copy-field-value').innerText();
    const code = localLink.trim().split('#watch/')[1];
    expect(code).toMatch(/^[A-Z0-9]{6}$/);

    await page.getByRole('link', { name: 'Watch' }).click();
    const dialog = page.getByRole('dialog', { name: 'Leave the host page?' });
    await expect(dialog).toBeVisible();
    const stay = dialog.getByRole('button', { name: 'Stay Here' });
    const leave = dialog.getByRole('button', { name: 'Leave and Stop' });
    await leave.focus();
    await expect(leave).toBeFocused();

    const viewerContext = await browser.newContext({
        baseURL: testInfo.project.use.baseURL,
        ignoreHTTPSErrors: true,
        viewport: { width: 1280, height: 800 },
    });
    try {
        const viewer = await viewerContext.newPage();
        await viewer.goto(`/#watch/${code}`);
        await viewer.getByRole('button', { name: 'Join Room' }).click();
        await expect(dialog.getByText(/1 viewer is currently watching/)).toBeVisible();
        await expect(leave).toBeFocused();
        await expect(stay).not.toBeFocused();
    } finally {
        await viewerContext.close();
    }

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Watch' })).toBeFocused();
});

// The 16:9 video stage is also bounded by the height left over after the page
// chrome. On a landscape phone that term is zero or a sliver (a 390px-tall
// viewport is shorter than the host page's chrome budget), so the stage needs
// its own floor: --stage-min-width, 18rem, still capped by the container.
const STAGE_MIN_WIDTH_PX = 18 * 16;
const SHORT_VIEWPORTS = [{ width: 844, height: 390 }, { width: 667, height: 375 }];

// The stage's width, the width of the box that holds it, and the viewport
// height, read after the layout stops moving.
async function stageWidths(page) {
    const stage = await settledBox(page, '.video-container');
    const metrics = await page.evaluate(() => {
        const parent = document.querySelector('.video-container').parentElement;
        const style = getComputedStyle(parent);
        return {
            containerWidth: parent.clientWidth
                - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
            innerHeight: window.innerHeight,
        };
    });
    return { stage, ...metrics };
}

function expectFlooredStage({ stage, containerWidth }, label) {
    expect(stage.width, `${label}: the stage must have a width`).toBeGreaterThan(0);
    expect(stage.width, `${label}: the stage keeps its minimum width`)
        .toBeGreaterThanOrEqual(Math.min(STAGE_MIN_WIDTH_PX, containerWidth) - 0.5);
    expect(stage.width, `${label}: the stage never outgrows its container`)
        .toBeLessThanOrEqual(containerWidth + 0.5);
    expect(stage.width / stage.height, `${label}: the stage stays 16:9`)
        .toBeCloseTo(16 / 9, 1);
}

// Publishes a canvas as the screen to share, so a host can start without a picker.
async function useFakeScreenShare(page) {
    await page.addInitScript(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 640;
        canvas.height = 360;
        const context = canvas.getContext('2d');
        const draw = () => {
            context.fillStyle = `hsl(${Date.now() % 360} 80% 45%)`;
            context.fillRect(0, 0, canvas.width, canvas.height);
            window.setTimeout(draw, 33);
        };
        draw();
        const stream = canvas.captureStream(30);
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getDisplayMedia: async () => stream },
        });
    });
}

// Starts sharing in a desktop context and returns the room code for viewers.
async function startSharingRoom(browser, baseURL) {
    const hostContext = await browser.newContext({
        baseURL,
        ignoreHTTPSErrors: true,
        viewport: { width: 1280, height: 800 },
    });
    const host = await hostContext.newPage();
    await useFakeScreenShare(host);
    await host.goto('/#host');
    await host.getByRole('button', { name: 'Start Sharing' }).click();
    await expect(host.getByText(/Streaming \(/)).toBeVisible();
    const localLink = await host.locator('.copy-field', { hasText: 'Local Link' })
        .locator('.copy-field-value').innerText();
    const code = localLink.trim().split('#watch/')[1];
    expect(code).toMatch(/^[A-Z0-9]{6}$/);
    return { hostContext, code };
}

for (const { width, height } of SHORT_VIEWPORTS) {
    test(`the host video stage keeps its minimum width on a ${width}x${height} landscape phone`, async ({ browser }, testInfo) => {
        test.skip(testInfo.project.name !== 'chromium', 'makes its own landscape-phone context');
        const context = await browser.newContext({
            baseURL: testInfo.project.use.baseURL,
            ignoreHTTPSErrors: true,
            viewport: { width, height },
            isMobile: true,
            hasTouch: true,
        });
        try {
            const page = await context.newPage();
            await page.goto('/#host');
            await expect(page.locator('.host-side-panel')).toBeVisible();
            expectFlooredStage(await stageWidths(page), `host at ${width}x${height}`);
        } finally {
            await context.close();
        }
    });

    test(`the watch video stage keeps its minimum width on a ${width}x${height} landscape phone`, async ({ browser }, testInfo) => {
        test.skip(testInfo.project.name !== 'chromium', 'makes its own landscape-phone context');
        const { hostContext, code } = await startSharingRoom(browser, testInfo.project.use.baseURL);
        const viewerContext = await browser.newContext({
            baseURL: testInfo.project.use.baseURL,
            ignoreHTTPSErrors: true,
            viewport: { width, height },
            isMobile: true,
            hasTouch: true,
        });
        try {
            const viewer = await viewerContext.newPage();
            await viewer.goto(`/#watch/${code}`);
            await viewer.getByRole('button', { name: 'Join Room' }).click();
            await expect(viewer.locator('.watch-video')).toBeVisible();
            expectFlooredStage(await stageWidths(viewer), `watch at ${width}x${height}`);
        } finally {
            await viewerContext.close();
            await hostContext.close();
        }
    });
}

// Where the height term is nowhere near the floor, the floor must change
// nothing: these are the stage widths the CSS produced before it existed.
// 1366x768 is a laptop where the height term is what sizes the host stage.
function stageWidthWithoutFloor({ containerWidth, innerHeight }, { chromeRem, maxWidthShare = 1 }) {
    const heightTerm = (innerHeight - chromeRem * 16) * 16 / 9;
    return Math.min(containerWidth, 1680, heightTerm, containerWidth * maxWidthShare);
}

for (const { width, height } of [{ width: 1440, height: 900 }, { width: 1366, height: 768 }]) {
    test(`the host and watch video stages are unchanged at ${width}x${height}`, async ({ browser }, testInfo) => {
        test.skip(testInfo.project.name !== 'chromium', 'desktop layout tiers');
        const baseURL = testInfo.project.use.baseURL;
        const { hostContext, code } = await startSharingRoom(browser, baseURL);
        const desktopContext = await browser.newContext({
            baseURL,
            ignoreHTTPSErrors: true,
            viewport: { width, height },
        });
        try {
            const page = await desktopContext.newPage();
            await page.goto('/#host');
            await expect(page.locator('.host-side-panel')).toBeVisible();
            const host = await stageWidths(page);
            // 18.75rem of chrome from 820px down, 22rem above it.
            const hostChromeRem = height <= 820 ? 18.75 : 22;
            expect(host.stage.width, `host at ${width}x${height}`)
                .toBeCloseTo(stageWidthWithoutFloor(host, { chromeRem: hostChromeRem }), 0);
            expect(host.stage.width).toBeGreaterThan(STAGE_MIN_WIDTH_PX);
            if (width === 1440) {
                expect(Math.abs(host.stage.width - 800), `host stage at ${width}x${height}`).toBeLessThanOrEqual(1);
            }

            await page.goto(`/#watch/${code}`);
            await page.getByRole('button', { name: 'Join Room' }).click();
            await expect(page.locator('.watch-video')).toBeVisible();
            const watch = await stageWidths(page);
            // .watch-video keeps only 7rem free, for the top bar and its padding, and has no width cap.
            expect(watch.stage.width, `watch at ${width}x${height}`)
                .toBeCloseTo(stageWidthWithoutFloor(watch, { chromeRem: 7 }), 0);
            expect(watch.stage.width).toBeGreaterThan(STAGE_MIN_WIDTH_PX);
            expect(watch.stage.width, `watch share at ${width}x${height}`)
                .toBeGreaterThan(watch.containerWidth * 0.6);
        } finally {
            await desktopContext.close();
            await hostContext.close();
        }
    });
}
