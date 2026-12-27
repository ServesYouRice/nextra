import dgram from 'node:dgram';
import { test, expect } from '@playwright/test';
import { shareCanvas, startOwnServer } from './support/ownServer.mjs';

// A WHEP player on a connection that loses packets: the browser asks for them
// again, the server resends them (RTX), and the picture goes on.

const RTCP_TYPES = [72, 76];

// Passes UDP between the player and the server's video port, and drops one of
// every `every` video or audio packets on the way to the player.
async function startLossyLink(serverPort, every) {
    const front = dgram.createSocket('udp4');
    const links = new Map();
    const counts = { media: 0, dropped: 0 };
    front.on('message', (packet, from) => {
        const key = `${from.address}:${from.port}`;
        let back = links.get(key);
        if (!back) {
            back = dgram.createSocket('udp4');
            links.set(key, back);
            back.on('message', (reply) => {
                const type = reply[1] & 0x7f;
                const isRtp = reply[0] >= 128 && reply[0] < 192 && (type < RTCP_TYPES[0] || type > RTCP_TYPES[1]);
                if (isRtp) {
                    counts.media += 1;
                    if (counts.media % every === 0) {
                        counts.dropped += 1;
                        return;
                    }
                }
                front.send(reply, from.port, from.address);
            });
        }
        back.send(packet, serverPort, '127.0.0.1');
    });
    await new Promise((resolve, reject) => {
        front.once('error', reject);
        front.bind(0, '127.0.0.1', resolve);
    });
    return {
        port: front.address().port,
        counts,
        close() {
            front.close();
            for (const back of links.values()) back.close();
        },
    };
}

async function openWhepPlayer(page, code) {
    return page.evaluate(async (roomCode) => {
        const pc = new RTCPeerConnection();
        window.whepPlayer = pc;
        pc.addTransceiver('video', { direction: 'recvonly' });
        pc.addTransceiver('audio', { direction: 'recvonly' });
        const video = document.createElement('video');
        video.muted = true;
        video.autoplay = true;
        document.body.append(video);
        pc.ontrack = (event) => { if (event.track.kind === 'video') video.srcObject = new MediaStream([event.track]); };
        await pc.setLocalDescription(await pc.createOffer());
        const response = await fetch(`/whep/watch/${roomCode}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/sdp' },
            body: pc.localDescription.sdp,
        });
        return { status: response.status, answer: await response.text() };
    }, code);
}

test('packets a WHEP player loses are sent again and the picture goes on', async ({ browser }) => {
    const server = await startOwnServer(() => ({ WHEP_ENABLED: 'true' }));
    let link = null;
    try {
        const host = await browser.newPage();
        const code = await shareCanvas(host, server.url);
        const player = await browser.newPage();
        await player.goto(`${server.url}/healthz`);

        const { status, answer } = await openWhepPlayer(player, code);
        expect(status, answer).toBe(201);
        const candidate = /^a=candidate:\S+ 1 UDP \d+ 127\.0\.0\.1 (\d+) typ host$/m.exec(answer);
        expect(candidate, answer).not.toBeNull();
        link = await startLossyLink(Number(candidate[1]), 20);
        // The player knows the lossy way to the server only.
        const lossyAnswer = answer
            .split('\r\n')
            .filter((line) => !/^a=candidate:.* TCP /i.test(line))
            .join('\r\n')
            .replaceAll(` 127.0.0.1 ${candidate[1]} typ host`, ` 127.0.0.1 ${link.port} typ host`);
        await player.evaluate((sdp) => window.whepPlayer.setRemoteDescription({ type: 'answer', sdp }), lossyAnswer);

        const videoStats = () => player.evaluate(async () => {
            for (const report of (await window.whepPlayer.getStats()).values()) {
                if (report.type === 'inbound-rtp' && report.kind === 'video') {
                    return {
                        decoded: report.framesDecoded || 0,
                        asked: report.nackCount || 0,
                        resent: report.retransmittedPacketsReceived || 0,
                    };
                }
            }
            return { decoded: 0, asked: 0, resent: 0 };
        });
        await expect.poll(async () => (await videoStats()).resent, { timeout: 30_000 }).toBeGreaterThan(5);
        const before = await videoStats();
        expect(before.asked).toBeGreaterThan(0);
        expect(link.counts.dropped).toBeGreaterThan(0);
        await expect.poll(async () => (await videoStats()).decoded).toBeGreaterThan(before.decoded + 60);
    } finally {
        link?.close();
        await server.stop();
    }
});
